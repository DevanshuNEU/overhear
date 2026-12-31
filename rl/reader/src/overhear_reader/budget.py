"""Spend control for the reader study. Two separate meters, both with hard caps that no flag can raise.

LOOPER (tokens, ledger `~/overhear-reader/usage.json`): hard cap $30 of real Looper credit. The ledger is the follow-up's strict
ledger (`overhear_looper.usage.Ledger`): reservation before every request, settled with the real count, a failed step stays counted
until `reconcile`. Looper's prices are not public except the measured 4B rate, so every model has a planning price (4B: the
measured rate plus a margin; any larger model: four times that) and a spend step is refused when the ledger plus the step's
worst case would pass the cap. At most TWO Looper jobs run at once (two slot files); a third is refused.

CLAUDE API (Haiku only, ledger `~/overhear-reader/api_usage.json`): hard cap $5. `estimate` prints a token count and a dollar
estimate and sends nothing. `run` needs `--go`, re-prints the estimate, reserves the worst case before each request and stops at
the cap. The API key is read from ANTHROPIC_API_KEY and never printed, logged or stored.
"""

from __future__ import annotations

import fcntl
import json
import os
import time
from contextlib import contextmanager
from pathlib import Path

from overhear_looper.usage import Ledger, Tokens

ROOT = Path("~/overhear-reader").expanduser()

LOOPER_CAP_USD = 30.0  # hard
API_CAP_USD = 5.0  # hard
MAX_JOBS = 2

# --- Looper prices, dollars per million tokens (trained + prompt + generated; cached prompt tokens are inside prompt)
MEASURED_4B = 0.122  # the follow-up's measured rate on Qwen3.5-4B (394M tokens for $47.95)
PLANNING_4B = 0.15  # what the ledger charges for 4B: the measured rate plus about 20%
LARGER_MODEL_FACTOR_WORST = 4.0  # the plan: "assume up to four times the 4B price for any larger model" until one portal reading says otherwise
LARGER_MODEL_FACTOR_EXPECTED = 2.0  # a guess for the expected-cost column only; the cap never uses it

MODELS = {
    "qwen3.5-4b": "Qwen/Qwen3.5-4B",
    "qwen3.5-9b": "Qwen/Qwen3.5-9B",
    "qwen3.8-27b": "Qwen/Qwen3.8-27B",
    "qwen3.6-35b-a3b": "Qwen/Qwen3.6-35B-A3B",
    "muse-glimmer-30b": "meta-models/Muse-Glimmer-30B",
}
SLUG = {v: k for k, v in MODELS.items()}
TEACHERS = ("qwen3.8-27b", "qwen3.6-35b-a3b", "muse-glimmer-30b")
MAX_LORA_RANK = {"qwen3.5-4b": 32, "qwen3.5-9b": 128}


def price_planning(model_slug: str) -> float:
    return PLANNING_4B if model_slug == "qwen3.5-4b" else PLANNING_4B * LARGER_MODEL_FACTOR_WORST


def price_expected(model_slug: str) -> float:
    return MEASURED_4B if model_slug == "qwen3.5-4b" else MEASURED_4B * LARGER_MODEL_FACTOR_EXPECTED


def label_model(label: str) -> str:
    """Ledger labels are '<kind>/<model slug>/<rest>'. The reconcile label is priced at the 4B planning rate it was created with."""
    parts = label.split("/")
    return parts[1] if len(parts) > 1 and parts[1] in MODELS else "qwen3.5-4b"


def tokens_usd(tokens: Tokens, price: float) -> float:
    return (tokens.train_tokens + tokens.prompt_tokens + tokens.generated_tokens) / 1e6 * price


def spent_usd(ledger: Ledger) -> float:
    """Settled spend plus the worst case of every open reservation, each at its model's planning price."""
    total = sum(tokens_usd(t, price_planning(label_model(label))) for label, t in ledger.totals.items())
    for r in ledger.reservations.values():
        t = Tokens(**{k: int(v) for k, v in r["tokens"].items()})
        total += tokens_usd(t, price_planning(label_model(r["label"])))
    return total


class BudgetStop(SystemExit):
    pass


def open_ledger(root: Path = ROOT) -> Ledger:
    root.mkdir(parents=True, exist_ok=True)
    return Ledger.initialize(root / "usage.json", progress_root=root)


def reserve(ledger: Ledger, label: str, tokens: Tokens, what: str, cap_usd: float = LOOPER_CAP_USD) -> str:
    """Write a reservation of `tokens` (an upper bound) under `label`, or raise BudgetStop. The cap is never above $30, whatever
    is passed. Two jobs may be open at once; a third is refused. The test and the write are one step under the ledger's lock."""
    cap = min(cap_usd, LOOPER_CAP_USD)
    if cap <= 0:
        raise BudgetStop("STOPPED: the spend cap must be above 0.")

    def decide(led: Ledger) -> None:
        if len(led.reservations) >= MAX_JOBS:
            raise BudgetStop(f"STOPPED: {len(led.reservations)} billed steps are already open (the limit is {MAX_JOBS}). Wait for one to finish, or if nothing is "
                             "running read the portal's cumulative spend and run `python -m overhear_reader reconcile --portal-usd <spent>`.")
        add = tokens_usd(tokens, price_planning(label_model(label)))
        now = spent_usd(led)
        if now + add > cap:
            raise BudgetStop(f"STOPPED: budget. ${now:.2f} is counted as spent (open reservations at their worst case) and {what} would add up to ${add:.2f}, "
                             f"past the ${cap:.2f} cap. Nothing was sent.")

    return ledger.reserve(label, tokens, check=decide)


def settle(ledger: Ledger, rid: str, actual: Tokens) -> None:
    ledger.settle(rid, actual)


@contextmanager
def job_slot(root: Path = ROOT):
    """One of two slots. A Looper job holds a slot for its whole life; a third job finds both taken and is refused."""
    root.mkdir(parents=True, exist_ok=True)
    handles = []
    got = None
    try:
        for n in range(MAX_JOBS):
            fh = open(root / f"job-slot-{n}.lock", "w")
            handles.append(fh)
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                got = n
                break
            except OSError:
                continue
        if got is None:
            raise BudgetStop(f"STOPPED: {MAX_JOBS} Looper jobs are already running. At most {MAX_JOBS} at once; wait for one to finish.")
        yield got
    finally:
        for fh in handles:
            try:
                fcntl.flock(fh, fcntl.LOCK_UN)
            except OSError:
                pass
            fh.close()


def reexec_under_caffeinate(argv: list[str]) -> None:
    """Spend commands run under `caffeinate` so a sleeping laptop does not end a Looper session (60 s of silence ends it). If
    caffeinate is missing the command goes on with a warning."""
    if os.environ.get("OVERHEAR_READER_CAFFEINATED"):
        return
    import shutil
    import sys

    path = shutil.which("caffeinate")
    if not path:
        print("warning: caffeinate not found; keep the laptop awake while this runs", flush=True)
        return
    os.environ["OVERHEAR_READER_CAFFEINATED"] = "1"
    os.execv(path, [path, "-dimsu", sys.executable, "-m", "overhear_reader", *argv])


# ------------------------------------------------------------------------------------------------ the Claude API meter


class ApiLedger:
    """Dollars, not tokens: the Haiku step is small and billed per token at two prices. Reservations are written before a request
    and replaced by the real usage the response reports; a request that failed after sending keeps its worst case counted."""

    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def _locked(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path.with_name(self.path.name + ".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                doc = json.loads(self.path.read_text()) if self.path.exists() else {"settled_usd": 0.0, "reservations": {}, "requests": 0}
                yield doc
                tmp = self.path.with_name(self.path.name + ".tmp")
                tmp.write_text(json.dumps(doc, indent=2))
                os.replace(tmp, self.path)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def spent(self) -> float:
        if not self.path.exists():
            return 0.0
        doc = json.loads(self.path.read_text())
        return float(doc["settled_usd"]) + sum(float(v) for v in doc["reservations"].values())

    def reserve(self, worst_usd: float, cap_usd: float = API_CAP_USD) -> str:
        cap = min(cap_usd, API_CAP_USD)
        with self._locked() as doc:
            now = float(doc["settled_usd"]) + sum(float(v) for v in doc["reservations"].values())
            if now + worst_usd > cap:
                raise BudgetStop(f"STOPPED: API budget. ${now:.3f} counted, this request's worst case is ${worst_usd:.3f}, the cap is ${cap:.2f}. Nothing was sent.")
            rid = f"a{int(time.time() * 1000)}-{len(doc['reservations'])}"
            doc["reservations"][rid] = worst_usd
            return rid

    def settle(self, rid: str, actual_usd: float) -> None:
        with self._locked() as doc:
            doc["reservations"].pop(rid, None)
            doc["settled_usd"] = float(doc["settled_usd"]) + actual_usd
            doc["requests"] = int(doc.get("requests", 0)) + 1

    def release(self, rid: str) -> None:
        """Only when the request provably never left this machine."""
        with self._locked() as doc:
            doc["reservations"].pop(rid, None)
