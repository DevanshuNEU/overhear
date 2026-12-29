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

    def __init__(self, path: Path):
        self.path = path
        self.totals: dict[str, Tokens] = {}
        self.reservations: dict[str, dict] = {}
        self.adjustments: list[dict] = []
        self._load()

    # -- io
    def _load(self) -> None:
        self.totals, self.reservations, self.adjustments = {}, {}, []
        if not self.path.exists():
            return
        try:
            body = json.loads(self.path.read_text())
            if not isinstance(body, dict) or not isinstance(body.get("labels", {}), dict):
                raise ValueError("not a ledger")
            for label, row in body.get("labels", {}).items():
                self.totals[label] = Tokens(**{f: int(row.get(f, 0)) for f in FIELDS})
            self.reservations = {str(k): dict(v) for k, v in (body.get("reservations") or {}).items()}
            self.adjustments = [dict(a) for a in (body.get("adjustments") or [])]
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            raise LedgerError(f"STOPPED: the usage ledger {self.path} exists but cannot be read ({type(exc).__name__}). Spend since the "
                              f"last good save is unknown, so nothing more is started. Restore it from {self.path.name}.bak, or read the "
                              "portal balance and run `reconcile --portal-usd <spent>`.") from exc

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

    def _save(self) -> None:
        body = {"labels": {k: v.asdict() for k, v in sorted(self.totals.items())}, "total": self.total().asdict(),
                "reservations": self.reservations, "adjustments": self.adjustments}
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(body, indent=2))
        if self.path.exists():
            try:
                os.replace(self.path, self.path.with_name(self.path.name + ".bak"))
            except OSError:
                pass
        tmp.replace(self.path)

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
    def reserve(self, label: str, tokens: Tokens) -> str:
        with self._locked():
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
        """The owner read the portal. Close every open reservation, and if the portal shows more spend than the ledger counts, add
        the difference as an adjustment. Spend is never lowered: the ledger and the portal can only be brought up to the larger."""
        with self._locked():
            counted = self.total().train_tokens + self.total().prompt_tokens + self.total().generated_tokens
            counted_usd = counted / 1e6 * price_per_m_tokens
            extra = max(0.0, portal_spent_usd - counted_usd)
            adj = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "portal_spent_usd": portal_spent_usd, "ledger_usd_before": counted_usd,
                   "closed_reservations": len(self.reservations), "added_usd": extra, "note": note}
            self.reservations = {}
            if extra > 0:
                self.totals.setdefault("reconcile/portal", Tokens()).add(Tokens(generated_tokens=int(round(extra / price_per_m_tokens * 1e6))))
            self.adjustments.append(adj)
            return adj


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
    return Ledger(path)
