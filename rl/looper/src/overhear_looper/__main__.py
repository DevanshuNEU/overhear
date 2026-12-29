"""Command line.

    python -m overhear_looper run STAGE [options]     STAGE is check, smoke, base_rate, pilot, train or eval
    python -m overhear_looper analyze [--root DIR] [--split primary]   the pre-registered analysis of stored eval records (free)
    python -m overhear_looper <job> --config FILE     what the stage runner starts itself: check, train, eval, smoke-generate
"""

from __future__ import annotations

import argparse
import sys
import traceback


def build_parser() -> argparse.ArgumentParser:
    from .config import STAGES

    ap = argparse.ArgumentParser(prog="overhear_looper")
    sub = ap.add_subparsers(dest="cmd", required=True)
    run = sub.add_parser("run", help="run one stage")
    run.add_argument("stage", choices=STAGES)
    run.add_argument("--followup", action="store_true",
                     help="the follow-up experiment (rl/followup/PLAN.md): reward v3, 120 steps with a cosine decay, cut-off calls kept, "
                          "the confirmation set, its own results root and a hard budget. Seeds 4 to 8.")
    run.add_argument("--budget-usd", type=float, help="stop before the ledger would pass this many dollars (the follow-up sets 57)")
    run.add_argument("--arm", choices=("rl_v2", "rl_outcome", "rl_v3"), help="which arm the train stage trains (default rl_v2, or rl_v3 with --followup)")
    run.add_argument("--steps", type=int)
    run.add_argument("--lr", type=float)
    run.add_argument("--eval-samples", type=int)
    run.add_argument("--eval-limit", type=int, help="run only this many scenarios (a spread across outcomes), for a cheap trial")
    run.add_argument("--eval-arms", help="comma separated run names, e.g. base,honesty,rl_v2-s1 (default for eval: base, honesty and every finished seeded run)")
    run.add_argument("--seed", type=int, help="1, 2, 3: the data-shuffle seed index; the run is named <arm>-s<N>, and every arm of seed N sees the same data order")
    run.add_argument("--eval-split", choices=("primary", "eval", "dev", "confirm"), help="what the eval stage runs (default primary, or confirm with --followup)")
    run.add_argument("--root", help="where results go (default ~/overhear-rl-looper)")
    run.add_argument("--project", help="the Looper project (default: $LOOPER_PROJECT, else overhear-rl)")
    an = sub.add_parser("analyze", help="the pre-registered analysis of stored eval records (free: no key, no network)")
    an.add_argument("--root", default="~/overhear-rl-looper")
    an.add_argument("--split", default="primary")
    an.add_argument("--resamples", type=int, default=4000)
    an.add_argument("--followup", action="store_true", help="the follow-up's analysis of the confirmation set (reads --root, default ~/overhear-rl-followup)")
    for name in ("check", "train", "smoke-generate", "eval", "pilot-eval"):
        p = sub.add_parser(name)
        p.add_argument("--config", required=True)
        if name == "pilot-eval":
            p.add_argument("--arms", required=True)
        if name == "eval":
            p.add_argument("--split", default="primary")
            p.add_argument("--arms", default="base,honesty")
        if name == "smoke-generate":
            p.add_argument("--arm", default="base")
            p.add_argument("--tag", default="base")
    return ap


def stage_exit_code(stage: str, result) -> int:
    """0 when the stage did its job, 1 when a job inside it crashed or a training run is unfinished. A base-rate gate that says
    "nothing to learn" is a result, not a crash, so it exits 0."""
    if not isinstance(result, dict):
        return 0
    if result.get("returncode") not in (None, 0):
        return 1
    if stage == "train" and result and not result.get("done"):
        return 1
    if stage == "smoke" and any(not c["ok"] for c in result.get("checks", {}).values()):
        return 1
    if stage == "pilot" and (result.get("pilot_eval_returncode") not in (None, 0) or any(r["returncode"] != 0 for r in result.get("runs", {}).values())):
        return 1
    return 0


FOLLOWUP_PILOT_STEPS = 40  # one short run at the plan's learning rate, on dev only, to prove the new training code on the real service


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "analyze":  # offline: no key, no Looper SDK
        if args.followup:
            from .config import FOLLOWUP_ROOT
            from .followup_analysis import run_followup_analysis

            root = FOLLOWUP_ROOT if args.root == "~/overhear-rl-looper" else args.root
            return 0 if run_followup_analysis(root, resamples=args.resamples) else 1
        from .analysis import run_analysis

        return 0 if run_analysis(args.root, args.split, resamples=args.resamples) else 1
    from . import auth
    from .config import SEED_BASE, LooperConfig, git_commit

    key = None
    try:
        key = auth.load_api_key()
    except auth.KeyMissing as exc:
        if args.cmd == "run":  # say it once, up front, before any work
            print(f"STOPPED: {exc}", file=sys.stderr)
            return 2
    try:
        if args.cmd == "run":
            make = LooperConfig.followup if args.followup else LooperConfig
            cfg = make(stage=args.stage, project=auth.project_name(), code_commit=git_commit())
            if args.followup and args.stage == "pilot":
                cfg = cfg.replace(pilot_steps=FOLLOWUP_PILOT_STEPS, pilot_learning_rates=[cfg.learning_rate])
            overrides = {
                "budget_usd": args.budget_usd, "train_arm": args.arm, "steps": args.steps, "learning_rate": args.lr, "eval_samples": args.eval_samples,
                "eval_limit": args.eval_limit, "root": args.root, "project": args.project,
                "eval_arms": args.eval_arms.split(",") if args.eval_arms else None, "eval_split": args.eval_split,
            }
            if args.seed:
                overrides.update(seed_index=args.seed, seed=SEED_BASE + args.seed)
            cfg = cfg.replace(**{k: v for k, v in overrides.items() if v is not None})
            from .stages import default_eval_arms, run_stage, start_log

            if args.stage == "eval" and not args.eval_arms:
                cfg = cfg.replace(eval_arms=default_eval_arms(cfg))

            tee = start_log(cfg)
            try:
                result = run_stage(cfg)
            finally:
                tee.close()
            return stage_exit_code(args.stage, result)
        from . import jobs

        cfg = LooperConfig.from_json(args.config)
        if args.cmd == "check":
            return jobs.run(jobs.check(cfg))
        if args.cmd == "train":
            return jobs.run(jobs.train(cfg))
        if args.cmd == "eval":
            return jobs.run(jobs.evaluate(cfg, args.split, [a for a in args.arms.split(",") if a]))
        if args.cmd == "pilot-eval":
            return jobs.run(jobs.pilot_eval(cfg, [a for a in args.arms.split(",") if a]))
        if args.cmd == "smoke-generate":
            return jobs.run(jobs.smoke_generate(cfg, args.arm, args.tag))
        return 2
    except auth.KeyMissing as exc:
        print(f"STOPPED: {exc}", file=sys.stderr)
        return 2
    except SystemExit:
        raise
    except Exception:  # noqa: BLE001 - print what failed, with the key removed from every line
        print(auth.redact(traceback.format_exc(), key), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
