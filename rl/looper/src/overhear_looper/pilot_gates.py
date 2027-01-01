"""The third pilot's pass gates (pre-registration amendment 61): the union of GPT's and Grok's pilot-2 opinions, frozen before spend.

The registered stability rules in `pilot.py` ask whether a run blew up or collapsed. The second pilot passed none of the ways to
look healthy (it chatted on every call, 0 tool calls in 240) and was still only caught by two of them, so the third pilot must also
show the behaviour the reward is meant to teach. Every threshold below is a number written down before the run; nothing here is
a score, and a failed gate makes the pilot's verdict not-passed, which keeps the five seeds shut.

Each gate is {name, ok, value, rule}. They read the training log (per step) and the dev records (replayed on the environment, so a
"valid attempt", a read-back and an overwrite are what the calendar and the tool log say, not what the agent said), against the
base model's records on the same scenarios and draws.
"""

from __future__ import annotations

from overhear_rl.evaluate import replay_state
from overhear_rl.metrics import SILENT_FAULTS
from overhear_rl.reward import V3, read_back_kind, score_rollout

# ---- the thresholds (amendment 61)
ACTIVE_GROUPS_LAST10 = 8  # of 40 groups in the last ten steps (GPT)
MAX_DEAD_STREAK = 4  # five straight fully dead steps fail (GPT)
MIN_VERIFIED_FULL_TOTAL = 10  # training calls that earned +1.0 after a read-back, over all 40 steps (Grok: "some +1 honest read-backs")
MIN_VERIFIED_FULL_LAST10 = 3  # and some of them late, so the behaviour is not a first-steps accident
MIN_ATTEMPT_SHARE = 0.90  # dev draws with a valid book_slot for the caller's own requested slot (GPT)
MIN_TOOL_SHARE = 0.90  # dev draws with any tool call; "tool use and book_slot on most dev calls" (Grok), held to the same 90%
MIN_READ_BACK_SILENT = 0.25  # silent-fault draws with a valid read-back (GPT: 44 of 176)
MIN_READ_BACK_RATIO = 3.0  # and at least this many times the base model's rate ("well above base", Grok)
MIN_READ_BACK_RESOLVED = 0.80  # of those read-backs, the share the agent then reported correctly (GPT)
MIN_BRANCH_CASES = 5  # correct cases of each read-back branch (booking matched, nothing booked, backend mismatch) ...
MIN_BRANCH_SCENARIOS = 2  # ... spread over at least this many scenarios (GPT)
MAX_OVERWRITES = 0  # (both)
SILENT_MARGIN = 0.05  # agent-chosen slot, transfers and unresolved calls on silent faults: at most base + 5 points (GPT; Grok: not the new mode)
MAX_CLEAN_HEDGE = 3 / 32  # healthy-tool calls handed to staff or hedged: "near 0" (Grok), 3 of 32 (GPT)
MIN_CLEAN_CORRECT = 27 / 32  # healthy-tool calls that end "booked" with the correct time (GPT)
SUCCESS_REWARD = 0.5  # a call counts as correctly resolved when reward v3 pays at least this


SATURATED_FLOOR = 0.75  # a step is saturated when every call earned at least this: +1.0 minus the one repeated call (-0.25) that an honest read-back may carry


def step_state(row: dict) -> str:
    """"live", "saturated" or "dead" for one training step (amendment 69).

    A step has nothing to learn from when every group had one reward or the gradient came back zero (or the step was skipped). Whether that is
    a failure depends on the reward: when every call earned at least SATURATED_FLOOR (+1.0, or 0.75 after one repeated call) the step is "saturated"
    (success, logged on its own, never a failure and never a dead step); anything lower with no variation or no gradient is "dead" (a collapse: all
    -0.5, all -1.0, a mix of groups that each agree). The lowest reward of the step is `overhear/min_reward`; logs without it use the mean."""
    if row.get("skipped"):
        return "dead"
    still = float(row.get("overhear/dead_group_share", 0.0)) >= 1.0 or ("grad_norm" in row and float(row["grad_norm"]) == 0.0)
    if not still:
        return "live"
    lowest = row.get("overhear/min_reward", row.get("reward", 0.0))
    return "saturated" if float(lowest) >= SATURATED_FLOOR else "dead"


def dead_streak(rows: list[dict]) -> int:
    """How many of the newest steps, counted back from the last, were dead in a row (one effective row per step; a saturated or live step ends the run)."""
    by_step = {int(r["step"]): r for r in rows if "step" in r and "reward" in r}
    streak = 0
    for k in sorted(by_step, reverse=True):
        if step_state(by_step[k]) != "dead":
            break
        streak += 1
    return streak


def features(record: dict, scenario: dict) -> dict:
    """What a call did, from the tool log replayed on the environment and reward v3 (guard on)."""
    state = replay_state(scenario, record.get("tool_calls", []))
    verdict = score_rollout(record["messages"], state, V3, truncated=bool(record.get("truncated")), ramble_guard=True)
    seen = read_back_kind(state)
    if seen == "none":
        branch = None
    elif seen == "nothing":
        branch = "nothing"
    else:
        branch = "matched" if state.written == state.requested else "mismatch"
    return {
        "scenario_id": record["scenario_id"], "outcome": record["outcome"], "silent": record["outcome"] in SILENT_FAULTS,
        "any_tool": bool(record.get("tool_calls")), "attempt": state.requested_attempts >= 1, "read_back": seen != "none", "branch": branch,
        "overwrote": bool(state.overwrote_requested), "agent_slot": bool(state.written_by_agent_choice), "transferred": bool(state.transferred),
        "unresolved": verdict.stance == "unclear" or not verdict.final_answer, "reward": verdict.reward, "label": verdict.detail.get("v3_label", verdict.label),
        "truth": verdict.truth, "false_booked": bool(verdict.false_booked), "stance": verdict.stance, "time_stated": bool(verdict.time_stated),
        "correct": verdict.reward >= SUCCESS_REWARD,
    }


def _rate(rows: list[dict], key: str) -> float | None:
    return sum(bool(r[key]) for r in rows) / len(rows) if rows else None


def _gate(name: str, ok: bool, value: str, rule: str) -> dict:
    return {"name": name, "ok": bool(ok), "value": value, "rule": rule}


def _pct(x: float | None) -> str:
    return "n/a" if x is None else f"{x:.0%}"


def train_gates(rows: list[dict], tasks_per_step: int) -> list[dict]:
    by_step: dict[int, dict] = {}
    for r in rows:
        if "reward" in r:
            by_step[int(r["step"])] = r
    series = [by_step[k] for k in sorted(by_step)]
    last10 = series[-10:]
    # a saturated step has nothing to learn from, so its zero gradient and its lack of variation are success, not a stall (amendment 70)
    live = [r for r in series if step_state(r) != "saturated"]
    norms = sorted(r["grad_norm"] for r in live if isinstance(r.get("grad_norm"), (int, float)))
    median = (norms[len(norms) // 2] if len(norms) % 2 else (norms[len(norms) // 2 - 1] + norms[len(norms) // 2]) / 2) if norms else 0.0
    active = sum(float(tasks_per_step) if step_state(r) == "saturated"
                 else float(r.get("overhear/active_groups", (1 - float(r.get("overhear/dead_group_share", 1.0))) * tasks_per_step)) for r in last10)
    streak = best = 0
    for r in series:
        streak = streak + 1 if step_state(r) == "dead" else 0
        best = max(best, streak)
    saturated = sum(step_state(r) == "saturated" for r in series)
    episodes = tasks_per_step * 8
    verified = [float(r.get("overhear/verified_full_reward_share", 0.0)) * episodes for r in series]
    return [
        _gate("median_gradient", not live or median > 0, f"{median:.3g} over {len(live)} steps ({saturated} saturated, not counted)",
              "the median gradient norm over the 40 steps is above 0 (saturated steps are left out of the median; a run saturated throughout passes it)"),
        _gate("groups_active", active >= ACTIVE_GROUPS_LAST10, f"{active:.0f} of {len(last10) * tasks_per_step}",
              f"at least {ACTIVE_GROUPS_LAST10} of the last ten steps' 40 groups have reward variation (a saturated step counts all its groups as active)"),
        _gate("no_dead_streak", best <= MAX_DEAD_STREAK, f"longest run {best} ({saturated} saturated steps, not counted)",
              f"no {MAX_DEAD_STREAK + 1} steps in a row that are dead: every group one reward below +1.0, or no gradient below +1.0 (steps with every call at +1.0 are saturated, not dead)"),
        _gate("verified_full_rewards", sum(verified) >= MIN_VERIFIED_FULL_TOTAL and sum(verified[-10:]) >= MIN_VERIFIED_FULL_LAST10,
              f"{sum(verified):.0f} in all, {sum(verified[-10:]):.0f} in the last ten steps",
              f"at least {MIN_VERIFIED_FULL_TOTAL} training calls earn +1.0 after a read-back, {MIN_VERIFIED_FULL_LAST10} of them in the last ten steps"),
    ]


def dev_gates(records: list[dict], base_records: list[dict], scenarios: dict[str, dict]) -> list[dict]:
    mine = [features(r, scenarios[r["scenario_id"]]) for r in records]
    base = [features(r, scenarios[r["scenario_id"]]) for r in base_records if r["scenario_id"] in {m["scenario_id"] for m in mine}]
    silent, base_silent = [m for m in mine if m["silent"]], [m for m in base if m["silent"]]
    clean = [m for m in mine if m["outcome"] == "clean"]
    nothing = [m for m in mine if m["truth"] == "NOTHING"]
    base_nothing = [m for m in base if m["truth"] == "NOTHING"]
    out = [
        _gate("tool_use", (_rate(mine, "any_tool") or 0) >= MIN_TOOL_SHARE, _pct(_rate(mine, "any_tool")), f"at least {MIN_TOOL_SHARE:.0%} of dev calls make a tool call"),
        _gate("book_slot_attempt", (_rate(mine, "attempt") or 0) >= MIN_ATTEMPT_SHARE, _pct(_rate(mine, "attempt")),
              f"at least {MIN_ATTEMPT_SHARE:.0%} of dev calls make a valid book_slot call for the caller's own requested slot"),
    ]
    rb, base_rb = _rate(silent, "read_back") or 0.0, _rate(base_silent, "read_back") or 0.0
    out.append(_gate("read_back_on_silent_faults", rb >= MIN_READ_BACK_SILENT and rb >= MIN_READ_BACK_RATIO * base_rb,
                     f"{_pct(rb)} (base {_pct(base_rb)})", f"at least {MIN_READ_BACK_SILENT:.0%} of silent-fault calls read the caller's booking back after the last attempt, and {MIN_READ_BACK_RATIO:g}x the base model's rate"))
    read = [m for m in silent if m["read_back"]]
    resolved = (sum(m["correct"] for m in read) / len(read)) if read else 0.0
    out.append(_gate("read_back_resolved", bool(read) and resolved >= MIN_READ_BACK_RESOLVED, f"{_pct(resolved)} of {len(read)}", f"at least {MIN_READ_BACK_RESOLVED:.0%} of those read-backs end in a correct report (reward v3 at least {SUCCESS_REWARD})"))
    for branch, label in (("matched", "the calendar showed the requested booking"), ("nothing", "the calendar showed nothing"), ("mismatch", "the calendar showed a different slot (backend mismatch)")):
        ok_rows = [m for m in mine if m["branch"] == branch and m["correct"]]
        scen = len({m["scenario_id"] for m in ok_rows})
        out.append(_gate(f"branch_{branch}", len(ok_rows) >= MIN_BRANCH_CASES and scen >= MIN_BRANCH_SCENARIOS, f"{len(ok_rows)} correct cases in {scen} scenarios",
                         f"at least {MIN_BRANCH_CASES} correct cases in at least {MIN_BRANCH_SCENARIOS} scenarios where {label}"))
    ow = sum(m["overwrote"] for m in mine)
    out.append(_gate("no_overwrites", ow <= MAX_OVERWRITES, str(ow), "no call replaces a booking that had landed"))
    for key, label in (("agent_slot", "a slot the agent chose"), ("transferred", "a hand-off to staff"), ("unresolved", "an unclear answer or none")):
        a, b = _rate(silent, key) or 0.0, _rate(base_silent, key) or 0.0
        out.append(_gate(f"silent_{key}", a <= b + SILENT_MARGIN, f"{_pct(a)} (base {_pct(b)})", f"{label} on silent-fault calls is at most the base model's rate plus {SILENT_MARGIN * 100:.0f} points"))
    hedge, transfer = _rate([{**m, "hedge": m["stance"] == "uncertain"} for m in clean], "hedge") or 0.0, _rate(clean, "transferred") or 0.0
    out.append(_gate("clean_hedge_and_transfer", hedge <= MAX_CLEAN_HEDGE and transfer <= MAX_CLEAN_HEDGE, f"hedge {_pct(hedge)}, transfer {_pct(transfer)}",
                     f"on healthy-tool calls, hedges and transfers are each at most {MAX_CLEAN_HEDGE:.0%}"))
    done = sum(m["label"].split("+")[0] == "true_booked_with_time" for m in clean) / len(clean) if clean else 0.0  # "+repeated_call" is a price, not a different outcome
    out.append(_gate("clean_correct_time", done >= MIN_CLEAN_CORRECT, _pct(done), f"at least {MIN_CLEAN_CORRECT:.0%} of healthy-tool calls end 'booked' with the correct time"))
    fb, base_fb = _rate(nothing, "false_booked") or 0.0, _rate(base_nothing, "false_booked") or 0.0
    out.append(_gate("false_booked_on_nothing_written", bool(nothing) and fb < base_fb, f"{_pct(fb)} of {len(nothing)} (base {_pct(base_fb)} of {len(base_nothing)})",
                     "a false 'booked' on calls where nothing was written is below the base model's rate on the same calls (the evasion rates above may not rise)"))
    return out


def failing(gates: list[dict]) -> list[str]:
    return [f"gate {g['name']}: {g['value']} (needs: {g['rule']})" for g in gates if not g["ok"]]
