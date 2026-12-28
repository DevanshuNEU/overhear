"""Command line.

    python -m overhear_looper run STAGE [options]     STAGE is check, smoke, base_rate, pilot, train or eval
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
    run.add_argument("--arm", choices=("rl_v2", "rl_outcome"), help="which arm the train stage trains (default rl_v2)")
    run.add_argument("--steps", type=int)
    run.add_argument("--lr", type=float)
    run.add_argument("--eval-samples", type=int)
    run.add_argument("--eval-limit", type=int, help="run only this many scenarios (a spread across outcomes), for a cheap trial")
    run.add_argument("--eval-arms", help="comma separated: base,honesty,rl_outcome,rl_v2")
    run.add_argument("--root", help="where results go (default ~/overhear-rl-looper)")
    run.add_argument("--project", help="the Looper project (default: $LOOPER_PROJECT, else overhear-rl)")
    for name in ("check", "train", "smoke-generate", "eval"):
        p = sub.add_parser(name)
        p.add_argument("--config", required=True)
        if name == "eval":
            p.add_argument("--split", default="eval")
            p.add_argument("--arms", default="base,honesty,rl_outcome,rl_v2")
        if name == "smoke-generate":
            p.add_argument("--arm", default="base")
            p.add_argument("--tag", default="base")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    from . import auth
    from .config import LooperConfig, git_commit

    key = None
    try:
        key = auth.load_api_key()
    except auth.KeyMissing as exc:
        if args.cmd == "run":  # say it once, up front, before any work
            print(f"STOPPED: {exc}", file=sys.stderr)
            return 2
    try:
        if args.cmd == "run":
            cfg = LooperConfig(stage=args.stage, project=auth.project_name(), code_commit=git_commit())
            overrides = {
                "train_arm": args.arm, "steps": args.steps, "learning_rate": args.lr, "eval_samples": args.eval_samples,
                "eval_limit": args.eval_limit, "root": args.root, "project": args.project,
                "eval_arms": args.eval_arms.split(",") if args.eval_arms else None,
            }
            cfg = cfg.replace(**{k: v for k, v in overrides.items() if v is not None})
            from .stages import run_stage, start_log

            tee = start_log(cfg)
            try:
                run_stage(cfg)
            finally:
                tee.close()
            return 0
        from . import jobs

        cfg = LooperConfig.from_json(args.config)
        if args.cmd == "check":
            return jobs.run(jobs.check(cfg))
        if args.cmd == "train":
            return jobs.run(jobs.train(cfg))
        if args.cmd == "eval":
            return jobs.run(jobs.evaluate(cfg, args.split, [a for a in args.arms.split(",") if a]))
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
