"""A ledger of the tokens Looper bills, written next to the results.

Looper bills tokens: trained tokens (every token of every datum, prompt included) and sampled tokens (prompt
tokens counted once per request, with the cached share reported apart, plus generated tokens). The ledger adds
them up per stage and per arm in `usage.json`, so the cost of a stage is measured from real counts. Dollars come
from one multiplication once the rate is known: note the credit balance in the Looper portal before and after a
stage and divide the difference by the stage's tokens.
"""

from __future__ import annotations

import fcntl
import json
import os
import shutil
import time
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path

FIELDS = ("train_tokens", "prompt_tokens", "cached_tokens", "generated_tokens")


@dataclass
class Tokens:
    train_tokens: int = 0
    prompt_tokens: int = 0
    cached_tokens: int = 0
    generated_tokens: int = 0

    def add(self, other: "Tokens") -> None:
        for f in FIELDS:
            setattr(self, f, getattr(self, f) + getattr(other, f))

    def scaled(self, factor: float) -> "Tokens":
        return Tokens(**{f: int(round(getattr(self, f) * factor)) for f in FIELDS})

    def asdict(self) -> dict:
        return asdict(self)

    def line(self) -> str:
        return (f"{self.train_tokens / 1e6:.2f}M trained, {self.prompt_tokens / 1e6:.2f}M prompt "
                f"({self.cached_tokens / 1e6:.2f}M of them cached), {self.generated_tokens / 1e6:.2f}M generated")


def from_sampler_usage(usage) -> Tokens:
    """`SamplerStatus.usage` (a SamplingUsage) or None."""
    if usage is None:
        return Tokens()
    return Tokens(prompt_tokens=int(usage.num_prompt_tokens), cached_tokens=int(usage.num_cached_tokens),
                  generated_tokens=int(usage.num_generated_tokens))


class LedgerError(SystemExit):
    """The ledger cannot be trusted (damaged, or missing while there is progress). Raised, never swallowed: a spend cap that
    starts again from zero is no cap."""


class Ledger:
    """Totals per label (for example 'train/rl_v2' or 'eval/eval/base'), saved after every update.

    Every update takes an exclusive lock on `<path>.lock`, re-reads the file, changes it and writes it back, so two processes
    never overwrite one another's totals. A file that exists and cannot be read stops the run; it is never read as empty.

    Reservations: before work that bills (a training step, an eval chunk) the follow-up reserves an upper bound of its tokens
    (`reserve`), and replaces it with the real count when the work comes back (`settle`). A reservation whose work failed is kept
    and counted as spent until the owner reconciles with the portal (`reconcile`), because a failed call may still have billed.
    """

    def __init__(self, path: Path, *, strict: bool = False, defer: bool = False):
        self.path = path
        self.strict = strict  # the follow-up ledger: every key must be present and the totals must add up
        self.totals: dict[str, Tokens] = {}
        self.reservations: dict[str, dict] = {}
        self.adjustments: list[dict] = []
        if not defer:
            self._load()

    # -- io
    @staticmethod
    def _count(value, what: str) -> int:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or value in (float("inf"), float("-inf")) \
                or value < 0 or int(value) != value:
            raise ValueError(f"{what} is not a whole, non-negative number ({value!r})")
        return int(value)

    @classmethod
    def _tokens(cls, row, what: str, *, exact: bool = True) -> Tokens:
        if not isinstance(row, dict):
            raise ValueError(f"{what} is not an object")
        if exact and (set(row) - set(FIELDS) or any(f not in row for f in FIELDS)):
            raise ValueError(f"{what} does not hold exactly {', '.join(FIELDS)}")
        return Tokens(**{f: cls._count(row.get(f, 0), f"{what}.{f}") for f in FIELDS})

    def _parse(self, body) -> tuple[dict, dict, list]:
        """The ledger document checked field by field. Anything that does not add up raises ValueError: a structurally broken ledger is
        not read as empty."""
        if not isinstance(body, dict):
            raise ValueError("the document is not an object")
        if "labels" not in body or not isinstance(body["labels"], dict):
            raise ValueError("no 'labels' object")
        if "total" not in body:
            raise ValueError("no 'total' object")
        totals = {str(k): self._tokens(v, f"labels[{k!r}]", exact=self.strict) for k, v in body["labels"].items()}
        want = Tokens()
        for t in totals.values():
            want.add(t)
        if self._tokens(body["total"], "total", exact=self.strict) != want:
            raise ValueError("'total' is not the sum of the labels")
        if self.strict and ("reservations" not in body or "adjustments" not in body):
            raise ValueError("no 'reservations' or 'adjustments'")
        reservations = {}
        raw = body.get("reservations", {})
        if not isinstance(raw, dict):
            raise ValueError("'reservations' is not an object")
        for k, v in raw.items():
            if not isinstance(v, dict) or not isinstance(v.get("label"), str) or not isinstance(v.get("at", ""), str):
                raise ValueError(f"reservation {k!r} is malformed")
            reservations[str(k)] = {"label": v["label"], "tokens": self._tokens(v.get("tokens"), f"reservation {k!r} tokens").asdict(), "at": v.get("at", "")}
        adjustments = body.get("adjustments", [])
        if not isinstance(adjustments, list):
            raise ValueError("'adjustments' is not a list")
        for a in adjustments:
            if not isinstance(a, dict) or not _valid_usd(a.get("portal_spent_usd")):
                raise ValueError("an adjustment has no valid portal_spent_usd")
        return totals, reservations, [dict(a) for a in adjustments]

    def _load(self) -> None:
        self.totals, self.reservations, self.adjustments = {}, {}, []
        if not self.path.exists():
            return
        try:
            self.totals, self.reservations, self.adjustments = self._parse(json.loads(self.path.read_text()))
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            raise LedgerError(f"STOPPED: the usage ledger {self.path} exists but cannot be trusted ({type(exc).__name__}: {exc}). Spend since the "
                              f"last good save is unknown, so nothing more is started. Restore it from {self.path.name}.bak, or read the "
                              "portal's CUMULATIVE spend on this experiment's credit (not the remaining balance) and run "
                              "`python -m overhear_looper reconcile --portal-usd <spent> --recover`.") from exc

    @contextmanager
    def _locked(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path.with_name(self.path.name + ".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                self._load()
                yield
                self._save()
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    @contextmanager
    def worker(self):
        """One billed worker at a time on this ledger: held for the life of a training, eval or pilot-eval job. A second worker, or a
        `reconcile` while one runs, is refused instead of reading the ledger at a moment the first is about to change it."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with open(self.path.with_name(self.path.name + ".worker"), "w") as fh:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise LedgerError(f"STOPPED: another job is running against the ledger {self.path} (or `reconcile` is). One billed job at a time.") from exc
            try:
                yield
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)

    def _document(self) -> dict:
        return {"labels": {k: v.asdict() for k, v in sorted(self.totals.items())}, "total": self.total().asdict(),
                "reservations": self.reservations, "adjustments": self.adjustments}

    def _save(self) -> None:
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(self._document(), indent=2))
        if self.path.exists():  # keep the last GOOD file as .bak, by copying: the live file never leaves its place before the replace
            try:
                self._parse(json.loads(self.path.read_text()))
                shutil.copy2(self.path, self.path.with_name(self.path.name + ".bak"))
            except (OSError, ValueError, TypeError, AttributeError):
                pass
        os.replace(tmp, self.path)

    def save(self) -> None:
        with self._locked():
            pass

    # -- totals
    def add(self, label: str, tokens: Tokens) -> None:
        with self._locked():
            self.totals.setdefault(label, Tokens()).add(tokens)

    def total(self) -> Tokens:
        out = Tokens()
        for t in self.totals.values():
            out.add(t)
        return out

    # -- reservations
    def reserve(self, label: str, tokens: Tokens, check=None) -> str:
        """Writes a reservation. `check(ledger)` runs inside the lock, on the file as it is NOW, and may raise: the cap test and the
        insertion are one step, so two readers that both saw room cannot both take it."""
        with self._locked():
            if check is not None:
                check(self)
            rid = f"r{int(time.time() * 1000)}-{len(self.reservations)}-{os.getpid()}"
            self.reservations[rid] = {"label": label, "tokens": tokens.asdict(), "at": time.strftime("%Y-%m-%d %H:%M:%S")}
            return rid

    def settle(self, rid: str, actual: Tokens) -> None:
        with self._locked():
            res = self.reservations.pop(rid, None)
            if res is None:
                raise LedgerError(f"STOPPED: reservation {rid} is not in the ledger {self.path}; it was reconciled or the ledger was replaced.")
            self.totals.setdefault(res["label"], Tokens()).add(actual)

    def open_tokens(self) -> Tokens:
        out = Tokens()
        for r in self.reservations.values():
            out.add(Tokens(**{f: int(r["tokens"].get(f, 0)) for f in FIELDS}))
        return out

    def reconcile(self, portal_spent_usd: float, price_per_m_tokens: float, note: str = "") -> dict:
        """The owner read the portal's CUMULATIVE spend on this experiment's credit. Close every open reservation, and if the portal shows
        more than the ledger counts, add the difference as an adjustment. The ledger keeps the larger of its own settled count (at the
        planning price) and the portal figure: it is never lowered, so after a reconcile the two can differ when the planning price is
        above the real one. Invalid or decreasing readings are refused before anything changes."""
        if not _valid_usd(portal_spent_usd):
            raise LedgerError(f"STOPPED: the portal figure {portal_spent_usd!r} is not a number between 0 and {MAX_PORTAL_USD:.0f}. Nothing was changed.")
        with self._locked():
            previous = max((float(a["portal_spent_usd"]) for a in self.adjustments), default=0.0)
            if portal_spent_usd + 1e-9 < previous:
                raise LedgerError(f"STOPPED: the portal reading ${portal_spent_usd:.2f} is below the earlier reading ${previous:.2f}. Spend only goes up: "
                                  "enter the cumulative spend, not the remaining balance. Nothing was changed.")
            counted = self.total().train_tokens + self.total().prompt_tokens + self.total().generated_tokens
            counted_usd = counted / 1e6 * price_per_m_tokens
            extra = max(0.0, portal_spent_usd - counted_usd)
            adj = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "portal_spent_usd": float(portal_spent_usd), "ledger_usd_before": counted_usd,
                   "closed_reservations": len(self.reservations), "added_usd": extra, "note": note}
            self.reservations = {}
            if extra > 0:
                self.totals.setdefault("reconcile/portal", Tokens()).add(Tokens(generated_tokens=int(round(extra / price_per_m_tokens * 1e6))))
            self.adjustments.append(adj)
            return adj

    @classmethod
    def recover(cls, path: Path, portal_spent_usd: float, price_per_m_tokens: float, note: str = "") -> dict:
        """The ledger file is damaged or gone. Keep a copy of whatever is there, then start a new ledger whose spend is the portal's
        cumulative figure. Spend before this point is only known through the portal."""
        if not _valid_usd(portal_spent_usd):
            raise LedgerError(f"STOPPED: the portal figure {portal_spent_usd!r} is not a number between 0 and {MAX_PORTAL_USD:.0f}. Nothing was changed.")
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path.with_name(path.name + ".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                if path.exists():
                    shutil.copy2(path, path.with_name(f"{path.name}.damaged-{time.strftime('%Y%m%d-%H%M%S')}"))
                ledger = cls(path, strict=True, defer=True)
                adj = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "portal_spent_usd": float(portal_spent_usd), "ledger_usd_before": 0.0,
                       "closed_reservations": 0, "added_usd": float(portal_spent_usd), "note": f"recovered: {note}".strip()}
                ledger.totals["reconcile/portal"] = Tokens(generated_tokens=int(round(portal_spent_usd / price_per_m_tokens * 1e6)))
                ledger.adjustments.append(adj)
                ledger._save()
                return adj
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)


MAX_PORTAL_USD = 1000.0


def _valid_usd(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and x == x and 0.0 <= float(x) <= MAX_PORTAL_USD


def ledger_for(root: Path) -> Ledger:
    return Ledger(root / "usage.json")


def ledger_for_cfg(cfg) -> Ledger:
    """The ledger of this run: `cfg.ledger_path` when set (the follow-up pins it to its one experiment ledger, whatever --root is),
    else <root>/usage.json. A follow-up whose ledger file is missing while the root already holds progress stops: it would start
    from zero."""
    path = Path(cfg.ledger_path).expanduser() if cfg.ledger_path else cfg.root_dir / "usage.json"
    if cfg.followup_mode and not path.exists():
        progress = [d for d in ("runs", "eval/confirm") if (cfg.root_dir / d).exists() and any(p.is_file() for p in (cfg.root_dir / d).rglob("*"))]
        if progress:
            raise LedgerError(f"STOPPED: {path} is missing but {cfg.root_dir} already has results ({', '.join(progress)}). Spend so far is "
                              "unknown. Restore the ledger, or read the portal and run `reconcile --portal-usd <spent> --create`.")
    return Ledger(path, strict=bool(cfg.followup_mode))
