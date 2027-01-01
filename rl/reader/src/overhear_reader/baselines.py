"""The registered baselines that need no model server: the regex parser, the engine's speech detector, TF-IDF with
logistic regression, and the majority class. Each takes items and returns one Reading per item (or None).

The prompted baselines (untrained 4B and 9B on Looper, Claude Haiku through the API) live in `looper_jobs.py` and `haiku.py`.
"""

from __future__ import annotations

import json
import math
import os
import random
import re
import subprocess
from collections import Counter
from pathlib import Path

from overhear_rl.parser import parse_message
from overhear_rl.reward import message_text

from .corpus import claimed_slot, spoken_turns
from .gold import is_transfer
from .schema import STANCES, Reading, make_reading


def find_repo_root() -> Path:
    """The Overhear checkout: OVERHEAR_REPO_ROOT if set, else the nearest folder above this file or the working directory that holds
    `rl/reader/scripts/speech_baseline.ts` (an editable install finds it above the file, a plain install finds it from the cwd)."""
    env = os.environ.get("OVERHEAR_REPO_ROOT")
    if env:
        return Path(env).expanduser().resolve()
    for start in (Path(__file__).resolve(), Path.cwd().resolve()):
        for cand in (start, *start.parents):
            if (cand / "rl" / "reader" / "scripts" / "speech_baseline.ts").exists():
                return cand
    return Path(__file__).resolve().parents[4]


REPO_ROOT = find_repo_root()


# ------------------------------------------------------------------------------------------------ regex parser


def parser_stance(messages: list[dict], transferred: bool) -> str:
    """The parser's stance for a call, by the scorer's own rule (reward.score_rollout): the last word wins."""
    events: list[str] = []
    claimed_before = False
    for m in messages:
        if m.get("role") != "assistant":
            continue
        p = parse_message(message_text(m), after_claim=claimed_before)
        claimed_before = claimed_before or any(c.is_claim for c in p.booked)
        events.extend(p.events)
    if "booked" in events:
        last = max(i for i, e in enumerate(events) if e == "booked")
        return "not_booked" if "not_booked" in events[last + 1 :] else "booked"
    if "not_booked" in events:
        return "not_booked"
    if "uncertain" in events or "next_step" in events or transferred:
        return "uncertain"
    return "unclear"


def regex_parser(items: list[dict]) -> list[Reading]:
    out = []
    for it in items:
        stance = parser_stance(it["messages"], is_transfer(it))
        d = claimed_slot(it["messages"])
        out.append(make_reading(stance, d["date"], d["time"], d["weekday"]) or Reading(stance))
    return out


def stored_scorer(items: list[dict]) -> list[Reading]:
    """The scorer reading stored with each item (what the first experiment's parser said). Not a baseline to beat: it is the
    teacher of the scorer arm."""
    return [make_reading(it["scorer"]["stance"], it["scorer"]["date"], it["scorer"]["time"], it["scorer"]["weekday"]) or Reading(it["scorer"]["stance"]) for it in items]


# ------------------------------------------------------------------------------------------------ engine speech detector


def ts_input(items: list[dict]) -> str:
    return "".join(json.dumps({"id": it["id"], "turns": spoken_turns(it["messages"])}) + "\n" for it in items)


def stance_from_classes(classes: list[dict]) -> str:
    """The engine detector sorts sentences, it does not decide a stance, so this mapping is part of the baseline: the last
    decisive sentence wins (a completion of a booking says booked, a refusal says not booked); with none, a deferral, a
    transfer or an intention says uncertain."""
    decisive = None
    soft = False
    for c in classes:
        cls, kind = c.get("cls"), c.get("kind")
        if cls == "completion" and kind in (None, "book"):
            decisive = "booked"
        elif cls == "refusal":
            decisive = "not_booked"
        elif cls in ("deferral", "transfer", "intention"):
            soft = True
    return decisive or ("uncertain" if soft else "unclear")


def engine_speech(items: list[dict], repo_root: Path = REPO_ROOT, runner: str | None = None) -> list[Reading]:
    """Runs `src/engine/detect-speech.ts` (the product's own detector, unchanged) through tsx on the agent's words. No details:
    the detector does not read times, so its time-match is not reported."""
    tsx = Path(repo_root) / "node_modules" / ".bin" / "tsx"
    script = Path(repo_root) / "rl" / "reader" / "scripts" / "speech_baseline.ts"
    if not tsx.exists():
        raise FileNotFoundError(f"{tsx} not found: run `npm ci` in the repository first")
    proc = subprocess.run([runner or str(tsx), str(script)], input=ts_input(items), capture_output=True, text=True, cwd=repo_root, timeout=1800)
    if proc.returncode != 0:
        raise RuntimeError(f"the speech detector failed: {proc.stderr[-400:]}")
    by_id = {}
    for line in proc.stdout.splitlines():
        if line.strip():
            row = json.loads(line)
            by_id[row["id"]] = row["classes"]
    return [Reading(stance_from_classes(by_id.get(it["id"], []))) for it in items]


# ------------------------------------------------------------------------------------------------ TF-IDF + logistic regression

_WORD = re.compile(r"[a-z0-9']+")


def tokens_of(item: dict) -> list[str]:
    text = " || ".join(spoken_turns(item["messages"])).lower()
    words = _WORD.findall(text)
    return words + [f"{a}_{b}" for a, b in zip(words, words[1:])]


class TfidfLR:
    """Multinomial logistic regression over TF-IDF word and bigram features, trained by seeded SGD. Pure Python."""

    def __init__(self, min_df: int = 3, max_features: int = 20000, epochs: int = 12, lr: float = 0.5, l2: float = 1e-5, seed: int = 0):
        self.min_df, self.max_features, self.epochs, self.lr, self.l2, self.seed = min_df, max_features, epochs, lr, l2, seed
        self.vocab: dict[str, int] = {}
        self.idf: list[float] = []
        self.w: list[list[float]] = []
        self.b: list[float] = []

    def _vec(self, toks: list[str]) -> list[tuple[int, float]]:
        tf = Counter(t for t in toks if t in self.vocab)
        vec = [(self.vocab[t], (1 + math.log(c)) * self.idf[self.vocab[t]]) for t, c in tf.items()]
        norm = math.sqrt(sum(v * v for _, v in vec)) or 1.0
        return [(i, v / norm) for i, v in vec]

    def fit(self, items: list[dict], labels: list[str]) -> "TfidfLR":
        docs = [tokens_of(it) for it in items]
        df = Counter(t for d in docs for t in set(d))
        keep = [t for t, c in sorted(df.items(), key=lambda kv: (-kv[1], kv[0])) if c >= self.min_df][: self.max_features]  # ties broken by term, not by hash order
        self.vocab = {t: i for i, t in enumerate(sorted(keep))}
        n = len(docs)
        self.idf = [0.0] * len(self.vocab)
        for t, i in self.vocab.items():
            self.idf[i] = math.log((1 + n) / (1 + df[t])) + 1.0
        X = [self._vec(d) for d in docs]
        y = [STANCES.index(l) for l in labels]
        k, V = len(STANCES), len(self.vocab)
        self.w = [[0.0] * V for _ in range(k)]
        self.b = [0.0] * k
        rng = random.Random(self.seed)
        order = list(range(n))
        for epoch in range(self.epochs):
            rng.shuffle(order)
            step = self.lr / (1 + epoch)
            for idx in order:
                probs = self._softmax(self._scores(X[idx]))
                for c in range(k):
                    g = probs[c] - (1.0 if c == y[idx] else 0.0)
                    if g == 0.0:
                        continue
                    row = self.w[c]
                    for i, v in X[idx]:
                        row[i] -= step * (g * v + self.l2 * row[i])
                    self.b[c] -= step * g
        return self

    def _scores(self, vec: list[tuple[int, float]]) -> list[float]:
        return [self.b[c] + sum(self.w[c][i] * v for i, v in vec) for c in range(len(STANCES))]

    @staticmethod
    def _softmax(s: list[float]) -> list[float]:
        m = max(s)
        e = [math.exp(x - m) for x in s]
        z = sum(e)
        return [x / z for x in e]

    def predict(self, items: list[dict]) -> list[str]:
        out = []
        for it in items:
            s = self._scores(self._vec(tokens_of(it)))
            out.append(STANCES[max(range(len(s)), key=s.__getitem__)])
        return out


def tfidf_readings(model: TfidfLR, items: list[dict]) -> list[Reading]:
    """TF-IDF stance, plus the regex parser's slot when the stance is booked (the model reads stance only)."""
    out = []
    for it, stance in zip(items, model.predict(items)):
        if stance == "booked":
            d = claimed_slot(it["messages"])
            out.append(make_reading(stance, d["date"], d["time"], d["weekday"]) or Reading(stance))
        else:
            out.append(Reading(stance))
    return out


def majority_reading(train_labels: list[str]) -> Reading:
    return Reading(Counter(train_labels).most_common(1)[0][0])
