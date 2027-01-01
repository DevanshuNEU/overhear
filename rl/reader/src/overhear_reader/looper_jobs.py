"""The Looper side: sample readings (teachers, prompted baselines, trained readers) and train a reader by SFT.

Every function that talks to Looper takes the session (`service`), the model's message formatter and the ledger as arguments, so
the dry run and the tests drive the same code with a fake. Nothing here opens a session by itself: `cli.py` does, after the
spend step's cap check. Each billed request is preceded by a ledger reservation (`budget.reserve`) of its upper bound and
followed by a settle with the real count. The API key is read by `overhear_looper.auth` from the environment or
`~/.config/goaly/api_key` and is never printed or stored here.

Sampling is greedy (temperature 0): the same call gets the same reading.
"""

from __future__ import annotations

import fcntl
import json
import random
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from overhear_looper.budget import CountingSampler
from overhear_looper.usage import Ledger, Tokens

from . import budget
from .prompts import messages_for
from .schema import parse_reading


@dataclass
class ReaderConfig:
    model_slug: str = "qwen3.5-4b"
    lora_rank: int = 32
    learning_rate: float = 2e-4
    warmup_steps: int = 5
    epochs: int = 2
    batch_size: int = 64
    max_seq_len: int = 2048
    save_every: int = 40
    sampler_concurrency: int = 128
    chunk: int = 200  # calls sampled per reservation
    max_new_tokens: int = 96  # the reading is about 35 tokens
    max_new_tokens_reasoning: int = 1024  # Muse Glimmer reasons before it answers
    start_timeout_s: float = 2 * 60 * 60
    step_timeout_s: float = 600.0
    checkpoint_timeout_s: float = 15 * 60
    sample_timeout_s: float = 600.0
    max_tokens_per_step: int = 96_000

    @property
    def model_id(self) -> str:
        return budget.MODELS[self.model_slug]

    def new_tokens(self) -> int:
        return self.max_new_tokens_reasoning if self.model_slug == "muse-glimmer-30b" else self.max_new_tokens


# ------------------------------------------------------------------------------------------------ sampling


def _append(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, ensure_ascii=False) + "\n")


def read_done(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    return {r["id"]: r for r in map(json.loads, (l for l in path.read_text().splitlines() if l.strip()))}


async def sample_readings(cfg: ReaderConfig, service: Any, formatter: Any, ledger: Ledger, *, sampler_name: str, items: list[dict], variant: str,
                          out_path: Path, label: str, cap_usd: float = budget.LOOPER_CAP_USD, log: Callable[[str], None] = print) -> dict:
    """Run the reader prompt over `items` on a Looper sampler (a base model `base:<hf name>` or a saved adapter) and append one row per
    call to `out_path`: {"id", "raw", "reading" (a Reading dict or None)}. Calls already in the file are skipped, so a rerun resumes.
    Each chunk reserves its exact prompt tokens plus `chunk * max_new_tokens` before sending."""
    from looper_sdk import SamplerConfig, SamplingParams

    done = read_done(out_path)
    todo = [it for it in items if it["id"] not in done]
    if not todo:
        return {"sampled": 0, "already_done": len(done)}
    stops = tuple(formatter.stop_token_ids)
    sampler = CountingSampler(await service.create_sampling_client(
        SamplerConfig(checkpoint_name=sampler_name, max_seq_len=cfg.max_seq_len, max_concurrent_sequences=cfg.sampler_concurrency), timeout_s=cfg.start_timeout_s))
    sampled = 0
    try:
        for start in range(0, len(todo), cfg.chunk):
            chunk = todo[start : start + cfg.chunk]
            prompts = [list(formatter.build_generation_prompt(messages_for(it, variant))) for it in chunk]
            too_long = [it["id"] for it, p in zip(chunk, prompts) if len(p) + cfg.new_tokens() > cfg.max_seq_len]
            if too_long:
                raise ValueError(f"{len(too_long)} prompt(s) leave no room to answer in {cfg.max_seq_len} tokens (first: {too_long[0]})")
            upper = Tokens(prompt_tokens=sum(len(p) for p in prompts), generated_tokens=len(chunk) * cfg.new_tokens())
            rid = budget.reserve(ledger, label, upper, f"sampling {len(chunk)} calls on {sampler_name}", cap_usd)
            before = sampler.calls
            try:
                ops = [await sampler.sample(p, params=SamplingParams(max_tokens=cfg.new_tokens(), temperature=0.0, top_p=1.0, stop_token_ids=stops)) for p in prompts]
                results = [await op.result(timeout_s=cfg.sample_timeout_s) for op in ops]
            except BaseException:
                if sampler.calls == before:  # no request left this machine: close the reservation at zero
                    ledger.settle(rid, Tokens())
                raise
            used = Tokens()
            rows = []
            for it, p, res in zip(chunk, prompts, results):
                seq = res.sequences[0]
                toks = [int(t) for t in seq.token_ids]
                used.add(Tokens(prompt_tokens=len(p), cached_tokens=int(getattr(seq, "cached_tokens", 0) or 0), generated_tokens=len(toks)))
                msg, _ended = formatter.parse_response(toks, None)
                raw = msg.get("content") or ""
                reading = parse_reading(raw)
                rows.append({"id": it["id"], "raw": raw, "reading": reading.asdict() if reading else None})
            ledger.settle(rid, used)
            for row in rows:
                _append(out_path, row)
            sampled += len(rows)
            log(f"[reader] {label}: {sampled}/{len(todo)} sampled")
    finally:
        try:
            await sampler.stop()
        except Exception:  # noqa: BLE001
            pass
    return {"sampled": sampled, "already_done": len(done)}


# ------------------------------------------------------------------------------------------------ SFT


def sft_datums(formatter: Any, rows: list[dict], max_seq_len: int) -> list:
    """One datum per chat: the prompt masked, the assistant's reading as the only target. The cookbook's formatter builds the tokens
    exactly as the sampler will see the prompt."""
    out = []
    for r in rows:
        out.extend(formatter.build_supervised_examples(r["messages"], None, max_seq_len=max_seq_len))
    return out


def batches(datums: list, cfg: ReaderConfig, seed: int) -> list[list]:
    """The whole run as batches: `epochs` passes, each shuffled with the seed, a final short batch kept."""
    out = []
    for epoch in range(cfg.epochs):
        order = list(range(len(datums)))
        random.Random(f"{seed}-{epoch}").shuffle(order)
        for s in range(0, len(order), cfg.batch_size):
            out.append([datums[i] for i in order[s : s + cfg.batch_size]])
    return out


def lr_at(cfg: ReaderConfig, step: int) -> float:
    return cfg.learning_rate * (step + 1) / cfg.warmup_steps if cfg.warmup_steps and step < cfg.warmup_steps else cfg.learning_rate


def weights_name(arm: str, seed: int) -> str:
    return f"overhear-reader-{arm}-s{seed}"


def read_status(run_dir: Path) -> dict:
    p = run_dir / "status.json"
    return json.loads(p.read_text()) if p.exists() else {"done": False, "step": 0, "attempts": 0}


def write_status(run_dir: Path, **upd) -> dict:
    run_dir.mkdir(parents=True, exist_ok=True)
    st = read_status(run_dir)
    st.update(upd)
    tmp = run_dir / "status.json.tmp"
    tmp.write_text(json.dumps(st, indent=2, sort_keys=True))
    tmp.replace(run_dir / "status.json")
    return st


@contextmanager
def run_lock(run_dir: Path):
    """One trainer per arm and seed at a time: both job slots could otherwise train the same run and write the same status files."""
    run_dir.mkdir(parents=True, exist_ok=True)
    with open(run_dir / ".lock", "w") as fh:
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise budget.BudgetStop(f"STOPPED: {run_dir.name} is already being trained by another job. Nothing was started.") from None
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


async def train_sft(cfg: ReaderConfig, service: Any, formatter: Any, ledger: Ledger, *, arm: str, seed: int, rows: list[dict], root: Path,
                    cap_usd: float = budget.LOOPER_CAP_USD, max_steps: int = 0, log: Callable[[str], None] = print) -> dict:
    """Train one reader by SFT (CrossEntropy on the reading, LoRA). Resumable from a state checkpoint saved every `save_every` steps.
    `max_steps` (smoke only) stops early without saving final weights. Holds the run's lock from the first status read to the last write."""
    with run_lock(root / "runs" / f"{arm}-s{seed}"):
        return await _train_sft(cfg, service, formatter, ledger, arm=arm, seed=seed, rows=rows, root=root, cap_usd=cap_usd, max_steps=max_steps, log=log)


async def _train_sft(cfg: ReaderConfig, service: Any, formatter: Any, ledger: Ledger, *, arm: str, seed: int, rows: list[dict], root: Path,
                     cap_usd: float, max_steps: int, log: Callable[[str], None]) -> dict:
    from looper_sdk import AdamW, CrossEntropy, Lora, TrainingConfig

    if cfg.model_slug in budget.MAX_LORA_RANK and cfg.lora_rank > budget.MAX_LORA_RANK[cfg.model_slug]:
        raise ValueError(f"{cfg.model_slug} takes a LoRA rank up to {budget.MAX_LORA_RANK[cfg.model_slug]}")
    run_dir = root / "runs" / f"{arm}-s{seed}"
    st = read_status(run_dir)
    if st.get("done"):
        log(f"[reader] {arm}-s{seed} is already finished; nothing to do")
        return st
    datums = sft_datums(formatter, rows, cfg.max_seq_len)
    plan = batches(datums, cfg, seed)
    if not datums or not plan:  # e.g. every teacher reading disagreed: no arm may be marked trained with zero optimizer steps
        raise ValueError(f"STOPPED: the {arm} arm has no training examples, so there is nothing to train. Nothing was started.")
    saved = st.get("state_checkpoint")
    first = int(saved["step"]) if saved else 0
    write_status(run_dir, attempts=int(st.get("attempts", 0)) + 1, n_examples=len(datums), steps=len(plan), arm=arm, seed=seed, model=cfg.model_id)
    label = f"train/{cfg.model_slug}/{arm}-s{seed}"
    training = await service.create_training_client(
        TrainingConfig(model=None if saved else cfg.model_id, init_checkpoint_id=saved["id"] if saved else None, kind=Lora(rank=cfg.lora_rank),
                       tokens_per_step=cfg.max_tokens_per_step, max_seq_len=cfg.max_seq_len,
                       optimizer=AdamW(learning_rate=cfg.learning_rate, betas=(0.9, 0.95), max_grad_norm=1.0)), timeout_s=cfg.start_timeout_s)
    loss = CrossEntropy()
    t0 = time.time()
    last_step = first
    for step in range(first, len(plan)):
        if max_steps and step >= max_steps:
            break
        batch = plan[step]
        tokens = Tokens(train_tokens=sum(len(d.tokens) for d in batch))
        rid = budget.reserve(ledger, label, tokens, f"{arm}-s{seed} step {step + 1}", cap_usd)
        op = await training.forward_backward(batch, loss)
        applied = await training.optim_step(learning_rate=lr_at(cfg, step))
        await op.result(timeout_s=cfg.step_timeout_s)
        result = await applied.result(timeout_s=cfg.step_timeout_s)
        ledger.settle(rid, tokens)
        last_step = step + 1
        _append(run_dir / "train_log.jsonl", {"step": step + 1, "of": len(plan), "loss": float(result.loss_sum), "grad_norm": float(result.grad_norm), "lr": float(result.lr),
                                              "train_tokens": tokens.train_tokens, "elapsed_s": time.time() - t0})
        log(f"[reader] {arm}-s{seed} step {step + 1}/{len(plan)} loss {float(result.loss_sum):.4g}")
        if (step + 1) % cfg.save_every == 0 and step + 1 < len(plan):
            state = await (await training.save_state(f"{weights_name(arm, seed)}-state-{step + 1}")).result(timeout_s=cfg.checkpoint_timeout_s)
            await service.wait_checkpoint(state.id, timeout_s=cfg.checkpoint_timeout_s)
            prev = (read_status(run_dir).get("state_checkpoint") or {}).get("id")
            write_status(run_dir, step=step + 1, state_checkpoint={"id": state.id, "step": step + 1})
            if prev and prev != state.id:
                try:
                    await service.delete_checkpoint(prev)
                except Exception:  # noqa: BLE001
                    pass
    if max_steps and last_step < len(plan):
        return write_status(run_dir, step=last_step, smoke=True)
    saved_w = await (await training.save_weights(weights_name(arm, seed))).result(timeout_s=cfg.checkpoint_timeout_s)
    await service.wait_checkpoint(saved_w.id, timeout_s=cfg.checkpoint_timeout_s)
    state_id = (read_status(run_dir).get("state_checkpoint") or {}).get("id")
    out = write_status(run_dir, done=True, step=len(plan), weights_checkpoint={"name": weights_name(arm, seed), "id": saved_w.id}, state_checkpoint=None)
    if state_id:
        try:
            await service.delete_checkpoint(state_id)
        except Exception:  # noqa: BLE001
            pass
    log(f"[reader] FINISHED {arm}-s{seed}: adapter saved on Looper as {weights_name(arm, seed)!r}")
    return out
