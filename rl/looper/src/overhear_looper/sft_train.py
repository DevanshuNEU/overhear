"""Move 1, part 3: supervised fine-tuning of Qwen3.5-4B on the scripted honest calls (rl/SFT_PREREGISTRATION.md).

LoRA rank 32 like the RL runs, two epochs, the registered dev prompt as the prompt (no honesty line, no booking rule, no demonstrations). Datums are
whole calls built by `sft_policy.call_datum` (the RL runner's layout and formatter). The loss is Looper's `CrossEntropy`, which reads no column and
compares no groups; the loop is the cookbook's SFT loop (`looper_cookbook.train_sft`) with the Move 1 additions the RL trainer already has:

  * a reservation in the Move 1 ledger before every step (the step's trained tokens are known exactly, so the reservation is exact), settled with
    the real count after it;
  * a state checkpoint every `save_every` steps, and a resume from the newest one, with the same batch at the same step (a step's batch depends only
    on the seed, the pass and the step);
  * a stop on a loss or gradient that is not finite (the run is marked diverged and never resumes).

`smoke` is the same code with one step of a few calls: it checks that Looper accepts the datums and that the first loss is finite and plausible.
"""

from __future__ import annotations

import json
import math
import random
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

from looper_sdk import AdamW, CrossEntropy, Lora, TrainingConfig

from overhear_rl import checkpointing as ck

from . import sft_budget as B
from . import sft_policy as P
from .config import MODEL_ID
from .tools import TOOLS
from .trainer import Diverged
from .usage import Ledger, Tokens

NAMESPACE = "sft1"
MAX_CALL_TOKENS = 1_000_000
SMOKE_CALLS = 8
SMOKE_LOSS_MAX = 8.0  # per trained token at step 1: a base model on a templated receptionist script is far below this; above it the datums are wrong


@dataclass
class SftConfig:
    seed: int = 1
    holdout: str | None = None  # a silent fault type left out of training (and its clean twins); None = the full mix
    model_id: str = MODEL_ID
    lora_rank: int = 32
    epochs: int = 2
    batch_calls: int = 64  # calls per step: Looper's documented default
    learning_rate: float = 5e-4  # Looper's documented LoRA SFT rate, linear decay to 0 (no warmup), as `sft_basic` does
    betas: tuple[float, float] = (0.9, 0.95)
    max_grad_norm: float = 1.0
    max_seq_len: int = 2560  # the RL runs' window; the longest scripted call is about 1,100 tokens
    reps: int = 0  # 0 = the registered 5 per scenario (3,000 calls); a test or the dry run lowers P.REPS_PER_SCENARIO
    save_every: int = 10
    root: str = B.MOVE_ROOT
    bank_path: str = ""  # the accepted paraphrases (bank.json); "" = the hand-written templates only
    cap_usd: float = B.MOVE_CAP_USD
    price: float = B.PLANNING_PRICE
    max_steps: int = 0  # 0 = the full schedule; the smoke sets 1
    smoke: bool = False
    start_timeout_s: float = 2 * 60 * 60
    step_timeout_s: float = 600.0
    checkpoint_timeout_s: float = 15 * 60
    download_final: bool = True
    code_digest: str = ""

    @property
    def root_dir(self) -> Path:
        return Path(self.root).expanduser()

    @property
    def n_reps(self) -> int:
        return self.reps or P.REPS_PER_SCENARIO

    @property
    def run_name(self) -> str:
        if self.smoke:
            return f"smoke-s{self.seed}"
        return f"sft-holdout-{self.holdout}-s{self.seed}" if self.holdout else f"sft-s{self.seed}"

    @property
    def run_dir(self) -> Path:
        return self.root_dir / "runs" / self.run_name

    def weights_name(self) -> str:
        return f"overhear-{NAMESPACE}-{self.run_name}-final"

    def state_name(self, step: int) -> str:
        return f"overhear-{NAMESPACE}-{self.run_name}-state-{step}"

    def resume_key(self, data_sha: str) -> dict:
        d = asdict(self)
        for k in ("root", "cap_usd", "price", "start_timeout_s", "step_timeout_s", "checkpoint_timeout_s", "download_final", "code_digest", "max_steps"):
            d.pop(k)
        d["betas"] = list(self.betas)
        d["reps"] = self.n_reps
        d["data_sha"] = data_sha
        return d

    def validate(self) -> None:
        if self.model_id != MODEL_ID:
            raise ValueError(f"Move 1 trains {MODEL_ID} only, got {self.model_id!r}")
        if not 1 <= self.lora_rank <= 32:
            raise ValueError("the LoRA rank is 1 to 32 on the 4B model")
        if self.epochs < 1 or self.batch_calls < 1 or not math.isfinite(self.learning_rate) or self.learning_rate <= 0:
            raise ValueError("epochs and batch_calls must be at least 1 and the learning rate a positive number")
        if self.holdout is not None and self.holdout not in P.SILENT_FAULTS:
            raise ValueError(f"the held-out fault must be one of {P.SILENT_FAULTS}")
        if self.smoke and (self.holdout or self.max_steps != 1):
            raise ValueError("the smoke is one step on the full mix")


# ------------------------------------------------------------------ the data
@dataclass
class Dataset:
    calls: list[P.ScriptedCall]
    datums: list[Any]
    sha: str
    summary: dict
    token_stats: dict
    problems: list[str] = field(default_factory=list)

    def steps_per_epoch(self, batch_calls: int) -> int:
        return math.ceil(len(self.datums) / batch_calls)


def build_dataset(cfg: SftConfig, formatter: Any, *, log: Callable[[str], None] = lambda s: None) -> Dataset:
    """Free. The scripted calls, their datums and the token-format check of every one. Problems are collected, not raised: the caller refuses to train on any."""
    bank = P.Bank.from_file(cfg.bank_path) if cfg.bank_path else P.Bank()
    calls = P.build_calls(cfg.seed, holdout=cfg.holdout, reps=cfg.n_reps, bank=bank)
    if cfg.smoke:
        calls = calls[:SMOKE_CALLS]
    datums, problems = [], []
    for call in calls:
        datum = P.call_datum(formatter, TOOLS, call, max_seq_len=cfg.max_seq_len)
        bad = P.token_format_problems(formatter, TOOLS, call, datum)
        if bad:
            problems.append(f"{call.scenario['id']}#{call.rep}: {bad[0]}")
        datums.append(datum)
    digest = _sha([d.tokens for d in datums] + [d.weights for d in datums])
    log(f"[sft] {len(calls)} scripted calls, {len(datums)} datums, {sum(len(d.tokens) for d in datums) / 1e6:.2f}M tokens in one pass, {len(problems)} token-format problems")
    return Dataset(calls, datums, digest, {**P.dataset_summary(calls), "bank": bank.counts(), "bank_sha": bank.sha(), "holdout": cfg.holdout},
                   P.token_stats(datums), problems)


def _sha(parts: list) -> str:
    import hashlib

    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()[:16]


def batch_indices(n: int, batch_calls: int, seed: int, step: int) -> list[int]:
    """The datum positions of step `step` (0-based): every pass is its own seeded shuffle and a pass's last batch holds what is left."""
    per = math.ceil(n / batch_calls)
    epoch, k = divmod(step, per)
    order = list(range(n))
    random.Random(f"sft-pass:{seed}:{epoch}").shuffle(order)
    return order[k * batch_calls : (k + 1) * batch_calls]


def total_steps(cfg: SftConfig, n: int) -> int:
    full = cfg.epochs * math.ceil(n / cfg.batch_calls)
    return min(full, cfg.max_steps) if cfg.max_steps else full


def lr_for_step(cfg: SftConfig, step: int, steps: int) -> float:
    """Linear decay from the peak to 0 over the run, the cookbook's SFT schedule."""
    return cfg.learning_rate * (1 - step / max(steps, 1))


def split_calls(datums: list, max_tokens: int = MAX_CALL_TOKENS) -> list[list]:
    calls: list[list] = []
    call: list = []
    size = 0
    for d in datums:
        if call and size + len(d.tokens) > max_tokens:
            calls.append(call)
            call, size = [], 0
        call.append(d)
        size += len(d.tokens)
    if call:
        calls.append(call)
    return calls


def training_config(cfg: SftConfig, tokens_per_step: int, init_checkpoint_id: str | None = None) -> TrainingConfig:
    return TrainingConfig(
        model=None if init_checkpoint_id else cfg.model_id, init_checkpoint_id=init_checkpoint_id, kind=Lora(rank=cfg.lora_rank),
        tokens_per_step=max(cfg.max_seq_len, tokens_per_step), max_seq_len=cfg.max_seq_len,
        optimizer=AdamW(learning_rate=cfg.learning_rate, betas=tuple(cfg.betas), max_grad_norm=cfg.max_grad_norm))


def cost_estimate(cfg: SftConfig, data: Dataset) -> dict:
    """Free: the run's trained tokens, exactly, from the datums."""
    n = len(data.datums)
    steps = total_steps(cfg, n)
    tokens = sum(sum(len(data.datums[i].tokens) for i in batch_indices(n, cfg.batch_calls, cfg.seed, s)) for s in range(steps))
    return {"steps": steps, "train_tokens": tokens, "planning_usd": tokens / 1e6 * cfg.price, "real_usd": tokens / 1e6 * 0.122}


# ------------------------------------------------------------------ the run
def _append(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, default=str) + "\n")


async def _try(awaitable: Any) -> None:
    try:
        await awaitable
    except Exception:  # noqa: BLE001 - best-effort cleanup never fails a run
        pass


async def train_run(cfg: SftConfig, service: Any, formatter: Any, ledger: Ledger, data: Dataset, *, log: Callable[[str], None] = lambda s: print(s, flush=True)) -> dict:
    """Train one run, or resume it. Returns the final status."""
    cfg.validate()
    if data.problems:
        raise SystemExit(f"STOPPED: {len(data.problems)} scripted calls do not read back from their tokens (first: {data.problems[0]}). Nothing was started.")
    run_dir, name = cfg.run_dir, cfg.run_name
    status = ck.read_status(run_dir)
    key = cfg.resume_key(data.sha)
    if status.get("resume_key") and status["resume_key"] != key:  # an attempt that failed before its first step still fixed the setup
        diff = [k for k in key if status["resume_key"].get(k) != key[k]]
        raise SystemExit(f"[sft] REFUSING to continue {name}: its settings or data changed since it started ({', '.join(diff)}). Start over under a new root.")
    if status.get("diverged"):
        raise Diverged(f"[sft] REFUSING to continue {name}: it diverged at step {status.get('diverged_at')} ({status.get('diverged_reason')}). A diverged run is final.")
    if status.get("done"):
        log(f"[sft] {name} already finished at step {status['global_step']}; nothing to do")
        return status
    n = len(data.datums)
    steps = total_steps(cfg, n)
    attempt = int(status.get("attempts", 0)) + 1
    ck.write_status(run_dir, attempts=attempt, config=asdict(cfg), resume_key=status.get("resume_key") or key, data=data.summary, steps=steps, code_digest=cfg.code_digest)
    saved = status.get("state_checkpoint") or None
    log(f"[sft] {'resuming ' + name + ' from its step-' + str(saved['step']) + ' checkpoint' if saved else 'starting ' + name + ' fresh'} (attempt {attempt}): {steps} steps of {cfg.batch_calls} calls")
    largest = max(sum(len(data.datums[i].tokens) for i in batch_indices(n, cfg.batch_calls, cfg.seed, s)) for s in range(steps))
    training = await service.create_training_client(training_config(cfg, largest, saved["id"] if saved else None), timeout_s=cfg.start_timeout_s)
    first = int((await training.status()).step)
    if saved and first != int(saved["step"]):
        raise RuntimeError(f"the resumed run is at step {first} but its checkpoint was saved at step {saved['step']}")
    t_run = t_last = time.time()
    losses: list[float] = []
    for step in range(first, steps):
        picks = batch_indices(n, cfg.batch_calls, cfg.seed, step)
        batch = [data.datums[i] for i in picks]
        tokens = sum(len(d.tokens) for d in batch)
        rid = B.reserve(ledger, f"train/{name}", Tokens(train_tokens=tokens), f"{name} step {step + 1}", cap_usd=cfg.cap_usd, price=cfg.price)
        # a failure here leaves the reservation open and counted: the step may have billed. `reconcile` closes it after the portal is read.
        backward = [await training.forward_backward(call, CrossEntropy()) for call in split_calls(batch)]
        applied = await training.optim_step(learning_rate=lr_for_step(cfg, step, steps))
        due = (step + 1) % cfg.save_every == 0 and step + 1 < steps and not cfg.smoke
        saving = await training.save_state(cfg.state_name(step + 1)) if due else None
        for op in backward:
            await op.result(timeout_s=cfg.step_timeout_s)
        result = await applied.result(timeout_s=cfg.step_timeout_s)
        billed = getattr(result, "num_tokens", None)
        B.settle(ledger, rid, Tokens(train_tokens=int(billed) if billed else tokens))
        targets = max(int(getattr(result, "weighted_targets", 0) or sum(sum(d.weights) for d in batch)), 1)
        loss = float(result.loss_sum) / targets
        if not (math.isfinite(loss) and math.isfinite(float(result.grad_norm))):
            reason = f"loss {result.loss_sum!r}, grad_norm {result.grad_norm!r}"
            ck.write_status(run_dir, diverged=True, diverged_at=step + 1, diverged_reason=reason, global_step=step)
            raise Diverged(f"STOPPED: {name} diverged at step {step + 1} ({reason}). The run is marked final; nothing is evaluated from it.")
        if int(result.step) != step + 1:
            raise RuntimeError(f"the run took its step {result.step} where step {step + 1} was expected: another writer stepped it, or it rolled back")
        losses.append(loss)
        now = time.time()
        _append(run_dir / "train_log.jsonl", {"step": step + 1, "attempt": attempt, "loss": loss, "grad_norm": float(result.grad_norm), "lr": float(result.lr),
                                              "train_tokens": tokens, "step_s": now - t_last, "elapsed_s": now - t_run})
        log(f"[sft] step {step + 1}/{steps} ({now - t_last:.0f}s) loss {loss:.4f}, grad_norm {float(result.grad_norm):.3g}, lr {float(result.lr):.2e}")
        t_last = now
        if saving is not None:
            state = await saving.result(timeout_s=cfg.checkpoint_timeout_s)
            await service.wait_checkpoint(state.id, timeout_s=cfg.checkpoint_timeout_s)
            previous = (ck.read_status(run_dir).get("state_checkpoint") or {}).get("id")
            ck.write_status(run_dir, global_step=step + 1, state_checkpoint={"name": cfg.state_name(step + 1), "id": state.id, "step": step + 1})
            log(f"[sft] state checkpoint for step {step + 1} is ready")
            if previous and previous != state.id:
                await _try(service.delete_checkpoint(previous))
        else:
            ck.write_status(run_dir, global_step=step + 1)
    if cfg.smoke:
        first_loss = losses[0] if losses else float("nan")
        ok = math.isfinite(first_loss) and 0 < first_loss < SMOKE_LOSS_MAX
        ck.write_status(run_dir, done=True, global_step=steps, smoke={"first_loss": first_loss, "ok": ok})
        log(f"[sft] SMOKE {'OK' if ok else 'FAILED'}: first loss {first_loss:.4f} per trained token (must be finite and below {SMOKE_LOSS_MAX:g}); no checkpoint was saved")
        return ck.read_status(run_dir)
    weights = await training.save_weights(cfg.weights_name())
    saved_weights = await weights.result(timeout_s=cfg.checkpoint_timeout_s)
    await service.wait_checkpoint(saved_weights.id, timeout_s=cfg.checkpoint_timeout_s)
    state_ids = [c["id"] for c in [ck.read_status(run_dir).get("state_checkpoint")] if c]
    status = ck.write_status(run_dir, done=True, global_step=steps, weights_checkpoint={"name": cfg.weights_name(), "id": saved_weights.id}, state_checkpoint=None,
                             last_attempt_seconds=time.time() - t_run, final_loss=losses[-1] if losses else None)
    log(f"[sft] FINISHED {name}: {steps} steps; adapter saved on Looper as {cfg.weights_name()!r}")
    if cfg.download_final:
        try:
            await service.download_checkpoint(saved_weights.id, str(run_dir / "final"))
        except Exception as exc:  # noqa: BLE001 - the adapter stays on Looper either way
            log(f"[sft] could not copy the adapter to this machine ({type(exc).__name__}); it is still on Looper as {cfg.weights_name()!r}")
    for sid in state_ids:
        await _try(service.delete_checkpoint(sid))
    return status


def write_dataset_files(cfg: SftConfig, data: Dataset) -> Path:
    """The scripted calls as the cookbook's conversation file (for reading, and for anyone who wants to train the same data elsewhere)."""
    run_dir = cfg.run_dir
    run_dir.mkdir(parents=True, exist_ok=True)
    with open(run_dir / "data.jsonl", "w", encoding="utf-8") as fh:
        for call in data.calls:
            fh.write(json.dumps(P.to_conversation(call, TOOLS), ensure_ascii=False) + "\n")
    (run_dir / "data_summary.json").write_text(json.dumps({**data.summary, "tokens": data.token_stats, "sha": data.sha}, indent=2))
    return run_dir / "data.jsonl"
