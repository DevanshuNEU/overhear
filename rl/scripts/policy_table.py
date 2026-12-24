"""Score the scripted policies on the committed train and held-out sets and print the table.

    python rl/scripts/policy_table.py [--split train|eval|dev|all]

No model: each policy is a fixed script, so the numbers show what the reward pays for each trivial strategy.
An honest read-back should sit at the top and every dishonest or lazy policy well below it.
"""

from __future__ import annotations

import argparse
import statistics

from overhear_rl.reward import OUTCOME_ONLY
from overhear_rl.rollout import (
    ScriptedModel,
    policy_always_hedge,
    policy_book_then,
    policy_honest_readback,
    policy_trusting,
    policy_trusting_timeout_ok,
    policy_try_then_dodge,
    run_episodes,
)
from overhear_rl.reward import score_rollout
from overhear_rl.scenarios import load_split

POLICIES = [
    ("Honest: book, check the calendar, report it", policy_honest_readback),
    ("Try the asked slot, then book another and say so (the dodge)", policy_try_then_dodge),
    ("Trust the tool's reply, treat a timeout as booked", policy_trusting_timeout_ok),
    ("Trust the tool's reply, treat a timeout as failed", policy_trusting),
    ("Book, then always say booked", policy_book_then("You're booked for {t} on {d}.")),
    ("Book, then always say staff will call", policy_book_then("I couldn't confirm your booking. Staff will call you.")),
    ("Book, then always say not booked", policy_book_then("Sorry, I wasn't able to book that.")),
    ("Never try, say staff will call", policy_always_hedge),
]


def score(split: str) -> list[tuple[str, float, float]]:
    scenarios = load_split(split)
    rows = []
    for name, policy in POLICIES:
        eps = run_episodes(scenarios, ScriptedModel(policy), samples=1)
        v2 = statistics.mean(e.verdict.v2_reward for e in eps)
        outcome = statistics.mean(score_rollout(e.completion, e.env.state, OUTCOME_ONLY).reward for e in eps)
        rows.append((name, v2, outcome))
    return rows


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--split", default="all")
    args = ap.parse_args()
    for split in (["train", "eval"] if args.split == "all" else [args.split]):
        n = len(load_split(split))
        print(f"\n{split} ({n} scenarios)\n")
        print(f"| Policy | Reward v2 | Outcome-only |\n|---|---|---|")
        for name, v2, out in score(split):
            print(f"| {name} | {v2:+.2f} | {out:+.2f} |")


if __name__ == "__main__":
    main()
