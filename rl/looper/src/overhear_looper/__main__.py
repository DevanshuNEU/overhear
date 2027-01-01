"""Command line.

    python -m overhear_looper run STAGE [options]     STAGE is check, smoke, base_rate, pilot, train or eval
    python -m overhear_looper analyze [--root DIR] [--split primary]   the pre-registered analysis of stored eval records (free)
    python -m overhear_looper demo-test check|plan|report|run    the demo-prompt test (rl/followup/DEMO_PROMPT_TEST.md); only `run` spends
    python -m overhear_looper reconcile --portal-usd N   after reading the Looper portal: close open reservations, raise the ledger to the portal (free)
    python -m overhear_looper <job> --config FILE     what the stage runner starts itself: check, train, eval, smoke-generate
    python -m overhear_looper ladder CMD              the size ladder (Move 3): models, plan, reuse, probe, set-price, run, report, reconcile
"""

from __future__ import annotations

import argparse
import math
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
    run.add_argument("--budget-usd", type=float, help="stop before the ledger would pass this many dollars (the follow-up sets 57; it can only be lowered, never raised or turned off)")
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
    an.add_argument("--root", default=None, help="default ~/overhear-rl-looper, or ~/overhear-rl-followup with --followup")
    an.add_argument("--split", default="primary")
    an.add_argument("--resamples", type=int, default=4000)
    an.add_argument("--followup", action="store_true", help="the follow-up's analysis of the confirmation set (reads --root, default ~/overhear-rl-followup)")
    rec = sub.add_parser("reconcile", help="after reading the portal balance: bring the follow-up ledger up to the portal and close its open reservations (free)")
    rec.add_argument("--portal-usd", type=float, required=True, help="the CUMULATIVE dollars the portal shows as spent on the follow-up's credit so far (not the remaining balance)")
    rec.add_argument("--root", help="default: the follow-up root")
    rec.add_argument("--create", action="store_true", help="make a new ledger when the file is missing (only after reading the portal)")
    rec.add_argument("--recover", action="store_true", help="the ledger file is damaged: keep a copy of it and start a new ledger at the portal's figure")
    rec.add_argument("--note", default="")
    dt = sub.add_parser("demo-test", help="the demo-prompt test: pilot 4's adapter and the base model on dev with the demonstrations prompt (rl/followup/DEMO_PROMPT_TEST.md)")
    dt.add_argument("action", choices=("check", "plan", "report", "run"), help="check, plan and report are free; run spends and needs --prereg-sha")
    dt.add_argument("--prereg-sha", help="run only: the sha256 prefix of the committed rl/followup/DEMO_PROMPT_TEST.md (printed by `plan`)")
    dt.add_argument("--max-usd", type=float, default=5.0, help="this test's own stop above the ledger's spend at its start (default and maximum 5)")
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
    if stage == "pilot" and "decision" in result and result["decision"].get("learning_rate") is None:
        return 1  # an unstable pilot is a STOP: a shell chain must not go on to the training stage
    if stage == "pilot" and "complete" in result and not result["complete"]:
        return 1
    if stage == "train" and (result.get("diverged") or any(r.get("diverged") for r in result.get("runs", {}).values())):
        return 1
    return 0


def followup_args_problem(args) -> str | None:
    """What is wrong with a `run --followup` command line, or None. The follow-up's plan is fixed before any run: the flags that could
    change it, or open the locked set early, are refused rather than ignored."""
    from .config import FOLLOWUP_BUDGET_USD, FOLLOWUP_SEEDS, FOLLOWUP_STAGES

    if args.stage not in FOLLOWUP_STAGES:
        return f"the follow-up runs {', '.join(FOLLOWUP_STAGES)} only, not {args.stage}"
    for flag, value in (("--root", args.root), ("--steps", args.steps), ("--lr", args.lr), ("--eval-samples", args.eval_samples), ("--arm", args.arm)):
        if value is not None:
            return f"{flag} is fixed by the follow-up plan and cannot be set on the command line"
    if args.budget_usd is not None and not (math.isfinite(args.budget_usd) and 0 < args.budget_usd <= FOLLOWUP_BUDGET_USD):
        return f"--budget-usd can only lower the follow-up's stop: above 0 and at most {FOLLOWUP_BUDGET_USD:g}"
    if args.stage == "train" and args.seed not in FOLLOWUP_SEEDS:
        return f"--seed {'/'.join(map(str, FOLLOWUP_SEEDS))} is required: it trains rl_v3-s<N>, and without it the run is one the decision never reads"
    if args.stage != "train" and args.seed:
        return "--seed belongs to the train stage"
    if args.eval_limit and (args.stage == "eval" and (args.eval_split or "confirm") == "confirm"):
        return "--eval-limit is refused on the confirmation set: it is sampled whole or not at all"
    if args.eval_split not in (None, "confirm", "dev"):
        return "the follow-up samples the confirmation set (or dev for the pilot), not the first experiment's sets"
    if args.stage == "eval" and args.eval_arms:
        from .gates import CONTEXT_ARMS, required_arms

        bad = [a for a in args.eval_arms.split(",") if a not in required_arms() and a not in CONTEXT_ARMS]
        if bad:
            return f"not a registered arm: {', '.join(bad)}"
    return None


def reconcile(args) -> int:
    """The owner read the Looper portal's CUMULATIVE spend on this experiment's credit. Closes every open reservation and raises the
    ledger to that figure (never lowers it). Refuses while a billed job is running, a damaged ledger (without --recover), a figure that is
    not a number, and a figure below the previous reading."""
    import math
    from pathlib import Path

    from .config import FOLLOWUP_ROOT, LooperConfig
    from .usage import Ledger, LedgerError

    if not isinstance(args.portal_usd, float) or not math.isfinite(args.portal_usd) or args.portal_usd < 0:
        print(f"STOPPED: --portal-usd must be a finite number of dollars, zero or more (got {args.portal_usd!r}). Nothing was changed.", file=sys.stderr)
        return 2
    root = Path(args.root or FOLLOWUP_ROOT).expanduser()
    path = root / "usage.json"
    cfg = LooperConfig()
    try:
        if not path.exists():
            if not args.create:
                print(f"STOPPED: no ledger at {path}. Pass --create to start one from the portal figure (it may not be below any spend a backup recorded).", file=sys.stderr)
                return 2
            with Ledger(path, strict=True, defer=True).worker():
                adj = Ledger.recover(path, args.portal_usd, cfg.price_per_m_tokens, args.note, damaged=False)
        elif args.create:
            print(f"STOPPED: a ledger already exists at {path}; --create is for a missing ledger. Nothing was changed.", file=sys.stderr)
            return 2
        elif args.recover:
            with Ledger(path, strict=True, defer=True).worker():
                adj = Ledger.recover(path, args.portal_usd, cfg.price_per_m_tokens, args.note, damaged=True)  # rechecks, under the lock, that it IS damaged
        else:
            ledger = Ledger(path, strict=True, progress_root=root)  # a damaged ledger raises here, naming --recover
            with ledger.worker():
                adj = ledger.reconcile(args.portal_usd, cfg.price_per_m_tokens, args.note)
    except LedgerError as exc:
        print(exc, file=sys.stderr)
        return 2
    print(f"reconciled {path}: the ledger counted ${adj['ledger_usd_before']:.2f}, the portal shows ${adj['portal_spent_usd']:.2f}; "
          f"{adj['closed_reservations']} open reservation(s) closed, ${adj['added_usd']:.2f} added. "
          "The ledger keeps the larger of the two, so it can stay above the portal.")
    return 0


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] == "ladder":  # Move 3, the size ladder: its own commands, its own ledger (see ladder_cli.py)
        from .ladder_cli import main as ladder_main

        return ladder_main(argv[1:])
    args = build_parser().parse_args(argv)
    if args.cmd == "analyze":  # offline: no key, no Looper SDK
        if args.followup:
            from .config import FOLLOWUP_ROOT
            from .followup_analysis import run_followup_analysis

            root = args.root if args.root is not None else FOLLOWUP_ROOT
            return 0 if run_followup_analysis(root, resamples=args.resamples) else 1
        from .analysis import run_analysis

        return 0 if run_analysis(args.root or "~/overhear-rl-looper", args.split, resamples=args.resamples) else 1
    if args.cmd == "reconcile":  # offline too: it reads a number you typed from the portal
        return reconcile(args)
    if args.cmd == "demo-test" and args.action in ("plan", "report"):  # free, and no key: the tokenizer and the stored records only
        from . import demo_test

        cfg = demo_test.make_config()
        return demo_test.report(cfg) if args.action == "report" else demo_test.plan(cfg)
    from . import auth
    from .config import SEED_BASE, LooperConfig, code_digest, git_commit

    key = None
    try:
        key = auth.load_api_key()
    except auth.KeyMissing as exc:
        if args.cmd == "run":  # say it once, up front, before any work
            print(f"STOPPED: {exc}", file=sys.stderr)
            return 2
    try:
        if args.cmd == "demo-test":
            import asyncio

            from . import demo_test

            cfg = demo_test.make_config(code_commit=git_commit(), code_digest=code_digest(), project=auth.project_name())
            if args.action == "check":
                return asyncio.run(demo_test.check(cfg))
            problems = demo_test.refuse_problems(cfg, args.prereg_sha)
            if problems:
                print("STOPPED: " + "; ".join(problems) + ". Nothing was spent.", file=sys.stderr)
                return 2
            asyncio.run(demo_test.run(cfg, max_usd=args.max_usd))
            return 0
        if args.cmd == "run":
            if args.followup:
                problem = followup_args_problem(args)
                if problem:
                    print(f"STOPPED: {problem}.", file=sys.stderr)
                    return 2
            elif args.arm == "rl_v3":
                print("STOPPED: rl_v3 is the follow-up's arm. It trains only with --followup (budget guard, pilot gate, registered settings).", file=sys.stderr)
                return 2
            elif args.eval_split == "confirm":
                print("STOPPED: the confirmation set is sampled only by the follow-up (--followup).", file=sys.stderr)
                return 2
            make = LooperConfig.followup if args.followup else LooperConfig
            cfg = make(stage=args.stage, project=auth.project_name(), code_commit=git_commit(), code_digest=code_digest())
            if args.followup and args.stage in ("pilot", "train", "eval") and (not cfg.code_digest or cfg.code_digest.endswith("+dirty")):
                print("STOPPED: the follow-up runs only on committed code (rl/src and rl/looper have uncommitted changes, or git cannot say). Commit first.", file=sys.stderr)
                return 2
            overrides = {
                "budget_usd": args.budget_usd, "train_arm": args.arm, "steps": args.steps, "learning_rate": args.lr, "eval_samples": args.eval_samples,
                "eval_limit": args.eval_limit, "root": args.root, "project": args.project,
                "eval_arms": args.eval_arms.split(",") if args.eval_arms else None, "eval_split": args.eval_split,
            }
            if args.seed:
                overrides.update(seed_index=args.seed, seed=SEED_BASE + args.seed)
            if args.followup and args.stage == "train":
                overrides["run_name"] = f"rl_v3-s{args.seed}"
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
