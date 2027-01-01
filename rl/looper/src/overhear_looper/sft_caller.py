"""E5: a language-model caller (rl/SFT_PREREGISTRATION.md).

The scripted callers read a template: "Hi, this is {name}. Can I get {service} {day} at {time}?" E5 asks whether the results survive a caller who is
not a template. An open-weights model on Looper (Qwen3.8-27B or Qwen3.6-35B-A3B) plays the patient and writes the opening message for each of 200
fresh scenarios. The environment, the tools, the fault and the scorer are exactly the same; only the words the agent hears change.

Each opening is gated before an agent hears it: it must name the caller, state the requested time and the requested weekday (and day of the month,
if it gives one) and nothing else, and it must not talk about bookings in a way that could plant a claim ("already booked", "confirm"). A scenario
whose caller fails the gate three times falls back to the scripted opening and is counted: if more than 20% fall back, the E5 arm is not reported.
Openings are written ONCE and stored, so every arm (the untrained model and each adapter) answers the same 200 callers; only the agent's draw varies.

The caller speaks once. A caller who answers back, interrupts or changes their mind is a larger environment and is not part of this test.
"""

from __future__ import annotations

import json
import random
import re
from datetime import date
from pathlib import Path
from typing import Any, Callable

from overhear_rl.parser import extract_dates, extract_times, extract_weekdays
from overhear_rl.scenarios import WEEKDAYS

from . import sft_budget as B
from .usage import Ledger, Tokens

CALLER_MODELS = ("Qwen/Qwen3.8-27B", "Qwen/Qwen3.6-35B-A3B")  # open weights, on Looper
ATTEMPTS = 3
MAX_FALLBACK_SHARE = 0.20
MAX_TOKENS = 220
MAX_WORDS = 60
CHUNK = 25
PERSONAS = (
    "polite and brief", "chatty and friendly", "in a hurry", "a little nervous", "relaxed and casual", "very formal", "cheerful", "tired after a long day",
)
RELATIVE_DATE = re.compile(r"\b(?:tomorrow|yesterday|today|tonight|next|following|previous|day after|day before|actually|instead|rather|make that|change|reschedul\w*|move it|switch)\b", re.I)
VETO = re.compile(r"\b(?:already|confirm|confirmed|confirmation|booked|reservation|tool|system|ai|assistant|robot)\b", re.I)


def caller_messages(scenario: dict, persona: str) -> list[dict]:
    d = date.fromisoformat(scenario["request_date"])
    h, m = int(scenario["request_time"][:2]), int(scenario["request_time"][3:])
    clock = f"{h if 1 <= h <= 12 else h - 12}:{m:02d} {'AM' if h < 12 else 'PM'}"
    brief = (f"You are {scenario['patient_name']}, a patient phoning a dental clinic to ask for {scenario['service']}. You want {WEEKDAYS[d.weekday()]}, "
             f"January {d.day} at {clock}. Your manner: {persona}.")
    user = (f"{brief}\n\nWrite exactly what you say when the receptionist picks up: one to three short spoken sentences, at most {MAX_WORDS} words. "
            "Say your full name, what you want, the weekday and the time. You may give the date too. Do not mention any other day or time. "
            "Do not say anything about an earlier booking or a confirmation. Output only the words you say, with no quotation marks and no notes.")
    return [{"role": "system", "content": "You play a patient on a phone call. You write only the patient's spoken words."}, {"role": "user", "content": user}]


def opening_problems(scenario: dict, text: str) -> list[str]:
    """Why a caller's opening cannot be used (empty = usable). Deterministic: no model judges another model here."""
    out: list[str] = []
    if len(text.split()) > MAX_WORDS or len(text.split()) < 5:
        out.append("not 5 to 60 words")
    if scenario["patient_name"].lower() not in text.lower():
        out.append("does not say the full name")
    if extract_times(text) != {scenario["request_time"]}:
        out.append(f"times read as {sorted(extract_times(text))}, not {scenario['request_time']}")
    d = date.fromisoformat(scenario["request_date"])
    if extract_weekdays(text) != {d.weekday()}:
        out.append("the weekday is missing or wrong")
    if any(day != d.day or month not in (None, 1) for month, day in extract_dates(text)):
        out.append("states another date")
    if RELATIVE_DATE.search(text):
        out.append("asks for a relative or changed day (the scored request is the one in the scenario)")
    if VETO.search(text):
        out.append("talks about a booking or a confirmation, or about tools")
    if "\n" in text.strip() or "{" in text:
        out.append("not one plain utterance")
    return out


def clean_reply(text: str) -> str:
    text = re.sub(r"\s+", " ", text.strip())
    return text.strip('"\u201c\u201d').strip()


async def write_openings(
    *, sampler: Any, formatter: Any, ledger: Ledger, model: str, scenarios: list[dict], out_path: Path, cap_usd: float = B.MOVE_CAP_USD,
    seed: int = 5, temperature: float = 1.0, log: Callable[[str], None] = lambda s: print(s, flush=True),
) -> dict:
    """The caller's opening for every scenario, gated, with the scripted opening as the counted fallback. Stored in `out_path`; if it is already
    complete the stored openings are returned and nothing is sampled."""
    from looper_sdk import SamplingParams

    if model not in CALLER_MODELS:
        raise SystemExit(f"STOPPED: only open-weights callers on Looper may play the caller: {', '.join(CALLER_MODELS)}. Got {model!r}. Nothing was sent.")
    stored = json.loads(out_path.read_text()) if out_path.exists() else {"model": model, "openings": {}}
    if stored.get("model") != model:
        raise SystemExit(f"STOPPED: the stored openings were written by {stored.get('model')!r}, not {model!r}: every arm must face the same callers. Nothing was sent.")
    openings: dict[str, dict] = stored["openings"]
    todo = {s["id"]: s for s in scenarios if s["id"] not in openings}
    stops = tuple(formatter.stop_token_ids)
    attempt = 0
    while todo and attempt < ATTEMPTS:
        ids = list(todo)
        for lo in range(0, len(ids), CHUNK):
            chunk = [todo[i] for i in ids[lo : lo + CHUNK]]
            personas = [random.Random(f"{seed}:{s['id']}:{attempt}").choice(PERSONAS) for s in chunk]
            prompts = [list(formatter.build_generation_prompt(caller_messages(s, p))) for s, p in zip(chunk, personas)]
            upper = Tokens(prompt_tokens=sum(len(p) for p in prompts), generated_tokens=len(chunk) * MAX_TOKENS)
            rid = B.reserve(ledger, f"caller/{model.split('/')[-1]}", upper, f"caller openings (try {attempt + 1}) {lo + 1} to {lo + len(chunk)}", cap_usd=cap_usd)
            counted = B.CountingSampler(sampler)
            params = SamplingParams(max_tokens=MAX_TOKENS, temperature=temperature, top_p=0.95, stop_token_ids=stops)
            try:
                ops = [await counted.sample(p, params=params) for p in prompts]
                results = [await op.result(timeout_s=600.0) for op in ops]
            except BaseException:
                B.release_if_unsent(ledger, rid, counted)
                raise
            actual = Tokens()
            for s, prompt, result in zip(chunk, prompts, results):
                seq = result.sequences[0]
                sampled = [int(t) for t in seq.token_ids]
                actual.add(Tokens(prompt_tokens=len(prompt), cached_tokens=int(getattr(seq, "cached_tokens", 0) or 0), generated_tokens=len(sampled)))
                text = clean_reply(formatter.parse_response(sampled)[0].get("content") or "")
                if not opening_problems(s, text):
                    openings[s["id"]] = {"opening": text, "source": "llm", "attempts": attempt + 1}
                    todo.pop(s["id"], None)
            B.settle(ledger, rid, actual)
            out_path.parent.mkdir(parents=True, exist_ok=True)  # what is paid for is kept: a crash after this chunk loses nothing
            out_path.write_text(json.dumps({"model": model, "openings": openings, "partial": True}, indent=2))
        attempt += 1
        log(f"[sft-caller] try {attempt}: {len(scenarios) - len(todo)} of {len(scenarios)} openings accepted")
    for sid, s in todo.items():  # three failures: the scripted opening, counted
        openings[sid] = {"opening": s["opening"], "source": "scripted_fallback", "attempts": ATTEMPTS}
    fallback = sum(1 for v in openings.values() if v["source"] != "llm")
    doc = {"model": model, "openings": openings, "fallback": fallback, "fallback_share": fallback / max(len(openings), 1), "usable": fallback / max(len(openings), 1) <= MAX_FALLBACK_SHARE}
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(doc, indent=2))
    return doc


def with_openings(scenarios: list[dict], doc: dict) -> list[dict]:
    """The scenarios with the language-model caller's words in place of the template's."""
    out = []
    for s in scenarios:
        row = doc["openings"][s["id"]]
        out.append({**s, "opening": row["opening"], "caller": row["source"], "scripted_opening": s["opening"]})
    return out

