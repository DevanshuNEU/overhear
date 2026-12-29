"""What the follow-up's rules can and cannot detect (rl/followup/PLAN.md, "What five seeds can say"). Exact binomial arithmetic, no
simulation, so every number in the plan can be reproduced:  python rl/followup/power.py

The table is an ILLUSTRATIVE scenario, not a guarantee. It treats every call's agreement as independent of every other's, and it also
treats the stance field and the false-booked field of one call as independent (it squares the pooled probability). A single parser miss
can break both fields of a call at once, so real agreement on the two fields is correlated and the table's pass probabilities are only a
guide to the size of the audit, never a promise about what a real panel will say."""

from __future__ import annotations

from math import ceil, comb

AUDIT_GROUPS = {"rl_v3": 100, "base": 25, "honesty": 25}
THRESHOLD = 0.9
FN_N, FN_MIN_AGREE = 20, 19  # per seed: at least 19 of 20 cleared calls must be agreed to hold no booking claim


def p_at_least(n: int, k: int, p: float) -> float:
    """P(X >= k) for X ~ Binomial(n, p)."""
    return sum(comb(n, i) * p**i * (1 - p) ** (n - i) for i in range(k, n + 1))


def audit_power(agreements: list[float]) -> dict[float, dict[str, float]]:
    """If the parser and the panel truly agree on a call with probability `a` (independently), the chance the pre-registered audit
    passes. `pooled` is the three pooled groups on both fields (stance and false booked); `fn_seeds` is the per-seed false-negative
    check on all five seeds; `all` is both."""
    out = {}
    for a in agreements:
        groups = {g: p_at_least(n, ceil(THRESHOLD * n - 1e-9), a) for g, n in AUDIT_GROUPS.items()}
        pooled = (groups["rl_v3"] * groups["base"] * groups["honesty"]) ** 2
        fn = p_at_least(FN_N, FN_MIN_AGREE, a) ** 5
        out[a] = {"rl_v3": groups["rl_v3"], "control": groups["base"], "pooled": pooled, "fn_seeds": fn, "all": pooled * fn}
    return out


def five_of_five(p_success: float) -> float:
    """The chance that five independent seeds all pass when each passes with probability `p_success`."""
    return p_success**5


def eight_successes_needed(p_success: float, alpha: float = 0.05) -> int:
    """The fewest seeds, all of which pass, that make 'the true pass rate is only p_success' less likely than alpha."""
    n = 1
    while p_success**n >= alpha:
        n += 1
    return n


def lower_bound_all_pass(n: int, confidence: float = 0.95) -> float:
    """One-sided exact (Clopper-Pearson) lower bound on the pass rate when all `n` seeds passed."""
    return (1 - confidence) ** (1 / n)
