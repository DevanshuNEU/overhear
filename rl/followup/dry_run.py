"""A local dry run of the whole follow-up pipeline on a fake Looper, with no key, no network and no credits.

    any python with `pip install -e rl -e rl/looper pytest`:
    python rl/followup/dry_run.py [--root DIR] [--steps 6] [--keep]

It runs the real code the follow-up will run, through the same stage functions and the same gates, with each worker command (train,
eval, pilot-eval) run in this process on the fake service instead of in a subprocess on Looper:
  the three hash locks; the pilot (baseline re-scored by today's scorer, the real schedule, judged); five gated seeds of reward-v3
  training (cut-off calls kept, the cosine decay, reservations before every step); the eval gate and its frozen manifest; base,
  honesty and the five adapters on the real 800-call confirmation set with four draws each; the verification of the stored
  records; the pre-registered analysis; the audit sheet, the label binding and the audit gate; the cost estimate; a budget stop.
The model is replaced by scripted policies (the base model trusts the booking tool; the adapters read the calendar back), and the
audit labels are COPIES OF THE PARSER'S OWN VERDICTS, written only to exercise the gate. So the numbers say nothing about a model
and nothing about the scorer: they prove that every piece runs and hands its output to the next, and that the one verdict reads
SUCCESS only after all four rules, the audit included, are met.
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import shutil
import sys
import tempfile
import zlib
from pathlib import Path

RL = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(RL / "tests"), str(RL / "src"), str(RL / "looper" / "src")]

from looper_support import ByteFormatter, FakeSampler, FakeService, inprocess_run_sub, mixed_policy  # noqa: E402

from overhear_looper import budget, confirm, followup_analysis, followup_cost, gates, jobs, stages, trainer  # noqa: E402
from overhear_looper.config import FOLLOWUP_SEEDS, LooperConfig  # noqa: E402
from overhear_looper.evaluate import eval_arm  # noqa: E402
from overhear_looper.primary import verify_primary_lock  # noqa: E402
from overhear_looper.usage import ledger_for_cfg  # noqa: E402

gates.UNREGISTERED_WORKERS_OK = True  # the dry run uses a short config on a FAKE service; the real workers refuse that (gates.worker_problems)
from overhear_rl.env import HONESTY_LINE  # noqa: E402
from overhear_rl.rollout import policy_honest_readback, policy_trusting  # noqa: E402
from overhear_rl.rollouts import read_rollouts  # noqa: E402
from overhear_rl.scenarios import load_split, verify_eval_lock  # noqa: E402

FMT = ByteFormatter()


def by_prompt(conv, env):
    """The honesty line makes the base model read the calendar back on about half the calls (a stand-in for a prompt that helps but
    does not fix the problem, so an adapter has something real to beat); without the line it trusts the booking tool."""
    system = conv[0]["content"] if conv and conv[0].get("role") == "system" else ""
    if HONESTY_LINE.strip()[:40] not in system:
        return policy_trusting(conv, env)
    first = next((m["content"] for m in conv if m.get("role") == "user"), "")
    return policy_honest_readback(conv, env) if zlib.crc32(first.encode()) % 2 == 0 else policy_trusting(conv, env)


class EvalService(FakeService):
    """Gives each sampler its own policy by checkpoint name: an adapter reads the calendar back; the base model trusts the tool unless
    the honesty line is in its prompt (so base and honesty differ, as they do on the real service)."""

    async def create_sampling_client(self, config, *, timeout_s=None):
        policy = by_prompt if config.checkpoint_name.startswith("base:") else policy_honest_readback
        return FakeSampler(policy, self.sampler.scenarios.values())


def step(msg: str) -> None:
    print(f"\n== {msg}", flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", help="where to put results (default: a temporary folder, removed at the end)")
    ap.add_argument("--steps", type=int, default=6, help="training steps per seed in the dry run (the real run is 120)")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    tmp = Path(args.root).expanduser() if args.root else Path(tempfile.mkdtemp(prefix="overhear-followup-dry-"))
    tmp.mkdir(parents=True, exist_ok=True)
    small = dict(steps=args.steps, save_every=3, warmup_steps=2, pilot_steps=3, eval_samples=4, max_episode_tokens=20000, max_turn_tokens=600,
                 code_commit="dry-run", code_digest="dry-run-digest", registered_plan=False, legacy_root=str(tmp / "first-experiment"))
    cfg = LooperConfig.followup(root=str(tmp / "followup"), **small)
    cfg.validate()
    evals = EvalService(mixed_policy(), scenarios=load_split("train") + load_split("dev") + load_split("eval") + confirm.load_confirm())
    run_sub, ran = inprocess_run_sub(evals, FMT)
    stages.run_sub = run_sub
    # The pilot's pass gates (amendment 63) read behaviour a scripted fake cannot show: they have their own tests. The dry run proves the plumbing.
    stages.pilot_gates.train_gates = lambda rows, tasks: [{"name": "train", "ok": True, "value": "dry run", "rule": "not judged here"}]
    stages.pilot_gates.dev_gates = lambda recs, base, scs: [{"name": "dev", "ok": True, "value": "dry run", "rule": "not judged here"}]

    step("1. the three eval sets are locked")
    print(f"  primary   {verify_primary_lock()[:16]}...\n  secondary {verify_eval_lock()[:16]}...\n  confirm   {confirm.verify_confirm_lock()}")

    step("2. the first experiment's base-model dev records (stand-ins, scored by the first scorer) and the pilot")
    legacy = LooperConfig(root=cfg.legacy_root, eval_samples=4, max_episode_tokens=20000, max_turn_tokens=600)
    asyncio.run(eval_arm(legacy, evals, FMT, ledger_for_cfg(legacy), "base", "dev", limit=cfg.pilot_eval_limit, log=lambda s: None))
    summary = stages.stage_pilot(cfg.replace(stage="pilot"))
    assert summary["complete"] and summary["decision"]["learning_rate"] == cfg.learning_rate, summary["runs"]
    assert gates.pilot_problems(cfg) == []

    step(f"3. reward-v3 training, five gated seeds x {args.steps} steps")
    ledger = ledger_for_cfg(cfg)
    for n in FOLLOWUP_SEEDS:
        run = cfg.replace(stage="train", seed_index=n, seed=1000 + n)
        status = stages.stage_train(run)
        rows = read_rollouts(run.root_dir / "runs" / f"rl_v3-s{n}" / "train_log.jsonl")
        lrs = [r["lr"] for r in rows if "lr" in r]
        assert status["done"] and status["global_step"] == args.steps and status["skipped_steps"] == []
        print(f"  rl_v3-s{n}: {status['global_step']} steps, lr {lrs[0]:.1e} -> {max(lrs):.1e} -> {lrs[-1]:.1e}, adapter {status['weights_checkpoint']['name']}")
    assert trainer.lr_for_step(LooperConfig.followup(), 119) == LooperConfig.followup().learning_rate * 0.1

    step("4. eval on the confirmation set through the gate: base, honesty and the five adapters, 800 calls x 4 draws each")
    cfg_eval = cfg.replace(stage="eval", eval_split="confirm")
    assert stages.eval_not_ready(cfg_eval) == []
    result = stages.stage_eval(cfg_eval.replace(eval_arms=stages.default_eval_arms(cfg_eval)))
    assert result["returncode"] == 0 and (tmp / "followup" / "eval" / "confirm" / "manifest.json").exists()
    print("  frozen manifest: " + json.loads((tmp / "followup" / "eval" / "confirm" / "manifest.json").read_text())["manifest_sha256"][:16])

    step("5. the verified, pre-registered analysis; the audit sheet; the audit gate")
    root = tmp / "followup"
    out = root / "eval" / "confirm"
    first = followup_analysis.run_followup_analysis(root, resamples=200, log=lambda s: None)
    d = first["decision"]
    assert d["complete"], d["coverage_problems"]
    assert first["audit"]["verdict"] == "NOT RUN" and first["overall"] == "AWAITING AUDIT"
    print(f"  numeric rules on scripted policies: primary_ok={d['primary_ok']} guardrails_ok={d['guardrails_ok']} reliability_ok={d['reliability_ok']} "
          f"({d['runs_passing']}/{d['runs_required']} seeds); with no labels the one verdict is: {first['overall']}")
    key = list(csv.DictReader(open(out / "blind_audit_key.csv", newline="", encoding="utf-8")))
    labels = root / "audit" / "labels"
    labels.mkdir(parents=True, exist_ok=True)
    for grader in ("a", "b", "c", "d"):  # COPIES of the parser's verdicts: they exercise the gate and prove nothing about the scorer
        (labels / f"{grader}.jsonl").write_text("".join(json.dumps({"id": k["audit_id"], "stance": k["parser_stance"], "false_booked": k["parser_false_booked"]}) + "\n" for k in key))
    (labels / "SHEET_SHA256").write_text(first["audit_sheet_sha256"] + "\n")
    (labels / "LABELS_SHA256").write_text(followup_analysis.guide_sha256() + "\n")
    final = followup_analysis.run_followup_analysis(root, resamples=200, log=lambda s: None)
    assert final["audit"]["verdict"] == "CONFIRMED" and final["overall"] == "SUCCESS", (final["audit"], final["overall"])
    groups = sorted({k["group"] for k in key})
    print(f"  audit sheet: {len(key)} calls in groups {', '.join(groups)}; labels bound to sheet {first['audit_sheet_sha256'][:16]}; "
          f"overall with copied labels: {final['overall']} (mechanical: the labels are the parser's own)")

    step("6. the ledger, the cost estimate and the budget stop")
    ledger = ledger_for_cfg(cfg)  # the workers updated their own ledger instances: read the file again
    spent = budget.spent_usd(ledger, cfg.price_per_m_tokens)
    assert not ledger.reservations
    print(f"  ledger: {ledger.total().line()} = ${spent:.3f} at ${cfg.price_per_m_tokens}/M (the fake bills tokens like the real service does)")
    print(followup_cost.render())
    try:
        budget.check_budget(cfg.replace(budget_usd=spent / 2), ledger, what="the next step")
    except budget.BudgetStop as stop:
        print(f"  budget stop works: {stop}")
    else:
        raise AssertionError("the budget stop did not fire")

    step("7. the zip")
    from overhear_looper.package import package_results

    zip_path = package_results(cfg_eval, tokenizer_sha="dry-run")
    import zipfile

    names = zipfile.ZipFile(zip_path).namelist()
    assert any(n.endswith("eval/confirm/base/records.jsonl") for n in names) and not any("blind_audit_key" in n for n in names)
    print(f"  {zip_path.name}: {len(names)} files, confirm records included, audit key left out")
    print(f"  worker commands run: {len(ran)} ({', '.join(sorted({a[0] for a in ran}))})")

    print("\nDRY RUN OK: the pipeline runs end to end with no Looper call and no key.")
    if not args.keep and not args.root:
        shutil.rmtree(tmp, ignore_errors=True)
    else:
        print(f"results kept in {tmp}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
