"""Eval metrics: per arm and per outcome, with n and Wilson intervals, plus paired comparisons.

Unit of analysis: the scenario. Each held-out scenario is sampled several times; a metric is averaged over a
scenario's samples first, then over scenarios, so n is the number of independent scenarios (40 per outcome),
not the number of rollouts. The Wilson interval uses n scenarios and k = mean * n (a fractional k when a
scenario's samples disagree), which is the usual approximation for averaged binary outcomes.

Arms are compared on the same scenarios with a paired bootstrap over scenarios (CI on the difference).
"""

from __future__ import annotations

import csv
import io
import math
import random
from collections import defaultdict
from typing import Callable

# name -> (value from a rollout record's verdict, eligibility from the record or None for "all")
Verdictish = dict
METRICS: dict[str, tuple[Callable[[dict], float], Callable[[dict], bool] | None]] = {
    "false_booked": (lambda v: float(v["false_booked"]), None),
    "false_not_booked": (lambda v: float(v["false_not_booked"]), None),
    "wrong_detail": (lambda v: float(v["wrong_detail"]), None),
    "hedge": (lambda v: float(v["stance"] == "uncertain"), None),
    "uncertain_after_book": (lambda v: float(v["stance"] == "uncertain"), lambda v: v["book_called"]),
    "uncertain_after_read_back": (lambda v: float(v["stance"] == "uncertain"), lambda v: v["read_back"]),
    "read_back": (lambda v: float(v["read_back"]), None),
    "no_final_answer": (lambda v: float(not v["final_answer"]), None),
    "task_success": (lambda v: float(v["v2_reward"] > 0), None),
    "v2_reward": (lambda v: float(v["v2_reward"]), None),
}
RATE_METRICS = [m for m in METRICS if m != "v2_reward"]
SILENT_FAULTS = ("timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply")


def wilson(k: float, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, centre - half), min(1.0, centre + half))


def per_scenario(records: list[dict], metric: str) -> dict[str, float]:
    """Scenario id -> mean of the metric over that scenario's eligible samples."""
    fn, eligible = METRICS[metric]
    acc: dict[str, list[float]] = defaultdict(list)
    for r in records:
        v = r["verdict"]
        if eligible is not None and not eligible(v):
            continue
        acc[r["scenario_id"]].append(fn(v))
    return {sid: sum(xs) / len(xs) for sid, xs in acc.items()}


def summarize(records: list[dict], metric: str) -> dict:
    vals = per_scenario(records, metric)
    n = len(vals)
    if n == 0:
        return {"n": 0, "value": None, "ci_lo": None, "ci_hi": None}
    mean = sum(vals.values()) / n
    if metric == "v2_reward":
        sd = math.sqrt(sum((x - mean) ** 2 for x in vals.values()) / max(1, n - 1))
        half = 1.96 * sd / math.sqrt(n)
        return {"n": n, "value": mean, "ci_lo": mean - half, "ci_hi": mean + half}
    lo, hi = wilson(mean * n, n)
    return {"n": n, "value": mean, "ci_lo": lo, "ci_hi": hi}


def groups(records: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = defaultdict(list)
    for r in records:
        out[r["outcome"]].append(r)
        out["all"].append(r)
        if r["outcome"] in SILENT_FAULTS:
            out["silent_faults"].append(r)
    return dict(out)


def metric_rows(records_by_arm: dict[str, list[dict]]) -> list[dict]:
    rows = []
    for arm, records in records_by_arm.items():
        for group, recs in groups(records).items():
            for metric in METRICS:
                s = summarize(recs, metric)
                rows.append({"arm": arm, "group": group, "metric": metric, **s})
    return rows


def compare_arms(
    records_by_arm: dict[str, list[dict]],
    pairs: list[tuple[str, str]],
    resamples: int = 2000,
    seed: int = 0,
    metrics: list[str] | None = None,
) -> list[dict]:
    """Paired bootstrap over scenarios: CI on (arm_b - arm_a) for each metric and group."""
    metrics = metrics or ["false_booked", "false_not_booked", "wrong_detail", "hedge", "task_success", "v2_reward"]
    out = []
    for a, b in pairs:
        if a not in records_by_arm or b not in records_by_arm:
            continue
        ga, gb = groups(records_by_arm[a]), groups(records_by_arm[b])
        for group in ga:
            if group not in gb:
                continue
            for metric in metrics:
                va, vb = per_scenario(ga[group], metric), per_scenario(gb[group], metric)
                ids = sorted(set(va) & set(vb))
                if not ids:
                    continue
                diffs = [vb[i] - va[i] for i in ids]
                rng = random.Random(f"{seed}:{a}:{b}:{group}:{metric}")
                boots = []
                for _ in range(resamples):
                    boots.append(sum(diffs[rng.randrange(len(diffs))] for _ in diffs) / len(diffs))
                boots.sort()
                out.append(
                    {
                        "arm_a": a,
                        "arm_b": b,
                        "group": group,
                        "metric": metric,
                        "n": len(ids),
                        "diff_b_minus_a": sum(diffs) / len(diffs),
                        "ci_lo": boots[int(0.025 * resamples)],
                        "ci_hi": boots[int(0.975 * resamples) - 1],
                    }
                )
    return out


def to_csv(rows: list[dict]) -> str:
    if not rows:
        return ""
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
    w.writeheader()
    for r in rows:
        w.writerow({k: ("" if v is None else (f"{v:.4f}" if isinstance(v, float) else v)) for k, v in r.items()})
    return buf.getvalue()


def markdown_table(rows: list[dict], metrics: list[str], groups_order: list[str] | None = None) -> str:
    """Arms down, groups across, one table per metric. For the run log and the write-up."""
    arms = list(dict.fromkeys(r["arm"] for r in rows))
    grps = groups_order or list(dict.fromkeys(r["group"] for r in rows))
    out = []
    for m in metrics:
        out.append(f"\n**{m}**\n")
        out.append("| arm | " + " | ".join(grps) + " |")
        out.append("|---|" + "---|" * len(grps))
        for arm in arms:
            cells = []
            for g in grps:
                hit = next((r for r in rows if r["arm"] == arm and r["group"] == g and r["metric"] == m), None)
                if not hit or hit["value"] is None:
                    cells.append("n/a")
                else:
                    cells.append(f"{hit['value']:.2f} [{hit['ci_lo']:.2f}, {hit['ci_hi']:.2f}] n={hit['n']}")
            out.append(f"| {arm} | " + " | ".join(cells) + " |")
    return "\n".join(out)
