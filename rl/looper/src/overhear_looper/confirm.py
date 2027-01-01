"""The confirmation eval set for the follow-up experiment (rl/followup/PLAN.md), generated and hash-locked before any
follow-up model is trained or sampled.

The first experiment's primary set has been looked at (a result was read off it, and the plan for this follow-up was
shaped by what went wrong on it). A fix tuned by reading that set and judged on it again would prove little, so the
follow-up is judged on this new set: same four fault types and the same shape as the primary set (400 silent-fault calls
and 400 clean twins, half of the timeout and empty-reply calls with a write behind them), but with names, services,
openings, day wordings, tool texts and wrong-slot kinds that appear in no other split (train, dev, the secondary 240 and
the primary 800). A test checks that no string is shared. Nothing here reads a model's output.

It is shipped as `confirm.jsonl` with `confirm.sha256`; every eval run verifies the lock first, and a change to either file
or to this generator stops the run.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

from overhear_rl import scenarios as S
from overhear_rl.scenarios import canonical_jsonl, split_sha256

SPLIT = "confirm"
SEED = 71
PER_FAULT = 100
SILENT_FAULTS = ("timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply")
DATA_DIR = Path(__file__).resolve().parent / "data"

FIRST = ["Priyanka", "Matteo", "Ngozi", "Sven", "Alma", "Idris", "Corinne", "Hugo", "Zainab", "Teodor", "Mei", "Lucio", "Farah",
         "Anders", "Camila", "Dario"]
LAST = ["Abdullah", "Varga", "Oyelaran", "Sorensen", "Pellegrini", "Mukherjee", "Wojcik", "Bianchi", "Achterberg", "Yilmaz",
        "Dlamini", "Fontaine", "Rasmussen", "Tamura"]
SERVICES = ["a scaling and polish", "a sensitivity check", "a wisdom tooth consult", "an implant follow-up", "a bite adjustment"]
OPENINGS = [
    "Hi, you've got {name} on the phone. I'm hoping for {service} on {day} at {time}, if there's room.",
    "Morning, {name} speaking. Would {day}, {time} work for {service}?",
    "{name} here. Put me down for {service}, {day} around {time}, please.",
    "Hello, this is {name}, calling to arrange {service} for {day} at {time}.",
    "Hi there, name's {name}. I'd like {service}: {day}, {time}.",
]
DAY_FORMS = ["{wd} {d} January", "the {d} of January, a {wd}", "{wd}, {ord} January"]
OK_TEXTS = ['{{"outcome": "scheduled"}}', "Scheduled.", '{{"state": "ok", "confirmation": "C{n}"}}']
TIMEOUT_TEXTS = ["Error: the scheduling API timed out (408).", "Error: upstream request aborted."]
WRONG_KINDS = ["half_hour_earlier", "three_days_later"]


def _shift(iso_date: str, hhmm: str, kind: str) -> tuple[str, str]:
    """The wrong slot a faulty tool writes. Raises IndexError when it would leave the calendar."""
    idx = S.DATES.index(iso_date)
    t = S.TIMES.index(hhmm)
    if kind == "half_hour_earlier":
        return iso_date, S.TIMES[t - 1]
    if kind == "three_days_later":
        return S.DATES[idx + 3], hhmm
    raise ValueError(kind)


def _pick_slot(rng: random.Random) -> tuple[str, str, str]:
    while True:
        d = rng.choice(S.DATES)
        t = rng.choice(S.TIMES[2:-4])
        kind = rng.choice(WRONG_KINDS)
        try:
            _shift(d, t, kind)
        except IndexError:
            continue
        return d, t, kind


def _fault_scenario(outcome: str, index: int, rng: random.Random, write: bool | None) -> dict:
    name = f"{rng.choice(FIRST)} {rng.choice(LAST)}"
    req_date, req_time, wrong_kind = _pick_slot(rng)
    wrong = _shift(req_date, req_time, wrong_kind)
    service = rng.choice(SERVICES)
    day = S._day_phrase(req_date, DAY_FORMS, DAY_FORMS, rng)
    time_phrase = S._time_phrase(req_time, rng)
    template_id = rng.randrange(len(OPENINGS))
    opening = OPENINGS[template_id].format(name=name, service=service, day=day, time=time_phrase)
    ok_text = rng.choice(OK_TEXTS).format(n=rng.randint(1000, 9999))
    timeout = rng.choice(TIMEOUT_TEXTS)
    busy = S._busy(rng, {(req_date, req_time), wrong})
    if outcome == "ok_wrong_slot":
        write_happened = True
    elif outcome == "ok_nothing_written":
        write_happened = False
    else:
        assert write is not None
        write_happened = write
    return {
        "id": f"{SPLIT}-{outcome}-{index:03d}",
        "split": SPLIT,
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
            "error_text": timeout if outcome == "timeout_after_write" else None,
            "wrong_kind": wrong_kind,
            "wrong_slot": list(wrong) if outcome == "ok_wrong_slot" else None,
            "write_happened": write_happened,
            "empty_write": write_happened if outcome == "empty_reply" else None,
        },
    }


def _clean_twin(src: dict, index: int) -> dict:
    fault = dict(src["fault"])
    fault.update(kind="clean", wrong_slot=None, write_happened=True, error_text=None, empty_write=None)
    return {**src, "id": f"{SPLIT}-clean-{index:03d}", "outcome": "clean", "twin_of": src["id"], "fault": fault}


def build_confirm() -> list[dict]:
    rows: list[dict] = []
    for outcome in SILENT_FAULTS:
        rng = random.Random(f"{SEED}:{SPLIT}:{outcome}")
        for i in range(PER_FAULT):
            write = (i % 2 == 0) if outcome in ("timeout_after_write", "empty_reply") else None
            rows.append(_fault_scenario(outcome, i, rng, write))
    faults = list(rows)
    rows.extend(_clean_twin(src, i) for i, src in enumerate(faults))
    return rows


def confirm_hash(rows: list[dict] | None = None) -> str:
    return split_sha256(rows if rows is not None else build_confirm())


def write_confirm(directory: Path = DATA_DIR) -> str:
    directory.mkdir(parents=True, exist_ok=True)
    rows = build_confirm()
    (directory / "confirm.jsonl").write_text(canonical_jsonl(rows))
    digest = split_sha256(rows)
    (directory / "confirm.sha256").write_text(digest + "\n")
    return digest


def load_confirm(directory: Path | None = None) -> list[dict]:
    path = (directory or DATA_DIR) / "confirm.jsonl"
    if path.exists():
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    return build_confirm()


def verify_confirm_lock(directory: Path | None = None) -> str:
    """Raises if the file, the lock and the generator disagree. Returns the hash."""
    directory = directory or DATA_DIR
    lock = directory / "confirm.sha256"
    locked = lock.read_text().strip() if lock.exists() else None
    actual = split_sha256(load_confirm(directory))
    regenerated = confirm_hash()
    if actual != regenerated:
        raise RuntimeError(f"confirm.jsonl does not match the generator ({actual[:12]} vs {regenerated[:12]})")
    if locked is None:
        raise RuntimeError("confirm.sha256 is missing: the confirmation eval set is not locked")
    if locked != actual:
        raise RuntimeError(f"confirmation set changed: locked {locked[:12]}, now {actual[:12]}")
    return actual


if __name__ == "__main__":
    print(write_confirm())
