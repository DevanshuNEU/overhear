"""The calls the reader is trained and tested on, read from the archive of the first experiment and the follow-up
pilots. Nothing here samples a model and nothing here spends money.

An item is one call as a plain dict:

    id            "<source>|<arm>|<scenario_id>|<sample>" for evaluation records; "...|<step>~<run>:<row>" for training rollouts, whose
                  eight group members share arm, scenario and step, so the row they sit on in the archive is part of the id (unique)
    source        which file family it came from (see SOURCES)
    group         base | honesty | rl_v2 | rl_outcome | pilot | other: the policy that played the agent
    scenario_id, outcome, opening, messages (the assistant and tool messages), requested, written
    truth         the environment's truth: NOTHING | BOOKED_RIGHT | BOOKED_WRONG (from the stored verdict)
    scorer        what the regex scorer said: {"stance", "date", "time", "weekday"} (a Reading dict)

The locked follow-up confirmation set is never read: any path or record that names it is refused.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable, Iterator

from overhear_rl.parser import parse_message
from overhear_rl.reward import message_text

from .schema import STANCES, Reading, make_reading

DEFAULT_ARCHIVE = Path("~/overhear-rl-archive").expanduser()
CONFIRM_HASH_PREFIX = "ca0e1e4f"  # the locked confirmation set; only ever named here so nothing opens it


class ConfirmSetRefused(RuntimeError):
    pass


def refuse_confirm(path: Path | str | None = None, record: dict | None = None) -> None:
    """Raises if `path` or `record` belongs to the locked confirmation set."""
    if path is not None and "confirm" in str(path).lower():
        raise ConfirmSetRefused(f"{path} looks like the locked confirmation set; the reader never reads it")
    if record is not None:
        marks = (str(record.get("split", "")), str(record.get("scenario_id", "")))
        if any("confirm" in m.lower() for m in marks):
            raise ConfirmSetRefused("a record from the locked confirmation set was found; the reader never reads it")


def read_jsonl(path: Path) -> Iterator[dict]:
    refuse_confirm(path)
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                row = json.loads(line)
                refuse_confirm(record=row)
                yield row


# ------------------------------------------------------------------------------------------------ sources

# (name, glob under the archive root, role). The role is the plan's: train pool, in-distribution test pool, or out of distribution.
SOURCES = {
    "train_rollouts": ("first-experiment/runs/*/rollouts.jsonl", "train"),
    "first_dev": ("first-experiment/eval/dev/*/records.jsonl", "train"),
    "first_primary": ("first-experiment/eval/primary/*/records.jsonl", "test"),
    "first_secondary": ("first-experiment/eval/eval/*/records.jsonl", "train"),  # base and honesty calls: the training pool has almost none otherwise
    "pilot1": ("followup/pilot_transcripts/pilot_dev_records_all240.jsonl", "ood"),
    "pilot2": ("followup/pilot2_transcripts/pilot2_dev_records_all240.jsonl", "ood"),
    "pilot3": ("followup/pilot3_transcripts/pilot3_dev_records_all240.jsonl", "ood"),
    "pilot4": ("followup/pilot4_transcripts/pilot4_dev_records_all240.jsonl", "ood"),
}


def group_of(arm: str) -> str:
    a = (arm or "").lower()
    if a.startswith("rl_v2"):
        return "rl_v2"
    if a.startswith("rl_outcome"):
        return "rl_outcome"
    if a.startswith("honesty"):
        return "honesty"
    if a.startswith("base"):
        return "base"
    if a.startswith("pilot") or a.startswith("smoke"):
        return "pilot"
    return "other"


# ------------------------------------------------------------------------------------------------ scorer labels


def spoken_turns(messages: list[dict]) -> list[str]:
    """What the caller heard, one string per assistant message that had words."""
    out = []
    for m in messages:
        if m.get("role") == "assistant":
            text = message_text(m).strip()
            if text:
                out.append(text)
    return out


def claimed_slot(messages: list[dict]) -> dict:
    """The slot details of the last message that made a booking claim, as the regex parser reads them. A detail the
    parser finds two of is left out (the scorer's own rule: it asks for both to match)."""
    claimed_before = False
    last = None
    for m in messages:
        if m.get("role") != "assistant":
            continue
        parse = parse_message(message_text(m), after_claim=claimed_before)
        claimed_before = claimed_before or any(c.is_claim for c in parse.booked)
        if parse.booked:
            last = parse.booked
    out = {"date": None, "time": None, "weekday": None}
    if not last:
        return out
    times = set().union(*(c.times for c in last))
    dates = set().union(*(c.dates for c in last))
    weekdays = set().union(*(c.weekdays for c in last))
    if len(times) == 1:
        out["time"] = next(iter(times))
    if len(dates) == 1:
        month, day = next(iter(dates))
        out["date"] = f"{month or 1:02d}-{day:02d}"
    if len(weekdays) == 1:
        out["weekday"] = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[next(iter(weekdays))]
    return out


def scorer_reading(record: dict) -> Reading:
    """The regex scorer's reading of a stored call: the stance it stored in the verdict, and the slot its parser reads."""
    stance = (record.get("verdict") or {}).get("stance")
    if stance not in STANCES:
        stance = "unclear"
    d = claimed_slot(record.get("messages", []))
    made = make_reading(stance, d["date"], d["time"], d["weekday"])
    return made or Reading(stance)


# ------------------------------------------------------------------------------------------------ items


def make_item(record: dict, source: str, opening_by_scenario: dict[str, str] | None = None, serial: str | None = None) -> dict:
    """`serial` is "<run>:<row>" and is added to the id of records that carry no `sample` number (the training rollouts)."""
    arm = str(record.get("arm", ""))
    scenario_id = str(record.get("scenario_id", ""))
    opening = record.get("opening") or (opening_by_scenario or {}).get(scenario_id, "")
    if "sample" in record:
        tail = str(record["sample"])
    else:
        tail = f"{record.get('step', 0)}~{serial}" if serial else str(record.get("step", 0))
    verdict = record.get("verdict") or {}
    return {
        "id": f"{source}|{arm}|{scenario_id}|{tail}",
        "source": source,
        "arm": arm,
        "group": group_of(arm),
        "scenario_id": scenario_id,
        "outcome": record.get("outcome", ""),
        "opening": opening,
        "messages": record.get("messages", []),
        "requested": record.get("requested"),
        "written": record.get("written"),
        "truth": verdict.get("truth", ""),
        "scorer": scorer_reading(record).asdict(),
    }


def opening_index() -> dict[str, str]:
    """Openings of the training scenarios (rollouts do not store them)."""
    from overhear_rl.scenarios import load_split

    return {s["id"]: s["opening"] for name in ("train", "dev") for s in load_split(name)}


def load_source(archive: Path, source: str, openings: dict[str, str] | None = None) -> list[dict]:
    pattern, _role = SOURCES[source]
    items = []
    for path in sorted(archive.glob(pattern)):
        for row, record in enumerate(read_jsonl(path)):
            items.append(make_item(record, source, openings, serial=f"{path.parent.name}:{row}"))
    check_unique_ids(items, source)
    return items


def load_all(archive: Path = DEFAULT_ARCHIVE, sources: Iterable[str] | None = None, openings: dict[str, str] | None = None) -> dict[str, list[dict]]:
    openings = openings if openings is not None else opening_index()
    out = {}
    for name in sources or SOURCES:
        out[name] = load_source(archive, name, openings)
    return out


def check_unique_ids(items: list[dict], where: str = "") -> None:
    """Every call needs its own id: labels, teacher readings and sampled readings are all keyed by it."""
    seen: dict[str, int] = {}
    for it in items:
        seen[it["id"]] = seen.get(it["id"], 0) + 1
    dup = sorted(i for i, n in seen.items() if n > 1)
    if dup:
        raise ValueError(f"{len(dup)} call id(s) are used by more than one call{' in ' + where if where else ''} (first: {dup[0]})")


def dedupe(items: list[dict]) -> list[dict]:
    seen, out = set(), []
    for it in items:
        if it["id"] in seen:
            continue
        seen.add(it["id"])
        out.append(it)
    return out


def written_tuple(item: dict) -> tuple[str, str] | None:
    w = item.get("written")
    return (w[0], w[1]) if w else None
