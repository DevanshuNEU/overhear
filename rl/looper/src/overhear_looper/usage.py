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
import math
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

    def __init__(self, path: Path, *, strict: bool = False, defer: bool = False, progress_root: Path | None = None):
        self.path = path
        self.strict = strict  # the follow-up ledger: every key must be present, the totals add up, and spend never goes down
        self.progress_root = progress_root  # where results live: a ledger missing while they exist is lost, not new
        self.totals: dict[str, Tokens] = {}
        self.reservations: dict[str, dict] = {}
        self.adjustments: list[dict] = []
        self.revision = 0  # counts saves; the append-only history records it, so a restored older file is seen as older
        self._seen = False  # this object has read a good ledger: if the file is gone later, that is a loss, not a fresh start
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
        if self.strict:
            counted = sum(_counted(t) for t in totals.values())
            last = -1.0
            for a in adjustments:
                price = a.get("price_per_m_tokens")
                if not isinstance(price, (int, float)) or isinstance(price, bool) or not 0 < price < 100:
                    raise ValueError("an adjustment has no valid price_per_m_tokens")
                if a["portal_spent_usd"] + 1e-9 < last:
                    raise ValueError("the portal readings in the adjustments go down")
                last = float(a["portal_spent_usd"])
                if counted / 1e6 * price + price * 1e-6 + 1e-9 < a["portal_spent_usd"]:  # settled spend must cover every reading it recorded
                    raise ValueError(f"the settled tokens (${counted / 1e6 * price:.4f}) no longer cover the portal reading ${a['portal_spent_usd']:.4f} recorded in an adjustment")
        return totals, reservations, [dict(a) for a in adjustments]

    def _history_path(self) -> Path:
        return self.path.with_name(self.path.name + ".history")

    def _evidence(self) -> list[str]:
        """What shows this ledger has existed: a backup, a history, a damaged copy, or results already under the root."""
        out = [p.name for p in (self.path.with_name(self.path.name + ".bak"), self._history_path()) if p.exists()]
        out += [p.name for p in self.path.parent.glob(self.path.name + ".damaged-*")]
        if self.progress_root is not None:
            root = Path(self.progress_root)
            out += [d for d in ("runs", "eval/confirm") if (root / d).exists() and any(p.is_file() for p in (root / d).rglob("*"))]
        return out

    def _lost(self) -> LedgerError:
        return LedgerError(f"STOPPED: the usage ledger {self.path} is gone, but this experiment has been here before ({', '.join(self._evidence()) or 'this process had read it'}). "
                           "Spend so far is unknown, so nothing more is started, and an empty ledger is never started in its place. Restore the file, or read "
                           "the portal's CUMULATIVE spend and run `python -m overhear_looper reconcile --portal-usd <spent> --create`; recovery takes the "
                           "larger of the portal figure and every backup.")

    def _load(self) -> None:
        self.totals, self.reservations, self.adjustments = {}, {}, []
        if not self.path.exists():
            if self.strict and (self._seen or self._evidence()):
                raise self._lost()
            return
        try:
            body = json.loads(self.path.read_text())
            self.totals, self.reservations, self.adjustments = self._parse(body)
            self.revision = _revision_of(body)
            if self.strict:
                self._check_floor()
            self._seen = True
        except LedgerError:
            raise
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            raise LedgerError(f"STOPPED: the usage ledger {self.path} exists but cannot be trusted ({type(exc).__name__}: {exc}). Spend since the "
                              f"last good save is unknown, so nothing more is started. Do NOT copy {self.path.name}.bak back by hand: it can be older than a "
                              "reservation that may already have billed. Read the portal's CUMULATIVE spend on this experiment's credit (not the remaining "
                              "balance) and run `python -m overhear_looper reconcile --portal-usd <spent> --recover`, which keeps every open reservation "
                              "any copy recorded; then run `reconcile` again to close them.") from exc

    def _check_floor(self) -> None:
        """Spend never goes down: what is loaded must hold at least the settled tokens and the portal readings the last good backup and
        the append-only history recorded."""
        counted = sum(_counted(t) for t in self.totals.values())
        portal = max((float(a["portal_spent_usd"]) for a in self.adjustments), default=0.0)
        floor_tokens, floor_portal, source = _floors(self.path)
        hist = _history(self.path)
        if hist["damaged"]:
            raise LedgerError(f"STOPPED: the append-only history of {self.path} has {hist['damaged']} unreadable line(s), so it cannot prove the ledger is current. "
                              "Nothing more is started. Run `python -m overhear_looper reconcile --portal-usd <cumulative spend> --recover`.")
        if self.revision < hist["revision"]:
            raise LedgerError(f"STOPPED: the usage ledger {self.path} is older (save {self.revision}) than its history shows (save {hist['revision']}): an earlier copy "
                              "was put back, and it may lack a reservation that is still open. Nothing more is started. Do not restore a backup by hand: run "
                              "`python -m overhear_looper reconcile --portal-usd <cumulative spend> --recover`, which keeps every open reservation any copy "
                              "recorded, then `reconcile` again once the portal shows the work that was in flight.")
        if self.revision > 0 and not self._history_path().exists():
            raise LedgerError(f"STOPPED: the usage ledger {self.path} is at save {self.revision} but its append-only history is gone, so nothing can show that no "
                              "reservation was lost with it. Nothing more is started. Run `python -m overhear_looper reconcile --portal-usd <cumulative spend> --recover`.")
        if hist["revision"] and self.revision == hist["revision"]:
            for rid, recorded in hist["open"].items():  # the same save: every reservation the history shows open must still be open, at least as large
                live = self.reservations.get(rid)
                try:
                    want = {f: int(recorded["tokens"].get(f, 0)) for f in FIELDS}
                except (KeyError, TypeError, ValueError, AttributeError):
                    continue
                if live is None or any(int(live["tokens"].get(f, 0)) < want[f] for f in FIELDS):
                    raise LedgerError(f"STOPPED: the usage ledger {self.path} (save {self.revision}) lacks, or has shrunk, reservation {rid}, which its history shows open at "
                                      "this very save. A reservation that may already have billed was lost or edited. Nothing more is started. Run `python -m "
                                      "overhear_looper reconcile --portal-usd <cumulative spend> --recover`, which keeps every open reservation any copy recorded.")
        if counted < floor_tokens or portal + 1e-9 < floor_portal:
            raise LedgerError(f"STOPPED: the usage ledger {self.path} holds less spend ({counted:,} settled tokens, portal reading ${portal:.2f}) than {source} "
                              f"recorded ({floor_tokens:,} tokens, ${floor_portal:.2f}). Spend only goes up, so the file was reset or edited. Nothing more is "
                              "started. Run `python -m overhear_looper reconcile --portal-usd <cumulative spend> --recover`: recovery keeps the larger figures.")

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
                "reservations": self.reservations, "adjustments": self.adjustments, "revision": self.revision}

    def _save(self) -> None:
        self.revision += 1
        tmp = self.path.with_name(self.path.name + ".tmp")
        tmp.write_text(json.dumps(self._document(), indent=2))
        if self.path.exists():  # keep the last GOOD file as .bak, by copying: the live file never leaves its place before the replace
            try:
                self._parse(json.loads(self.path.read_text()))
                shutil.copy2(self.path, self.path.with_name(self.path.name + ".bak"))
            except (OSError, ValueError, TypeError, AttributeError):
                pass
        os.replace(tmp, self.path)
        if self.strict:
            row = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "revision": self.revision, "counted_tokens": sum(_counted(t) for t in self.totals.values()),
                   "portal_usd": max((float(a["portal_spent_usd"]) for a in self.adjustments), default=0.0), "open": self.reservations}
            try:
                hist = self._history_path()
                lead = _close_torn_history(hist)
                with open(hist, "a") as fh:  # append-only: the floor a later load is checked against
                    fh.write(lead + json.dumps(row) + "\n")
            except OSError as exc:
                raise LedgerError(f"STOPPED: the ledger {self.path} was saved but its history could not be written ({exc}). Nothing more is started.") from exc
        self._seen = True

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
                   "closed_reservations": len(self.reservations), "added_usd": extra, "note": note,
                   "price_per_m_tokens": float(price_per_m_tokens)}
            self.reservations = {}
            if extra > 0:
                self.totals.setdefault("reconcile/portal", Tokens()).add(Tokens(generated_tokens=int(round(extra / price_per_m_tokens * 1e6))))
            self.adjustments.append(adj)
            return adj

    @classmethod
    def initialize(cls, path: Path, progress_root: Path | None = None) -> "Ledger":
        """The strict ledger, created ONCE under its lock when nothing shows it ever existed (no backup, history, damaged copy or results),
        and an error whenever it is missing after that. Called before any work starts, so a worker never meets a missing file as a blank
        start."""
        path.parent.mkdir(parents=True, exist_ok=True)
        probe = cls(path, strict=True, defer=True, progress_root=progress_root)
        with open(path.with_name(path.name + ".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                if not path.exists():
                    if probe._evidence():
                        raise probe._lost()
                    probe._save()
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
        return cls(path, strict=True, progress_root=progress_root)

    @classmethod
    def recover(cls, path: Path, portal_spent_usd: float, price_per_m_tokens: float, note: str = "", *, damaged: bool | None = None) -> dict:
        """The ledger file is damaged or gone. Under the lock, check again that it IS damaged or gone, then rebuild it from the richest
        backup and the portal's cumulative figure. The portal figure is required and may not be below ANY spend the file, its backup,
        its history or a damaged copy ever recorded (a $0 recovery of a $56.96 ledger is refused); the rebuilt ledger holds the larger of
        the recorded settled spend and the portal figure. `damaged` says what the caller expects (True: a file is there but unreadable;
        False: no file); None accepts either."""
        if not _valid_usd(portal_spent_usd):
            raise LedgerError(f"STOPPED: the portal figure {portal_spent_usd!r} is not a number between 0 and {MAX_PORTAL_USD:.0f}. Nothing was changed.")
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path.with_name(path.name + ".lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                exists = path.exists()
                if exists:
                    try:
                        cls(path, strict=True)
                        readable = True
                    except LedgerError:
                        readable = False
                    if readable:
                        raise LedgerError(f"STOPPED: the ledger {path} is readable and holds the spend recorded so far; it needs `reconcile`, not recovery. Nothing was changed.")
                if damaged is True and not exists:
                    raise LedgerError(f"STOPPED: there is no ledger at {path}; use --create. Nothing was changed.")
                if damaged is False and exists:
                    raise LedgerError(f"STOPPED: a ledger file exists at {path}; use --recover if it is damaged. Nothing was changed.")
                best = _richest_candidate(path)
                floor_tokens, floor_portal, source = _floors(path)
                counted_floor = max(floor_tokens, best["counted"] if best else 0)
                hist = _history(path)
                floor_portal = max(floor_portal, best["portal"] if best else 0.0)
                # the portal figure is the ACTUAL cumulative spend: it may not be below any reading already recorded, nor below a share of
                # the settled tokens at the planning price (the real rate is a little below it, so the owner is not asked for an inflated figure)
                floor_usd = max(floor_portal, counted_floor / 1e6 * price_per_m_tokens * RECOVERY_PRICE_FLOOR)
                if portal_spent_usd + 1e-6 < floor_usd:
                    raise LedgerError(f"STOPPED: the portal figure ${portal_spent_usd:.2f} is below spend this experiment already recorded (${floor_usd:.2f}, from "
                                      f"{(best or {}).get('source') or source}). Spend only goes up; enter the portal's cumulative spend. Nothing was changed.")
                ledger = cls(path, strict=True, defer=True)
                revision = max([hist["revision"]] + [c["revision"] for _, p in _candidates(path) if p.exists() and (c := _lenient(p))] or [0])
                if best:
                    ledger.totals = {k: Tokens(**v) for k, v in best["totals"].items()}
                    ledger.adjustments = [dict(a) for a in best["adjustments"]]
                for a in ledger.adjustments:  # an older adjustment without its price is given the price used now, so the rebuilt file reads strictly
                    a.setdefault("price_per_m_tokens", float(price_per_m_tokens))
                # settled spend also never goes down: take the highest settled count of every copy and the history
                counted_now = sum(_counted(t) for t in ledger.totals.values())
                if counted_floor > counted_now:
                    ledger.totals.setdefault("recovered/from-backup", Tokens()).add(Tokens(generated_tokens=counted_floor - counted_now))
                ledger.reservations = _open_reservations(path)  # kept open: the work in flight may have billed; the owner closes them with reconcile
                ledger.revision = revision
                counted_usd = sum(_counted(t) for t in ledger.totals.values()) / 1e6 * price_per_m_tokens
                extra = max(0.0, portal_spent_usd - counted_usd)
                adj = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "portal_spent_usd": float(portal_spent_usd), "ledger_usd_before": counted_usd,
                       "closed_reservations": 0, "added_usd": extra, "note": f"recovered: {note}".strip(), "price_per_m_tokens": float(price_per_m_tokens),
                       "open_reservations_kept": len(ledger.reservations), "unreadable_history_lines": hist["damaged"]}
                if extra > 0:
                    ledger.totals.setdefault("reconcile/portal", Tokens()).add(Tokens(generated_tokens=int(math.ceil(extra / price_per_m_tokens * 1e6))))
                ledger.adjustments.append(adj)
                try:  # the rebuilt document must pass the strict reader before anything is replaced or reported
                    ledger._parse(json.loads(json.dumps(ledger._document())))
                except ValueError as exc:
                    raise LedgerError(f"STOPPED: the rebuilt ledger would not pass the strict reader ({exc}). Nothing was changed.") from exc
                stamp = time.strftime("%Y%m%d-%H%M%S")
                if exists:
                    shutil.copy2(path, path.with_name(f"{path.name}.damaged-{stamp}"))
                hist_path = path.with_name(path.name + ".history")
                if hist["damaged"] and hist_path.exists():  # keep the damaged history aside; the rebuilt ledger starts a clean one at a checkpoint that holds every retained maximum
                    os.replace(hist_path, path.with_name(f"{path.name}.history.damaged-{stamp}"))
                ledger._save()
                try:  # recovery is reported only when a fresh strict reader accepts what it wrote
                    fresh = cls(path, strict=True)
                    if {k: v["tokens"] for k, v in fresh.reservations.items()} != {k: v["tokens"] for k, v in ledger.reservations.items()}:
                        raise LedgerError("the open reservations read back differently")
                except LedgerError as exc:
                    raise LedgerError(f"STOPPED: recovery wrote {path} but a fresh strict load of it failed ({exc}). Do not start anything; the damaged copies are kept beside it.") from exc
                return adj
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)


def _close_torn_history(hist: Path) -> str:
    """Before a row is appended: a last line cut short by a crash was never a committed row, so it is cut off (it would otherwise become
    unreadable interior damage once another row follows it); a complete last row that only lacks its newline gets one."""
    if not hist.exists() or not hist.stat().st_size:
        return ""
    data = hist.read_bytes()
    if data.endswith(b"\n"):
        return ""
    cut = data.rfind(b"\n") + 1
    try:
        json.loads(data[cut:].decode())
        return "\n"
    except (ValueError, UnicodeDecodeError):
        with open(hist, "r+b") as fh:
            fh.truncate(cut)
        return ""


def _counted(t: "Tokens") -> int:
    return t.train_tokens + t.prompt_tokens + t.generated_tokens


def _revision_of(body) -> int:
    rev = body.get("revision", 0) if isinstance(body, dict) else 0
    if isinstance(rev, bool) or not isinstance(rev, int) or rev < 0:
        raise ValueError("'revision' is not a whole, non-negative number")
    return rev


def _lenient(path: Path) -> dict | None:
    """A ledger-shaped file read without the strict rules (a damaged copy, a backup): its totals, reservations, adjustments, or None."""
    try:
        probe = Ledger(path, strict=False, defer=True)
        body = json.loads(path.read_text())
        totals, reservations, adjustments = probe._parse(body)
        revision = _revision_of(body)
    except (OSError, ValueError, TypeError, AttributeError):
        return None
    return {"totals": {k: v.asdict() for k, v in totals.items()}, "reservations": reservations, "adjustments": adjustments, "revision": revision,
            "counted": sum(_counted(t) for t in totals.values()), "portal": max((float(a["portal_spent_usd"]) for a in adjustments), default=0.0)}


def _candidates(path: Path) -> list[tuple[str, Path]]:
    out = [("the ledger file", path), ("its backup", path.with_name(path.name + ".bak"))]
    out += [(p.name, p) for p in sorted(path.parent.glob(path.name + ".damaged-*"))]
    return out


def _richest_candidate(path: Path) -> dict | None:
    best = None
    for name, p in _candidates(path):
        got = _lenient(p) if p.exists() else None
        if got and (best is None or (got["counted"], got["portal"]) > (best["counted"], best["portal"])):
            best = {**got, "source": name}
    return best


def _history(path: Path) -> dict:
    """Every readable row of the append-only history: the highest settled count, portal reading and save number, the open reservations of
    the newest row, and how many lines could not be read (a partial last line, left by a crash, is not counted)."""
    out = {"tokens": 0, "portal": 0.0, "revision": 0, "open": {}, "damaged": 0}
    hist = path.with_name(path.name + ".history")
    if not hist.exists():
        return out
    try:
        lines = hist.read_text().splitlines()
    except OSError:
        out["damaged"] = 1
        return out
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            tokens, portal, revision = int(row.get("counted_tokens", 0)), float(row.get("portal_usd", 0)), int(row.get("revision", 0))
            open_now = row.get("open", {}) if isinstance(row.get("open", {}), dict) else {}
        except (ValueError, TypeError, AttributeError):
            if i != len(lines) - 1:
                out["damaged"] += 1
            continue
        out["tokens"], out["portal"] = max(out["tokens"], tokens), max(out["portal"], portal)
        if revision >= out["revision"]:
            out["revision"], out["open"] = revision, open_now
    return out


def _floors(path: Path) -> tuple[int, float, str]:
    """The most settled tokens and the highest portal reading the backup, the append-only history and any damaged copy ever recorded."""
    tokens, portal, source = 0, 0.0, "nothing"
    for name, p in _candidates(path)[1:]:
        got = _lenient(p) if p.exists() else None
        if got and (got["counted"] > tokens or got["portal"] > portal):
            tokens, portal, source = max(tokens, got["counted"]), max(portal, got["portal"]), name
    hist = _history(path)
    if hist["tokens"] > tokens or hist["portal"] > portal:
        tokens, portal, source = max(tokens, hist["tokens"]), max(portal, hist["portal"]), "its history"
    return tokens, portal, source


def _open_reservations(path: Path) -> dict[str, dict]:
    """Every reservation any copy still shows open (the file, its backup, damaged copies, the newest history row), the larger token count
    when a copy repeats an id. Recovery keeps all of them: a restored backup that predates a reservation must not erase it."""
    merged: dict[str, dict] = {}
    sources = [got["reservations"] for _, p in _candidates(path) if p.exists() and (got := _lenient(p))] + [_history(path)["open"]]
    for res in sources:
        for rid, r in res.items():
            try:
                cand = {"label": str(r["label"]), "tokens": Tokens(**{f: int(r["tokens"].get(f, 0)) for f in FIELDS}).asdict(), "at": str(r.get("at", ""))}
            except (KeyError, TypeError, ValueError, AttributeError):
                continue
            old = merged.get(rid)
            if old is None:
                merged[rid] = cand
            else:
                merged[rid]["tokens"] = {f: max(old["tokens"][f], cand["tokens"][f]) for f in FIELDS}
    return merged


RECOVERY_PRICE_FLOOR = 0.85  # a portal figure may sit below tokens x the planning price (the real rate is a little lower), but not below this share of it


MAX_PORTAL_USD = 1000.0


def _valid_usd(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and x == x and 0.0 <= float(x) <= MAX_PORTAL_USD


def ledger_for(root: Path) -> Ledger:
    return Ledger(root / "usage.json")


def ledger_for_cfg(cfg) -> Ledger:
    """The ledger of this run: `cfg.ledger_path` when set (the follow-up pins it to its one experiment ledger, whatever --root is),
    else <root>/usage.json. The follow-up's ledger is created once, here, under its lock, when nothing shows it ever existed; if it is
    missing while a backup, history or results exist, the run stops (it would start from zero)."""
    path = Path(cfg.ledger_path).expanduser() if cfg.ledger_path else cfg.root_dir / "usage.json"
    if cfg.followup_mode:
        return Ledger.initialize(path, progress_root=cfg.root_dir)
    return Ledger(path, strict=False)
