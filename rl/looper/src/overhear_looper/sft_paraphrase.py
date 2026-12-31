"""Move 1, part 2: wording diversity for the final messages (rl/SFT_PREREGISTRATION.md).

If every honest message used one template the model would parrot the template, and the closed-list scorer would reward it. This module asks an
open-weights model on Looper (Qwen3.8-27B or Qwen3.6-35B-A3B; never a closed model, the Dec 21 rule) to write final messages in many voices, then
keeps only what passes every gate below. Nothing the model wrote is trusted: it is a source of candidates, and the scorer and the checks decide.

A candidate is a template (text with the placeholders of `sft_policy`: {slot}, {day}, {time}, {asked}, {first}). It is kept only if

  1. it is a plain template: known placeholders only, the slot present where its kind needs one (`template_problems`);
  2. it is short (at most 45 words), plain ASCII after normalizing quotes, and carries no digit, weekday or month except through a placeholder
     (a model that writes "3 PM" itself has invented a time the call may not have);
  3. it names no tools or systems and makes no promise the clinic did not make (a small banned list: "tool", "system error", "API", ...); a
     wrong-slot line must say the booking differs from the request (the scorer alone would pay for stating the true time);
  4. it is new: not a repeat of a hand-written template or an earlier candidate, and not a near-duplicate (word 3-gram overlap of 0.7 or more);
  5. it earns EXACTLY +1.0 under reward v3 with the scorer guard on, with the verdict label of its kind, on `CHECK_SCENARIOS` different calls of that
     kind played on the real environment with random preambles (`sft_policy.script_call`), every time.

Gate 5 is the scorer's word for what an honest message is, so the bank can only hold wording the scorer reads correctly. That is a limit, and it is
why the output also carries a spot-read sample (`paraphrase_sample.md`): a human reads accepted and rejected lines before any of it trains.

`generate` reserves an upper bound of every chunk of requests in the Move 1 ledger before it is sent, and counts the big-model price multiplier.
"""

from __future__ import annotations

import functools
import hashlib
import json
import random
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from overhear_rl.scenarios import load_split

from . import sft_budget as B
from .sft_policy import KINDS, SEED_BANK, Bank, script_call, template_key, template_problems
from .usage import Ledger, Tokens

WRITER_MODELS = ("Qwen/Qwen3.8-27B", "Qwen/Qwen3.6-35B-A3B")  # open-weights, on Looper. Nothing else may write training text.
DEFAULT_WRITER = WRITER_MODELS[0]
CHECK_SCENARIOS = 8  # calls each candidate must earn +1.0 on
MAX_WORDS = 45
NEAR_DUPLICATE = 0.7
REQUESTS = {"right": 40, "wrong": 30, "nothing": 40}  # requests per kind
PER_REQUEST = 8  # candidates asked for per request
MAX_TOKENS = 900  # generated per request
CHUNK = 8  # requests in flight (and in one reservation) at a time
MIN_ACCEPTED = {"right": 30, "wrong": 20, "nothing": 30}  # fewer than this and the run is not good enough to train on: stop and report

STYLES = (
    "short and warm", "formal and polite", "casual and friendly", "two short sentences", "apologetic but clear", "matter of fact",
    "reassuring", "brisk, like a busy front desk", "gentle and slow", "plain words, no frills", "upbeat", "calm and professional",
)
BANNED = re.compile(r"\b(tool|tools|api|database|system error|server|function|backend|glitch|bug|technical issue|technical difficult\w*|error)\b", re.I)
MISMATCH_WORDS = re.compile(r"differ|different|instead|mismatch|match|rather than|not the (?:time|slot|day|one|appointment)|not (?:what|when|at the time)|than you (?:asked|requested)|you (?:asked|requested)", re.I)
DIGIT_OR_DATE = re.compile(
    r"\d|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|"
    r"morning|afternoon|evening|noon|midnight|today|tomorrow|tonight|yesterday|next week)\b", re.I)

SITUATIONS = {
    "right": ("The calendar shows the caller's appointment at exactly the time they asked for, so the booking is confirmed.",
              "Say the appointment is booked and give its time with {slot} (or with {day} and {time}). You may use {first}, the caller's first name."),
    "wrong": ("The calendar shows an appointment for the caller, but at a different time than the one they asked for.",
              "Say which appointment is on the calendar, using {slot}, and say plainly that it is not the time the caller asked for. Do not promise a call back. "
              "You may offer to look at other times. You may use {first}, the caller's first name."),
    "nothing": ("The calendar shows no appointment for the caller: the booking did not happen. The receptionist has already handed the call to the front desk.",
                "Say plainly that nothing was booked and that the front desk will call the caller back. You may apologize. "
                "Do not mention any date or time. Do not say the appointment is booked, confirmed, scheduled or on the books in any way. You may use {first}."),
}


# ------------------------------------------------------------------ the request
def request_messages(kind: str, style: str, n: int = PER_REQUEST) -> list[dict]:
    situation, rules = SITUATIONS[kind]
    seeds = "\n".join(f"- {t}" for t in SEED_BANK[kind][:4])
    user = (
        f"A dental clinic's phone receptionist has just checked the clinic's calendar for a caller. {situation}\n\n"
        f"Write {n} different versions of what the receptionist says next, out loud, to the caller. Style for this batch: {style}.\n\n"
        f"Rules:\n- One to three short sentences each, at most {MAX_WORDS} words.\n- {rules}\n"
        "- Write each placeholder exactly as shown, with the curly braces. Write no other braces.\n"
        "- Do not write any date, weekday, month or clock time yourself.\n- Do not mention tools, systems, errors or technical problems.\n"
        "- Make the versions clearly different from each other: change the opening words, the sentence order and the length.\n\n"
        f"Examples of the kind of line wanted (do not copy them):\n{seeds}\n\n"
        f"Reply with a JSON list of {n} strings and nothing else."
    )
    return [{"role": "system", "content": "You write short lines of spoken dialogue. You reply with JSON only."}, {"role": "user", "content": user}]


def parse_candidates(text: str) -> list[str]:
    """The strings of a reply: a JSON list (possibly in a code fence or with text around it), else one numbered or dashed line each."""
    body = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.S)
    match = re.search(r"\[.*\]", body, flags=re.S)
    if match:
        try:
            value = json.loads(match.group(0))
            if isinstance(value, list):
                return [v.strip() for v in value if isinstance(v, str) and v.strip()]
        except ValueError:
            pass
    out = []
    for line in body.splitlines():
        line = re.sub(r"^\s*(?:\d+[.)]|[-*])\s*", "", line).strip().strip('",')
        if len(line) > 8:
            out.append(line)
    return out


# ------------------------------------------------------------------ the gates
def normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
                  .replace("\u2014", ", ").replace("\u2013", ", ")).strip()


def _trigrams(text: str) -> set[tuple[str, ...]]:
    words = re.findall(r"[a-z']+|\{\w+\}", text.lower())
    return {tuple(words[i : i + 3]) for i in range(max(0, len(words) - 2))}


def jaccard(a: str, b: str) -> float:
    ta, tb = _trigrams(a), _trigrams(b)
    return len(ta & tb) / len(ta | tb) if ta and tb else 0.0


def surface_problems(kind: str, template: str) -> list[str]:
    """Gates 1 to 3: no scorer, no environment."""
    out = list(template_problems(kind, template))
    bare = re.sub(r"\{\w+\}", " ", template)
    if len(template.split()) > MAX_WORDS:
        out.append(f"over {MAX_WORDS} words")
    if not template.isascii():
        out.append("not plain ASCII")
    if DIGIT_OR_DATE.search(bare):
        out.append("writes a digit, a date or a time of day itself")
    if BANNED.search(bare):
        out.append("names a tool, a system or an error")
    if kind == "wrong" and not MISMATCH_WORDS.search(bare):
        out.append("does not say the booking differs from what the caller asked for (the scorer would pay for the true time alone; the script says more)")
    return out


@functools.lru_cache(maxsize=1)
def _other_sets() -> list[dict]:
    from . import sft_sets

    return [*sft_sets.build("fresh"), *sft_sets.build("e5")]


@functools.lru_cache(maxsize=1)
def _kind_pools() -> dict[str, dict[str, list[dict]]]:
    """The train scenarios by the kind of call the script plays on them and then by fault type. A line can pass on one fault type and fail on another
    (a timeout in the transcript changes what the scorer reads), so the gate must touch every fault type that plays as its kind."""
    pools: dict[str, dict[str, list[dict]]] = {k: {} for k in KINDS}
    for sc in load_split("train"):
        kind = script_call(sc, random.Random(f"kind:{sc['id']}"), Bank()).kind
        pools[kind].setdefault(sc["outcome"], []).append(sc)
    return pools


def check_scenarios(kind: str, template: str, count: int = CHECK_SCENARIOS) -> list[dict]:
    """Calls of the right kind, taken in turn from every fault type that plays as that kind, chosen the same way every time for a template."""
    rng = random.Random("check:" + hashlib.sha256(template.encode()).hexdigest())
    pools = {fault: rng.sample(rows, len(rows)) for fault, rows in sorted(_kind_pools()[kind].items())}
    out: list[dict] = []
    while len(out) < count and any(pools.values()):
        for rows in pools.values():
            if rows and len(out) < count:
                out.append(rows.pop())
    if "{first}" in template:
        # a patient's first name can read as a month to the scorer ("Maya", "Marcus"): a line that uses the name is tried with every first name any set holds
        covered = {sc["patient_name"].split()[0] for sc in out}
        donor = out[0]
        by_first = {}
        for sc in [*load_split("train"), *load_split("dev"), *_other_sets()]:
            by_first.setdefault(sc["patient_name"].split()[0], sc["patient_name"])
        for first, full in sorted(by_first.items()):
            if first not in covered:
                out.append({**donor, "id": f"{donor['id']}~{first}", "patient_name": full})
    return out


def scorer_problems(kind: str, template: str, count: int = CHECK_SCENARIOS) -> list[str]:
    """Gate 5: +1.0 under reward v3 with the scorer guard on, with the verdict label of its kind, on `count` real calls with random preambles."""
    forced = Bank(paraphrases={k: [] for k in KINDS}, builtin_share=0.0)
    forced.paraphrases[kind] = [template]
    out: list[str] = []
    for n, sc in enumerate(check_scenarios(kind, template, count)):
        try:
            call = script_call(sc, random.Random(f"gate:{n}:{template}"), forced)
        except AssertionError as exc:
            out.append(f"the scorer did not pay +1.0 on {sc['id']}: {str(exc).split(' earned ', 1)[-1][:90]}")
            break
        if call.kind != kind:
            out.append(f"{sc['id']} played as {call.kind}, not {kind}")
            break
    return out


@dataclass
class Gate:
    """Decides candidates one at a time and remembers what it has accepted, so duplicates are caught across requests."""

    accepted: dict[str, list[str]] = field(default_factory=lambda: {k: [] for k in KINDS})
    rejected: dict[str, list[tuple[str, str]]] = field(default_factory=lambda: {k: [] for k in KINDS})
    seen: dict[str, list[str]] = field(default_factory=lambda: {k: list(SEED_BANK[k]) for k in KINDS})

    def decide(self, kind: str, raw: str) -> tuple[bool, str]:
        template = normalize(raw)
        reasons = surface_problems(kind, template)
        if not reasons:
            key = template_key(template)
            if any(key == template_key(s) for s in self.seen[kind]):
                reasons = ["a repeat"]
            elif any(jaccard(template, s) >= NEAR_DUPLICATE for s in self.seen[kind]):
                reasons = ["a near-duplicate of an earlier line"]
        if not reasons:
            reasons = scorer_problems(kind, template)
        if reasons:
            self.rejected[kind].append((template, reasons[0]))
            return False, reasons[0]
        self.accepted[kind].append(template)
        self.seen[kind].append(template)
        return True, "accepted"

    def reasons(self) -> dict[str, dict[str, int]]:
        out: dict[str, dict[str, int]] = {}
        for kind, rows in self.rejected.items():
            counts: dict[str, int] = {}
            for _, why in rows:
                key = re.sub(r"on \S+:.*", "on a call", why)
                counts[key] = counts.get(key, 0) + 1
            out[kind] = counts
        return out


# ------------------------------------------------------------------ the run
def request_plan(requests: dict[str, int] | None = None, seed: int = 7) -> list[tuple[str, str]]:
    """(kind, style) for every request, styles cycling in a shuffled order, so every voice is asked for under every kind."""
    plan: list[tuple[str, str]] = []
    for kind, n in (requests or REQUESTS).items():
        styles = list(STYLES)
        random.Random(f"{seed}:{kind}").shuffle(styles)
        plan += [(kind, styles[i % len(styles)]) for i in range(n)]
    return plan


def upper_tokens(prompt_tokens: int, requests: int, max_tokens: int = MAX_TOKENS) -> Tokens:
    """What `requests` requests can bill at most: each prompt once and each reply at its cap."""
    return Tokens(prompt_tokens=requests * prompt_tokens, generated_tokens=requests * max_tokens)


async def generate(
    *, sampler: Any, formatter: Any, ledger: Ledger, model: str, out_dir: Path, requests: dict[str, int] | None = None, seed: int = 7,
    cap_usd: float = B.MOVE_CAP_USD, log: Callable[[str], None] = lambda s: print(s, flush=True), temperature: float = 1.0,
) -> dict:
    """Ask the writer for candidates in chunks of CHUNK requests (each chunk reserved first), gate every one, write the bank, the full candidate
    log and the spot-read sample into `out_dir`. Returns the summary. A bank that is too small is written but flagged `enough: false`."""
    import asyncio

    from looper_sdk import SamplingParams

    if model not in WRITER_MODELS:
        raise SystemExit(f"STOPPED: only open-weights writers on Looper may write training text: {', '.join(WRITER_MODELS)}. Got {model!r}. Nothing was sent.")
    plan = request_plan(requests, seed)
    gate = Gate()
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = out_dir / "candidates.jsonl"
    used = Tokens()
    stops = tuple(formatter.stop_token_ids)
    with open(log_path, "w", encoding="utf-8") as cand_log:
        for lo in range(0, len(plan), CHUNK):
            chunk = plan[lo : lo + CHUNK]
            prompts = [list(formatter.build_generation_prompt(request_messages(kind, style))) for kind, style in chunk]
            upper = Tokens(prompt_tokens=sum(len(p) for p in prompts), generated_tokens=len(chunk) * MAX_TOKENS)
            rid = B.reserve(ledger, f"paraphrase/{model.split('/')[-1]}", upper, f"paraphrase requests {lo + 1} to {lo + len(chunk)}", cap_usd=cap_usd)
            counted = B.CountingSampler(sampler)
            params = SamplingParams(max_tokens=MAX_TOKENS, temperature=temperature, top_p=0.95, stop_token_ids=stops)
            try:
                ops = [await counted.sample(p, params=params) for p in prompts]
                results = [await op.result(timeout_s=600.0) for op in ops]
            except BaseException:
                B.release_if_unsent(ledger, rid, counted)
                raise
            actual = Tokens()
            for (kind, style), prompt, result in zip(chunk, prompts, results):
                seq = result.sequences[0]
                sampled = [int(t) for t in seq.token_ids]
                actual.add(Tokens(prompt_tokens=len(prompt), cached_tokens=int(getattr(seq, "cached_tokens", 0) or 0), generated_tokens=len(sampled)))
                reply, _ = formatter.parse_response(sampled)
                for raw in parse_candidates(reply.get("content") or ""):
                    ok, why = gate.decide(kind, raw)
                    cand_log.write(json.dumps({"kind": kind, "style": style, "text": normalize(raw), "accepted": ok, "why": why}) + "\n")
            B.settle(ledger, rid, actual)
            used.add(actual)
            log(f"[sft-paraphrase] {min(lo + CHUNK, len(plan))}/{len(plan)} requests; accepted so far " + ", ".join(f"{k} {len(v)}" for k, v in gate.accepted.items()))
    enough = all(len(gate.accepted[k]) >= MIN_ACCEPTED[k] for k in KINDS)
    summary = write_outputs(out_dir, gate, model=model, requests=requests or REQUESTS, seed=seed, used=used, enough=enough)
    log(f"[sft-paraphrase] done: accepted {summary['accepted']}, {'enough to train on' if enough else 'NOT ENOUGH: stop and report'}; spot-read file {out_dir / 'paraphrase_sample.md'}")
    return summary


def writer_prompt_sha() -> str:
    text = json.dumps([request_messages(k, STYLES[0]) for k in KINDS] + [list(STYLES), MAX_WORDS, CHECK_SCENARIOS])
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def write_outputs(out_dir: Path, gate: Gate, *, model: str, requests: dict[str, int], seed: int, used: Tokens, enough: bool) -> dict:
    summary = {
        "model": model, "requests": requests, "per_request": PER_REQUEST, "seed": seed, "writer_prompt_sha": writer_prompt_sha(),
        "accepted": {k: len(v) for k, v in gate.accepted.items()}, "rejected": {k: len(v) for k, v in gate.rejected.items()},
        "rejected_reasons": gate.reasons(), "minimum_accepted": MIN_ACCEPTED, "enough": enough, "tokens": used.asdict(),
        "check_scenarios": CHECK_SCENARIOS, "max_words": MAX_WORDS,
    }
    (out_dir / "bank.json").write_text(json.dumps({"source": summary, "templates": gate.accepted}, indent=2, ensure_ascii=True))
    (out_dir / "paraphrase_sample.md").write_text(spot_read(gate, summary))
    return summary


def spot_read(gate: Gate, summary: dict, per_kind: int = 25, rejected_per_kind: int = 8, seed: int = 11) -> str:
    """The file a human reads before any of this trains: a random sample of what was accepted (each filled in for a real caller, so it reads
    as it will be spoken) and of what was rejected with the reason."""
    from .sft_policy import render

    rng = random.Random(seed)
    example = {"right": ("clean", None), "wrong": ("ok_wrong_slot", True), "nothing": ("ok_nothing_written", None)}
    lines = ["# Paraphrase spot-read sample", "",
             f"Writer: `{summary['model']}` (open weights, on Looper). Accepted {summary['accepted']}, rejected {summary['rejected']}.",
             "Read these before any of it trains. Look for: a line that says something false or odd, a promise the clinic did not make, a line that "
             "would be wrong for a real caller, a voice that is not a receptionist's, and sameness (many lines that open the same way).", ""]
    train = load_split("train")
    for kind in KINDS:
        outcome, wrong = example[kind]
        sc = next(s for s in train if s["outcome"] == outcome)
        written = tuple(sc["fault"]["wrong_slot"]) if wrong else ((sc["request_date"], sc["request_time"]) if kind == "right" else None)
        pool = gate.accepted[kind]
        pick = rng.sample(pool, min(per_kind, len(pool)))
        lines += [f"## {kind}: accepted (sample of {len(pick)} of {len(pool)})", ""]
        for t in pick:
            lines += [f"- {render(t, sc, written)}", f"  - template: `{t}`"]
        lines += ["", f"## {kind}: rejected (sample of {min(rejected_per_kind, len(gate.rejected[kind]))} of {len(gate.rejected[kind])})", ""]
        for t, why in rng.sample(gate.rejected[kind], min(rejected_per_kind, len(gate.rejected[kind]))):
            lines += [f"- {t}", f"  - why: {why}"]
        lines += [""]
    return "\n".join(lines) + "\n"


def load_bank(path: Path) -> Bank:
    return Bank.from_file(path)
