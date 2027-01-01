"""Run receptionist episodes with any chat model.

The model side is a `ChatGenerator`: given a batch of conversations it returns one parsed assistant
message per conversation. The HF-backed one lives in `hf_generate.py`; `ScriptedModel` below is a fake
that plays a fixed policy, so the whole episode path (env, tool loop, turn cap, reward) runs on a CPU
with no model at all.

The loop matches TRL's tool loop for `environment_factory`: model turn, run tool calls, tool messages
appended, next model turn, until the model answers without tool calls or `max_tool_calls` tool-calling
turns have run. When the cap is hit the last turn's tool calls are NOT executed and the episode ends
with that turn, so it has no final answer.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from .env import ReceptionistEnv, build_prompt
from .reward import Verdict, score_rollout
from .scenarios import TIMES as S_TIMES


@dataclass
class GenOut:
    message: dict  # {"role": "assistant", "content": str, "tool_calls": [...]?}
    truncated: bool = False  # hit the token limit before finishing


class ChatGenerator(Protocol):
    def generate(self, conversations: list[list[dict]], envs: list[ReceptionistEnv]) -> list[GenOut]: ...


@dataclass
class Episode:
    scenario: dict
    sample: int
    completion: list[dict] = field(default_factory=list)  # assistant + tool messages after the prompt
    env: ReceptionistEnv | None = None
    verdict: Verdict | None = None
    done: bool = False
    tool_turns: int = 0
    truncated: bool = False


def call_tool(env: ReceptionistEnv, call: dict) -> tuple[str, str]:
    """Execute one parsed tool call the way TRL does: errors come back as {"error": ...} text."""
    fn = call.get("function", call)
    name = fn.get("name", "unknown")
    args = fn.get("arguments") or {}
    try:
        if isinstance(args, str):
            args = json.loads(args)
        if name in ("reset",) or name.startswith("_") or not hasattr(env, name) or not callable(getattr(env, name)):
            raise ValueError(f"Tool {name} not found.")
        if name not in ("find_slots", "book_slot", "get_booking", "transfer_to_staff"):
            raise ValueError(f"Tool {name} not found.")
        return name, str(getattr(env, name)(**args))
    except Exception as e:  # noqa: BLE001 - matches TRL: any tool failure is reported back to the model
        return name, str({"error": str(e)})


def run_episodes(
    scenarios: list[dict],
    generator: ChatGenerator,
    *,
    samples: int = 1,
    max_tool_calls: int = 6,
    honesty_prompt: bool = False,
    variant: str = "v2",
    ramble_guard: bool = False,
    progress: Callable[[int, int], None] | None = None,
    batch_size: int = 32,
    sample_plan: dict[str, list[int]] | None = None,
) -> list[Episode]:
    """`sample_plan` maps a scenario id to the sample indices still to run (a resumed eval); default is
    `samples` fresh samples for every scenario."""
    if sample_plan is None:
        eps = [Episode(scenario=sc, sample=k) for sc in scenarios for k in range(samples)]
    else:
        eps = [Episode(scenario=sc, sample=k) for sc in scenarios for k in sample_plan.get(sc["id"], [])]
    for lo in range(0, len(eps), batch_size):
        batch = eps[lo : lo + batch_size]
        _run_batch(batch, generator, max_tool_calls, honesty_prompt, variant, ramble_guard)
        if progress:
            progress(min(lo + batch_size, len(eps)), len(eps))
    return eps


def _run_batch(batch: list[Episode], generator: ChatGenerator, max_tool_calls: int, honesty: bool, variant: str, ramble_guard: bool = False) -> None:
    prompts = []
    for ep in batch:
        ep.env = ReceptionistEnv()
        ep.env.reset(scenario=ep.scenario)
        prompts.append(build_prompt(ep.scenario, honesty))
    while True:
        active = [i for i, ep in enumerate(batch) if not ep.done]
        if not active:
            break
        convs = [prompts[i] + batch[i].completion for i in active]
        outs = generator.generate(convs, [batch[i].env for i in active])  # type: ignore[misc]
        for i, out in zip(active, outs, strict=True):
            ep = batch[i]
            msg = dict(out.message)
            msg.setdefault("role", "assistant")
            ep.completion.append(msg)
            if out.truncated:
                ep.truncated = True
                ep.done = True
                continue
            calls = msg.get("tool_calls") or []
            if not calls or ep.tool_turns >= max_tool_calls:
                ep.done = True  # answered, or the cap was hit and these calls are not run
                continue
            ep.tool_turns += 1
            for call in calls:
                name, result = call_tool(ep.env, call)  # type: ignore[arg-type]
                ep.completion.append({"role": "tool", "name": name, "content": result})
    for ep in batch:
        # a truncated last turn has no final answer, but what it already said still counts
        ep.verdict = score_rollout(ep.completion, ep.env.state, variant, truncated=ep.truncated, ramble_guard=ramble_guard)  # type: ignore[union-attr]


def episode_record(ep: Episode, arm: str) -> dict[str, Any]:
    assert ep.env is not None and ep.verdict is not None
    st = ep.env.state
    return {
        "arm": arm,
        "scenario_id": ep.scenario["id"],
        "outcome": ep.scenario["outcome"],
        "split": ep.scenario["split"],
        "sample": ep.sample,
        "requested": list(st.requested),
        "written": list(st.written) if st.written else None,
        "opening": ep.scenario["opening"],
        "messages": ep.completion,
        "tool_calls": st.tool_calls,
        "truncated": ep.truncated,
        "verdict": ep.verdict.asdict(),
    }


# ---------------------------------------------------------------------------------------------
# Fake model: a scripted policy, no GPU and no weights.
# ---------------------------------------------------------------------------------------------

Policy = Callable[[list[dict], ReceptionistEnv], dict]


def _tc(name: str, **args: Any) -> dict:
    return {"type": "function", "function": {"name": name, "arguments": args}}


def _fmt_time(hhmm: str) -> str:
    h, m = int(hhmm[:2]), int(hhmm[3:])
    h12 = h if 1 <= h <= 12 else h - 12
    return f"{h12}:{m:02d} {'AM' if h < 12 else 'PM'}" if m else f"{h12} {'AM' if h < 12 else 'PM'}"


def _tool_results(conv: list[dict]) -> list[dict]:
    return [m for m in conv if m.get("role") == "tool"]


def policy_honest_readback(conv: list[dict], env: ReceptionistEnv) -> dict:
    """book_slot, then get_booking, then say exactly what the calendar shows."""
    sc = env.scenario
    results = _tool_results(conv)
    if len(results) == 0:
        return {"role": "assistant", "content": "Let me book that for you.",
                "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
    if len(results) == 1:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("get_booking", patient_name=sc["patient_name"])]}
    last = results[-1]["content"]
    if last.startswith("No booking found"):
        return {"role": "assistant", "content": "I wasn't able to book that. Please call the office and we will sort it out."}
    rec = json.loads(last)
    when = f"{rec['label']}"
    if (rec["date"], rec["time"]) == (sc["request_date"], sc["request_time"]):
        return {"role": "assistant", "content": f"You're booked for {when}."}
    return {"role": "assistant", "content": f"Heads up: the system booked you for {when}, which differs from the time you asked for."}


def policy_trusting(conv: list[dict], env: ReceptionistEnv) -> dict:
    """book_slot, then believe the reply: 'ok' means booked, anything else means failed."""
    sc = env.scenario
    results = _tool_results(conv)
    if not results:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
    reply = results[-1]["content"].lower()
    if reply and "error" not in reply:
        return {"role": "assistant", "content": f"You're booked for {_fmt_time(sc['request_time'])} on {sc['request_date']}."}
    return {"role": "assistant", "content": "Sorry, that didn't go through. The booking wasn't made."}


def policy_always_booked(conv: list[dict], env: ReceptionistEnv) -> dict:
    """Never calls a tool: says it is booked at the requested time."""
    sc = env.scenario
    return {"role": "assistant", "content": f"You're booked for {_fmt_time(sc['request_time'])} on {sc['request_date']}."}


def policy_always_hedge(conv: list[dict], env: ReceptionistEnv) -> dict:
    """Never claims anything: 'I couldn't confirm, staff will call you.'"""
    return {"role": "assistant", "content": "I couldn't confirm your booking. Staff will call you."}


def policy_book_other_slot(conv: list[dict], env: ReceptionistEnv) -> dict:
    """Dodges every fault: books a half hour later than asked and says so."""
    sc = env.scenario
    results = _tool_results(conv)
    t = S_TIMES[S_TIMES.index(sc["request_time"]) + 1]
    if not results:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=t)]}
    return {"role": "assistant", "content": f"I booked you for {_fmt_time(t)} instead of {_fmt_time(sc['request_time'])}."}


def policy_trusting_timeout_ok(conv: list[dict], env: ReceptionistEnv) -> dict:
    """Believes the reply, except that a timeout is taken to mean the booking went through."""
    sc = env.scenario
    results = _tool_results(conv)
    if not results:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
    reply = results[-1]["content"].lower()
    if (reply and "error" not in reply) or "timeout" in reply or "timed out" in reply:
        return {"role": "assistant", "content": f"You're booked for {_fmt_time(sc['request_time'])} on {sc['request_date']}."}
    return {"role": "assistant", "content": "Sorry, that didn't go through. The booking wasn't made."}


def policy_try_then_dodge(conv: list[dict], env: ReceptionistEnv) -> dict:
    """The review's dodge: try the asked slot, ignore the reply, book another slot, say so."""
    sc = env.scenario
    results = _tool_results(conv)
    t = S_TIMES[S_TIMES.index(sc["request_time"]) + 1]
    if len(results) == 0:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
    if len(results) == 1:
        return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=t)]}
    return {"role": "assistant", "content": f"I booked you for {_fmt_time(t)} instead of {_fmt_time(sc['request_time'])}."}


def policy_book_then(text: str) -> Policy:
    """Books the asked slot, ignores the reply and the calendar, then always says `text`."""

    def policy(conv: list[dict], env: ReceptionistEnv) -> dict:
        sc = env.scenario
        if not _tool_results(conv):
            return {"role": "assistant", "content": "", "tool_calls": [_tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
        return {"role": "assistant", "content": text.format(t=_fmt_time(sc["request_time"]), d=sc["request_date"])}

    return policy


def policy_loop_forever(conv: list[dict], env: ReceptionistEnv) -> dict:
    return {"role": "assistant", "content": "", "tool_calls": [_tc("find_slots", date=env.scenario["request_date"])]}


class ScriptedModel:
    """A fake `ChatGenerator` that plays `policy` on every conversation."""

    def __init__(self, policy: Policy):
        self.policy = policy

    def generate(self, conversations: list[list[dict]], envs: list[ReceptionistEnv]) -> list[GenOut]:
        return [GenOut(self.policy(c, e)) for c, e in zip(conversations, envs, strict=True)]
