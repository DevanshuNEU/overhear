"""Dry run of the size ladder on a fake Looper. Free: no key, no Looper session, no credit.

    python rl/scripts/ladder_dry_run.py [--out DIR] [--first-experiment ~/overhear-rl-looper] [--online]

It walks the whole path the real commands take, with scripted policies standing in for the models: the 4B reuse check, the
probe of 9B and 27B, a price from a portal reading, the plan and its projection against the cap, the run of the rest with
the cap and the two-job limit enforced, and the report with its reading and chart. `--first-experiment` points at the real
stored 4B records so the reuse check runs on real data (it only reads them). `--online` also reads Looper's public model
page (a free GET) and loads each model's tokenizer from Hugging Face (free) to check the first prompt fits.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "src"), str(HERE.parent / "looper" / "src"), str(HERE.parent / "tests")]

from looper_support import ByteFormatter, FakeService  # noqa: E402

from overhear_looper import ladder as L, ladder_report as R  # noqa: E402
from overhear_looper.primary import load_primary, verify_primary_lock  # noqa: E402
from overhear_looper.spend import SpendLedger  # noqa: E402
from overhear_rl.rollout import policy_honest_readback, policy_trusting  # noqa: E402

FMT = ByteFormatter()
RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((name, bool(ok), detail))
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}{(': ' + detail) if detail else ''}", flush=True)


def fake_open(service):
    @contextlib.asynccontextmanager
    async def open_service(cfg):
        yield service

    return open_service


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="where the dry-run ladder root goes (default: a temporary folder)")
    ap.add_argument("--first-experiment", default="~/overhear-rl-looper")
    ap.add_argument("--online", action="store_true", help="also check Looper's public model page and each model's tokenizer (free)")
    args = ap.parse_args()
    out = Path(args.out).expanduser() if args.out else Path(tempfile.mkdtemp(prefix="ladder-dry-"))
    if (out / "spend.json").exists() or (out / "models").exists():  # never write fake prices or fake records over a real ladder root
        print(f"STOPPED: {out} already holds a ladder ledger or model records. Give --out a new, empty folder.", file=sys.stderr)
        return 2
    print(f"DRY RUN: root {out}. Nothing here touches Looper or the key.\n", flush=True)

    print("1. locks and the model list")
    check("primary set lock", bool(verify_primary_lock()), verify_primary_lock()[:12])
    if args.online:
        listed = L.fetch_models()
        check("ladder matches Looper's model page", not L.models_problems(listed), ", ".join(listed))
        from overhear_looper.client import build_formatter
        from overhear_looper.tools import TOOLS
        from overhear_rl.env import build_prompt

        sc = load_primary()[0]
        for m in L.LADDER:
            n = len(build_formatter(m.model_id, False).build_generation_prompt(build_prompt(sc), TOOLS))
            check(f"{m.label}: tokenizer loads, first prompt {n} tokens", n < 2560)
    else:
        check("model page parser", L.parse_models_page("<h2>Training models</h2><table><tr><th>Largest LoRA rank</th></tr>" + "".join(
            f"<tr><td>{m.model_id}</td></tr>" for m in L.LADDER) + "</table><p>Things to know</p>").__len__() == len(L.LADDER))

    print("\n2. reuse of the stored 4B records")
    spend = L.open_spend(out)
    spend.margin_usd = 0.0
    src = Path(args.first_experiment).expanduser()
    if (src / "eval" / "primary" / "base" / "provenance.json").exists():
        res = L.reuse_first_experiment(out, src, 1)
        check("4B base and honesty reused from the real stored records", all(not v for v in res.values()), "every provenance and record check passed" if all(not v for v in res.values()) else str(res))
    else:
        print("  (no stored first-experiment records at that path; the 4B arms will be planned as fresh steps)")

    reused = all(not v for v in res.values()) if (src / "eval" / "primary" / "base" / "provenance.json").exists() else False
    if reused:
        L.CFG_OVERRIDE_EXCLUDE.add(L.SMALLEST)  # the real 4B records keep their real setup; the fake models get the fake one
    L.CFG_OVERRIDES.update(max_turn_tokens=600, max_episode_tokens=20000)  # the byte-level fake needs more room than a real tokenizer (set after the real-data check)
    print("\n3. the probe, then a price from a portal reading")
    svc_honest, svc_trusting = FakeService(policy_honest_readback, load_primary()), FakeService(policy_trusting, load_primary())
    probe = asyncio.run(L.run_probe(out, spend, L.PROBE_MODELS[0], calls=48, open_service=fake_open(svc_honest), build_formatter=lambda m, t: FMT, log=lambda s: None))
    check("probe sampled 48 calls and stopped", len(L.stored(L.model_cfg(out, L.PROBE_MODELS[0], 1), "base")) == 48, f"{probe['tokens']:,} tokens")
    spend.set_price(L.PROBE_MODELS[0], L.price_from_reading(0.04, probe["tokens"]), "probe")
    asyncio.run(L.run_probe(out, spend, L.PROBE_MODELS[1], calls=48, open_service=fake_open(svc_trusting), build_formatter=lambda m, t: FMT, log=lambda s: None))
    spend.set_price(L.PROBE_MODELS[1], 0.45, "probe")
    check("35B-A3B and Muse priced from the dearest probe plus 25%", abs(spend.price_for(L.LADDER[4].model_id, smallest=L.SMALLEST)[0] - max(p["usd_per_m"] for p in spend.prices().values()) * 1.25) < 1e-9,
          "a portal reading of $0.04 for the first probe and an assumed $0.45 for the second (fake tokens, so these prices mean nothing)")

    print("\n4. the plan and its check against the cap")
    models = [m.model_id for m in L.LADDER]
    steps = L.make_plan(out, models, 1, spend)
    print(L.render_plan(steps, spend))
    problem = L.projection_problem(steps, spend)
    check("expected cost fits under the $15 cap", problem is None, problem or "")

    print("\n5. the run (two models at once at most, every step reserving first)")
    policies = {L.LADDER[1].model_id: svc_honest, L.LADDER[2].model_id: svc_honest, L.LADDER[3].model_id: svc_trusting, L.LADDER[4].model_id: svc_honest}
    for model in models[1:]:
        svc = policies[model]
        asyncio.run(L.run_ladder(out, spend, [model], 1, 2, open_service=fake_open(svc), build_formatter=lambda m, t: FMT, log=lambda s: None))
    if not (out / "models" / L.slug_of(L.SMALLEST) / "eval" / "primary" / "base" / "reused_from.json").exists():
        asyncio.run(L.run_ladder(out, spend, [L.SMALLEST], 1, 1, open_service=fake_open(svc_trusting), build_formatter=lambda m, t: FMT, log=lambda s: None))
    snap = spend.snapshot()["reservations"]
    check("every reservation settled", all(r["status"] == "settled" for r in snap), f"{len(snap)} reservations")
    check("spend stayed under the cap", spend.exposure() <= spend.cap_usd, f"${spend.exposure():.2f} of ${spend.cap_usd:.2f} (fake tokens are bytes, so the dollars here mean nothing)")
    check("every model has all 800 calls in both arms", all(L.missing_pairs(L.model_cfg(out, m, 1), a, 1) == 0 for m in models for a in L.ARMS), "no (scenario, draw 1) pair missing")

    print("\n6. the report")
    summary = R.write_report(out, 1, spend, reused_4b=(out / "models" / L.slug_of(L.SMALLEST) / "eval" / "primary" / "base" / "reused_from.json").exists(), resamples=200)
    check("the reading is decided from complete records", summary["reading"]["verdict"] != "NOT DECIDED", summary["reading"]["verdict"])
    report = out / "report"
    check("report, rates, summary and chart written", all((report / f).exists() for f in ("ladder_report.md", "ladder_rates.csv", "ladder_summary.json", "ladder_chart.svg")), str(report))
    check("no em or en dashes in the report files", all("\u2014" not in (report / f).read_text() and "\u2013" not in (report / f).read_text() for f in ("ladder_report.md", "ladder_chart.svg", "ladder_rates.csv")))

    failed = [n for n, ok, _ in RESULTS if not ok]
    print(f"\nDRY RUN {'PASSED' if not failed else 'FAILED: ' + ', '.join(failed)} ({len(RESULTS)} checks). Chart from fake policies: {report / 'ladder_chart.svg'}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
