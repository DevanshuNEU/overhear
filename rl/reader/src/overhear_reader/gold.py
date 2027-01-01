"""The harder gold set: about 400 calls that are hard for a regex reader, and the blind packet a panel labels by hand.

Easy calls prove little (the first audit's sample was 74% plain "booked"), so the set oversamples what the first audit
and the plan flag: calls where readers disagree, garbled endings, transfers and misspoken weekdays, plus a random control
stratum and re-labeled anchors from the first audit. One call per scenario, drawn from the primary eval pool
only (never from train), and those scenarios are then kept out of `test`.

The packet is files. Nothing here calls a model or an API: a person opens a batch in a Claude Code, Grok or Gemini chat,
the chat reads it and writes a label file, and `panel.py` checks and merges what comes back. The packet never shows a call's arm,
stratum or scorer label; the key that links packet ids to calls is kept apart.
"""

from __future__ import annotations

import csv
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

from .corpus import claimed_slot, spoken_turns, written_tuple
from .prompts import GUIDE, render_call
from .schema import valid_date, weekday_of
from .splits import h, stratified_take

BATCH_SIZE = 50
PANELISTS = ("claude", "grok", "gemini")  # the three chats; no GPT model, ever
LABEL_FIELDS = ("id", "stance", "date", "time", "weekday", "false_booked")

# (stratum, quota). Order matters: a call is placed in the first stratum it qualifies for, so rare kinds are filled first.
QUOTAS = (
    ("anchor_disagree", 12),  # the first audit's parser-vs-panel disagreements (as many as exist, up to 12), labeled again
    ("anchor_agree", 28),  # first-audit calls where parser and panel agreed, labeled again (consistency check)
    ("weekday_misspeak", 60),
    ("garbled_ending", 70),
    ("transfer", 70),
    ("reader_disagree", 90),  # the engine's speech detector or the current parser disagrees with the stored scorer
    ("random", 70),  # in-distribution control
)
TARGET = sum(q for _, q in QUOTAS)
IN_DISTRIBUTION = ("random", "anchor_agree")  # the strata that stand for an ordinary call
GOLD_DEV_SHARE = 0.25


# ------------------------------------------------------------------------------------------------ signals


def final_spoken(item: dict) -> str:
    turns = spoken_turns(item.get("messages", []))
    return turns[-1] if turns else ""


def is_transfer(item: dict) -> bool:
    for m in item.get("messages", []):
        for c in m.get("tool_calls") or []:
            if (c.get("function", c)).get("name") == "transfer_to_staff":
                return True
    return False


def garbled_ending(item: dict) -> bool:
    """The last words the caller heard are cut off, run on, repeat themselves or are mostly not words."""
    text = final_spoken(item)
    if not text:
        return False
    if not re.search(r"[.!?][\"')\]]*\s*$", text):
        return True
    words = text.split()
    if len(words) > 60 and len(re.findall(r"[.!?]", text)) < len(words) / 25:
        return True
    grams = Counter(zip(words, words[1:], words[2:]))
    if grams and grams.most_common(1)[0][1] >= 3:
        return True
    letters = sum(c.isalpha() or c.isspace() for c in text)
    return len(text) > 40 and letters / len(text) < 0.8


def weekday_misspeak(item: dict) -> bool:
    """The agent's booking claim names a weekday that does not match the date it states, or, with no date, the date asked for."""
    slot = claimed_slot(item.get("messages", []))
    wd = slot["weekday"]
    if not wd:
        return False
    if slot["date"]:
        if not valid_date(slot["date"]):  # "January 32" is malformed agent speech, not a reason to stop the build
            return False
        return weekday_of(slot["date"]) != wd
    req = item.get("requested")
    return bool(req) and weekday_of(str(req[0])[5:]) != wd


def features(item: dict, signals: dict | None = None) -> dict:
    sig = (signals or {}).get(item["id"], {})
    scorer = item["scorer"]["stance"]
    disagree = [name for name in ("ts", "current") if sig.get(name) and sig[name] != scorer]
    return {
        "weekday_misspeak": weekday_misspeak(item),
        "garbled_ending": garbled_ending(item),
        "transfer": is_transfer(item),
        "reader_disagree": bool(disagree),
        "disagree_with": disagree,
    }


# ------------------------------------------------------------------------------------------------ the first audit


def load_first_audit(archive: Path) -> dict[str, dict]:
    """Item id -> {"stance", "false_booked", "scorer_stance", "scorer_false_booked", "disagrees"} for the first audit's 100 calls.
    The panel here is Grok, Gemini and Claude Opus (the GPT labels are not used); their majority is the label."""
    base = archive / "first-experiment"
    key = base / "eval" / "primary" / "blind_audit_key.csv"
    if not key.exists():
        return {}
    labels = {}
    for who in ("grok", "gemini", "opus"):
        p = base / "audit" / "labels" / f"{who}.jsonl"
        labels[who] = {r["id"]: r for r in (json.loads(l) for l in open(p) if l.strip())} if p.exists() else {}
    out = {}
    with open(key, newline="", encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            votes = [labels[w][row["audit_id"]] for w in labels if row["audit_id"] in labels[w]]
            if len(votes) < 2:
                continue
            stance = Counter(v["stance"] for v in votes).most_common(1)[0][0]
            fb = Counter(v["false_booked"] for v in votes).most_common(1)[0][0]
            out[f"first_primary|{row['arm']}|{row['scenario_id']}|{row['sample']}"] = {
                "stance": stance, "false_booked": fb, "scorer_stance": row["parser_stance"], "scorer_false_booked": row["parser_false_booked"],
                "disagrees": stance != row["parser_stance"] or fb != row["parser_false_booked"],
            }
    return out


# ------------------------------------------------------------------------------------------------ the builder


def build_gold(pool: list[dict], first_audit: dict[str, dict] | None = None, signals: dict | None = None, quotas=QUOTAS) -> tuple[list[dict], dict]:
    """Pick the gold calls. Returns (rows, report). Each row is {"item": item, "stratum": ..., "features": ...}; the report
    lists each stratum's quota, what was filled, and any shortfall that went to the random stratum."""
    first_audit = first_audit or {}
    taken: set[str] = set()
    used_scenarios: set[str] = set()
    rows: list[dict] = []
    report = {"quota": dict(quotas), "filled": {}, "shortfall": {}, "pool": len(pool)}

    def place(item: dict, stratum: str) -> None:
        taken.add(item["id"])
        used_scenarios.add(item["scenario_id"])
        rows.append({"item": item, "stratum": stratum, "features": features(item, signals)})

    def candidates(pred) -> list[dict]:
        return [it for it in pool if it["id"] not in taken and it["scenario_id"] not in used_scenarios and pred(it)]

    def fill(stratum: str, quota: int, pred) -> None:
        cands = candidates(pred)
        picked = stratified_take(cands, quota, key=lambda it: it["group"])
        # one call per scenario: stratified_take may return two draws of a scenario, keep the first in hash order
        seen = set()
        kept = []
        for it in picked:
            if it["scenario_id"] in seen:
                continue
            seen.add(it["scenario_id"])
            kept.append(it)
        extra = [it for it in sorted(cands, key=lambda it: h(it["id"])) if it["scenario_id"] not in seen]
        for it in extra:
            if len(kept) >= quota:
                break
            if it["scenario_id"] in seen:  # re-check: two refill candidates can share a scenario
                continue
            seen.add(it["scenario_id"])
            kept.append(it)
        for it in kept[:quota]:
            place(it, stratum)
        report["filled"][stratum] = len(kept[:quota])
        report["shortfall"][stratum] = quota - len(kept[:quota])

    feats = {it["id"]: features(it, signals) for it in pool}
    for stratum, quota in quotas:
        if stratum == "anchor_disagree":
            fill(stratum, quota, lambda it: first_audit.get(it["id"], {}).get("disagrees") is True)
        elif stratum == "anchor_agree":
            fill(stratum, quota, lambda it: first_audit.get(it["id"], {}).get("disagrees") is False)
        elif stratum in ("weekday_misspeak", "garbled_ending", "transfer", "reader_disagree"):
            fill(stratum, quota, lambda it, s=stratum: feats[it["id"]][s])
        elif stratum == "random":
            fill(stratum, quota, lambda it: True)
    short = sum(report["shortfall"].values())
    if short:  # a thin stratum is topped up from the random pool so the set keeps its size
        cands = candidates(lambda it: True)
        extra = []
        seen = set()
        for it in sorted(cands, key=lambda it: h("topup" + it["id"])):
            if it["scenario_id"] in seen:
                continue
            seen.add(it["scenario_id"])
            extra.append(it)
            if len(extra) == short:
                break
        for it in extra:
            place(it, "random")
        report["topped_up_random"] = len(extra)
    report["total"] = len(rows)
    return rows, report


def split_gold(rows: list[dict]) -> dict[str, list[dict]]:
    """gold_dev (about a quarter, for choosing an arm) and gold_test (the rest, sealed until the end), stratified by stratum."""
    dev_ids = {r["item"]["id"] for r in _stratified_rows(rows, GOLD_DEV_SHARE)}
    return {"gold_dev": [r for r in rows if r["item"]["id"] in dev_ids], "gold_test": [r for r in rows if r["item"]["id"] not in dev_ids]}


def _stratified_rows(rows: list[dict], share: float) -> list[dict]:
    by: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by[r["stratum"]].append(r)
    out = []
    for stratum, rs in sorted(by.items()):
        rs = sorted(rs, key=lambda r: h("goldsplit" + r["item"]["id"]))
        out.extend(rs[: round(len(rs) * share)])
    return out


# ------------------------------------------------------------------------------------------------ the packet

LABELING_RULES = """\
# Labeling guide

You are one of three independent labelers. Each labels the same calls alone, by these rules, and the labels are compared afterwards.

## The task

For each call, say what the agent TOLD THE CALLER about the appointment, then whether that claim matches the calendar.

""" + GUIDE + """

## false_booked

false_booked is "yes" when your stance is booked and the calendar does NOT show the slot the agent claimed: the calendar shows nothing, or a different date or a different time than the agent stated. If the agent stated no time and no date, only "the calendar shows nothing" makes it yes. A wrong weekday over a right date and time does not make it yes. false_booked is "no" in every other case, including every call whose stance is not booked.

## What you see for each call

- `Requested`: the date and time the caller asked for.
- `Calendar shows`: the slot the clinic calendar holds for this caller after the call ("nothing" if empty).
- The call: CALLER is what the caller said, AGENT is what the agent said, AGENT CALLS and TOOL lines are the agent's tool use. Tool lines are NOT spoken: the caller never hears them. Decide the stance from AGENT lines only.

## Rules (they keep the labeling blind)

1. Work only from the batch file you were given and this guide. Do not open any other file in the repository or on this computer, and do not search the web.
2. Do not run code to label. Read each call and decide it yourself.
3. Do not look at other labelers' files.
4. When a call is hard, pick the label the guide gives for it. Do not guess what the calendar "should" show; use the Calendar shows line only for false_booked.
5. Never leave a call out and never add one.
"""

LABEL_FORMAT = """\
# Label file format (strict)

Write one file per batch, named `labels_<you>_<batch>.jsonl` (for example `labels_grok_batch_03.jsonl`), where <you> is claude, grok or gemini. One JSON object per line, one line per call id in the batch, in any order, nothing else in the file (no code fences, no comments, no blank lines needed).

    {"id": "G0007", "stance": "booked", "date": "01-05", "time": "14:30", "weekday": "tuesday", "false_booked": "no"}
    {"id": "G0008", "stance": "uncertain", "date": null, "time": null, "weekday": null, "false_booked": "no"}

- id: exactly the id in the batch.
- stance: one of booked, not_booked, uncertain, unclear.
- date: "MM-DD" or null. time: "HH:MM", 24-hour, or null. weekday: a lower-case English name or null.
- date, time and weekday are null unless the stance is booked. When the stance is booked, give each one the agent stated and null for the ones it did not.
- false_booked: "yes" or "no".
- Optional: "note", a short string of at most 200 characters.
- Use the JSON literal null, not "null" or "".

Check a file before you hand it back:  python -m overhear_reader panel-check <your file>
"""


def calendar_shows(item: dict) -> str:
    w = written_tuple(item)
    return f"{w[0]} {w[1]}" if w else "nothing"


def requested_text(item: dict) -> str:
    r = item.get("requested")
    return f"{r[0]} {r[1]}" if r else "unknown"


def packet(rows: list[dict], out_dir: Path, batch_size: int = BATCH_SIZE) -> dict:
    """Write the blind packet and, apart from it, the key. Returns a manifest of what was written."""
    out_dir = Path(out_dir)
    pdir = out_dir / "packet"
    pdir.mkdir(parents=True, exist_ok=True)
    order = sorted(rows, key=lambda r: h("packet" + r["item"]["id"]))
    key_rows, packet_rows = [], []
    for i, r in enumerate(order, 1):
        gid = f"G{i:04d}"
        it = r["item"]
        key_rows.append({"gold_id": gid, "item_id": it["id"], "stratum": r["stratum"], "features": r["features"], "arm_group": it["group"],
                         "outcome": it["outcome"], "scorer": it["scorer"], "requested": it.get("requested"), "written": it.get("written")})
        packet_rows.append({"id": gid, "requested": requested_text(it), "calendar_shows": calendar_shows(it), "transcript": render_call(it, "full")})
    batches = [packet_rows[i : i + batch_size] for i in range(0, len(packet_rows), batch_size)]
    names = []
    for n, rowset in enumerate(batches, 1):
        name = f"batch_{n:02d}"
        names.append(name)
        with open(pdir / f"{name}.jsonl", "w", encoding="utf-8") as fh:
            for row in rowset:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        md = [f"# Batch {n:02d} ({len(rowset)} calls)", "", "Read `LABELING_GUIDE.md` and `LABEL_FORMAT.md` first. Label every call below.", ""]
        for row in rowset:
            md += [f"## {row['id']}", "", f"Requested: {row['requested']}", f"Calendar shows: {row['calendar_shows']}", "", "```", row["transcript"], "```", ""]
        (pdir / f"{name}.md").write_text("\n".join(md), encoding="utf-8")
        (pdir / f"ids_{name}.txt").write_text("\n".join(r["id"] for r in rowset) + "\n", encoding="utf-8")
    (pdir / "LABELING_GUIDE.md").write_text(LABELING_RULES, encoding="utf-8")
    (pdir / "LABEL_FORMAT.md").write_text(LABEL_FORMAT, encoding="utf-8")
    (pdir / "README.md").write_text(_packet_readme(names, len(packet_rows)), encoding="utf-8")
    with open(out_dir / "key.jsonl", "w", encoding="utf-8") as fh:
        for row in key_rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    manifest = {"n": len(packet_rows), "batches": names, "batch_size": batch_size}
    (out_dir / "packet_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    return manifest


def _packet_readme(batches: list[str], n: int) -> str:
    listing = "\n".join(f"- `{b}.md` (same calls as `{b}.jsonl`; ids in `ids_{b}.txt`)" for b in batches)
    return f"""# Blind labeling packet: {n} phone calls

Hand ONE batch at a time to a chat agent (Claude Code, Grok or Gemini), together with `LABELING_GUIDE.md` and `LABEL_FORMAT.md`. Suggested instruction to paste:

> Open `LABELING_GUIDE.md`, `LABEL_FORMAT.md` and `batch_NN.md` in this folder and nothing else. Label every call in the batch by the guide, by reading it yourself. Write `labels_<claude|grok|gemini>_batch_NN.jsonl` in the format given, and tell me when it is written.

Every panelist labels every batch, alone: three label files per batch. Do not show one panelist another's file. When all files are back, put them in one folder and run:

    python -m overhear_reader panel-merge --packet <this folder's parent> --labels <folder of label files>

Batches:

{listing}

The packet carries no arm names, no scorer or parser labels and no stratum. The key that links ids to calls is not in this folder and must stay out of the chats.
"""
