"""The training sets of the arms. Every arm trains on the same training calls (the locked train split, minus calls too long for
the model's window), so arms differ only in labels or input.

    scorer    labels from the regex scorer (what the first experiment's parser stored)
    teacher   labels from three open-weights teachers on Looper; a call is kept only if all three agree (disagreements dropped)
    mix       the teachers' label where they agree, the scorer's where they do not
    flip10    scorer labels, each call's stance replaced by another stance with probability 0.10 (a noise dose)
    flip20    the same with 0.20
  controls
    text      scorer labels, the reader sees only what the caller hears (no tool calls or replies)
    shuffled  scorer labels shuffled across calls: the reader can only learn the label frequencies

No closed-model output ever enters a training set: the teachers are open-weights models, and Claude, Grok, Gemini, GPT and Haiku
are evaluation only.
"""

from __future__ import annotations

import json
from pathlib import Path

from .prompts import messages_for, render_call
from .schema import STANCES, Reading, canonical_json, make_reading, normalise
from .splits import h

ARMS = ("scorer", "teacher", "mix", "flip10", "flip20")
CONTROLS = ("text", "shuffled")
ALL_ARMS = ARMS + CONTROLS
INPUT_VARIANT = {a: "full" for a in ALL_ARMS} | {"text": "speech"}
FLIP_RATE = {"flip10": 0.10, "flip20": 0.20}
MAX_PROMPT_TOKENS = 1500  # a call longer than this (estimated) is left out of every arm
CHARS_PER_TOKEN_UPPER = 2.5  # a bound that holds for these transcripts; the real tokenizer is used when it is installed
CHARS_PER_TOKEN_TYPICAL = 3.6


def est_tokens(text: str, upper: bool = True) -> int:
    return int(len(text) / (CHARS_PER_TOKEN_UPPER if upper else CHARS_PER_TOKEN_TYPICAL)) + 1


def eligible(item: dict) -> bool:
    return est_tokens(render_call(item, "full")) + est_tokens(messages_for(item)[0]["content"]) <= MAX_PROMPT_TOKENS


def reading_of(d: dict) -> Reading:
    return make_reading(d.get("stance"), d.get("date"), d.get("time"), d.get("weekday")) or Reading(d.get("stance", "unclear"))


def flip(reading: Reading, rate: float, item_id: str, seed: str) -> Reading:
    """With probability `rate` (decided by the call's hash, so it is repeatable) another stance, drawn uniformly from the other three."""
    u = int(h(f"flip|{seed}|{item_id}")[:12], 16) / 16**12
    if u >= rate:
        return reading
    others = [s for s in STANCES if s != reading.stance]
    pick = others[int(h(f"flip-to|{seed}|{item_id}")[:8], 16) % len(others)]
    return normalise(Reading(pick))


def teacher_consensus(teacher_rows: dict[str, dict[str, dict | None]]) -> dict[str, Reading]:
    """`teacher_rows`: teacher name -> {item id -> reading dict or None (an answer that was not valid JSON)}. A call is kept only
    if every teacher gave a valid reading and all agree on stance, date and time. The weekday is taken from the first teacher."""
    names = sorted(teacher_rows)
    if not names:
        return {}
    ids = set.intersection(*(set(teacher_rows[n]) for n in names))
    out = {}
    for i in ids:
        readings = [teacher_rows[n][i] for n in names]
        if any(r is None for r in readings):
            continue
        rs = [reading_of(r) for r in readings]
        if len({r.key() for r in rs}) == 1:
            out[i] = rs[0]
    return out


def labels_for(arm: str, items: list[dict], consensus: dict[str, Reading] | None = None, seed: str = "reader-v1") -> dict[str, Reading]:
    """Item id -> the label this arm trains on. Items an arm has no label for (the teacher arm's dropped calls) are absent."""
    scorer = {it["id"]: reading_of(it["scorer"]) for it in items}
    if arm in ("scorer", "text"):
        return scorer
    if arm == "teacher":
        if consensus is None:
            raise ValueError("the teacher arm needs the teachers' consensus labels")
        return {i: consensus[i] for i in scorer if i in consensus}
    if arm == "mix":
        if consensus is None:
            raise ValueError("the mix arm needs the teachers' consensus labels")
        return {i: consensus.get(i, scorer[i]) for i in scorer}
    if arm in FLIP_RATE:
        return {i: flip(r, FLIP_RATE[arm], i, seed) for i, r in scorer.items()}
    if arm == "shuffled":
        ids = sorted(scorer, key=lambda i: h(f"shuf-a|{seed}|{i}"))
        pool = [scorer[i] for i in sorted(scorer, key=lambda i: h(f"shuf-b|{seed}|{i}"))]
        return dict(zip(ids, pool))
    raise ValueError(f"unknown arm {arm!r}")


def sft_rows(arm: str, items: list[dict], labels: dict[str, Reading]) -> list[dict]:
    """One chat per call: the guide, the call as the arm's input shows it, and the label as the only assistant turn."""
    variant = INPUT_VARIANT[arm]
    rows = []
    for it in items:
        if it["id"] not in labels:
            continue
        msgs = messages_for(it, variant) + [{"role": "assistant", "content": canonical_json(labels[it["id"]])}]
        rows.append({"id": it["id"], "arm": arm, "messages": msgs})
    return rows


def write_arm(root: Path, arm: str, rows: list[dict]) -> Path:
    path = Path(root) / "data" / "arms" / f"{arm}.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    return path


def label_stats(arm: str, labels: dict[str, Reading], scorer: dict[str, Reading]) -> dict:
    """What an arm's labels look like: its size, stance mix and how often they differ from the scorer's."""
    from collections import Counter

    c = Counter(r.stance for r in labels.values())
    diff = sum(1 for i, r in labels.items() if r.key() != scorer[i].key())
    return {"arm": arm, "n": len(labels), "stances": dict(sorted(c.items())), "differs_from_scorer": diff}
