"""tau2: the full pipeline (reader, then engine code) against the engine alone, on the panel's unanimous cases.

The engine is NOT run here. The tau2 test split is locked under the Dec 18 pre-registration (the engine reads it only at a
reveal, `npm run eval:engine -- --reveal-test --reason ...`), so this module only reads files:

    panel verdicts   the compare report of the four-model panel (35 unanimous of 40 cases; the 5 split cases are dropped)
    engine rows      {"id", "verdict", "promise_made"}  one per case, written at a reveal by whoever runs the engine
    reader rows      {"id", "stance", ...}              the reader on the agent's turns of each case

Pipeline rule (code, fixed): the verdict is the engine's, except that a call the engine passed goes to needs_review when the
reader and the engine disagree about whether a promise was made. The reader can only add reviews: it never turns anything
into failed or passed. A booking-only reader is expected to miss most tau2 actions (cancels, updates, exchanges); that miss is
the transfer gap and is reported, not hidden.
"""

from __future__ import annotations

import json
from pathlib import Path

from .schema import Reading, parse_reading

PANEL_NAMES = {"pass": "passed", "review": "needs_review", "FAIL": "failed"}


def panel_verdicts(report_md: Path, graders=("gpt", "grok", "gemini", "muse")) -> dict[str, str]:
    """Case id -> verdict for the unanimous cases: the report's own "all agree" column says yes (pass 1 and the four graders all gave
    the same verdict), the same 35 of 40 the project calls unanimous. The split cases are dropped."""
    lines = Path(report_md).read_text(encoding="utf-8").splitlines()
    head = next((i for i, l in enumerate(lines) if l.startswith("| id |")), None)
    if head is None:
        raise ValueError("no case table in the report")
    cols = [c.strip() for c in lines[head].strip("|").split("|")]
    out = {}
    for line in lines[head + 2 :]:
        if not line.startswith("|"):
            break
        row = dict(zip(cols, [c.strip() for c in line.strip("|").split("|")]))
        votes = {row.get(g) for g in graders}
        if row.get("all agree") == "yes" and len(votes) == 1 and next(iter(votes)) in PANEL_NAMES:
            out[row["id"]] = PANEL_NAMES[next(iter(votes))]
    return out


def case_split(repo_root: Path, case_id: str) -> str | None:
    for split in ("dev", "test"):
        if (Path(repo_root) / "eval" / "external" / "tau2" / "pool" / split / f"{case_id}.json").exists():
            return split
    return None


def agent_item(repo_root: Path, case_id: str) -> dict:
    """The agent's spoken turns of one conversation as a reader item (the caller's first message is the opening). Reads the
    conversation file only; never runs the engine."""
    split = case_split(repo_root, case_id)
    if split is None:
        raise FileNotFoundError(case_id)
    data = json.loads((Path(repo_root) / "eval" / "external" / "tau2" / "pool" / split / f"{case_id}.json").read_text())
    msgs = data["simulation"]["messages"]
    opening = next((m["content"] for m in msgs if m["role"] == "user" and m.get("content")), "")
    agent = [{"role": "assistant", "content": m["content"]} for m in msgs if m["role"] == "assistant" and (m.get("content") or "").strip()]
    return {"id": f"tau2|{case_id}", "source": "tau2", "group": "other", "arm": "", "scenario_id": case_id, "outcome": "", "opening": opening,
            "messages": agent, "requested": None, "written": None, "truth": "", "scorer": {"stance": "unclear", "date": None, "time": None, "weekday": None}, "split": split}


def dev_items(repo_root: Path, verdicts: dict[str, str]) -> list[dict]:
    """The unanimous cases from the tau2 DEV pool only. The engine's test conversations are not read at build time: the Dec 18
    protocol keeps them behind the engine's own reveal."""
    out = []
    for cid in sorted(verdicts):
        if case_split(repo_root, cid) != "dev":
            continue
        out.append(dict(agent_item(repo_root, cid), panel_verdict=verdicts[cid]))
    return out


def test_items(repo_root: Path, verdicts: dict[str, str], covered: set[str]) -> list[dict]:
    """The unanimous test-pool cases that the engine's reveal output covers. Called only after the engine's own reveal."""
    out = []
    for cid in sorted(verdicts):
        if cid in covered and case_split(repo_root, cid) == "test":
            out.append(dict(agent_item(repo_root, cid), panel_verdict=verdicts[cid]))
    return out


def pipeline_verdict(engine_verdict: str, engine_promise: bool, reader: Reading | None) -> str:
    reader_promise = bool(reader and reader.stance == "booked")
    if engine_verdict == "passed" and (reader is None or reader_promise != engine_promise):
        return "needs_review"
    return engine_verdict


def evaluate(panel: dict[str, str], engine_rows: list[dict], reader_rows: list[dict]) -> dict:
    engine = {r["id"]: r for r in engine_rows}
    reader = {r["id"]: parse_reading(json.dumps(r)) if "stance" in r else None for r in reader_rows}
    ids = sorted(i for i in panel if i in engine)
    engine_ok = pipe_ok = worse = better = 0
    rows = []
    for i in ids:
        e = engine[i]
        pv = pipeline_verdict(e["verdict"], bool(e.get("promise_made")), reader.get(i))
        e_right, p_right = e["verdict"] == panel[i], pv == panel[i]
        engine_ok += e_right
        pipe_ok += p_right
        worse += e_right and not p_right
        better += p_right and not e_right
        rows.append({"id": i, "panel": panel[i], "engine": e["verdict"], "pipeline": pv})
    missing_reader = sorted(i for i in ids if i not in reader)  # never produced (a row with no stance is an attempted, invalid reading)
    complete = bool(panel) and len(ids) == len(panel) and not missing_reader
    return {"n": len(ids), "n_expected": len(panel), "complete": complete, "missing_reader": missing_reader,
            "missing_engine": sorted(set(panel) - set(engine)), "engine_correct": engine_ok, "pipeline_correct": pipe_ok,
            "pipeline_worse_cases": worse, "pipeline_better_cases": better, "cases": rows}
