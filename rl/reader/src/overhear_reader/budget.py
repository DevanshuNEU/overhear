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
import math
import os
import time
import uuid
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


MEASURED: dict[str, float] = {}  # slug -> measured dollars per million tokens, loaded from `prices.json` by `load_prices`
PRICE_MARGIN = 1.25  # a measured price is planned at 25% above the portal reading
MIN_PORTAL_USD = 0.05  # a smaller portal difference is too coarse to give a price


def price_planning(model_slug: str) -> float:
    """What the ledger charges. 4B: the measured rate plus a margin. A larger model: four times that until a portal-measured price has
    been recorded for it (`record-price`), then the measurement plus a margin (never below the 4B planning price)."""
    if model_slug == "qwen3.5-4b":
        return PLANNING_4B
    if model_slug in MEASURED:
        return max(PLANNING_4B, MEASURED[model_slug] * PRICE_MARGIN)
    return PLANNING_4B * LARGER_MODEL_FACTOR_WORST


def price_expected(model_slug: str) -> float:
    if model_slug == "qwen3.5-4b":
        return MEASURED_4B
    return MEASURED.get(model_slug, MEASURED_4B * LARGER_MODEL_FACTOR_EXPECTED)


def prices_path(root: Path) -> Path:
    return root / "prices.json"


def load_prices(root: Path = ROOT) -> dict[str, float]:
    """Reads the recorded portal prices into planning. Called by every command that reserves or plans."""
    MEASURED.clear()
    f = prices_path(root)
    if f.exists():
        for slug, row in json.loads(f.read_text()).items():
            MEASURED[slug] = float(row["usd_per_m"])
    return dict(MEASURED)


def probe_tokens(ledger: Ledger, slug: str) -> int:
    t = ledger.totals.get(f"probe/{slug}/probe")
    return 0 if t is None else t.train_tokens + t.prompt_tokens + t.generated_tokens


def record_price(root: Path, ledger: Ledger, slug: str, portal_usd: float, note: str = "") -> dict:
    """Writes a portal-measured price for `slug` from its probe: the dollars the portal's balance fell by, over the tokens the
    ledger settled for the probe. Refuses without a finished probe or with a portal difference too small to read."""
    if slug not in MODELS or slug == "qwen3.5-4b":
        raise BudgetStop(f"STOPPED: record-price is for the larger models, not {slug!r}.")
    tokens = probe_tokens(ledger, slug)
    if tokens <= 0:
        raise BudgetStop(f"STOPPED: no finished probe for {slug} is in the ledger. Run `probe --model {slug}` first.")
    if portal_usd < MIN_PORTAL_USD:
        raise BudgetStop(f"STOPPED: ${portal_usd:.3f} is too small a portal difference to give a price (the portal rounds to cents). Run the probe with more calls "
                         f"(`probe --model {slug} --calls 200`) or read the balance across several probes, then record at least ${MIN_PORTAL_USD:.2f}.")
    price = portal_usd / (tokens / 1e6)
    f = prices_path(root)
    doc = json.loads(f.read_text()) if f.exists() else {}
    doc[slug] = {"usd_per_m": price, "tokens": tokens, "portal_usd": portal_usd, "note": note, "at": time.strftime("%Y-%m-%d %H:%M:%S")}
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(doc, indent=2, sort_keys=True) + "\n")
    load_prices(root)
    return doc[slug]


def require_price(root: Path, slug: str) -> None:
    """A spend step on a larger model refuses until its probe has run and a portal-measured price is on file."""
    if slug == "qwen3.5-4b":
        return
    if slug not in load_prices(root):
        raise BudgetStop(f"STOPPED: no portal-measured price is on file for {slug}. Run `probe --model {slug}`, read the portal's balance before and after, "
                         f"then `record-price --model {slug} --portal-usd <difference>`. Until then it is charged at the 4x guess and the step is refused.")


def label_model(label: str) -> str:
    """Ledger labels are '<kind>/<model slug>/<rest>'. The reconcile label is priced at the 4B planning rate it was created with."""
    parts = label.split("/")
    return parts[1] if len(parts) > 1 and parts[1] in MODELS else "qwen3.5-4b"


def tokens_usd(tokens: Tokens, price: float) -> float:
    return (tokens.train_tokens + tokens.prompt_tokens + tokens.generated_tokens) / 1e6 * price


RECONCILE_LABEL = "reconcile/portal"


def settled_usd(ledger: Ledger) -> float:
    """What the ledger counts as spent and settled: every model's tokens at that model's planning price, plus the dollars that
    `reconcile` added from the portal (kept as dollars, not converted to tokens at one rate)."""
    total = sum(tokens_usd(t, price_planning(label_model(label))) for label, t in ledger.totals.items() if label != RECONCILE_LABEL)
    return total + sum(float(a.get("added_usd", 0.0)) for a in ledger.adjustments)


def reconcile_price(ledger: Ledger) -> float:
    """The rate to hand `Ledger.reconcile`: the ledger's own settled dollars over its settled tokens, so the portal figure is compared with
    the model-weighted count and a 27B token is not counted as a 4B token."""
    t = ledger.total()
    tokens = t.train_tokens + t.prompt_tokens + t.generated_tokens
    return settled_usd(ledger) / (tokens / 1e6) if tokens else PLANNING_4B


def spent_usd(ledger: Ledger) -> float:
    """Settled spend plus the worst case of every open reservation, each at its model's planning price."""
    total = settled_usd(ledger)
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
        if not (isinstance(worst_usd, (int, float)) and math.isfinite(worst_usd) and worst_usd >= 0):
            raise BudgetStop(f"STOPPED: {worst_usd!r} is not a valid dollar amount. Nothing was sent.")
        cap = min(cap_usd, API_CAP_USD)
        with self._locked() as doc:
            now = float(doc["settled_usd"]) + sum(float(v) for v in doc["reservations"].values())
            if now + worst_usd > cap:
                raise BudgetStop(f"STOPPED: API budget. ${now:.3f} counted, this request's worst case is ${worst_usd:.3f}, the cap is ${cap:.2f}. Nothing was sent.")
            rid = f"a-{uuid.uuid4().hex}"  # unique whatever the clock and the pending count say
            doc["reservations"][rid] = worst_usd
            return rid

    def settle(self, rid: str, actual_usd: float) -> None:
        if not (isinstance(actual_usd, (int, float)) and math.isfinite(actual_usd) and actual_usd >= 0):
            raise BudgetStop(f"STOPPED: {actual_usd!r} is not a valid dollar amount; the reservation stays counted.")
        with self._locked() as doc:
            doc["reservations"].pop(rid, None)
            doc["settled_usd"] = float(doc["settled_usd"]) + actual_usd
            doc["requests"] = int(doc.get("requests", 0)) + 1

    def release(self, rid: str) -> None:
        """Only when the request provably never left this machine."""
        with self._locked() as doc:
            doc["reservations"].pop(rid, None)
