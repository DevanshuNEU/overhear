"""Per-arm 90% intervals for the demo-prompt test (free, offline): each arm's rate on each measure, with an interval from resampling whole scenarios
(the 4 draws of a scenario move together), from the stored records. Same method as the contrasts in `demo_test.contrast`.

    PYTHONPATH=rl/src:rl/looper/src python rl/followup/demo_test_intervals.py [--root ~/overhear-rl-followup]
"""

from __future__ import annotations

import argparse
import random
import sys
from pathlib import Path

RL = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(RL / "src"), str(RL / "looper" / "src")]

from overhear_looper import demo_test as dt  # noqa: E402
from overhear_looper.primary import load_scenarios  # noqa: E402

SHOWN = ("read_back", "false_booked", "transfer", "clean_correct")
NAMES = {"a": "a  adapter + demonstrations", "b": "b  base + demonstrations", "c": "c  adapter, registered prompt", "d": "d  base, registered prompt"}


def interval(rows: list[dict], name: str, resamples: int = 2000, seed: int = 20261231) -> tuple[float, float, float]:
    _, pick, hit = dt.MEASURES[name]
    by: dict[str, list[dict]] = {}
    for r in rows:
        by.setdefault(r["scenario_id"], []).append(r)
    ids = sorted(by)

    def rate(draw):
        sel = [r for i in draw for r in by[i] if pick(r)]
        return sum(bool(hit(r)) for r in sel) / len(sel) if sel else None

    rng = random.Random(seed)
    xs = sorted(x for x in (rate([rng.choice(ids) for _ in ids]) for _ in range(resamples)) if x is not None)
    return rate(ids), xs[int(0.05 * len(xs))], xs[int(0.95 * len(xs)) - 1]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root")
    args = ap.parse_args()
    cfg = dt.make_config(root=args.root) if args.root else dt.make_config()
    rows, problems = dt.gather(cfg)
    if problems:
        print("\n".join(problems))
        return 1
    sc = {s["id"]: s for s in load_scenarios(dt.SPLIT)}
    feats = {k: dt.features_of(v, sc) for k, v in rows.items()}
    print("| arm | " + " | ".join(dt.MEASURES[m][0] for m in SHOWN) + " |\n|" + "---|" * (len(SHOWN) + 1))
    for k in "abcd":
        cells = []
        for m in SHOWN:
            p, lo, hi = interval(feats[k], m)
            n = dt.measure(feats[k], m)
            cells.append(f"{p:.0%} ({n[0]}/{n[1]}), {lo:.0%} to {hi:.0%}")
        print(f"| {NAMES[k]} | " + " | ".join(cells) + " |")
    return 0


if __name__ == "__main__":
    sys.exit(main())
