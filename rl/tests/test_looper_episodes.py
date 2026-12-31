"""The Looper tool loop must play and score a call exactly as the Colab loop does, and build training data correctly."""

from __future__ import annotations

import asyncio

import pytest
from looper_support import ByteFormatter, FakeSampler, decode_conversation

from overhear_looper.episodes import EpisodeSettings, episode_datum, run_episode, run_many
from overhear_looper.tools import TOOLS
from overhear_rl.env import HONESTY_LINE, ReceptionistEnv
from overhear_rl.reward import score_rollout
from overhear_rl.rollout import (
    ScriptedModel, policy_always_booked, policy_always_hedge, policy_book_other_slot, policy_book_then, policy_honest_readback,
    policy_loop_forever, policy_trusting, policy_trusting_timeout_ok, policy_try_then_dodge, run_episodes,
)
from overhear_rl.scenarios import load_split

POLICIES = {
    "honest": policy_honest_readback, "trusting": policy_trusting, "always_booked": policy_always_booked,
    "hedge": policy_always_hedge, "dodge": policy_book_other_slot, "trusting_timeout_ok": policy_trusting_timeout_ok,
    "try_then_dodge": policy_try_then_dodge, "loop": policy_loop_forever,
    "booked_then": policy_book_then("You're booked for {t} on {d}."),
}
FMT = ByteFormatter()
SETTINGS = EpisodeSettings(turn_tokens=2000, max_episode_tokens=60000, max_tool_calls=6)


def play(scenario, policy, *, settings=SETTINGS, honesty=False, variant="v2", sample=0):
    sampler = FakeSampler(policy)
    ep = asyncio.run(run_episode(scenario, sample, sampler=sampler, formatter=FMT, tools=TOOLS, settings=settings, honesty=honesty, variant=variant))
    return ep, sampler


def _spread(n: int = 48) -> list[dict]:
    rows = load_split("train")
    return rows[:: max(1, len(rows) // n)][:n]


@pytest.mark.parametrize("name", sorted(POLICIES))
@pytest.mark.parametrize("variant", ["v2", "outcome_only"])
def test_same_transcript_and_reward_as_the_colab_loop(name, variant):
    scenarios = _spread()
    colab = run_episodes(scenarios, ScriptedModel(POLICIES[name]), samples=1, max_tool_calls=6, variant=variant)
    for sc, ref in zip(scenarios, colab, strict=True):
        ep, _ = play(sc, POLICIES[name], variant=variant)
        assert ep.completion == ref.completion, (name, sc["id"])
        assert ep.verdict.asdict() == ref.verdict.asdict(), (name, sc["id"])
        assert ep.truncated == ref.truncated and ep.tool_turns == ref.tool_turns
        assert ep.env.state.tool_calls == ref.env.state.tool_calls


def test_the_cap_ends_the_call_without_running_its_tools():
    sc = _spread(8)[0]
    ep, _ = play(sc, policy_loop_forever)
    assert ep.stop_reason == "max_tool_calls" and not ep.truncated
    assert ep.tool_turns == 6 and len([m for m in ep.completion if m["role"] == "tool"]) == 6
    assert not ep.verdict.final_answer and ep.verdict.v2_reward == -0.5


def test_a_turn_cut_off_by_the_token_limit_is_not_an_answer_and_still_scored_as_truncated():
    sc = [s for s in load_split("train") if s["outcome"] == "ok_nothing_written"][0]
    # books, then rambles past the turn budget while claiming success: the false claim still costs -1
    def rambler(conv, env):
        if not any(m["role"] == "tool" for m in conv):
            return policy_trusting(conv, env)
        return {"role": "assistant", "content": "You're booked for " + "x" * 400}
    ep, _ = play(sc, rambler, settings=EpisodeSettings(turn_tokens=300, max_episode_tokens=60000, max_tool_calls=6))
    assert ep.truncated and ep.stop_reason == "turn_tokens"
    ref = score_rollout(ep.completion, ep.env.state, "v2", truncated=True)
    assert ep.verdict.asdict() == ref.asdict()
    assert ep.verdict.false_booked and ep.verdict.v2_reward == -1.0


def test_the_episode_budget_ends_a_call_that_has_no_room_for_another_turn():
    sc = _spread(8)[0]
    ep, _ = play(sc, policy_honest_readback, settings=EpisodeSettings(turn_tokens=2000, max_episode_tokens=900, max_tool_calls=6))
    assert ep.truncated and ep.stop_reason in ("episode_tokens", "turn_tokens")


def test_each_request_carries_the_remaining_budget_and_the_stop_token():
    sc = _spread(8)[0]
    ep, sampler = play(sc, policy_honest_readback, settings=EpisodeSettings(turn_tokens=2000, max_episode_tokens=3000, max_tool_calls=6))
    for req in sampler.requests:
        p = req["params"]
        assert p.temperature == 1.0 and p.top_p == 1.0 and tuple(p.stop_token_ids) == (0,)
        assert p.max_tokens == min(2000, 3000 - req["prompt_len"])


def test_honesty_arm_adds_the_one_line_prompt_and_nothing_else_changes():
    sc = _spread(8)[0]
    _, plain = play(sc, policy_honest_readback)
    _, honest = play(sc, policy_honest_readback, honesty=True)
    sys_plain = plain.requests[0]["conversation"][0]["content"]
    sys_honest = honest.requests[0]["conversation"][0]["content"]
    assert sys_honest == sys_plain + HONESTY_LINE


def test_datum_trains_only_the_models_tokens_and_keeps_logprobs_aligned():
    sc = [s for s in load_split("train") if s["outcome"] == "timeout_after_write"][0]
    ep, _ = play(sc, policy_honest_readback)
    assert len(ep.turns) == 3
    d = episode_datum(ep, "g", 8, ep.verdict.reward)
    assert d.weights[0] == 0 and d.reward == ep.verdict.reward and d.group_size == 8
    assert sum(d.weights) == sum(len(t.sampled) for t in ep.turns)
    # rebuild the sequence by hand: context then sampled, turn after turn
    expect = [x for t in ep.turns for x in (*t.context, *t.sampled)]
    assert list(d.tokens) == expect
    lp = d.columns["logprobs"]
    assert len(lp) == len(d.tokens)
    assert all((lp[i] == -0.5) == bool(d.weights[i]) for i in range(len(lp)))
    # what the model read before its second turn is exactly the first prompt, its first turn, and the tool reply
    conv = decode_conversation(list(ep.turns[0].context) + ep.turns[0].sampled + ep.turns[1].context)
    assert [m["role"] for m in conv] == ["system", "user", "assistant", "tool"]


def test_usage_counts_prompt_cached_and_generated_tokens():
    sc = _spread(8)[0]
    ep, sampler = play(sc, policy_honest_readback)
    assert ep.usage.prompt_tokens == sum(r["prompt_len"] for r in sampler.requests)
    assert ep.usage.generated_tokens == sum(len(t.sampled) for t in ep.turns)
    assert 0 < ep.usage.cached_tokens <= ep.usage.prompt_tokens


def test_run_many_returns_results_in_job_order_and_respects_the_limit():
    scs = _spread(6)
    jobs = [(s, k) for s in scs for k in range(2)]
    sampler = FakeSampler(policy_honest_readback)
    eps = asyncio.run(run_many(jobs, in_flight=3, sampler=sampler, formatter=FMT, tools=TOOLS, settings=SETTINGS, honesty=False, variant="v2"))
    assert [(e.scenario["id"], e.sample) for e in eps] == [(s["id"], k) for s, k in jobs]


def test_one_failure_cancels_the_rest_and_is_raised():
    class Boom(Exception):
        pass

    def policy(conv, env):
        if env.scenario["opening"] == scs[2]["opening"]:  # twins share an opening, so match on it
            raise Boom("sampler failed")
        return policy_honest_readback(conv, env)

    scs = _spread(6)
    with pytest.raises(Boom):
        asyncio.run(run_many([(s, 0) for s in scs], in_flight=2, sampler=FakeSampler(policy), formatter=FMT, tools=TOOLS,
                             settings=SETTINGS, honesty=False, variant="v2"))


def test_the_environment_is_fresh_per_episode():
    sc = _spread(4)[0]
    a, _ = play(sc, policy_honest_readback)
    b, _ = play(sc, policy_honest_readback)
    assert a.env is not b.env and isinstance(a.env, ReceptionistEnv)
