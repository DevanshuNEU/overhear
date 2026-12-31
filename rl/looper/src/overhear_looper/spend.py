"""A dollar ledger with reservations, for the size-ladder runs (Move 3).

Looper bills tokens. This ledger turns tokens into dollars with a price per million tokens and enforces a hard cap:

* Every spend step (a probe, or one arm of one model for one draw) reserves its worst case here FIRST. A reservation
  is refused when settled spend plus open reservations plus one safety margin would pass the cap.
* While the step runs, every finished chunk of calls adds its real tokens. The moment the real cost passes the
  reservation, the meter raises `CapReached` and the step stops (records already written stay; a rerun resumes).
* Settling replaces the reservation with what was really used. Nothing else ever lowers the total: a crashed run's
  reservation keeps counting at full size until `reconcile` settles it at the tokens that were recorded.
* The file is locked while it is read and written, so two jobs (the plan allows two at once) cannot both spend the
  last dollars. A damaged file stops everything: it is never read as "nothing spent".

Prices are per million tokens, counting prompt (cached included), generated and trained tokens, the same way the first
experiment's ledger counted them. The planning price is $0.16 for the 4B model. A larger model's price is unmeasured
until the probe: until then it is assumed to be 4 times the planning price, and after the probe it is the measured
price rounded up. Nothing in this module talks to the network or reads the Looper key.
"""

from __future__ import annotations

import fcntl
import json
import os
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

CAP_USD = 15.0
PLANNING_PRICE = 0.16  # dollars per million tokens, the 4B planning price
UNMEASURED_MULTIPLIER = 4.0  # a model with no measured price is assumed to cost this many times the planning price
INFERRED_MARGIN = 1.25  # a model priced from another model's probe pays this much more, to stay on the safe side
PORTAL_ROUNDING = 0.01  # the portal shows cents: a reading can be off by one cent, so the price is rounded up by that much
MILLION = 1_000_000
MEASURED_SOURCES = ("probe", "measured")  # prices read off the portal; "manual" is a price typed in by hand


class LedgerError(RuntimeError):
    """The ledger cannot be trusted or the request does not fit. The message says what to do."""


class CapReached(LedgerError):
    """A running step spent what it had reserved. The step stops; stored records are kept."""


@dataclass(frozen=True)
class Reservation:
    id: str
    label: str
    usd: float
    price: float


def tokens_usd(tokens: int, price: float) -> float:
    return tokens * price / MILLION


class SpendLedger:
    def __init__(self, path: Path, cap_usd: float = CAP_USD, margin_usd: float = 0.0):
        self.path = Path(path)
        self.lock_path = self.path.with_suffix(".lock")
        self.cap_usd = float(cap_usd)
        self.margin_usd = float(margin_usd)  # kept free for the chunk that is in flight when a step is cut off

    # ------------------------------------------------------------------ file
    @contextmanager
    def _locked(self) -> Iterator[dict]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.lock_path, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                data = self._read()
                yield data
                self._write(data)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def _read(self) -> dict:
        if not self.path.exists():
            return {"cap_usd": self.cap_usd, "prices": {}, "reservations": []}
        try:
            data = json.loads(self.path.read_text())
            assert isinstance(data["reservations"], list) and isinstance(data["prices"], dict)
        except (OSError, ValueError, KeyError, AssertionError) as exc:
            raise LedgerError(f"STOPPED: {self.path} is damaged ({type(exc).__name__}). It is not read as 'nothing spent'. "
                              "Restore it from a backup or from the portal balance before any run.") from exc
        stored = float(data.get("cap_usd", self.cap_usd))
        if stored < self.cap_usd:  # the cap can be lowered in the file by hand, never raised by a flag
            self.cap_usd = stored
        return data

    def _write(self, data: dict) -> None:
        data["cap_usd"] = self.cap_usd
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2, sort_keys=True))
        tmp.replace(self.path)

    # ------------------------------------------------------------------ totals
    @staticmethod
    def _exposure(data: dict) -> float:
        """Settled spend at actual cost, plus every open reservation at the larger of its size and what it has used."""
        total = 0.0
        for r in data["reservations"]:
            actual = tokens_usd(int(r["tokens_used"]), r["price"])
            total += actual if r["status"] != "open" else max(actual, r["usd"])
        return total

    def exposure(self) -> float:
        with self._locked() as data:
            return self._exposure(data)

    def spent(self) -> float:
        with self._locked() as data:
            return sum(tokens_usd(int(r["tokens_used"]), r["price"]) for r in data["reservations"])

    def snapshot(self) -> dict:
        with self._locked() as data:
            return json.loads(json.dumps(data))

    # ------------------------------------------------------------------ prices
    def prices(self) -> dict[str, dict]:
        with self._locked() as data:
            return dict(data["prices"])

    def set_price(self, model: str, usd_per_m: float, source: str, note: str = "") -> None:
        if not (usd_per_m > 0):
            raise LedgerError("a price must be above zero")
        with self._locked() as data:
            data["prices"][model] = {"usd_per_m": float(usd_per_m), "source": source, "note": note, "set_at": time.strftime("%Y-%m-%d %H:%M:%S")}

    def price_for(self, model: str, *, smallest: str | None = None) -> tuple[float, str]:
        """(price per million tokens, how it is known). Order: a stored price (measured by a probe, or a reading the user
        entered); the planning price for the smallest model; a model with no probe of its own is priced from the dearest
        probe plus a margin ("inferred"); with no probe at all, at the unmeasured multiple of the planning price
        ("assumed")."""
        with self._locked() as data:
            prices = data["prices"]
        if model in prices:
            return float(prices[model]["usd_per_m"]), prices[model]["source"]
        if smallest is not None and model == smallest:
            return PLANNING_PRICE, "planning"
        probed = [float(p["usd_per_m"]) for p in prices.values() if p["source"] in MEASURED_SOURCES]
        if probed:
            return max(probed) * INFERRED_MARGIN, "inferred"
        return PLANNING_PRICE * UNMEASURED_MULTIPLIER, "assumed"

    # ------------------------------------------------------------------ reservations
    def reserve(self, label: str, model: str, tokens: int, price: float, *, pid: int | None = None) -> Reservation:
        usd = tokens_usd(tokens, price)
        with self._locked() as data:
            exposure = self._exposure(data)
            if exposure + usd + self.margin_usd > self.cap_usd + 1e-9:
                raise LedgerError(
                    f"STOPPED: {label} needs ${usd:.2f} (worst case) but ${exposure:.2f} is already spent or reserved and "
                    f"${self.margin_usd:.2f} is kept back for the chunk in flight: the cap is ${self.cap_usd:.2f}. Nothing was sampled.")
            res = {"id": uuid.uuid4().hex[:12], "label": label, "model": model, "tokens_reserved": int(tokens), "usd": usd, "price": price,
                   "tokens_used": 0, "status": "open", "pid": pid if pid is not None else os.getpid(), "created": time.strftime("%Y-%m-%d %H:%M:%S")}
            data["reservations"].append(res)
        return Reservation(res["id"], label, usd, price)

    def record(self, reservation_id: str, tokens: int) -> None:
        """Add real tokens to an open reservation. Raises CapReached once the step has used more than it reserved."""
        with self._locked() as data:
            res = self._find(data, reservation_id)
            res["tokens_used"] = int(res["tokens_used"]) + int(tokens)
            over = tokens_usd(res["tokens_used"], res["price"]) > res["usd"] + 1e-9
            label, reserved = res["label"], res["usd"]
        if over:
            raise CapReached(f"STOPPED: {label} used more than the ${reserved:.2f} it reserved. Stored records are kept; run again to continue.")

    def settle(self, reservation_id: str, status: str = "settled") -> float:
        """Close a reservation at the cost that was really incurred. Returns that cost."""
        with self._locked() as data:
            res = self._find(data, reservation_id)
            res["status"] = status
            res["settled"] = time.strftime("%Y-%m-%d %H:%M:%S")
            return tokens_usd(res["tokens_used"], res["price"])

    def unpriced_tokens(self, model: str, *, probe_only: bool) -> int:
        """Tokens of this model's finished steps that no price has been worked out from yet: what the next portal reading covers."""
        with self._locked() as data:
            return sum(int(r["tokens_used"]) for r in data["reservations"]
                       if r["model"] == model and r["status"] != "open" and not r.get("priced") and (not probe_only or r["label"].endswith("/probe")))

    def mark_priced(self, model: str, *, probe_only: bool) -> None:
        """A price was just worked out from those tokens: the next reading must not count them again."""
        with self._locked() as data:
            for r in data["reservations"]:
                if r["model"] == model and r["status"] != "open" and (not probe_only or r["label"].endswith("/probe")):
                    r["priced"] = True

    def reconcile(self, alive=None) -> list[str]:
        """Settle open reservations whose process is gone (a crash), at the tokens recorded for them."""
        alive = alive or _pid_alive
        out = []
        with self._locked() as data:
            for r in data["reservations"]:
                if r["status"] == "open" and not alive(int(r.get("pid") or 0)):
                    r["status"] = "crashed"
                    out.append(r["label"])
        return out

    @staticmethod
    def _find(data: dict, reservation_id: str) -> dict:
        for r in data["reservations"]:
            if r["id"] == reservation_id:
                return r
        raise LedgerError(f"no reservation {reservation_id}")


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class MeteredLedger:
    """The ledger `evaluate.eval_arm` writes to: it keeps the token totals (`usage.json`) and meters the same tokens
    against one reservation, so a step stops itself at its reserved cost."""

    def __init__(self, usage_ledger, spend: SpendLedger, reservation: Reservation):
        self.usage, self.spend, self.reservation = usage_ledger, spend, reservation

    def add(self, label: str, tokens) -> None:
        self.usage.add(label, tokens)
        self.spend.record(self.reservation.id, tokens.prompt_tokens + tokens.generated_tokens + tokens.train_tokens)
