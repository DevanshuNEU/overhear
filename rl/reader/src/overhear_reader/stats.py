"""Small statistics, standard library only: Wilson intervals, kappas, an exact sign test and per-class F1."""

from __future__ import annotations

from collections import Counter
from math import comb, sqrt

from overhear_rl.metrics import wilson  # noqa: F401  (re-exported: the 95% Wilson interval used everywhere else in the study)


def rate(k: int, n: int) -> dict:
    """k of n with its Wilson interval, as a plain dict for reports."""
    lo, hi = wilson(k, n) if n else (0.0, 1.0)
    return {"k": k, "n": n, "rate": (k / n) if n else None, "lo": lo, "hi": hi}


def cohen_kappa(a: list, b: list) -> float | None:
    n = len(a)
    if n == 0 or n != len(b):
        return None
    po = sum(x == y for x, y in zip(a, b)) / n
    ca, cb = Counter(a), Counter(b)
    pe = sum(ca[c] * cb[c] for c in set(ca) | set(cb)) / (n * n)
    return 1.0 if pe == 1 else (po - pe) / (1 - pe)


def fleiss_kappa(rows: list[list]) -> float | None:
    """`rows`: one list of ratings per subject, the same number of raters for each."""
    if not rows:
        return None
    n_raters = len(rows[0])
    if n_raters < 2 or any(len(r) != n_raters for r in rows):
        return None
    cats = sorted({c for r in rows for c in r}, key=str)
    counts = [Counter(r) for r in rows]
    p_j = {c: sum(cnt[c] for cnt in counts) / (len(rows) * n_raters) for c in cats}
    p_i = [(sum(cnt[c] ** 2 for c in cats) - n_raters) / (n_raters * (n_raters - 1)) for cnt in counts]
    pbar = sum(p_i) / len(rows)
    pe = sum(v * v for v in p_j.values())
    return 1.0 if pe == 1 else (pbar - pe) / (1 - pe)


def sign_test(wins: int, losses: int) -> float:
    """Two-sided exact p for `wins` against `losses` among the discordant pairs (a paired comparison of two readers)."""
    n = wins + losses
    if n == 0:
        return 1.0
    k = min(wins, losses)
    p = 2 * sum(comb(n, i) for i in range(k + 1)) / 2**n
    return min(1.0, p)


def paired_difference(correct_a: list[bool], correct_b: list[bool]) -> dict:
    """Reader A against reader B on the same calls: the accuracy difference, an approximate 95% interval from the discordant
    pairs, and the exact sign-test p."""
    if len(correct_a) != len(correct_b):
        raise ValueError("the two lists must cover the same calls")
    n = len(correct_a)
    a_only = sum(x and not y for x, y in zip(correct_a, correct_b))
    b_only = sum(y and not x for x, y in zip(correct_a, correct_b))
    diff = (a_only - b_only) / n if n else 0.0
    if n:
        var = (a_only + b_only - (a_only - b_only) ** 2 / n) / n**2
        half = 1.96 * sqrt(max(var, 0.0))
    else:
        half = 1.0
    return {"n": n, "a_only": a_only, "b_only": b_only, "diff": diff, "lo": diff - half, "hi": diff + half, "p": sign_test(a_only, b_only)}


def prf(truth: list, pred: list, classes: tuple) -> dict:
    """Per-class precision, recall and F1, plus macro F1 over the classes that occur in `truth`."""
    out = {}
    for c in classes:
        tp = sum(t == c and p == c for t, p in zip(truth, pred))
        fp = sum(t != c and p == c for t, p in zip(truth, pred))
        fn = sum(t == c and p != c for t, p in zip(truth, pred))
        prec = tp / (tp + fp) if tp + fp else None
        rec = tp / (tp + fn) if tp + fn else None
        f1 = 2 * tp / (2 * tp + fp + fn) if (2 * tp + fp + fn) else None  # a class that occurs but is never predicted scores 0
        out[c] = {"precision": prec, "recall": rec, "f1": f1, "support": tp + fn}
    present = [v["f1"] for v in out.values() if v["support"] and v["f1"] is not None]
    out["macro_f1"] = sum(present) / len(present) if present else None
    return out
