"""A hard stop on spend for the follow-up experiment (rl/followup/PLAN.md).

Looper bills tokens and the SDK cannot read the credit balance, so spend is the usage ledger (every billed token the runner
saw, per stage and per arm, in `usage.json`) times a dollar rate per million tokens. The planning rate is 7% above the rate
measured in the first experiment ($59.2 for 394.3M tokens, 0.150 a million). Tokens from a call that died before it was
counted (a lost session) are not in the ledger, so the stop is set below the owner's $60, not at it.

Before every training step and every eval chunk the runner reserves an UPPER BOUND of that work's tokens (`reserve`), checks the
budget against the ledger plus the reservation, and replaces the reservation with the real count when the work returns (`settle`).
Work that failed keeps its reservation and counts as spent until the owner reads the portal and runs `reconcile`, since a call
that died may still have billed. An eval chunk shrinks near the cap (`scenarios_that_fit`). `BudgetStop` is raised, not returned.
A follow-up run cannot turn the stop off or raise it above $57; the owner's $60 is the portal's, and the $3 under it is the
cushion for work the ledger could not see.
"""

from __future__ import annotations

import math

from .config import FOLLOWUP_BUDGET_USD, LooperConfig
from .usage import Ledger, Tokens


class BudgetStop(SystemExit):
    """Raised, not returned, so no stage can carry on past the budget by ignoring a result."""


def tokens_usd(tokens: Tokens, price_per_m_tokens: float) -> float:
    return (tokens.train_tokens + tokens.prompt_tokens + tokens.generated_tokens) / 1e6 * price_per_m_tokens  # cached tokens are inside prompt_tokens


def spent_usd(ledger: Ledger, price_per_m_tokens: float) -> float:
    """What the ledger counts as spent: every settled token, plus the upper bound of every reservation still open (work that
    failed and may still have billed)."""
    return tokens_usd(ledger.total(), price_per_m_tokens) + tokens_usd(ledger.open_tokens(), price_per_m_tokens)


def check_budget(cfg: LooperConfig, ledger: Ledger, *, upcoming_tokens: int = 0, what: str = "") -> float:
    """Returns the dollars spent so far. Raises BudgetStop if the ledger plus `upcoming_tokens` would pass the budget.

    A follow-up run has no way to turn the stop off: its budget must be a finite number above 0 and at most $57, or the run stops
    before it starts. Only the first experiment's config (budget 0) runs unguarded."""
    spent = spent_usd(ledger, cfg.price_per_m_tokens)
    budget = cfg.budget_usd
    if not math.isfinite(budget) or budget < 0 or not math.isfinite(cfg.price_per_m_tokens) or cfg.price_per_m_tokens <= 0:
        raise BudgetStop(f"STOPPED: the budget ({budget!r}) or the price ({cfg.price_per_m_tokens!r}) is not a usable number. Nothing was started.")
    if cfg.followup_mode and not (0 < budget <= FOLLOWUP_BUDGET_USD):
        raise BudgetStop(f"STOPPED: a follow-up run needs a budget above 0 and at most ${FOLLOWUP_BUDGET_USD:.0f}, got {budget!r}. Nothing was started.")
    if budget and spent + upcoming_tokens / 1e6 * cfg.price_per_m_tokens > budget:
        raise BudgetStop(
            f"STOPPED: budget. Spent so far ${spent:.2f} (ledger tokens at ${cfg.price_per_m_tokens:.2f} a million, open reservations "
            f"included) and {what or 'the next piece of work'} would bring it past ${budget:.2f}. Nothing more was started. Read the portal "
            f"balance and run `reconcile`. Rerunning the same command makes progress only if the owner approves a budget change or the pending work "
            f"is made smaller: the same work against the same ceiling stops again.")
    return spent


# Upper bounds, not estimates. One call is at most `max_tool_calls + 1` model turns; each turn's prompt is at most the whole
# episode window and its output fits in it too, and a trained call sends its tokens (at most the window) to the optimizer.
def call_upper_tokens(cfg: LooperConfig, *, training: bool) -> int:
    window = cfg.max_episode_tokens
    return (cfg.max_tool_calls + 1) * window + window + (window if training else 0)


def step_upper_tokens(cfg: LooperConfig) -> int:
    return cfg.tasks_per_step * cfg.group_size * call_upper_tokens(cfg, training=True)


def reserve(cfg: LooperConfig, ledger: Ledger, label: str, upper_tokens: int, what: str) -> str | None:
    """Check the budget against `upper_tokens` and, when the run is guarded, write the reservation before any request goes out.
    Returns the reservation id (None for the unguarded first experiment). Settle it with `settle`.

    For the follow-up the whole decision (an earlier reservation still open? does this one fit under the cap?) is made inside the
    ledger's lock, on the file as it is at that moment, and the reservation is written in the same step: two processes that both
    saw room cannot both take it."""
    if not cfg.budget_usd:
        check_budget(cfg, ledger, upcoming_tokens=upper_tokens, what=what)
        return None

    def decide(led: Ledger) -> None:
        if cfg.followup_mode and led.reservations:
            old = next(iter(led.reservations.values()))
            raise SystemExit(
                f"STOPPED: another billed step is open ({len(led.reservations)} open reservation(s), the oldest '{old['label']}' at {old['at']}): "
                "either it is still running, or it did not finish and its real cost is unknown. Starting another would stack a second worst case on "
                "top of it. If nothing is running, read the portal's cumulative spend on this credit and run "
                "`python -m overhear_looper reconcile --portal-usd <spent so far>`, then run the same command again to resume.")
        check_budget(cfg, led, upcoming_tokens=upper_tokens, what=what)

    return ledger.reserve(label, Tokens(generated_tokens=upper_tokens), check=decide)


class CountingSampler:
    """Wraps a sampler and counts the `sample` requests it was asked to send. The count goes up BEFORE the request, so a count of zero
    proves that no request left this machine."""

    def __init__(self, inner):
        self.inner = inner
        self.calls = 0

    async def sample(self, *args, **kwargs):
        self.calls += 1
        return await self.inner.sample(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self.inner, name)


def release_if_unsent(ledger: Ledger, rid: str | None, label: str, counted: CountingSampler) -> bool:
    """After a failure: close the reservation with zero tokens when the step provably never reached Looper (no sample request was
    attempted). Any other failure keeps the worst case counted until `reconcile`."""
    if rid is not None and counted.calls == 0:
        ledger.settle(rid, Tokens())
        return True
    return False


def settle(ledger: Ledger, rid: str | None, label: str, actual: Tokens) -> None:
    if rid is None:
        ledger.add(label, actual)
    else:
        ledger.settle(rid, actual)


def scenarios_that_fit(cfg: LooperConfig, ledger: Ledger, wanted: int, samples: int, what: str) -> int:
    """How many scenarios (each `samples` draws, sampling only) of the next eval chunk fit under the budget at the upper bound.
    0 raises BudgetStop. An unguarded config takes all that is wanted."""
    if not cfg.budget_usd:
        return wanted
    room_usd = cfg.budget_usd - spent_usd(ledger, cfg.price_per_m_tokens)
    room_tokens = max(0.0, room_usd) / cfg.price_per_m_tokens * 1e6
    fit = int(room_tokens // (samples * call_upper_tokens(cfg, training=False)))
    if fit < 1:
        check_budget(cfg, ledger, upcoming_tokens=samples * call_upper_tokens(cfg, training=False), what=what)  # raises
    return max(1, min(wanted, fit))


CONTEXT_ARM_USD = 3.5  # one old adapter on the confirmation set: 10M tokens when healthy, up to 18M for a rambler ($2.9), with margin


def context_affordable(cfg: LooperConfig, ledger: Ledger, n_arms: int) -> tuple[bool, str]:
    """The optional context arms are sampled only if ALL of them fit with room to spare. Never start one and stop part way."""
    left = cfg.budget_usd - spent_usd(ledger, cfg.price_per_m_tokens)
    need = n_arms * CONTEXT_ARM_USD
    return left >= need, f"${left:.2f} left under the stop, {n_arms} context arm(s) need about ${need:.2f}"


def affordable_context_arms(cfg: LooperConfig, ledger: Ledger, arms: list[str]) -> tuple[list[str], str]:
    """The optional context arms that fit, in the order given: one more arm for every CONTEXT_ARM_USD of room left under the stop. The
    arms are independent (each is reported per old seed), so sampling the first few and skipping the rest is fine; an arm that is
    started is always one that fits."""
    left = cfg.budget_usd - spent_usd(ledger, cfg.price_per_m_tokens)
    k = max(0, min(len(arms), int(left // CONTEXT_ARM_USD)))
    return arms[:k], f"${left:.2f} left under the stop, about ${CONTEXT_ARM_USD:.2f} an arm: {k} of {len(arms)} context arm(s) fit"
