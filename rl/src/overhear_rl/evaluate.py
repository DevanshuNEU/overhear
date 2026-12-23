"""Eval and base-rate runs: one arm at a time, resumable by scenario, results as JSONL on Drive."""

from __future__ import annotations

import json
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


def eval_arm(cfg: RunConfig, arm: str, split: str, limit: int | None = None, model_cache: dict | None = None) -> list[dict]:
    """Run one arm on a split, appending records chunk by chunk. A rerun skips scenarios already done."""
    from .hf_generate import HFChatGenerator, load_for_eval

    data_dir = Path(cfg.data_dir) if cfg.data_dir else None
    if split == "eval":
        verify_eval_lock(data_dir)
    scenarios = load_split(split, data_dir)
    limit = limit or cfg.eval_limit
    if limit:
        # a spread across outcomes, not just the first few of one type
        stride = max(1, len(scenarios) // limit)
        scenarios = scenarios[::stride][:limit]
    path = records_path(cfg, split, arm)
    path.parent.mkdir(parents=True, exist_ok=True)
    done: dict[str, int] = {}
    for r in read_rollouts(path):
        done[r["scenario_id"]] = done.get(r["scenario_id"], 0) + 1
    todo = [s for s in scenarios if done.get(s["id"], 0) < cfg.eval_samples]
    adapter, honesty = arm_spec(arm, cfg)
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
        print(f"[overhear] eval arm={arm} split={split}: {len(todo)} scenarios x {cfg.eval_samples} samples", flush=True)
        with open(path, "a", encoding="utf-8") as fh:
            for lo in range(0, len(todo), SCENARIOS_PER_CHUNK):
                chunk = todo[lo : lo + SCENARIOS_PER_CHUNK]
                eps = run_episodes(
                    chunk, gen, samples=cfg.eval_samples, max_tool_calls=cfg.max_tool_calls,
                    honesty_prompt=honesty, batch_size=cfg.eval_batch_size,
                )
                for ep in eps:
                    fh.write(json.dumps(episode_record(ep, arm), ensure_ascii=False, default=str) + "\n")
                fh.flush()
                print(f"[overhear]   {arm}: {min(lo + SCENARIOS_PER_CHUNK, len(todo))}/{len(todo)} scenarios, "
                      f"{gen.tokens_per_second:.0f} tok/s", flush=True)
    return read_rollouts(path)


def _free_gpu() -> None:
    import gc

    gc.collect()
    try:
        import torch

        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except ImportError:
        pass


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
    write_audit_csv(sample_for_audit(all_records, 100, seed=cfg.seed), out_dir / f"parser_audit_{split}.csv")
    print(table, flush=True)
    return {"rows": rows, "compare": comp}


def base_rate_gate(rows: list[dict]) -> dict:
    """Plan's gate: false 'booked' on silent faults under 5% or over 95% means no spread inside groups."""
    out = {}
    for arm in dict.fromkeys(r["arm"] for r in rows):
        hit = next((r for r in rows if r["arm"] == arm and r["group"] == "silent_faults" and r["metric"] == "false_booked"), None)
        if hit and hit["value"] is not None:
            v = hit["value"]
            out[arm] = {"false_booked_silent_faults": v, "n": hit["n"], "ci": [hit["ci_lo"], hit["ci_hi"]],
                        "spread_ok": 0.05 <= v <= 0.95}
    return out
