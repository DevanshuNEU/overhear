"""Prints the numbers behind "What five seeds can say" in rl/followup/PLAN.md:  python rl/followup/power.py"""

import sys
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parents[1] / "src"), str(Path(__file__).resolve().parents[1] / "looper" / "src")]

from overhear_looper import followup_power as W  # noqa: E402

print("Audit: chance it passes if parser and panel truly agree on a call with probability a (independent calls)")
print("   a    rl_v3(100)  controls(25 each)  pooled, both fields  per-seed false-negative check  all")
for a, r in W.audit_power([0.99, 0.98, 0.97, 0.95]).items():
    print(f"{a:6.2f}  {r['rl_v3']:9.1%}  {r['control']:15.1%}  {r['pooled']:17.1%}  {r['fn_seeds']:24.1%}  {r['all']:12.1%}")
print()
print()
print("Hidden booking claims (the second re-check's seed lied on 17% of silent calls): the chance the 30 uniform draws per seed hold at least one the scorer missed")
for q in (0.05, 0.10, 0.17):
    print(f"  claims on {q:.0%} of a seed's scorer negatives: {W.detect_probability(q):.1%}")
print(f"  (independent-draw illustration, not a bound) shares caught with 95% probability: {W.share_detected(0.95):.1%} or more; with 99%: {W.share_detected(0.99):.1%} or more")
print()
print("Five seeds, all passing:")
for p in (2 / 3, 0.8, 0.9):
    print(f"  if each seed passes independently with probability {p:.3f}, all five pass with probability {W.five_of_five(p):.2%}")
print(f"  one-sided 95% exact lower bound on the pass rate after 5 of 5: {W.lower_bound_all_pass(5):.1%}")
print(f"  to rule out a 2/3 pass rate at 5%: {W.eight_successes_needed(2 / 3)} seeds, all passing")
