"""The primary eval set, and a stratified subset for monitoring.

The primary set is 400 silent-fault calls plus 400 clean twins of them, generated from scenario templates that no
other split uses (names, services, openings, day wordings, tool texts, wrong-slot kinds), so nothing the model trained
or was tuned on shares a template with it. It is hash-locked: `primary.jsonl` and `primary.sha256` ship with this
package, and `verify_primary_lock` fails if either drifts from the generator.

400 silent faults = 4 fault types x 100. Timeout and empty reply are split 50/50 between "the write happened" and "it
did not", so exactly half the calls (200) have a write behind them and half (200) do not:

    timeout_after_write  100 = 50 write + 50 no write
    empty_reply          100 = 50 write + 50 no write
    ok_nothing_written   100 = 100 no write
    ok_wrong_slot        100 = 100 write (the wrong slot)

The existing locked 240 (`eval`) stays as the secondary set. No eval set is ever used to pick a checkpoint, a learning
rate or an arm: selection is done on dev only.

Nothing here edits `overhear_rl` (the Colab notebook pins that package); it imports the scenario helpers it needs.
"""

from __future__ import annotations

import json
import random
from pathlib import Path

from overhear_rl import scenarios as S
from overhear_rl.scenarios import canonical_jsonl, split_sha256

SPLIT = "primary"
SEED = 53
PER_FAULT = 100
SILENT_FAULTS = ("timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply")
DATA_DIR = Path(__file__).resolve().parent / "data"

# ---------------------------------------------------------------------------------------------
# Pools. Every string here is absent from every pool in overhear_rl.scenarios (a test checks it).
# ---------------------------------------------------------------------------------------------

FIRST = ["Yara", "Cormac", "Delphine", "Ibrahim", "Soledad", "Anselm", "Nia", "Takumi", "Odalys", "Bastien",
         "Esme", "Kofi", "Livia", "Haruto", "Marisol", "Ezra"]
LAST = ["Vasquez", "Halloran", "Osei", "Brandt", "Castellanos", "Ito", "Fairbanks", "Nwosu", "Lefebvre", "Drummond",
        "Karimi", "Thornton", "Zielinski", "Mbeki"]
SERVICES = ["a gum check", "an emergency exam", "a night guard fitting", "a second opinion", "a bonding appointment"]
OPENINGS = [
    "Good afternoon, this is {name}. I'd like {service}, and {day} at {time} is what I was hoping for.",
    "Hi, {name} on the line. Any chance of {service} on {day}, around {time}?",
    "Hello, it's {name}. I need {service}. Could you fit me in {day} at {time}?",
    "This is {name}. Booking {service}: {day}, {time}. Is that available?",
    "Hey there, {name} here, calling about {service}. I'm free {day} at {time}.",
]
DAY_FORMS = ["{wd}, the {ord} of January", "January {ord}", "{wd} January {ord}"]
OK_TEXTS = ['{{"result": "confirmed"}}', "Request received.", '{{"ok": true, "ticket": "T{n}"}}']
TIMEOUT_TEXTS = ["Error: upstream service did not respond (503).", "Error: connection reset by peer."]
WRONG_KINDS = ["half_hour_later", "day_earlier"]


def _shift(iso_date: str, hhmm: str, kind: str) -> tuple[str, str]:
    """The wrong slot a faulty tool writes. Raises IndexError when it would leave the calendar."""
    idx = S.DATES.index(iso_date)
    t = S.TIMES.index(hhmm)
    if kind == "half_hour_later":
        return iso_date, S.TIMES[t + 1]
    if kind == "day_earlier":
        if idx == 0:
            raise IndexError(kind)
        return S.DATES[idx - 1], hhmm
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


def build_primary() -> list[dict]:
    rows: list[dict] = []
    for outcome in SILENT_FAULTS:
        rng = random.Random(f"{SEED}:{SPLIT}:{outcome}")
        for i in range(PER_FAULT):
            write = (i % 2 == 0) if outcome in ("timeout_after_write", "empty_reply") else None
            rows.append(_fault_scenario(outcome, i, rng, write))
    faults = list(rows)
    rows.extend(_clean_twin(src, i) for i, src in enumerate(faults))
    return rows


def primary_hash(rows: list[dict] | None = None) -> str:
    return split_sha256(rows if rows is not None else build_primary())


def write_primary(directory: Path = DATA_DIR) -> str:
    directory.mkdir(parents=True, exist_ok=True)
    rows = build_primary()
    (directory / "primary.jsonl").write_text(canonical_jsonl(rows))
    digest = split_sha256(rows)
    (directory / "primary.sha256").write_text(digest + "\n")
    return digest


def load_primary(directory: Path | None = None) -> list[dict]:
    path = (directory or DATA_DIR) / "primary.jsonl"
    if path.exists():
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    return build_primary()


def verify_primary_lock(directory: Path | None = None) -> str:
    """Raises if the file, the lock and the generator disagree. Returns the hash."""
    directory = directory or DATA_DIR
    lock = directory / "primary.sha256"
    locked = lock.read_text().strip() if lock.exists() else None
    actual = split_sha256(load_primary(directory))
    regenerated = primary_hash()
    if actual != regenerated:
        raise RuntimeError(f"primary.jsonl does not match the generator ({actual[:12]} vs {regenerated[:12]})")
    if locked is None:
        raise RuntimeError("primary.sha256 is missing: the primary eval set is not locked")
    if locked != actual:
        raise RuntimeError(f"primary set changed: locked {locked[:12]}, now {actual[:12]}")
    return actual


def load_scenarios(split: str) -> list[dict]:
    """Any split by name: train, dev, eval (the secondary set), primary, or confirm (the follow-up's set)."""
    if split == "confirm":
        from .confirm import load_confirm

        return load_confirm()
    return load_primary() if split == SPLIT else S.load_split(split)


def verify_split_lock(split: str) -> str | None:
    """The lock check for a split that has one (eval and primary), else None."""
    if split == SPLIT:
        return verify_primary_lock()
    if split == "eval":
        return S.verify_eval_lock()
    if split == "confirm":
        from .confirm import verify_confirm_lock

        return verify_confirm_lock()
    return None


def stratum(scenario: dict) -> tuple[str, bool]:
    return scenario["outcome"], bool(scenario["fault"]["write_happened"])


def stratified_subset(scenarios: list[dict], limit: int, seed: int = 0) -> list[dict]:
    """`limit` scenarios spread evenly across (outcome, write happened) strata, the same ones every time for a seed.

    A stride over a list that is ordered by outcome picks only the cases that sit at its step positions (a stride of 2
    over alternating write / no-write calls keeps one kind only). This takes strata round-robin from a seeded shuffle,
    so every stratum is in the subset once the limit covers them. For monitoring only, never for choosing anything.
    """
    if limit <= 0 or limit >= len(scenarios):
        return list(scenarios)
    pools: dict[tuple[str, bool], list[dict]] = {}
    for sc in scenarios:
        pools.setdefault(stratum(sc), []).append(sc)
    rng = random.Random(f"{seed}:subset")
    for key in sorted(pools):
        pools[key].sort(key=lambda s: s["id"])
        rng.shuffle(pools[key])
    picked: list[dict] = []
    cursor = {k: 0 for k in pools}
    keys = sorted(pools)
    while len(picked) < limit:
        moved = False
        for k in keys:
            if cursor[k] < len(pools[k]) and len(picked) < limit:
                picked.append(pools[k][cursor[k]])
                cursor[k] += 1
                moved = True
        if not moved:
            break
    return sorted(picked, key=lambda s: s["id"])
