"""Eval and base-rate runs on Looper's samplers, producing the same records the Colab runner produces.

Arms: `base` and `honesty` sample `base:<model>` (honesty adds the one-line honesty prompt); `rl_v2` and `rl_outcome`
sample the adapter an arm saved when it finished. The records, the provenance file, the re-scoring of stored
records, the resume of only the missing (scenario, sample) pairs, the base-rate gate, the metrics and the parser audit
sheet are the Colab runner's own code (`overhear_rl.evaluate`), so the two backends are scored identically.
Looper's sampler takes no seed, so a rerun draws new samples (the Colab runner's seed makes its reruns repeat).
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Callable

from looper_sdk import SamplerConfig

from overhear_rl import checkpointing as ck
from overhear_rl.evaluate import _write_records, provenance_path, records_path, rescore_records
from overhear_rl.rollout import episode_record
from overhear_rl.rollouts import read_rollouts

from . import gates
from .budget import CountingSampler, call_upper_tokens, release_if_unsent, reserve, scenarios_that_fit, settle
from .config import LooperConfig
from .episodes import EpisodeSettings, run_many
from .primary import load_scenarios, stratified_subset, verify_split_lock
from .tools import TOOLS
from .usage import Ledger, Tokens

SCENARIOS_PER_CHUNK = 24  # x eval_samples episodes run at once; records are appended after each chunk


def sampler_name(cfg: LooperConfig, arm: str) -> tuple[str, str | None]:
    """(the sampler's checkpoint name, the checkpoint id or None) for an arm."""
    if arm in ("base", "honesty"):
        return f"base:{cfg.model_id}", None
    if arm != "":  # a trained arm (rl_v2, rl_outcome, rl_v3, or a smoke or pilot run): its adapter is named in its status file
        status = ck.read_status(cfg.root_dir / "runs" / arm)
        if not status.get("weights_checkpoint") and cfg.legacy_root_dir is not None:  # a first-experiment adapter (a context arm)
            status = ck.read_status(cfg.legacy_root_dir / "runs" / arm)
        weights = status.get("weights_checkpoint")
        if not (status.get("done") and weights):
            raise FileNotFoundError(f"no trained adapter for arm {arm!r} under {cfg.root_dir / 'runs' / arm}; run the train stage for it first")
        return weights["name"], weights.get("id")
    raise ValueError("an arm needs a name")


async def verify_checkpoint_id(service: Any, name: str, checkpoint_id: str) -> None:
    """The sampler is opened by checkpoint NAME. The follow-up's names are namespaced, but a name can still be saved over, so before
    sampling it check that the name on Looper still resolves to the id this run's status file recorded."""
    lister = getattr(service, "list_checkpoints", None)
    if lister is None:
        return
    found = [c for c in await lister(limit=1000) if getattr(c, "name", None) == name]
    ids = {getattr(c, "id", None) for c in found}
    if checkpoint_id not in ids or len(ids) != 1:
        raise SystemExit(f"STOPPED: the checkpoint name {name!r} on Looper resolves to {sorted(map(str, ids)) or 'nothing'}, not the id {checkpoint_id} "
                         "this run saved. It was saved over or deleted; nothing was sampled.")


def stored_name(arm: str, demos: bool) -> str:
    """The name records are stored under. The demonstrations prompt (the demo-prompt test) never shares a folder with a no-demos arm."""
    return f"{arm}-demos" if demos else arm


def provenance(cfg: LooperConfig, arm: str, demos: bool = False) -> dict:
    """What generated the records. If any of it changes, old records are not comparable and are set aside."""
    name, checkpoint_id = sampler_name(cfg, arm)
    out = {
        "backend": "looper", "arm": arm, "model_id": cfg.model_id, "sampler": name, "checkpoint_id": checkpoint_id,
        "honesty_prompt": arm == "honesty", "temperature": cfg.temperature, "max_new_tokens": cfg.max_turn_tokens,
        "max_episode_tokens": cfg.max_episode_tokens, "enable_thinking": cfg.enable_thinking, "max_tool_calls": cfg.max_tool_calls,
        "code_commit": cfg.code_commit,
    }
    if cfg.ramble_guard:  # only the follow-up carries these keys, so the first experiment's stored records keep matching their provenance
        out["ramble_guard"] = True
        out["code_digest"] = cfg.code_digest
    if demos:  # only the demo-prompt test carries this key, so every stored no-demos record keeps matching its provenance
        out["demos_prompt"] = True
    return out


async def eval_arm(
    cfg: LooperConfig, service: Any, formatter: Any, ledger: Ledger, arm: str, split: str, *,
    limit: int | None = None, samplers: dict | None = None, log: Callable[[str], None] = lambda s: print(s, flush=True),
    demos: bool = False,
) -> list[dict]:
    """Run one arm on a split, appending records chunk by chunk. A rerun generates only the pairs still missing.

    `demos` (the demo-prompt test, dev split only) puts the training prompt's booking rule and two demonstration calls in front of the
    real call. Records go under `<arm>-demos`, so the arm's no-demos records are never touched."""
    if demos and split != "dev":
        raise SystemExit(f"STOPPED: the demonstrations prompt is sampled on the dev set only, not {split!r}. Nothing was sampled.")
    if split == "confirm":  # the locked set: this function itself refuses unless the request is registered AND the five runs match the frozen manifest
        gates.require(gates.confirm_problems(cfg, [arm], limit=limit or 0), "the confirmation set is not opened")
    if split == "confirm" or cfg.followup_mode:
        cfg.validate()
    rcfg = cfg.to_run_config()
    verify_split_lock(split)  # eval and primary are hash-locked; others return None
    all_scenarios = load_scenarios(split)
    scenarios = all_scenarios
    limit = limit or cfg.eval_limit
    if limit:
        # Stratified by (outcome, write happened) with a fixed seed. Monitoring only: a limited eval is never used to
        # choose a checkpoint, a learning rate or an arm. (A stride over the outcome-ordered list kept only some cases.)
        scenarios = stratified_subset(scenarios, limit, seed=cfg.seed)
    selected = {s["id"] for s in scenarios}
    label = stored_name(arm, demos)
    path = records_path(rcfg, split, label)
    path.parent.mkdir(parents=True, exist_ok=True)

    prov = provenance(cfg, arm, demos)
    prov_file = provenance_path(rcfg, split, label)
    def _same(a: dict, b: dict) -> bool:  # the code DIGEST (rl/src and rl/looper) is what matters; a docs-only commit does not make records stale
        return {k: v for k, v in a.items() if k != "code_commit"} == {k: v for k, v in b.items() if k != "code_commit"}

    if split == "confirm" and path.exists() and read_rollouts(path) and (not prov_file.exists() or not _same(json.loads(prov_file.read_text()), prov)):
        # a look at the locked set is not repeated: records made by another setup are not moved aside and paid for again
        raise SystemExit(f"STOPPED: the confirmation records for {arm} on file were made by a different setup (or none is on file) than this run's. "
                         "Sampling the locked set again on other code is a second look; nothing was sampled. Restore the setup that made them, or stop and report.")
    stored = json.loads(prov_file.read_text()) if prov_file.exists() else None
    if path.exists() and stored is not None and (not _same(stored, prov) if split == "confirm" else stored != prov):
        stale = path.with_name(f"records.stale-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
        path.rename(stale)
        log(f"[overhear] eval {arm}/{split}: stored records came from a different setup; moved to {stale.name}")
    elif path.exists() and not prov_file.exists() and read_rollouts(path):
        stale = path.with_name(f"records.unknown-setup-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
        path.rename(stale)
        log(f"[overhear] eval {arm}/{split}: stored records have no setup on file; moved to {stale.name}")
    if not (split == "confirm" and stored is not None and path.exists()):  # the confirm records keep the provenance of the code that made them
        prov_file.write_text(json.dumps(prov, indent=2, default=str))

    existing = read_rollouts(path)
    by_id = {s["id"]: s for s in all_scenarios}
    existing, changed = rescore_records(existing, by_id, ramble_guard=cfg.ramble_guard)
    if changed:
        log(f"[overhear] eval {arm}/{split}: {changed} stored records scored differently with the current parser; rewrote them")
        _write_records(path, existing)
    have: dict[str, set[int]] = {}
    for r in existing:
        have.setdefault(r["scenario_id"], set()).add(int(r["sample"]))
    plan = {s["id"]: [k for k in range(cfg.eval_samples) if k not in have.get(s["id"], set())] for s in scenarios}
    todo = [s for s in scenarios if plan[s["id"]]]
    if todo:
        name, checkpoint_id = sampler_name(cfg, arm)
        if checkpoint_id and cfg.followup_mode:
            await verify_checkpoint_id(service, name, checkpoint_id)
        samplers = samplers if samplers is not None else {}
        if name not in samplers:
            samplers[name] = await service.create_sampling_client(
                SamplerConfig(checkpoint_name=name, max_seq_len=cfg.max_episode_tokens, max_concurrent_sequences=cfg.eval_sampler_concurrency),
                timeout_s=cfg.start_timeout_s)
        sampler = samplers[name]
        settings = EpisodeSettings(turn_tokens=cfg.max_turn_tokens, max_episode_tokens=cfg.max_episode_tokens, max_tool_calls=cfg.max_tool_calls,
                                   ramble_guard=cfg.ramble_guard)
        missing = sum(len(plan[s["id"]]) for s in todo)
        log(f"[overhear] eval arm={arm} split={split}: {len(todo)} scenarios, {missing} samples to run")
        with open(path, "a", encoding="utf-8") as fh:
            lo = 0
            while lo < len(todo):
                # the chunk shrinks near the cap so its worst case fits; its reservation is written before any request goes out
                draws = max(1, max(len(plan[s["id"]]) for s in todo[lo : lo + SCENARIOS_PER_CHUNK]))
                take = scenarios_that_fit(cfg, ledger, SCENARIOS_PER_CHUNK, draws, f"eval {arm} on {split}")
                t0 = time.time()
                chunk = todo[lo : lo + take]
                jobs = [(s, k) for s in chunk for k in plan[s["id"]]]
                rid = reserve(cfg, ledger, f"eval/{split}/{arm}", len(jobs) * call_upper_tokens(cfg, training=False), f"eval {arm} on {split}")
                counted = CountingSampler(sampler)
                try:
                    eps = await run_many(jobs, in_flight=cfg.episodes_in_flight, sampler=counted, formatter=formatter, tools=TOOLS,
                                         settings=settings, honesty=(arm == "honesty"), variant="v2", demos=demos)
                except BaseException:
                    release_if_unsent(ledger, rid, f"eval/{split}/{arm}", counted)
                    raise
                used = Tokens()
                for ep in eps:
                    fh.write(json.dumps(episode_record(ep, label), ensure_ascii=False, default=str) + "\n")
                    used.add(ep.usage)
                fh.flush()
                settle(ledger, rid, f"eval/{split}/{arm}", used)
                lo += len(chunk)
                generated = sum(ep.usage.generated_tokens for ep in eps)
                log(f"[overhear]   {arm}: {min(lo, len(todo))}/{len(todo)} scenarios, "
                    f"{generated / max(time.time() - t0, 1e-9):.0f} generated tok/s")
    return [r for r in read_rollouts(path) if r["scenario_id"] in selected]
