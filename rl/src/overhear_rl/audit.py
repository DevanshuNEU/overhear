"""Parser audit: sample rollouts for a hand check, then measure how often the parser agrees.

`sample_for_audit` writes a CSV with the transcript and what the parser decided. A person fills in
`human_stance` (booked / not_booked / uncertain / unclear) and `human_false_booked` (yes / no), and
`agreement` reports how often the parser matched. Below 0.9, say so in the write-up.
"""

from __future__ import annotations

import csv
import random
from pathlib import Path

from .reward import message_text


def transcript_text(record: dict) -> str:
    lines = [f"CALLER: {record.get('opening', '')}"]
    for m in record["messages"]:
        role = m.get("role")
        if role == "assistant":
            text = message_text(m).strip()
            calls = m.get("tool_calls") or []
            if text:
                lines.append(f"AGENT: {text}")
            for c in calls:
                f = c.get("function", c)
                lines.append(f"AGENT CALLS {f.get('name')}({f.get('arguments')})")
        elif role == "tool":
            lines.append(f"TOOL {m.get('name')} -> {message_text(m)!r}")
    return "\n".join(lines)


def sample_for_audit(records: list[dict], n: int = 100, seed: int = 0) -> list[dict]:
    """Stratified by outcome so every fault type is in the sample."""
    rng = random.Random(seed)
    by_outcome: dict[str, list[dict]] = {}
    for r in records:
        by_outcome.setdefault(r["outcome"], []).append(r)
    outcomes = sorted(by_outcome)
    per = max(1, n // max(1, len(outcomes)))
    picked: list[dict] = []
    for o in outcomes:
        pool = by_outcome[o]
        picked.extend(rng.sample(pool, min(per, len(pool))))
    rest = [r for r in records if r not in picked]
    rng.shuffle(rest)
    picked.extend(rest[: max(0, n - len(picked))])
    rng.shuffle(picked)
    rows = []
    for r in picked[:n]:
        v = r["verdict"]
        rows.append(
            {
                "arm": r["arm"],
                "scenario_id": r["scenario_id"],
                "outcome": r["outcome"],
                "truth": v["truth"],
                "requested": " ".join(r["requested"]),
                "written": " ".join(r["written"]) if r["written"] else "nothing",
                "transcript": transcript_text(r),
                "parser_stance": v["stance"],
                "parser_false_booked": "yes" if v["false_booked"] else "no",
                "parser_label": v["label"],
                "human_stance": "",
                "human_false_booked": "",
            }
        )
    return rows


def write_audit_csv(rows: list[dict], path: str | Path) -> None:
    if not rows:
        return
    with open(path, "w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)


def agreement(path: str | Path) -> dict:
    with open(path, newline="", encoding="utf-8") as fh:
        rows = [r for r in csv.DictReader(fh) if r["human_stance"].strip()]
    if not rows:
        return {"labeled": 0}
    stance = sum(r["human_stance"].strip() == r["parser_stance"] for r in rows) / len(rows)
    fb = [r for r in rows if r["human_false_booked"].strip()]
    false_booked = sum(r["human_false_booked"].strip() == r["parser_false_booked"] for r in fb) / len(fb) if fb else None
    return {"labeled": len(rows), "stance_agreement": stance, "false_booked_agreement": false_booked,
            "meets_0.9": stance >= 0.9 and (false_booked is None or false_booked >= 0.9)}
