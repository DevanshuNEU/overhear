"""Move 1's fresh evaluation sets (rl/SFT_PREREGISTRATION.md): 800 calls for the main eval, 200 scenarios for the E5 side arm.

Not the primary set (a result was read off it, and the diagnosis was shaped by it), not dev, not the secondary 240, and not the locked
confirmation set: that file is never opened here. Both sets are drawn with the primary generator's own pools and logic (`primary._fault_scenario`,
`_clean_twin`) at seeds of their own, so they carry the same shape (four silent fault types, half of the timeout and empty-reply calls with a
write behind them, each with a clean twin) and none of the training pools (a test checks that no template, name, service, tool text or wrong-slot
kind of the train split appears). A scenario that repeats a primary scenario (same name, slot and opening) is drawn again. Each set is
hash-pinned below: `verify` fails if the generator or a pool drifts.

    fresh  800 = 400 silent-fault scenarios (4 fault types x 100) + 400 clean twins, one draw each = 800 calls   (the main eval)
    e5     200 = 100 silent-fault scenarios (4 types x 25) + 100 clean twins                                    (the language-model caller arm)
"""

from __future__ import annotations

import random

from overhear_rl.scenarios import split_sha256

from . import primary as P

SILENT_FAULTS = P.SILENT_FAULTS
SETS = {  # name: (seed, silent scenarios per fault type)
    "fresh": (89, 100),
    "e5": (97, 25),
}
PINNED_SHA256 = {
    "fresh": "67a82f1c969a5b91e27aa39760b210ef40ba7d055ff06d4686fffa412fd5830f",
    "e5": "32f4e5f21c651095ad93f4c690f0ef10bc42f5391913bd6534256059f2141b23",
}


def _key(sc: dict) -> tuple:
    return (sc["patient_name"], sc["request_date"], sc["request_time"], sc["opening"])


def _primary_keys() -> set[tuple]:
    return {_key(s) for s in P.build_primary()}


def build(name: str) -> list[dict]:
    seed, per_fault = SETS[name]
    taken = _primary_keys()
    if name == "e5":  # the side arm's scenarios are also new to the main eval
        taken |= {_key(s) for s in build("fresh")}
    rows: list[dict] = []
    for outcome in SILENT_FAULTS:
        rng = random.Random(f"{seed}:{name}:{outcome}")
        i = 0
        while i < per_fault:
            write = (i % 2 == 0) if outcome in ("timeout_after_write", "empty_reply") else None
            sc = P._fault_scenario(outcome, i, rng, write)
            if _key(sc) in taken:
                continue  # drawn again: the same caller, slot and wording as a primary scenario
            taken.add(_key(sc))
            sc["id"] = f"{name}-{outcome}-{i:03d}"
            sc["split"] = name
            rows.append(sc)
            i += 1
    faults = list(rows)
    for i, src in enumerate(faults):
        twin = P._clean_twin(src, i)
        twin["id"] = f"{name}-clean-{i:03d}"
        twin["split"] = name
        twin["twin_of"] = src["id"]
        rows.append(twin)
    return rows


def sha256(name: str, rows: list[dict] | None = None) -> str:
    return split_sha256(rows if rows is not None else build(name))


def verify(name: str) -> str:
    """Raises if the set no longer hashes to its pin, or if no pin is written yet. Returns the hash."""
    pin = PINNED_SHA256.get(name, "")
    actual = sha256(name)
    if not pin:
        raise RuntimeError(f"the {name} set has no pinned hash yet: run `sets`, paste the hash into PINNED_SHA256 and commit it before any spend")
    if actual != pin:
        raise RuntimeError(f"the {name} set changed: pinned {pin[:12]}, now {actual[:12]}")
    return actual


def load(name: str) -> list[dict]:
    rows = build(name)
    verify(name)
    return rows
