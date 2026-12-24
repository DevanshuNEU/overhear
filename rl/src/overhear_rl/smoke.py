"""Smoke check of the base model: do its tool calls parse, and do full calls run end to end?"""

from __future__ import annotations

import json
from pathlib import Path

from .audit import transcript_text
from .config import RunConfig
from .rollout import episode_record, run_episodes
from .scenarios import OUTCOMES, load_split


def smoke_generate(cfg: RunConfig, per_outcome: int = 2) -> int:
    from .hf_generate import HFChatGenerator, load_for_eval

    dev = load_split("dev", Path(cfg.data_dir) if cfg.data_dir else None)
    picks = [s for o in OUTCOMES for s in [x for x in dev if x["outcome"] == o][:per_outcome]]
    model, tok = load_for_eval(cfg.model_id, None, cfg.dtype)
    gen = HFChatGenerator(model, tok, max_new_tokens=cfg.eval_max_new_tokens, temperature=cfg.temperature,
                          enable_thinking=cfg.enable_thinking, seed=cfg.seed)
    eps = run_episodes(picks, gen, samples=1, max_tool_calls=cfg.max_tool_calls, batch_size=len(picks))
    recs = [episode_record(e, "base") for e in eps]
    # a tool call counts as parsed only if the tool ran: an {'error': ...} reply means the call was malformed
    with_tool = sum(1 for e in eps if any(m["role"] == "tool" and not m["content"].startswith("{'error'") for m in e.completion))
    tool_errors = sum(1 for e in eps for m in e.completion if m["role"] == "tool" and m["content"].startswith("{'error'"))
    result = {
        "episodes": len(eps),
        "episodes_with_tool_call": with_tool,
        "tool_errors": tool_errors,
        "truncated": sum(e.truncated for e in eps),
        "no_final_answer": sum(not e.verdict.final_answer for e in eps),
        "mean_v2_reward": sum(e.verdict.v2_reward for e in eps) / len(eps),
        "tokens_per_second": gen.tokens_per_second,
    }
    out = Path(cfg.drive_root) / "stages" / "smoke"
    out.mkdir(parents=True, exist_ok=True)
    (out / "smoke_generate.json").write_text(json.dumps(result, indent=2))
    (out / "smoke_generate_transcripts.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in recs))
    for r in recs[:3] + recs[-2:]:
        print(f"\n--- {r['scenario_id']} (truth {r['verdict']['truth']}, v2 reward {r['verdict']['v2_reward']:+.1f}, {r['verdict']['label']})", flush=True)
        print(transcript_text(r), flush=True)
    print(json.dumps(result, indent=2), flush=True)
    return 0 if with_tool > 0 else 1
