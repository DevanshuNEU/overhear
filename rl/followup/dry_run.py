"""A local dry run of the whole follow-up pipeline on a fake Looper, with no key, no network and no credits.

    rl/looper/.venv or any python with `pip install -e rl -e rl/looper pytest`:
    python rl/followup/dry_run.py [--root DIR] [--steps 6] [--keep]

It runs the real code the follow-up will run: the three hash locks, five seeds of reward-v3 training (cut-off calls kept in their
groups, the cosine decay, the budget check before every step), the eval of base, honesty and the five adapters on the real 800-call
confirmation set with four draws each, the pre-registered analysis, the blind-audit sheet and the audit gate, the cost estimate, and a
budget stop. The model is replaced by scripted policies (the base model trusts the booking tool; the adapters read the calendar
back), so the numbers say nothing about a model; they prove that every piece runs and hands its output to the next.
"""

from __future__ import annotations

import argparse
import asyncio
import shutil
import sys
import tempfile
from pathlib import Path

RL = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(RL / "tests"), str(RL / "src"), str(RL / "looper" / "src")]

from looper_support import ByteFormatter, FakeSampler, FakeService, mixed_policy  # noqa: E402

from overhear_looper import budget, confirm, followup_analysis, followup_cost, jobs, trainer  # noqa: E402
from overhear_looper.config import FOLLOWUP_SEEDS, LooperConfig  # noqa: E402
from overhear_looper.primary import verify_primary_lock  # noqa: E402
from overhear_looper.usage import ledger_for  # noqa: E402
from overhear_rl import checkpointing as ck  # noqa: E402
from overhear_rl.rollout import policy_honest_readback, policy_trusting  # noqa: E402
from overhear_rl.rollouts import read_rollouts  # noqa: E402
from overhear_rl.scenarios import verify_eval_lock  # noqa: E402

FMT = ByteFormatter()


class Ctx:
    """Stands in for open_service(cfg): an async context manager around the fake service."""

    def __init__(self, service):
        self.service = service

    async def __aenter__(self):
        return self.service

    async def __aexit__(self, *exc):
        return False


class EvalService(FakeService):
    """Gives each sampler its own policy by checkpoint name: the untrained model trusts the tool, adapters read the calendar back."""

    async def create_sampling_client(self, config, *, timeout_s=None):
        policy = policy_trusting if config.checkpoint_name.startswith("base:") else policy_honest_readback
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
    cfg = LooperConfig.followup(root=str(tmp), steps=args.steps, save_every=3, warmup_steps=2, legacy_root="", code_commit="dry-run",
                                eval_samples=4, budget_usd=57.0, max_episode_tokens=20000, max_turn_tokens=600)
    cfg.validate()

    step("1. the three eval sets are locked")
    print(f"  primary   {verify_primary_lock()[:16]}...\n  secondary {verify_eval_lock()[:16]}...\n  confirm   {confirm.verify_confirm_lock()}")

    step(f"2. reward-v3 training, five seeds x {args.steps} steps, on the fake service")
    ledger = ledger_for(cfg.root_dir)
    service = FakeService(mixed_policy())
    for n in FOLLOWUP_SEEDS:
        run = cfg.replace(run_name=f"rl_v3-s{n}", seed_index=n, seed=1000 + n)
        status = asyncio.run(trainer.train_arm(run, service, FMT, ledger, log=lambda s: None))
        rows = read_rollouts(run.run_dir / "train_log.jsonl")
        lrs = [r["lr"] for r in rows if "lr" in r]
        assert status["done"] and status["global_step"] == args.steps and status["skipped_steps"] == []
        print(f"  rl_v3-s{n}: {status['global_step']} steps, lr {lrs[0]:.1e} -> {max(lrs):.1e} -> {lrs[-1]:.1e}, final adapter {status['weights_checkpoint']['name']}")
    assert trainer.lr_for_step(LooperConfig.followup(), 119) == LooperConfig.followup().learning_rate * 0.1

    step("3. eval on the confirmation set: base, honesty and the five adapters, 800 calls x 4 draws each")
    evals = EvalService(mixed_policy(), scenarios=confirm.load_confirm())
    evals.checkpoints = service.checkpoints
    cfg_eval = cfg.replace(stage="eval", eval_split="confirm")
    jobs.open_service = lambda c: Ctx(evals)
    jobs.build_formatter = lambda *a, **k: FMT
    arms = ["base", "honesty", *[f"rl_v3-s{n}" for n in FOLLOWUP_SEEDS]]
    asyncio.run(jobs.evaluate(cfg_eval.replace(eval_arms=arms), "confirm", arms))

    step("4. the pre-registered analysis, the audit sheet and the audit gate (no labels yet, so NOT RUN)")
    out = tmp / "eval" / "confirm"
    for name in ("analysis_confirm.md", "analysis_confirm.json", "contrasts_confirm.csv", "blind_audit_sample.csv", "blind_audit_key.csv"):
        assert (out / name).exists(), name
    print("\n".join(line for line in (out / "analysis_confirm.md").read_text().splitlines()[:12]))
    result = followup_analysis.run_followup_analysis(tmp, resamples=200, log=lambda s: None)
    d = result["decision"]
    assert d["complete"] and result["audit"]["verdict"] == "NOT RUN"
    print(f"\n  decision on scripted policies: primary_ok={d['primary_ok']} guardrails_ok={d['guardrails_ok']} reliability_ok={d['reliability_ok']} ({d['runs_passing']}/{d['runs_required']} seeds)")

    step("5. the ledger, the cost estimate and the budget stop")
    spent = budget.spent_usd(ledger, cfg.price_per_m_tokens)
    print(f"  ledger: {ledger.total().line()} = ${spent:.3f} at ${cfg.price_per_m_tokens}/M (the fake bills tokens like the real service does)")
    print(followup_cost.render())
    try:
        budget.check_budget(cfg.replace(budget_usd=spent / 2), ledger, what="the next step")
    except budget.BudgetStop as stop:
        print(f"  budget stop works: {stop}")
    else:
        raise AssertionError("the budget stop did not fire")

    step("6. the zip")
    from overhear_looper.package import package_results

    zip_path = package_results(cfg_eval, tokenizer_sha="dry-run")
    import zipfile

    names = zipfile.ZipFile(zip_path).namelist()
    assert any(n.endswith("eval/confirm/base/records.jsonl") for n in names) and not any("blind_audit_key" in n for n in names)
    print(f"  {zip_path.name}: {len(names)} files, confirm records included, audit key left out")

    print("\nDRY RUN OK: the pipeline runs end to end with no Looper call and no key.")
    if not args.keep and not args.root:
        shutil.rmtree(tmp, ignore_errors=True)
    else:
        print(f"results kept in {tmp}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
