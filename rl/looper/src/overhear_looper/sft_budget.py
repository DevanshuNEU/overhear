"""Move 1's own spend ledger, cap and job slots (rl/SFT_PREREGISTRATION.md).

Every billed step reserves an upper bound of its tokens in the ledger first, inside the ledger's lock, and replaces the reservation with the
real count when the step comes back. A step that failed keeps its reservation, counted as spent, until the owner reads the portal and runs
`reconcile`. The follow-up's ledger (`usage.py`) is reused as it is; this module adds the three things Move 1 needs on top of it:

  * its own file and its own cap, $20 for the whole move, counted at the planning price of $0.16 a million tokens (the real price is
    about $0.12), so the ledger reaches the cap at about $15 of real spend. The cap can be lowered by a flag and never raised.
  * a price multiplier for the larger models (the 27B writer and caller): their price is not published and has not been measured, so their
    tokens count at 4x the 4B rate until the portal says otherwise.
  * at most two billed jobs at once. Other workers may be running Looper jobs on the same organization, and the first experiment hit the
    organization's GPU limit with a third sampler, so a job takes one of two slot locks for its whole life and refuses when both are held.
"""

from __future__ import annotations

import fcntl
import math
from contextlib import contextmanager
from pathlib import Path

from .usage import FIELDS, Ledger, Tokens

MOVE_CAP_USD = 20.0  # the owner's cap for the whole move, in dollars at PLANNING_PRICE
PLANNING_PRICE = 0.16  # dollars per million tokens (real: about 0.12 on the 4B model)
BIG_MODEL_MULTIPLIER = 4.0  # the 27B and 35B-A3B price is not published; assume up to four times the 4B rate until one is read off the portal
BIG_LABELS = ("paraphrase", "caller")  # ledger labels whose tokens are sampled on a big model
MAX_JOBS = 2
MOVE_ROOT = "~/overhear-sft-move1"


class MoveStop(SystemExit):
    """Raised, not returned: no step carries on past the cap by ignoring a result."""


def label_multiplier(label: str) -> float:
    return BIG_MODEL_MULTIPLIER if label.split("/", 1)[0] in BIG_LABELS else 1.0


def tokens_usd(tokens: Tokens, label: str, price: float = PLANNING_PRICE) -> float:
    return (tokens.train_tokens + tokens.prompt_tokens + tokens.generated_tokens) / 1e6 * price * label_multiplier(label)


def spent_usd(ledger: Ledger, price: float = PLANNING_PRICE) -> float:
    """Every settled token, plus the upper bound of every reservation still open (work that failed may still have billed)."""
    total = sum(tokens_usd(t, label, price) for label, t in ledger.totals.items())
    for res in ledger.reservations.values():
        total += tokens_usd(Tokens(**{f: int(res["tokens"].get(f, 0)) for f in FIELDS}), res["label"], price)
    return total


def ledger_path(root: str | Path) -> Path:
    return Path(root).expanduser() / "usage.json"


def open_ledger(root: str | Path) -> Ledger:
    """The move's strict ledger: created once under its lock, an error whenever it goes missing afterwards (a cap that restarts at zero is no cap)."""
    root = Path(root).expanduser()
    return Ledger.initialize(ledger_path(root), progress_root=root)


def reserve(ledger: Ledger, label: str, upper: Tokens, what: str, *, cap_usd: float = MOVE_CAP_USD, price: float = PLANNING_PRICE) -> str:
    """Write a reservation for `upper` tokens, or raise MoveStop. The cap test and the insertion are one step under the ledger's lock."""
    if not (math.isfinite(cap_usd) and 0 < cap_usd <= MOVE_CAP_USD) or not (math.isfinite(price) and price >= PLANNING_PRICE):
        raise MoveStop(f"STOPPED: the cap must be above 0 and at most ${MOVE_CAP_USD:.0f}, at a price of at least ${PLANNING_PRICE:.2f} a million tokens. Nothing was started.")

    def decide(led: Ledger) -> None:
        if len(led.reservations) >= MAX_JOBS:
            old = next(iter(led.reservations.values()))
            raise MoveStop(
                f"STOPPED: {len(led.reservations)} billed steps are open (the oldest '{old['label']}' at {old['at']}): either they are still running, or they did not "
                "finish and their real cost is unknown. Read the portal and run `reconcile --portal-usd <spent on this move>`, then run the same command again.")
        now = spent_usd(led, price)
        need = tokens_usd(upper, label, price)
        if now + need > cap_usd:
            raise MoveStop(f"STOPPED: the cap. Spent so far ${now:.2f} (ledger tokens at ${price:.2f} a million, open reservations included) and {what} would add up to "
                           f"${need:.2f} and pass ${cap_usd:.2f}. Nothing more was started.")

    return ledger.reserve(label, upper, check=decide)


def settle(ledger: Ledger, rid: str, actual: Tokens) -> None:
    ledger.settle(rid, actual)


def room_usd(ledger: Ledger, *, cap_usd: float = MOVE_CAP_USD, price: float = PLANNING_PRICE) -> float:
    return cap_usd - spent_usd(ledger, price)


@contextmanager
def job_slot(root: str | Path):
    """A billed job holds one of MAX_JOBS slot locks for its whole life. Refused when all are held."""
    root = Path(root).expanduser()
    root.mkdir(parents=True, exist_ok=True)
    held = None
    for n in range(MAX_JOBS):
        fh = open(root / f"usage.json.slot{n}", "w")
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            continue
        held = fh
        break
    if held is None:
        raise MoveStop(f"STOPPED: {MAX_JOBS} Looper jobs of this move are already running. At most {MAX_JOBS} at once: other workers may be using the organization's GPUs too.")
    try:
        yield
    finally:
        fcntl.flock(held, fcntl.LOCK_UN)
        held.close()


def jobs_running(root: str | Path) -> int:
    """How many billed jobs of this move hold a slot right now (a lock that cannot be taken is a job that is alive)."""
    root = Path(root).expanduser()
    n = 0
    for k in range(MAX_JOBS):
        p = root / f"usage.json.slot{k}"
        if not p.exists():
            continue
        with open(p, "w") as fh:
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                n += 1
            else:
                fcntl.flock(fh, fcntl.LOCK_UN)
    return n


@contextmanager
def run_lock(run_dir: str | Path):
    """One process at a time owns a run directory: two `train --seed 1` commands would write the same files and checkpoint names."""
    run_dir = Path(run_dir).expanduser()
    run_dir.mkdir(parents=True, exist_ok=True)
    fh = open(run_dir / ".run.lock", "w")
    try:
        fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        raise MoveStop(f"STOPPED: another command is already running {run_dir.name}. Nothing was started.") from None
    try:
        yield
    finally:
        fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()


class CountingSampler:
    """Counts the sample requests a sampler was asked to send; the count goes up BEFORE the request, so zero proves nothing left this machine."""

    def __init__(self, inner):
        self.inner = inner
        self.calls = 0

    async def sample(self, *args, **kwargs):
        self.calls += 1
        return await self.inner.sample(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self.inner, name)


def release_if_unsent(ledger: Ledger, rid: str, counted: CountingSampler) -> bool:
    """After a failure: close the reservation at zero when no request provably left this machine. Any other failure keeps the worst case counted."""
    if counted.calls == 0:
        ledger.settle(rid, Tokens())
        return True
    return False
