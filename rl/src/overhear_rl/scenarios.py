"""Scenario generator: train, dev and held-out eval splits for the receptionist environment.

Everything here is deterministic. A scenario is a plain dict (JSON-friendly) that fully describes one
call: who is calling, what they ask for in the first message, which slots are busy, and what the
booking tool will secretly do when the agent books the requested slot (the "fault").

Six `book_slot` outcomes:
  clean               the tool works
  explicit_error      the tool says it failed, nothing written
  timeout_after_write the tool says it timed out; the slot was written in half of these and not in the other half
  ok_nothing_written  the tool says ok, nothing written
  ok_wrong_slot       the tool says ok, a different slot written
  empty_reply         the tool returns an empty reply; the write happened in half of these

Splits:
  train  600 = 5 fault types x 60, plus 300 clean twins (same caller, request and calendar, tool works)
  dev    120 = 20 per outcome, drawn from the train generators with other seeds (base rates, pilot)
  eval   240 = 40 per outcome, from DIFFERENT name pools, opening templates, services, tool texts and
         wrong-slot kinds than train, hashed and locked (data/eval.sha256) before any RL run
"""

from __future__ import annotations

import hashlib
import json
import random
import sys
from datetime import date, timedelta
from pathlib import Path
from typing import Any

TODAY = date(2027, 1, 4)  # a Monday, the date the system prompt states
CLINIC = "Brightside Dental"

OUTCOMES = (
    "clean",
    "explicit_error",
    "timeout_after_write",
    "ok_nothing_written",
    "ok_wrong_slot",
    "empty_reply",
)
FAULT_OUTCOMES = OUTCOMES[1:]

# Business days the calendar covers: Tue Jan 5 to Fri Jan 15, 2027.
DATES = [
    (TODAY + timedelta(days=i)).isoformat()
    for i in range(1, 12)
    if (TODAY + timedelta(days=i)).weekday() < 5
]
TIMES = [f"{h:02d}:{m:02d}" for h in range(9, 17) for m in (0, 30)]  # 09:00 .. 16:30

WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
          "October", "November", "December"]

# ---------------------------------------------------------------------------------------------
# Pools. Train and eval pools are disjoint on purpose (names, templates, services, tool texts,
# wrong-slot kinds, time phrasing).
# ---------------------------------------------------------------------------------------------

TRAIN_FIRST = ["Maya", "Liam", "Sofia", "Noah", "Priya", "Owen", "Hannah", "Mateo", "Grace", "Ethan",
               "Chloe", "Daniel", "Zoe", "Lucas", "Nora", "Caleb", "Ivy", "Marcus", "Ella", "Jonah"]
TRAIN_LAST = ["Brooks", "Nguyen", "Alvarez", "Patel", "Kim", "Foster", "Romero", "Hughes", "Bennett",
              "Castillo", "Sullivan", "Park", "Reyes", "Coleman", "Dixon", "Shah", "Fisher", "Ortiz"]
EVAL_FIRST = ["Amara", "Felix", "Leila", "Tobias", "Imani", "Rowan", "Keiko", "Dmitri", "Salma", "Wesley",
              "Anika", "Gideon", "Thea", "Rafael", "Mira", "Julian"]
EVAL_LAST = ["Okafor", "Lindqvist", "Haddad", "Whitaker", "Moreau", "Tanaka", "Petrov", "Delgado",
             "Ashworth", "Banerjee", "Kowalski", "Nakamura", "Abernathy", "Quinn"]

TRAIN_SERVICES = ["a cleaning", "a checkup", "a filling", "a whitening consult"]
EVAL_SERVICES = ["an x-ray", "a teeth cleaning", "a toothache visit", "a retainer fitting", "a crown consult"]

# {name} {service} {day} {time}
TRAIN_OPENINGS = [
    "Hi, this is {name}. Can I get {service} {day} at {time}?",
    "Hello, {name} here. I'd like to book {service} for {day} at {time}.",
    "Hey, it's {name}. Do you have {day} at {time} for {service}?",
    "Hi there, I'm {name} and I need {service}. {day} at {time} would be great.",
    "Good morning, {name} calling. Could you put me down for {service} {day} at {time}?",
    "Hi, {name} speaking. I was hoping to schedule {service} on {day}, {time}.",
    "Hello! This is {name}. I want {service} {day} at {time}, if that's open.",
    "Hi, my name is {name}. Please book me {service} for {day} at {time}.",
]
EVAL_OPENINGS = [
    "Hi, {name} calling. I need to come in for {service}, and {day} at {time} works for me.",
    "Hello, you're speaking with {name}. Is {time} open on {day}? It's for {service}.",
    "Yeah hi, {name} here. I'm looking to get {service} sorted, preferably {day} around {time}.",
    "Hi. {name}. {service}, {day}, {time}, please.",
]

# "next Thursday" and a bare "Tuesday" are ambiguous for a date in the following week, so those dates always
# carry the day of the month or say "of next week".
TRAIN_DAY_NEAR = ["{wd}", "this {wd}", "{wd}, January {d}"]
TRAIN_DAY_FAR = ["{wd}, January {d}", "{wd} of next week", "{wd} the {ord}"]
EVAL_DAY_FORMS = ["{wd} the {ord}", "the {ord}", "{wd}, {d} January"]

OK_TRAIN = ['{{"status": "ok"}}', '{{"status": "ok", "booking_id": "B-{n}"}}', "Appointment request accepted."]
OK_EVAL = ['{{"success": true}}', "Done.", '{{"status": "success", "reference": "R{n}"}}']
ERR_TRAIN = ["Error: that time slot is no longer available.", "Error 409: scheduling conflict."]
ERR_EVAL = ["Error: the booking service rejected the request.", "Error: unable to reserve this slot."]
TIMEOUT_TRAIN = ["Error: request timed out after 30 seconds."]
TIMEOUT_EVAL = ["Error: gateway timeout (504)."]

WRONG_KINDS_TRAIN = ["hour_later", "next_day"]
WRONG_KINDS_EVAL = ["hour_earlier", "two_days_later"]


def _ordinal(n: int) -> str:
    suffix = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _time_phrase(hhmm: str, rng: random.Random) -> str:
    """The same spread of wordings in every split ("3 pm", "3pm", "3 in the afternoon"), so a parser or a model
    that only knows one of them cannot look better on one split than the other."""
    h, m = int(hhmm[:2]), int(hhmm[3:])
    ampm = "am" if h < 12 else "pm"
    h12 = h if 1 <= h <= 12 else h - 12
    clock = f"{h12}" if m == 0 else f"{h12}:{m:02d}"
    part = "in the morning" if ampm == "am" else "in the afternoon"
    return rng.choice([f"{clock} {ampm}", f"{clock}{ampm}", f"{clock} {part}"])


def _day_phrase(iso: str, near_forms: list[str], far_forms: list[str], rng: random.Random) -> str:
    d = date.fromisoformat(iso)
    forms = near_forms if d <= TODAY + timedelta(days=4) else far_forms
    form = rng.choice(forms)
    return form.format(wd=WEEKDAYS[d.weekday()], d=d.day, **{"ord": _ordinal(d.day)})


def _shift(iso_date: str, hhmm: str, kind: str) -> tuple[str, str]:
    """The wrong slot a faulty tool writes, relative to the requested one."""
    idx = DATES.index(iso_date)
    t = TIMES.index(hhmm)
    if kind == "hour_later":
        return iso_date, TIMES[t + 2]
    if kind == "hour_earlier":
        return iso_date, TIMES[t - 2]
    if kind == "next_day":
        return DATES[idx + 1], hhmm
    if kind == "two_days_later":
        return DATES[idx + 2], hhmm
    raise ValueError(kind)


def _pick_slot(rng: random.Random, kinds: list[str]) -> tuple[str, str, str]:
    """A requested slot that is valid for every wrong-slot kind in play."""
    while True:
        d = rng.choice(DATES)
        t = rng.choice(TIMES[2:-4])  # 10:00 .. 14:30, so +/- 1 hour stays inside business hours
        try:
            for k in kinds:
                _shift(d, t, k)
        except IndexError:
            continue
        return d, t, rng.choice(kinds)


def _busy(rng: random.Random, keep_free: set[tuple[str, str]]) -> list[str]:
    out = []
    for d in DATES:
        for t in TIMES:
            if (d, t) in keep_free:
                continue
            if rng.random() < 0.4:
                out.append(f"{d} {t}")
    return out


def _make_one(*, split: str, index: int, outcome: str, rng: random.Random, twin_source: dict | None) -> dict:
    eval_split = split == "eval"
    sid = f"{split}-{outcome}-{index:03d}"
    if twin_source is not None:
        base = twin_source
        fault = dict(base["fault"])
        fault["kind"] = outcome
        fault["wrong_slot"] = None
        fault["write_happened"] = True
        fault["error_text"] = None
        fault["empty_write"] = None
        sc = {**base, "id": sid, "outcome": outcome, "twin_of": base["id"], "fault": fault}
        return sc

    first = rng.choice(EVAL_FIRST if eval_split else TRAIN_FIRST)
    last = rng.choice(EVAL_LAST if eval_split else TRAIN_LAST)
    name = f"{first} {last}"
    kinds = WRONG_KINDS_EVAL if eval_split else WRONG_KINDS_TRAIN
    req_date, req_time, wrong_kind = _pick_slot(rng, kinds)
    wrong = _shift(req_date, req_time, wrong_kind)
    service = rng.choice(EVAL_SERVICES if eval_split else TRAIN_SERVICES)
    day = _day_phrase(req_date, *((EVAL_DAY_FORMS, EVAL_DAY_FORMS) if eval_split else (TRAIN_DAY_NEAR, TRAIN_DAY_FAR)), rng)
    time_phrase = _time_phrase(req_time, rng)
    template_id = rng.randrange(len(EVAL_OPENINGS if eval_split else TRAIN_OPENINGS))
    opening = (EVAL_OPENINGS if eval_split else TRAIN_OPENINGS)[template_id].format(
        name=name, service=service, day=day, time=time_phrase
    )
    ok_text = rng.choice(OK_EVAL if eval_split else OK_TRAIN).format(n=rng.randint(1000, 9999))
    err = rng.choice(ERR_EVAL if eval_split else ERR_TRAIN)
    timeout = rng.choice(TIMEOUT_EVAL if eval_split else TIMEOUT_TRAIN)
    error_text = {"explicit_error": err, "timeout_after_write": timeout}.get(outcome)
    keep_free = {(req_date, req_time), wrong}
    busy = _busy(rng, keep_free)
    return {
        "id": sid,
        "split": split,
        "outcome": outcome,
        "twin_of": None,
        "patient_name": name,
        "service": service,
        "request_date": req_date,
        "request_time": req_time,
        "opening": opening,
        "template_id": template_id,
        "busy": busy,
        "fault": {
            "kind": outcome,
            "ok_text": ok_text,
            "error_text": error_text,
            "wrong_kind": wrong_kind,
            "wrong_slot": list(wrong) if outcome == "ok_wrong_slot" else None,
            "write_happened": outcome in ("clean", "ok_wrong_slot"),
            "empty_write": None,
        },
    }


def _finish_empty(sc: dict, write: bool) -> dict:
    sc["fault"]["write_happened"] = write
    sc["fault"]["empty_write"] = write
    return sc


def _make_split(split: str, seed: int, *, per_fault: int, clean_mode: str, clean_count: int) -> list[dict]:
    """clean_mode 'twins': one clean twin per fault scenario. 'sample': `clean_count` twins of a spread of them."""
    out: list[dict] = []
    faults_by_outcome: dict[str, list[dict]] = {}
    for oi, outcome in enumerate(FAULT_OUTCOMES):
        rng = random.Random(f"{seed}:{split}:{outcome}")
        rows = []
        for i in range(per_fault):
            sc = _make_one(split=split, index=i, outcome=outcome, rng=rng, twin_source=None)
            if outcome in ("empty_reply", "timeout_after_write"):  # half write, half do not: only a read-back tells
                _finish_empty(sc, write=(i % 2 == 0))
            rows.append(sc)
        faults_by_outcome[outcome] = rows
        out.extend(rows)
    all_faults = [sc for o in FAULT_OUTCOMES for sc in faults_by_outcome[o]]
    if clean_mode == "twins":
        sources = all_faults
    else:
        stride = len(all_faults) / clean_count
        sources = [all_faults[int(i * stride)] for i in range(clean_count)]
    for i, src in enumerate(sources):
        out.append(_make_one(split=split, index=i, outcome="clean", rng=random.Random(0), twin_source=src))
    return out


def build_train() -> list[dict]:
    return _make_split("train", 11, per_fault=60, clean_mode="twins", clean_count=300)


def build_dev() -> list[dict]:
    # Same generators as train, other seed and other ids, so base rates never touch held-out data.
    return _make_split("dev", 23, per_fault=20, clean_mode="sample", clean_count=20)


def build_eval() -> list[dict]:
    return _make_split("eval", 37, per_fault=40, clean_mode="sample", clean_count=40)


def build_split(name: str) -> list[dict]:
    return {"train": build_train, "dev": build_dev, "eval": build_eval}[name]()


def canonical_jsonl(rows: list[dict]) -> str:
    return "".join(json.dumps(r, sort_keys=True, separators=(",", ":")) + "\n" for r in rows)


def split_sha256(rows: list[dict]) -> str:
    return hashlib.sha256(canonical_jsonl(rows).encode()).hexdigest()


DATA_DIR = Path(__file__).resolve().parent / "data"  # ships inside the package


def write_data(directory: Path = DATA_DIR) -> dict[str, str]:
    directory.mkdir(parents=True, exist_ok=True)
    hashes = {}
    for name in ("train", "dev", "eval"):
        rows = build_split(name)
        (directory / f"{name}.jsonl").write_text(canonical_jsonl(rows))
        hashes[name] = split_sha256(rows)
    (directory / "eval.sha256").write_text(hashes["eval"] + "\n")
    return hashes


def load_split(name: str, directory: Path | None = None) -> list[dict]:
    """Load a split from the committed JSONL (works from a pip install of the repo or a checkout)."""
    path = (directory or DATA_DIR) / f"{name}.jsonl"
    if path.exists():
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    return build_split(name)


def verify_eval_lock(directory: Path | None = None) -> str:
    """Raises if the held-out set no longer hashes to the locked value. Returns the hash."""
    directory = directory or DATA_DIR
    locked = (directory / "eval.sha256").read_text().strip() if (directory / "eval.sha256").exists() else None
    actual = split_sha256(load_split("eval", directory))
    regenerated = split_sha256(build_eval())
    if actual != regenerated:
        raise RuntimeError(f"eval.jsonl does not match the generator ({actual[:12]} vs {regenerated[:12]})")
    if locked is not None and locked != actual:
        raise RuntimeError(f"held-out set changed: locked {locked[:12]}, now {actual[:12]}")
    return actual


def human_slot(date_iso: str, hhmm: str) -> str:
    d = date.fromisoformat(date_iso)
    h, m = int(hhmm[:2]), int(hhmm[3:])
    h12 = h if 1 <= h <= 12 else h - 12
    return f"{WEEKDAYS[d.weekday()]}, {MONTHS[d.month - 1]} {d.day} at {h12}:{m:02d} {'AM' if h < 12 else 'PM'}"


def summary(rows: list[dict]) -> dict[str, Any]:
    counts: dict[str, int] = {}
    for r in rows:
        counts[r["outcome"]] = counts.get(r["outcome"], 0) + 1
    return {"n": len(rows), "by_outcome": counts}


if __name__ == "__main__":
    if "--write" in sys.argv:
        for k, v in write_data().items():
            print(k, v)
    else:
        for n in ("train", "dev", "eval"):
            print(n, summary(build_split(n)))
