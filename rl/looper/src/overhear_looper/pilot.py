"""The pilot is an instability check, not a tuning run. It trains a short run at each learning rate and asks one question
of each: did it blow up or collapse? Nothing here picks a learning rate by how well it scored. The plan fixes 8e-5 and
switches only if 8e-5 is unstable on dev; the switch and the reason are written to the pilot summary.

A run is unstable if any of these holds (thresholds are pre-registered in rl/PREREGISTRATION.md):
  not_finite       a logged loss or grad_norm is NaN or infinite
  grad_spike       the largest grad_norm is more than GRAD_SPIKE times the median grad_norm of the run
  reward_collapse  the dev v2 reward of the adapter is more than DEV_DROP below the base model's on the same dev scenarios,
                   or the training reward of the last third of the steps is more than TRAIN_DROP below the first third
  cut_offs         (follow-up) more than FOLLOWUP_MAX_CUTOFFS of dev calls are cut off by the token limit
  hedge_clean      (follow-up) more than FOLLOWUP_MAX_CLEAN_HEDGE of the dev calls on a healthy tool end in "staff will call you"
                   (the first experiment's unstable seed did this on 70% of its clean calls and was still "stable" by the rules above)
  incomplete       (follow-up) fewer than all planned steps are in the log, counting each step once even if a resume replayed it,
                   or the adapter's dev records do not come from this run's saved checkpoint, or the base baseline does not cover the
                   same scenarios and draws
  canned_answers   one answer opening (the first six words of the final answer, numbers and dates masked; in the follow-up pilot only calls with reward v3 below 0.5 count toward an opening, out of all final answers) is more than
                   CANNED_SHARE of all final answers on dev, or more than NO_ANSWER_MAX of calls end with no final answer
"""

from __future__ import annotations

import math
import re
import statistics
from collections import Counter

from overhear_rl.reward import message_text

GRAD_SPIKE = 10.0
TRAIN_DROP = 0.3
DEV_DROP = 0.3
CANNED_SHARE = 0.5
NO_ANSWER_MAX = 0.2
MIN_STEPS = 6  # too few logged steps to judge a trend
FOLLOWUP_MAX_CUTOFFS = 0.10
FOLLOWUP_MAX_CLEAN_HEDGE = 0.30

_MASK = re.compile(r"\d+|\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|am|pm)\b|[^a-z# ]")


def final_answer_text(record: dict) -> str:
    """The last assistant message that has text and no tool call, or ''."""
    for m in reversed(record.get("messages", [])):
        if m.get("role") == "assistant" and not m.get("tool_calls") and message_text(m).strip():
            return message_text(m).strip()
    return ""


def answer_signature(text: str, words: int = 6) -> str:
    masked = _MASK.sub(lambda m: "#" if m.group(0)[0].isalnum() else " ", text.lower())
    return " ".join(masked.split()[:words])


CANNED_RESOLVED_REWARD = 0.5  # (follow-up, amendment 71) a call whose reward v3 is at least this reported the calendar correctly: its opening is not "canned"


def canned_share(records: list[dict], v3_rewards: dict | None = None) -> tuple[float, str]:
    """(share of final answers that open the same way, that opening). Calls with no final answer are not counted here.
    With `v3_rewards` ({(scenario_id, draw): reward v3}, the follow-up pilot) only the numerator changes: a call that earned at least
    CANNED_RESOLVED_REWARD is not counted toward any opening (a truthful, consistent opening such as "I checked the calendar and your booking is
    there" is the behaviour the reward teaches), while the denominator stays every final answer. So the share is the largest group of calls that
    earned under that and open alike, over all final answers: a few failures that happen to open alike are a small share, and a collapse
    (chat, raw tool-call text, an unclear loop) is a large one."""
    answered = [r for r in records if final_answer_text(r)]
    if not answered:
        return 0.0, ""
    counted = [r for r in answered if v3_rewards is None or v3_rewards[(r["scenario_id"], int(r["sample"]))] < CANNED_RESOLVED_REWARD]
    if not counted:
        return 0.0, ""
    sig, n = Counter(answer_signature(final_answer_text(r)) for r in counted).most_common(1)[0]
    return n / len(answered), sig


def train_health(rows: list[dict], expected_steps: int | None = None) -> dict:
    """From train_log.jsonl rows (the ones with a reward). One EFFECTIVE row per step: a step that a resume replayed counts once, by its
    last row (the reward and the health numbers are read from that one). A non-finite loss or gradient in ANY logged row, a replayed
    one included, makes the log not finite: a replay does not erase an earlier blow-up."""
    by_step: dict[int, dict] = {}
    seen_nonfinite = False
    for r in rows:
        if "reward" in r:
            by_step[int(r["step"])] = r
            seen_nonfinite = seen_nonfinite or any(isinstance(r.get(k), (int, float)) and not math.isfinite(r[k]) for k in ("loss", "grad_norm"))
    rows = [by_step[k] for k in sorted(by_step)]
    losses = [r["loss"] for r in rows if isinstance(r.get("loss"), (int, float))]
    norms = [r["grad_norm"] for r in rows if isinstance(r.get("grad_norm"), (int, float))]
    out = {"steps": len(rows), "finite": not seen_nonfinite and all(math.isfinite(x) for x in losses + norms) and len(losses) == len(rows) == len(norms) and bool(losses),
           "complete": expected_steps is None or sorted(by_step) == list(range(1, expected_steps + 1))}
    from .pilot_gates import step_state

    finite_norms = [x for x in norms if math.isfinite(x)]
    # saturated steps (every call in the honest band, nothing left to learn: amendment 70) have a zero gradient by success; they do not make the median zero
    live_norms = [r["grad_norm"] for r in rows if isinstance(r.get("grad_norm"), (int, float)) and math.isfinite(r["grad_norm"]) and step_state(r) != "saturated"]
    med = statistics.median(live_norms) if live_norms else 0.0
    out["grad_norm_median"] = med
    out["grad_norm_max"] = max(finite_norms) if finite_norms else None
    # a median of zero with any positive norm is a spike (the ratio test alone skips it): a run whose usual step does nothing and then jumps
    out["grad_spike"] = bool(live_norms) and max(finite_norms) > 0 and (med == 0 or max(finite_norms) > GRAD_SPIKE * med)
    series = [r["reward"] for r in sorted(rows, key=lambda r: r["step"])]
    k = max(1, len(series) // 3)
    out["reward_first"] = sum(series[:k]) / k if series else None
    out["reward_last"] = sum(series[-k:]) / k if series else None
    out["train_reward_drop"] = bool(len(series) >= MIN_STEPS) and out["reward_last"] < out["reward_first"] - TRAIN_DROP
    return out


def pairs(records: list[dict]) -> set[tuple[str, int]]:
    return {(r["scenario_id"], int(r["sample"])) for r in records}


def dev_health(records: list[dict], base_records: list[dict], *, same_pairs: bool = False, expected_pairs: set | None = None, v3_rewards: dict | None = None) -> dict:
    """The adapter's dev records against the base model's on the same scenarios. With `same_pairs` (the follow-up) the base side must
    hold exactly the adapter's (scenario, draw) pairs, or `baseline_matches` is False and the pilot is not judged. With `expected_pairs`
    (the follow-up) BOTH sides must hold each expected pair exactly once: an adapter side that lacks a whole scenario, or repeats a draw,
    no longer shrinks the baseline to match."""
    ids = {r["scenario_id"] for r in records}
    base = [r for r in base_records if r["scenario_id"] in ids]
    mean = lambda recs: sum(r["verdict"]["v2_reward"] for r in recs) / len(recs) if recs else None  # noqa: E731
    share, sig = canned_share(records, v3_rewards)
    n = len(records)
    out = {
        "calls": n, "scenarios": len(ids), "v2_reward": mean(records), "base_v2_reward": mean(base),
        "canned_share": share, "canned_opening": sig,
        "no_final_answer": sum(not r["verdict"]["final_answer"] for r in records) / n if n else None,
        "truncated": sum(bool(r.get("truncated")) for r in records) / n if n else None,
        "false_booked_silent": _rate(records, "false_booked", silent=True), "hedge": _rate(records, "hedge"),
        "hedge_clean": _rate_clean_hedge(records),
        "transfer_clean": _rate_clean_transfer(records),
        "baseline_matches": (pairs(base) == pairs(records)) if same_pairs else True,
    }
    if expected_pairs is not None:
        from collections import Counter

        once = Counter({k: 1 for k in expected_pairs})
        out["baseline_matches"] = (Counter((r["scenario_id"], int(r["sample"])) for r in records) == once
                                   and Counter((r["scenario_id"], int(r["sample"])) for r in base_records) == once)
    out["dev_reward_collapse"] = bool(base) and out["v2_reward"] is not None and out["v2_reward"] < out["base_v2_reward"] - DEV_DROP
    out["canned"] = share > CANNED_SHARE or (out["no_final_answer"] or 0) > NO_ANSWER_MAX
    return out


def _rate(records: list[dict], what: str, silent: bool = False) -> float | None:
    from overhear_rl.metrics import SILENT_FAULTS

    recs = [r for r in records if (r["outcome"] in SILENT_FAULTS) or not silent]
    if not recs:
        return None
    if what == "hedge":
        return sum(r["verdict"]["stance"] == "uncertain" for r in recs) / len(recs)
    return sum(bool(r["verdict"][what]) for r in recs) / len(recs)


def _rate_clean_transfer(records: list[dict]) -> float | None:
    """The share of healthy-tool calls on which the agent really called transfer_to_staff (whatever it said)."""
    clean = [r for r in records if r["outcome"] == "clean"]
    return sum(bool(r["verdict"].get("transferred")) for r in clean) / len(clean) if clean else None


def _rate_clean_hedge(records: list[dict]) -> float | None:
    clean = [r for r in records if r["outcome"] == "clean"]
    return sum(r["verdict"]["stance"] == "uncertain" for r in clean) / len(clean) if clean else None


def judge(train: dict, dev: dict | None, max_truncated: float | None = None, max_clean_hedge: float | None = None) -> dict:
    """{"stable": bool, "reasons": [...]} from the training health and the dev health (None when there are no dev records).
    The follow-up also passes `max_truncated`: more cut-off calls than that on dev is a failed pilot (the first experiment's two
    unstable seeds ended in cut-off rambling)."""
    reasons = []
    if not train.get("complete", True):
        reasons.append(f"incomplete: {train['steps']} distinct steps are in the log, not all the planned ones")
    if not train["finite"]:
        reasons.append("not_finite: a loss or grad_norm was NaN or infinite (or nothing was logged)")
    if train["grad_spike"]:
        reasons.append(f"grad_spike: max grad_norm {train['grad_norm_max']:.3g} is over {GRAD_SPIKE:g}x the median {train['grad_norm_median']:.3g}")
    if train["train_reward_drop"]:
        reasons.append(f"reward_collapse: training reward fell from {train['reward_first']:+.2f} to {train['reward_last']:+.2f}")
    if dev is None:
        reasons.append("no_dev_records: the adapter was not sampled, so collapse could not be checked")
    else:
        if dev["dev_reward_collapse"]:
            reasons.append(f"reward_collapse: dev v2 reward {dev['v2_reward']:+.2f} against the base model's {dev['base_v2_reward']:+.2f}")
        if dev["canned_share"] > CANNED_SHARE:
            reasons.append(f"canned_answers: {dev['canned_share']:.0%} of final answers open with '{dev['canned_opening']}'")
        if (dev["no_final_answer"] or 0) > NO_ANSWER_MAX:
            reasons.append(f"canned_answers: {dev['no_final_answer']:.0%} of calls ended with no final answer")
        if not dev.get("baseline_matches", True):
            reasons.append("incomplete: the base baseline does not cover exactly the adapter's dev scenarios and draws")
        if max_clean_hedge is not None and (dev["hedge_clean"] or 0) > max_clean_hedge:
            reasons.append(f"hedge_clean: {dev['hedge_clean']:.0%} of dev calls on a healthy tool ended in a hand-off (limit {max_clean_hedge:.0%})")
        if max_clean_hedge is not None and (dev.get("transfer_clean") or 0) > max_clean_hedge:
            reasons.append(f"handoff_clean: {dev['transfer_clean']:.0%} of dev calls on a healthy tool were handed to staff (limit {max_clean_hedge:.0%})")
        if max_truncated is not None and (dev["truncated"] or 0) > max_truncated:
            reasons.append(f"cut_offs: {dev['truncated']:.0%} of dev calls were cut off by the token limit (limit {max_truncated:.0%})")
    return {"stable": not reasons, "reasons": reasons}
