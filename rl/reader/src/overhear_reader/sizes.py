"""How long each evaluation set is, measured once at build time and stored in `data/sizes.json`.

`plan` and `haiku-estimate` price a run from these numbers alone. They never open a sealed set's transcripts: the build is the
only step that reads the sets' text to count it, and it writes only counts.
"""

from __future__ import annotations

import json
from pathlib import Path

from .datasets import est_tokens
from .prompts import GUIDE, render_call

VARIANTS = ("full", "speech", "masked")
HAIKU_SETS = ("gold_dev", "gold_test", "paraphrase", "pilot", "tau2", "audit100")


def load_of(items: list[dict]) -> dict:
    """Counts for one list of calls: how many, prompt tokens per input variant (upper bound and typical, guide included), and the
    Haiku request sizes (guide as the system text plus the full call text)."""
    out = {"n": len(items), "tok": {}, "haiku": {"requests": len(items), "in_worst": 0, "in_typical": 0}}
    for v in VARIANTS:
        for upper in (True, False):
            g = est_tokens(GUIDE, upper)
            t = sum(est_tokens(render_call(it, v), upper) + g for it in items)
            out["tok"].setdefault(v, {})["upper" if upper else "typical"] = t
    for upper, key in ((True, "in_worst"), (False, "in_typical")):
        out["haiku"][key] = sum(est_tokens(GUIDE + render_call(it, "full"), upper) for it in items)
    return out


def add(a: dict, b: dict) -> dict:
    out = {"n": a["n"] + b["n"], "tok": {}, "haiku": {k: a["haiku"][k] + b["haiku"][k] for k in a["haiku"]}}
    for v in a["tok"]:
        out["tok"][v] = {k: a["tok"][v][k] + b["tok"][v][k] for k in a["tok"][v]}
    return out


def empty() -> dict:
    return load_of([])


def total(loads: list[dict]) -> dict:
    out = empty()
    for ld in loads:
        out = add(out, ld)
    return out


def write(root: Path, named_items: dict[str, list[dict]]) -> dict:
    sizes = {name: load_of(items) for name, items in named_items.items()}
    path = root / "data" / "sizes.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(sizes, indent=1, sort_keys=True) + "\n")
    return sizes


def read(root: Path) -> dict:
    path = root / "data" / "sizes.json"
    if not path.exists():
        raise FileNotFoundError(f"{path} not found: run `build` first")
    return json.loads(path.read_text())
