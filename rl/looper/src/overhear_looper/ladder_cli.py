"""Command line for the size ladder.

    python -m overhear_looper ladder models                 free: check Looper's model page against the ladder
    python -m overhear_looper ladder plan                   free: the steps, prices, expected and worst-case cost
    python -m overhear_looper ladder reuse                  free: reuse the first experiment's 4B records if every check passes
    python -m overhear_looper ladder probe --model M        the price probe (prints its plan; samples only with --spend)
    python -m overhear_looper ladder set-price --model M --balance-before X --balance-after Y
    python -m overhear_looper ladder run                    the rest (prints its plan; samples only with --spend)
    python -m overhear_looper ladder report                 free: tables, the reading and the chart
    python -m overhear_looper ladder reconcile              free: settle reservations left open by a crashed run

Only `probe` and `run` can spend, and only with `--spend`. There is no other model provider or API client here: Looper models only.
"""

from __future__ import annotations

import argparse
import sys
import traceback
from pathlib import Path

from . import auth
from .spend import CAP_USD, LedgerError


def build_parser() -> argparse.ArgumentParser:
    from .ladder import DEFAULT_ROOT, FIRST_EXPERIMENT_ROOT, PROBE_CALLS, PROBE_MODELS

    ap = argparse.ArgumentParser(prog="overhear_looper ladder")
    sub = ap.add_subparsers(dest="ladder_cmd", required=True)

    def common(p, models=True, draws=True):
        p.add_argument("--root", default=DEFAULT_ROOT, help=f"where results and the ledger go (default {DEFAULT_ROOT})")
        if models:
            p.add_argument("--models", help="comma separated model names (default: every model in the ladder)")
        if draws:
            p.add_argument("--draws", type=int, default=1, choices=(1, 2), help="draws per call: 1 first, 2 as an option (default 1)")

    for name in ("models", "plan", "reuse", "report", "reconcile", "probe", "set-price", "run"):
        p = sub.add_parser(name)
        common(p, models=name in ("plan", "reuse", "run", "report"), draws=name in ("plan", "reuse", "run", "report"))
        if name in ("plan", "run", "probe"):
            p.add_argument("--cap", type=float, default=CAP_USD, help=f"dollar cap (default and maximum {CAP_USD:g})")
        if name in ("reuse", "plan", "run"):
            p.add_argument("--first-experiment-root", default=FIRST_EXPERIMENT_ROOT)
        if name in ("probe", "run"):
            p.add_argument("--spend", action="store_true", help="actually sample (spends Looper credit). Without it the command only prints its plan.")
        if name == "run":
            p.add_argument("--parallel", type=int, default=1, choices=(1, 2), help="models sampled at once (default 1; the limit is 2)")
        if name == "probe":
            p.add_argument("--model", required=True, choices=PROBE_MODELS)
            p.add_argument("--calls", type=int, default=PROBE_CALLS)
        if name == "set-price":
            p.add_argument("--model", required=True)
            p.add_argument("--balance-before", type=float)
            p.add_argument("--balance-after", type=float)
            p.add_argument("--usd-per-m", type=float, help="a price per million tokens you worked out yourself")
            p.add_argument("--all-steps", action="store_true", help="divide by every finished step of the model, not just its probe (for a model with no probe, after a run of it)")
    return ap


def _models(arg: str | None) -> list[str]:
    from .ladder import BY_ID, LADDER

    if not arg:
        return [m.model_id for m in LADDER]
    out = [x.strip() for x in arg.split(",") if x.strip()]
    unknown = [m for m in out if m not in BY_ID]
    if unknown:
        raise SystemExit(f"STOPPED: not in the ladder: {', '.join(unknown)}")
    return sorted(dict.fromkeys(out), key=lambda m: BY_ID[m].params_b)


def _open_spend(root: str, cap: float | None = None):
    from .ladder import open_spend

    return open_spend(root, min(cap if cap is not None else CAP_USD, CAP_USD))


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    key = None
    try:
        return dispatch(args)
    except (LedgerError, auth.KeyMissing) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except SystemExit:
        raise
    except Exception:  # noqa: BLE001
        try:
            key = auth.load_api_key()
        except auth.KeyMissing:
            key = None
        print(auth.redact(traceback.format_exc(), key), file=sys.stderr)
        return 1


def dispatch(args) -> int:
    from . import ladder as L

    cmd = args.ladder_cmd
    root = args.root
    if cmd == "models":
        listed = L.fetch_models()
        print("Looper's model page lists: " + ", ".join(listed))
        problems = L.models_problems(listed)
        for p in problems:
            print("  - " + p)
        print("The ladder matches the page." if not problems else "The ladder does NOT match the page: fix it before running.")
        return 1 if problems else 0
    if cmd == "reconcile":
        left = _open_spend(root).reconcile()
        print("Settled at the recorded tokens: " + (", ".join(left) if left else "nothing was open"))
        return 0
    if cmd == "set-price":
        spend = _open_spend(root)
        if args.usd_per_m is not None:
            price, source, note = args.usd_per_m, "manual", "entered by hand"
        else:
            if args.balance_before is None or args.balance_after is None:
                raise SystemExit("STOPPED: give --balance-before and --balance-after (portal balances in dollars), or --usd-per-m")
            tokens = L.probe_tokens(spend, args.model, all_steps=args.all_steps)
            cost = round(args.balance_before - args.balance_after, 2)
            price = L.price_from_reading(cost, tokens)
            source, note = ("measured" if args.all_steps else "probe"), f"balance {args.balance_before:.2f} to {args.balance_after:.2f} over {tokens} tokens, rounded up one cent"
        spend.set_price(args.model, price, source, note)
        if source in ("probe", "measured"):
            spend.mark_priced(args.model, probe_only=not args.all_steps)  # the next reading covers only what is sampled after this one
        print(f"{args.model}: ${price:.3f} per million tokens ({source}). {note}")
        print("A reading covers only the tokens sampled since the last price for this model. Readings are only clean if no other Looper job ran between "
              "them; any other job makes the price read high, which is the safe direction.")
        return 0
    if cmd == "report":
        from .ladder_report import write_report

        spend = _open_spend(root)
        reused = (Path(L.model_root(Path(root), L.SMALLEST)) / "eval" / L.SPLIT_USED / "base" / "reused_from.json").exists()
        summary = write_report(root, args.draws, spend, reused_4b=reused)
        print((Path(root).expanduser() / "report" / "ladder_report.md").read_text())
        print(f"Chart: {Path(root).expanduser() / 'report' / 'ladder_chart.svg'}")
        _ = summary
        return 0

    L.verify_primary_lock()
    models = _models(getattr(args, "models", None))
    spend = _open_spend(root, getattr(args, "cap", None))
    if cmd == "reuse":
        res = L.reuse_first_experiment(root, args.first_experiment_root, args.draws)
        return 0 if all(not v for v in res.values()) else 1
    if cmd == "plan":
        if L.SMALLEST in models:
            L.reuse_first_experiment(root, args.first_experiment_root, args.draws)
        steps = L.make_plan(root, models, args.draws, spend)
        print(L.render_plan(steps, spend))
        problem = L.projection_problem(steps, spend)
        print(problem or "The expected cost fits under the cap.")
        return 0 if not problem else 1
    if cmd == "probe":
        return _probe(args, spend, L)
    if cmd == "run":
        return _run(args, spend, models, L)
    return 2


def _probe(args, spend, L) -> int:
    from .client import build_formatter, open_service
    import asyncio

    price, source = spend.price_for(args.model, smallest=L.SMALLEST)
    pending = L.probe_calls_pending(args.root, args.model, args.calls)
    worst = pending * L.EXPECTED_TOKENS_PER_CALL * L.WORST_FACTOR
    print(f"PROBE {args.model}: {pending} calls (base arm, draw 1, a stratified part of the primary set; kept as real records)")
    print(f"  price assumed until measured: ${price:.2f} per million tokens ({source}); expected ${pending * L.EXPECTED_TOKENS_PER_CALL * price / 1e6:.2f}, "
          f"worst case reserved ${worst * price / 1e6:.2f}; cap ${spend.cap_usd:.2f}")
    print("  BEFORE you run it with --spend: note the portal balance (nothing else should be running on Looper). After it finishes, note it again, then run:")
    print(f"    python -m overhear_looper ladder set-price --model {args.model} --balance-before <before> --balance-after <after>")
    if not args.spend:
        print("Nothing was sampled (add --spend to run it).")
        return 0
    asyncio.run(L.run_probe(args.root, spend, args.model, calls=args.calls, open_service=open_service, build_formatter=build_formatter))
    return 0


def _run(args, spend, models, L) -> int:
    from .client import build_formatter, open_service
    import asyncio

    # Both probe prices are needed for any spending run, whichever models it names: an unprobed model is priced from them.
    missing = [m for m in L.PROBE_MODELS if spend.price_for(m, smallest=L.SMALLEST)[1] not in ("probe", "measured", "manual")]
    if missing:
        raise SystemExit("STOPPED: no measured price yet for " + ", ".join(missing) + ". Run `ladder probe --model M --spend`, read the portal, then `ladder set-price`.")
    if L.SMALLEST in models:
        L.reuse_first_experiment(args.root, args.first_experiment_root, args.draws)
    steps = L.make_plan(args.root, models, args.draws, spend)
    print(L.render_plan(steps, spend))
    problem = L.projection_problem(steps, spend)
    if problem:
        raise SystemExit(problem)
    if not args.spend:
        print("Nothing was sampled (add --spend to run it).")
        return 0
    asyncio.run(L.run_ladder(args.root, spend, models, args.draws, args.parallel, open_service=open_service, build_formatter=build_formatter))
    print("Done. Run `ladder report` next, then compare the portal balance with the report's spend table.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
