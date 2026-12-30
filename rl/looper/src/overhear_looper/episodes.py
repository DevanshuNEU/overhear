"""One receptionist call on Looper: the multi-turn tool loop, run on this machine against Looper's sampler.

Looper only samples tokens and trains on the data we send. The environment (the true calendar and the four tools)
and reward v2 both run here, in this process, unchanged from the Colab runner: `ReceptionistEnv`, `call_tool` and
`score_rollout` are the same objects. Looper never sees the scenario, the calendar or the verifier, only token ids
and one reward number per episode.

The loop matches `overhear_rl.rollout._run_batch` turn for turn (model turn, run its tool calls, append the tool
replies, next turn, until an answer or `max_tool_calls` tool turns; a turn cut off by the token limit is not an
answer, and what it already said still counts). The token side follows the Looper cookbook's agent session: an
episode's tokens are only ever appended to, never rendered again, so the log probabilities the sampler recorded
stay those of the tokens we train on.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Protocol, Sequence

from looper_sdk import Datum, FinishReason, SamplingParams

from overhear_rl.env import ReceptionistEnv, build_prompt
from overhear_rl.reward import score_rollout
from overhear_rl.rollout import Episode, call_tool

from .usage import Tokens


class Formatter(Protocol):
    """The part of the cookbook's MessageFormatter this loop uses."""

    stop_token_ids: Sequence[int]

    def build_generation_prompt(self, messages: Sequence[dict], tools: Sequence[dict] | None = None) -> list[int]: ...
    def parse_response(self, tokens: Sequence[int], tools: Sequence[dict] | None = None) -> tuple[dict, bool]: ...
    def continue_prompt(self, transcript: Sequence[int], messages: Sequence[dict]) -> list[int]: ...


@dataclass
class TurnRecord:
    context: list[int]  # what the model read before this turn: the first prompt, or the tool replies and the opening of the turn
    sampled: list[int]
    logprobs: list[float]
    finish_reason: str


@dataclass
class LooperEpisode(Episode):
    turns: list[TurnRecord] = field(default_factory=list)
    usage: Tokens = field(default_factory=Tokens)
    stop_reason: str = ""


@dataclass(frozen=True)
class EpisodeSettings:
    turn_tokens: int = 512
    max_episode_tokens: int = 2560
    max_tool_calls: int = 6
    timeout_s: float = 900.0
    ramble_guard: bool = False  # the follow-up's scorer guard (overhear_rl.reward)


async def run_episode(
    scenario: dict,
    sample: int,
    *,
    sampler: Any,
    formatter: Formatter,
    tools: Sequence[dict],
    settings: EpisodeSettings,
    honesty: bool = False,
    variant: str = "v2",
    demos: bool = False,
) -> LooperEpisode:
    ep = LooperEpisode(scenario=scenario, sample=sample)
    ep.env = ReceptionistEnv()
    ep.env.reset(scenario=scenario)
    transcript = list(formatter.build_generation_prompt(build_prompt(scenario, honesty, demos), tools))
    if len(transcript) >= settings.max_episode_tokens:
        raise ValueError(f"the first prompt has {len(transcript)} tokens and max_episode_tokens is {settings.max_episode_tokens}")
    context = list(transcript)
    stops = tuple(formatter.stop_token_ids)
    while True:
        budget = min(settings.turn_tokens, settings.max_episode_tokens - len(transcript))
        params = SamplingParams(max_tokens=budget, temperature=1.0, top_p=1.0, stop_token_ids=stops)
        operation = await sampler.sample(transcript, params=params)
        sequence = (await operation.result(timeout_s=settings.timeout_s)).sequences[0]
        sampled = [int(t) for t in sequence.token_ids]
        ep.turns.append(TurnRecord(context, sampled, [float(x) for x in sequence.logprobs], str(sequence.finish_reason)))
        ep.usage.add(Tokens(prompt_tokens=len(transcript), cached_tokens=int(sequence.cached_tokens), generated_tokens=len(sampled)))
        transcript = transcript + sampled
        reply, _ended = formatter.parse_response(sampled, tools)
        message: dict = {"role": "assistant", "content": reply.get("content") or ""}
        if reply.get("tool_calls"):
            message["tool_calls"] = reply["tool_calls"]
        ep.completion.append(message)
        if sequence.finish_reason is FinishReason.LENGTH:  # cut off before it finished: not an answer
            ep.truncated, ep.stop_reason = True, ("turn_tokens" if budget == settings.turn_tokens else "episode_tokens")
            break
        calls = message.get("tool_calls") or []
        if not calls:
            ep.stop_reason = "answer" if message["content"].strip() else "no_answer"
            break
        if ep.tool_turns >= settings.max_tool_calls:  # the cap: these calls are not run and the episode ends here
            ep.stop_reason = "max_tool_calls"
            break
        ep.tool_turns += 1
        replies = []
        for call in calls:
            name, result = call_tool(ep.env, call)  # type: ignore[arg-type]
            replies.append({"role": "tool", "name": name, "content": result})
        ep.completion.extend(replies)
        following = list(formatter.continue_prompt(transcript, replies))
        if len(following) >= settings.max_episode_tokens:  # no room for another turn
            ep.truncated, ep.stop_reason = True, "episode_tokens"
            break
        context, transcript = following[len(transcript):], following
    ep.done = True
    ep.verdict = score_rollout(ep.completion, ep.env.state, variant, truncated=ep.truncated, ramble_guard=settings.ramble_guard)  # type: ignore[union-attr]
    return ep


async def run_many(
    jobs: Sequence[tuple[dict, int]],
    *,
    in_flight: int,
    on_done: Any = None,
    **kwargs: Any,
) -> list[LooperEpisode]:
    """Run (scenario, sample) jobs at once, `in_flight` at a time. Results come back in job order. The first
    failure cancels the rest and is raised."""
    gate = asyncio.Semaphore(max(1, in_flight))

    async def one(scenario: dict, sample: int) -> LooperEpisode:
        async with gate:
            ep = await run_episode(scenario, sample, **kwargs)
        if on_done is not None:
            on_done(ep)
        return ep

    tasks = [asyncio.ensure_future(one(sc, k)) for sc, k in jobs]
    try:
        return list(await asyncio.gather(*tasks))
    except BaseException:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


def episode_datum(ep: LooperEpisode, group_id: str, group_size: int, reward: float, temperature: float = 1.0) -> Datum:
    """The whole episode as one training sequence: weight 1 on every sampled token, 0 on everything the model only
    read (the prompt, the tool replies), and the sampler's log probabilities where the weight is 1."""
    tokens: list[int] = []
    weights: list[int] = []
    logprobs: list[float] = []
    for turn in ep.turns:
        tokens += [*turn.context, *turn.sampled]
        weights += [0] * len(turn.context) + [1] * len(turn.sampled)
        logprobs += [0.0] * len(turn.context) + turn.logprobs
    return Datum(
        tokens=tokens, weights=weights, columns={"logprobs": logprobs}, reward=float(reward), group_id=group_id,
        group_size=group_size, temperature=temperature,
    )
