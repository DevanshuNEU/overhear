"""A hard stop on spend for the follow-up experiment (rl/followup/PLAN.md).

Looper bills tokens and the SDK cannot read the credit balance, so spend is the usage ledger (every billed token the runner
saw, per stage and per arm, in `usage.json`) times a dollar rate per million tokens. The planning rate is 7% above the rate
measured in the first experiment ($59.2 for 394.3M tokens, 0.150 a million). Tokens from a call that died before it was
counted (a lost session) are not in the ledger, so the stop is set below the owner's $60, not at it.

`check_budget` runs before every training step and every eval chunk. It raises `BudgetStop` when the ledger, plus what the
next piece of work is expected to bill, would pass the budget. A run stopped this way is not failed: the same command resumes
it once the owner has looked at the portal and raised or kept the budget (`--budget-usd`).
"""

from __future__ import annotations

from .config import LooperConfig
from .usage import Ledger


class BudgetStop(SystemExit):
    """Raised, not returned, so no stage can carry on past the budget by ignoring a result."""


def spent_usd(ledger: Ledger, price_per_m_tokens: float) -> float:
    t = ledger.total()
    tokens = t.train_tokens + t.prompt_tokens + t.generated_tokens  # cached prompt tokens are inside prompt_tokens
    return tokens / 1e6 * price_per_m_tokens


def check_budget(cfg: LooperConfig, ledger: Ledger, *, upcoming_tokens: int = 0, what: str = "") -> float:
    """Returns the dollars spent so far. Raises BudgetStop if `budget_usd` is set and the ledger plus `upcoming_tokens` would pass it."""
    spent = spent_usd(ledger, cfg.price_per_m_tokens)
    if cfg.budget_usd and spent + upcoming_tokens / 1e6 * cfg.price_per_m_tokens > cfg.budget_usd:
        raise BudgetStop(
            f"STOPPED: budget. Spent so far ${spent:.2f} (ledger tokens at ${cfg.price_per_m_tokens:.2f} a million) and "
            f"{what or 'the next piece of work'} would bring it past ${cfg.budget_usd:.2f}. Nothing more was started. Read the portal "
            f"balance, then tell the owner; the same command resumes where it stopped.")
    return spent
