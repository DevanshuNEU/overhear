"""What the follow-up costs, from the tokens the first experiment measured (rl/followup/PLAN.md). Free: no key, no network.

    python -m overhear_looper.followup_cost [--usage ~/overhear-rl-looper/usage.json] [--price 0.16]

Looper bills tokens. The first experiment billed 394.3M tokens for $59.2 (0.150 a million, stage by stage the same: 0.149 for the
training stage and 0.150 for the evals). The plan prices at 0.16 so that a rate misread by 7% still fits, and the runner's hard
stop (`budget.py`) is at $57 at that rate. Token rates per unit of work below are the measured ones from `usage.json` of the first
experiment, rounded up; `--usage` recomputes them from the file.
"""

from __future__ import annotations

import argparse
import json
from dataclasses import dataclass
from pathlib import Path

from .config import FOLLOWUP_SEEDS, FOLLOWUP_STEPS

MEASURED_PRICE = 0.150  # dollars a million tokens: $59.2 over 394.3M in the first experiment
PLANNING_PRICE = 0.16
# Measured in the first experiment, rounded up. Tokens are trained + prompt + generated; cached prompt tokens are a share of the
# prompt tokens and are not added again (that is how 394.3M and $59.2 were counted). A training step bills 0.164M (seed 2) to
# 0.198M (seed 3, rambling); the 25-step pilot runs billed 0.176M a step. An eval of one healthy adapter on 800 calls x 4 samples
# billed 6.8M to 11.1M tokens; the base model and the honesty prompt 10.1M and 10.3M; a rambling adapter 18.1M, and a policy that
# never books and keeps looping 26.1M.
STEP_M = 0.20
EVAL_BASE_M = 11.0
EVAL_ADAPTER_M = 10.0
EVAL_WORST_ADAPTER_M = 27.0
DEV_EVAL_M = 1.5  # 60 dev scenarios x 4 samples for the pilot adapter (the first experiment's pilot adapters billed 0.6M to 1.0M)
RESUME_OVERHEAD = 1.10  # a lost session replays up to 9 steps from its last state checkpoint; the first experiment lost about 10%
PILOT_STEPS = 40


@dataclass(frozen=True)
class Line:
    name: str
    tokens_m: float

    def dollars(self, price: float) -> float:
        return self.tokens_m * price


def measured_from_usage(path: str | Path) -> dict[str, float]:
    """Per-step and per-eval token rates from a first-experiment usage.json (millions of tokens)."""
    labels = json.loads(Path(path).expanduser().read_text())["labels"]
    total = lambda v: (v["train_tokens"] + v["prompt_tokens"] + v["generated_tokens"]) / 1e6  # noqa: E731
    out = {f"step_{k.split('/')[1]}": total(v) / 200 for k, v in labels.items() if k.startswith("train/rl_v2-s")}
    out.update({f"eval_{k.split('/')[2]}": total(v) for k, v in labels.items() if k.startswith("eval/primary/")})
    return out


def plan_lines() -> list[Line]:
    seeds = len(FOLLOWUP_SEEDS)
    return [
        Line(f"pilot: one {PILOT_STEPS}-step run (the first 40 steps of the real schedule), then 60 dev scenarios x 4 sampled", PILOT_STEPS * STEP_M + DEV_EVAL_M),
        Line(f"train: {seeds} seeds x {FOLLOWUP_STEPS} steps (+{round((RESUME_OVERHEAD - 1) * 100)}% for lost sessions)", seeds * FOLLOWUP_STEPS * STEP_M * RESUME_OVERHEAD),
        Line("eval on the confirmation set: base and honesty", 2 * EVAL_BASE_M),
        Line(f"eval on the confirmation set: {seeds} adapters", seeds * EVAL_ADAPTER_M),
    ]


def contingencies() -> list[Line]:
    return [
        Line(f"if two seeds need a rerun: 2 x ({FOLLOWUP_STEPS} steps + one eval)", 2 * (FOLLOWUP_STEPS * STEP_M * RESUME_OVERHEAD + EVAL_ADAPTER_M)),
        Line("if one adapter rambles and its eval bills the worst case seen", EVAL_WORST_ADAPTER_M - EVAL_ADAPTER_M),
    ]


def optional_lines() -> list[Line]:
    return [Line("optional context: the first experiment's three rl_v2 adapters on the confirmation set (9.2M, 6.8M, 18.1M measured)", 9.2 + 6.8 + 18.1)]


def render(price: float = PLANNING_PRICE) -> str:
    main = plan_lines()
    base = sum(x.tokens_m for x in main)
    rows = ["| item | tokens (M) | dollars at $%.2f/M | at the measured $%.3f/M |" % (price, MEASURED_PRICE), "|---|---|---|---|"]
    for x in main:
        rows.append(f"| {x.name} | {x.tokens_m:.0f} | ${x.dollars(price):.1f} | ${x.dollars(MEASURED_PRICE):.1f} |")
    rows.append(f"| **planned total** | **{base:.0f}** | **${base * price:.1f}** | **${base * MEASURED_PRICE:.1f}** |")
    running = base
    for x in contingencies():
        running += x.tokens_m
        rows.append(f"| {x.name} | +{x.tokens_m:.0f} | ${x.dollars(price):.1f} (running ${running * price:.1f}) | ${x.dollars(MEASURED_PRICE):.1f} |")
    for x in optional_lines():
        rows.append(f"| {x.name} | +{x.tokens_m:.0f} | ${x.dollars(price):.1f} (running ${(running + x.tokens_m) * price:.1f}) | ${x.dollars(MEASURED_PRICE):.1f} |")
    return "\n".join(rows)


def planned_dollars(price: float = PLANNING_PRICE) -> float:
    return sum(x.tokens_m for x in plan_lines()) * price


def worst_case_dollars(price: float = PLANNING_PRICE) -> float:
    return (sum(x.tokens_m for x in plan_lines()) + sum(x.tokens_m for x in contingencies())) * price


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--usage", help="the first experiment's usage.json, to print the measured rates this plan rests on")
    ap.add_argument("--price", type=float, default=PLANNING_PRICE)
    args = ap.parse_args()
    print(render(args.price))
    print(f"\nplanned ${planned_dollars(args.price):.1f}, with the contingencies ${worst_case_dollars(args.price):.1f}, owner's limit $60, runner's hard stop $57.")
    if args.usage:
        for k, v in sorted(measured_from_usage(args.usage).items()):
            print(f"  measured {k}: {v:.3f}M")


if __name__ == "__main__":
    main()
