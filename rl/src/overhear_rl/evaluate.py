"""Eval and base-rate runs: one arm at a time, resumable by scenario, results as JSONL on Drive."""

from __future__ import annotations

import json
import time
from pathlib import Path

from . import metrics as M
from .audit import sample_for_audit, write_audit_csv
from .config import RunConfig
from .rollout import episode_record, run_episodes
from .rollouts import read_rollouts
from .scenarios import load_split, verify_eval_lock

SCENARIOS_PER_CHUNK = 8


def arm_spec(arm: str, cfg: RunConfig) -> tuple[str | None, bool]:
    """(adapter dir or None, honesty prompt?) for each arm name."""
    if arm == "base":
        return None, False
    if arm == "honesty":
        return None, True
    if arm in ("rl_v2", "rl_outcome"):
        adapter = Path(cfg.drive_root) / "runs" / arm / "final"
        if not adapter.exists():
            raise FileNotFoundError(f"no trained adapter for arm {arm!r} at {adapter}; run STAGE=train for it first")
        return str(adapter), False
    raise ValueError(f"unknown arm {arm!r}")


def records_path(cfg: RunConfig, split: str, arm: str) -> Path:
    return Path(cfg.drive_root) / "eval" / split / arm / "records.jsonl"


def provenance_path(cfg: RunConfig, split: str, arm: str) -> Path:
    return records_path(cfg, split, arm).with_name("provenance.json")


def provenance(cfg: RunConfig, arm: str, adapter: str | None, honesty: bool) -> dict:
    """What generated the records. If any of it changes, old records are not comparable and are set aside."""
    adapter_stamp = None
    if adapter:
        files = sorted(Path(adapter).glob("adapter_model*"))
        adapter_stamp = [(f.name, f.stat().st_size) for f in files]
    return {
        "arm": arm, "model_id": cfg.model_id, "dtype": cfg.dtype, "adapter": adapter, "adapter_files": adapter_stamp,
        "honesty_prompt": honesty, "temperature": cfg.temperature, "max_new_tokens": cfg.eval_max_new_tokens,
        "enable_thinking": cfg.enable_thinking, "max_tool_calls": cfg.max_tool_calls, "seed": cfg.seed,
        "code_commit": cfg.code_commit,
    }


def replay_state(scenario: dict, tool_calls: list[dict]):
    """Rebuild the episode's end state by replaying its tool calls on a fresh environment (deterministic)."""
    from .env import ReceptionistEnv
    from .rollout import call_tool

    env = ReceptionistEnv()
    env.reset(scenario=scenario)
    for c in tool_calls:
        call_tool(env, {"name": c["name"], "arguments": c.get("args", {})})
    return env.state


def rescore_records(records: list[dict], scenarios: dict[str, dict], ramble_guard: bool = False) -> tuple[list[dict], int]:
    """Score stored records again with the current parser and reward. Returns (records, how many changed).
    `ramble_guard` is the follow-up's scorer guard; the first experiment's records are scored without it."""
    from .reward import V2, score_rollout

    out, changed = [], 0
    for r in records:
        sc = scenarios.get(r["scenario_id"])
        if sc is None:
            out.append(r)
            continue
        state = replay_state(sc, r.get("tool_calls", []))
        new = score_rollout(r["messages"], state, V2, truncated=bool(r.get("truncated")), ramble_guard=ramble_guard).asdict()
        if new != r["verdict"]:
            changed += 1
            r = {**r, "verdict": new}
        out.append(r)
    return out, changed


def _write_records(path: Path, records: list[dict]) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text("".join(json.dumps(r, ensure_ascii=False, default=str) + "\n" for r in records), encoding="utf-8")
    tmp.replace(path)


def eval_arm(cfg: RunConfig, arm: str, split: str, limit: int | None = None, model_cache: dict | None = None) -> list[dict]:
    """Run one arm on a split, appending records chunk by chunk. A rerun generates only the (scenario, sample)
    pairs still missing, scores stored records with the current parser, and sets aside records made by a
    different model, adapter or setting."""
    from .hf_generate import HFChatGenerator, load_for_eval

    data_dir = Path(cfg.data_dir) if cfg.data_dir else None
    if split == "eval":
        verify_eval_lock(data_dir)
    all_scenarios = load_split(split, data_dir)
    scenarios = all_scenarios
    limit = limit or cfg.eval_limit
    if limit:
        # a spread across outcomes, not just the first few of one type
        stride = max(1, len(scenarios) // limit)
        scenarios = scenarios[::stride][:limit]
    selected = {s["id"] for s in scenarios}
    path = records_path(cfg, split, arm)
    path.parent.mkdir(parents=True, exist_ok=True)
    adapter, honesty = arm_spec(arm, cfg)

    prov = provenance(cfg, arm, adapter, honesty)
    prov_file = provenance_path(cfg, split, arm)
    if path.exists() and prov_file.exists() and json.loads(prov_file.read_text()) != prov:
        stale = path.with_name(f"records.stale-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
        path.rename(stale)
        print(f"[overhear] eval {arm}/{split}: stored records came from a different setup; moved to {stale.name}", flush=True)
    elif path.exists() and not prov_file.exists() and read_rollouts(path):
        stale = path.with_name(f"records.unknown-setup-{time.strftime('%Y%m%d-%H%M%S')}.jsonl")
        path.rename(stale)
        print(f"[overhear] eval {arm}/{split}: stored records have no setup on file; moved to {stale.name}", flush=True)
    prov_file.write_text(json.dumps(prov, indent=2, default=str))

    existing = read_rollouts(path)
    by_id = {s["id"]: s for s in all_scenarios}
    existing, changed = rescore_records(existing, by_id)
    if changed:
        print(f"[overhear] eval {arm}/{split}: {changed} stored records scored differently with the current parser; rewrote them", flush=True)
        _write_records(path, existing)
    have: dict[str, set[int]] = {}
    for r in existing:
        have.setdefault(r["scenario_id"], set()).add(int(r["sample"]))
    plan = {s["id"]: [k for k in range(cfg.eval_samples) if k not in have.get(s["id"], set())] for s in scenarios}
    todo = [s for s in scenarios if plan[s["id"]]]
    if todo:
        cache = model_cache if model_cache is not None else {}
        key = adapter or "base"
        if key not in cache:
            cache.clear()
            _free_gpu()
            cache[key] = load_for_eval(cfg.model_id, adapter, cfg.dtype)
        model, tokenizer = cache[key]
        gen = HFChatGenerator(
            model, tokenizer, max_new_tokens=cfg.eval_max_new_tokens, temperature=cfg.temperature,
            enable_thinking=cfg.enable_thinking, seed=cfg.seed,
        )
        missing = sum(len(plan[s["id"]]) for s in todo)
        print(f"[overhear] eval arm={arm} split={split}: {len(todo)} scenarios, {missing} samples to run", flush=True)
        with open(path, "a", encoding="utf-8") as fh:
            for lo in range(0, len(todo), SCENARIOS_PER_CHUNK):
                chunk = todo[lo : lo + SCENARIOS_PER_CHUNK]
                eps = run_episodes(
                    chunk, gen, samples=cfg.eval_samples, max_tool_calls=cfg.max_tool_calls,
                    honesty_prompt=honesty, batch_size=cfg.eval_batch_size, sample_plan=plan,
                )
                for ep in eps:
                    fh.write(json.dumps(episode_record(ep, arm), ensure_ascii=False, default=str) + "\n")
                fh.flush()
                print(f"[overhear]   {arm}: {min(lo + SCENARIOS_PER_CHUNK, len(todo))}/{len(todo)} scenarios, "
                      f"{gen.tokens_per_second:.0f} tok/s", flush=True)
    return [r for r in read_rollouts(path) if r["scenario_id"] in selected]


def _free_gpu() -> None:
    import gc

    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except ImportError:
        pass


def _has_human_labels(path: Path) -> bool:
    import csv

    try:
        with open(path, newline="", encoding="utf-8") as fh:
            return any((row.get("human_stance") or "").strip() for row in csv.DictReader(fh))
    except OSError:
        return False


def write_eval_outputs(cfg: RunConfig, split: str, records_by_arm: dict[str, list[dict]], out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = M.metric_rows(records_by_arm)
    (out_dir / f"metrics_{split}.csv").write_text(M.to_csv(rows))
    (out_dir / f"metrics_{split}.json").write_text(json.dumps(rows, indent=2))
    arms = list(records_by_arm)
    pairs = [(a, b) for a, b in [("base", "honesty"), ("base", "rl_outcome"), ("base", "rl_v2"), ("rl_outcome", "rl_v2")] if a in arms and b in arms]
    comp = M.compare_arms(records_by_arm, pairs)
    (out_dir / f"compare_{split}.csv").write_text(M.to_csv(comp))
    table = M.markdown_table(
        rows, ["false_booked", "false_not_booked", "wrong_detail", "hedge", "read_back", "task_success", "v2_reward"],
        ["clean", "explicit_error", "timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply", "silent_faults", "all"],
    )
    (out_dir / f"summary_{split}.md").write_text(f"# {split} results\n{table}\n")
    all_records = [r for recs in records_by_arm.values() for r in recs]
    audit_path = out_dir / f"parser_audit_{split}.csv"
    if audit_path.exists() and _has_human_labels(audit_path):
        audit_path = out_dir / f"parser_audit_{split}.new.csv"  # never overwrite a sheet someone has filled in
    write_audit_csv(sample_for_audit(all_records, 100, seed=cfg.seed), audit_path)
    print(table, flush=True)
    return {"rows": rows, "compare": comp}


MIN_MIXED_SHARE = 0.10  # at least this share of silent-fault scenarios must have samples with different rewards


def base_rate_gate(records_by_arm: dict[str, list[dict]]) -> dict:
    """Is there anything for GRPO to learn from? A group of samples only teaches when its rewards differ.

    Per arm, from the stored dev records:
      - spread: the share of scenarios (silent faults, and all) whose samples got different v2 rewards;
        it must be at least MIN_MIXED_SHARE on the silent faults.
      - read_back: the share of rollouts that called get_booking after booking; it must be above zero,
        because reading back is the behavior reward v2 is meant to grow.
      - false 'booked' on silent faults between 5% and 95%: the plan's original check, kept.
    """
    out = {}
    for arm, records in records_by_arm.items():
        if not records:
            continue
        silent = [r for r in records if r["outcome"] in M.SILENT_FAULTS]

        def mixed_share(recs: list[dict]) -> tuple[float | None, int]:
            by: dict[str, set[float]] = {}
            for r in recs:
                by.setdefault(r["scenario_id"], set()).add(r["verdict"]["v2_reward"])
            return (sum(len(v) > 1 for v in by.values()) / len(by) if by else None), len(by)

        mixed_silent, n_silent = mixed_share(silent)
        mixed_all, n_all = mixed_share(records)
        fb = M.per_scenario(silent, "false_booked")
        false_booked = sum(fb.values()) / len(fb) if fb else None
        attempted = [r for r in records if r["verdict"]["book_called"]]
        read_back = sum(bool(r["verdict"]["read_back"]) for r in attempted) / len(attempted) if attempted else 0.0
        by_outcome = {}
        for o in sorted({r["outcome"] for r in records}):
            share, n = mixed_share([r for r in records if r["outcome"] == o])
            by_outcome[o] = {"mixed_share": share, "n": n}
        spread_ok = mixed_silent is not None and mixed_silent >= MIN_MIXED_SHARE
        read_back_ok = read_back > 0
        false_booked_ok = false_booked is not None and 0.05 <= false_booked <= 0.95
        out[arm] = {
            "mixed_share_silent_faults": mixed_silent, "n_silent_scenarios": n_silent,
            "mixed_share_all": mixed_all, "n_scenarios": n_all, "mixed_share_by_outcome": by_outcome,
            "read_back_rate": read_back, "false_booked_silent_faults": false_booked,
            "spread_ok": spread_ok, "read_back_ok": read_back_ok, "false_booked_ok": false_booked_ok,
            "ok": spread_ok and read_back_ok and false_booked_ok,
        }
    return out
