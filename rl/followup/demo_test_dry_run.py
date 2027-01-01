"""A local dry run of the demo-prompt test (rl/followup/DEMO_PROMPT_TEST.md) on a fake Looper: no key, no network, no credits.

    any python with `pip install -e rl -e rl/looper pytest`:
    python rl/followup/demo_test_dry_run.py [--keep]

It builds a temporary follow-up root that holds the two stored arms (pilot 4's adapter and the base model on the registered dev prompt), then runs the
real `demo_test.run`: the stored arms' provenance check, the cap file, the adapter check, the two new arms sampled with the demonstrations prompt through
the real reservation and budget code, the report and the outcome rule. The model is a scripted policy (the adapter reads the calendar back only when
the demonstrations are in its prompt, the base model never does), so the numbers prove the plumbing and say nothing about a model.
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

from test_demo_test import FMT, build_world  # noqa: E402

from overhear_looper import demo_test as dt  # noqa: E402
from overhear_looper.budget import spent_usd  # noqa: E402
from overhear_looper.usage import ledger_for_cfg  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    tmp = Path(tempfile.mkdtemp(prefix="overhear-demo-test-dry-"))
    cfg, svc, ledger = build_world(tmp)
    before = spent_usd(ledger, cfg.price_per_m_tokens)
    print(f"stored arms ready: {[len(r) for r in dt.gather(cfg, need_new=False)[0].values() if r]} calls; ledger ${before:.3f}")
    rep = asyncio.run(dt.run(cfg, max_usd=5.0, service=svc, formatter=FMT, log=lambda s: None))
    after = spent_usd(ledger_for_cfg(cfg), cfg.price_per_m_tokens)
    print(dt.render(rep))
    cap = dt.read_or_set_cap(cfg, ledger_for_cfg(cfg), 5.0)
    print(f"ledger ${before:.3f} -> ${after:.3f} (the fake bills tokens like the real service); cap ${cap:.3f} = start + $5")
    assert rep["verdict"]["outcome"] == "A" and after <= cap and not ledger_for_cfg(cfg).reservations
    print("\nDRY RUN OK: the test runs end to end with no Looper call and no key.")
    if args.keep:
        print(f"results kept in {tmp}")
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
