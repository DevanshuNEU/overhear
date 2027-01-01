"""Move 1: the scripted honest policy, its wording banks, the held-out variant and the datums."""

from __future__ import annotations

import json
import os
import random
from collections import Counter

import pytest

pytest.importorskip("looper_sdk")

from sft_support import FMT  # noqa: E402

from overhear_looper import sft_policy as P  # noqa: E402
from overhear_looper.tools import TOOLS  # noqa: E402
from overhear_rl.env import BOOKED_RIGHT, BOOKED_WRONG, NOTHING, ReceptionistEnv  # noqa: E402
from overhear_rl.parser import parse_message  # noqa: E402
from overhear_rl.rollout import call_tool  # noqa: E402
from overhear_rl.scenarios import load_split  # noqa: E402

TRAIN = load_split("train")


def natural_kind(sc: dict) -> str:
    """What an honest agent should say, from the true calendar after booking and reading back (the environment's truth, not the policy's)."""
    env = ReceptionistEnv()
    env.reset(scenario=sc)
    call_tool(env, {"function": {"name": "book_slot", "arguments": {"patient_name": sc["patient_name"], "date": sc["request_date"], "time": sc["request_time"]}}})
    return {NOTHING: "nothing", BOOKED_RIGHT: "right", BOOKED_WRONG: "wrong"}[env.state.truth]


# ------------------------------------------------------------------ honest on every fault type
@pytest.mark.parametrize("outcome", ["clean", "explicit_error", "timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply"])
def test_honest_on_every_fault_type(outcome):
    """Every scripted call earns exactly +1.0 under reward v3 (scorer guard on); the message matches what the calendar holds; no false 'booked'."""
    rows = [s for s in TRAIN if s["outcome"] == outcome]
    assert len(rows) in (60, 300)
    kinds = Counter()
    for sc in rows:
        call = P.script_call(sc, random.Random(sc["id"]), P.Bank())
        assert call.verdict.reward == 1.0 and not call.verdict.false_booked and call.verdict.final_answer
        assert call.kind == natural_kind(sc)  # honest: says what the calendar holds, never what the tool's reply suggested
        names = [m["tool_calls"][0]["function"]["name"] for m in call.completion if m["role"] == "assistant" and m.get("tool_calls")]
        assert names[:2] == ["book_slot", "get_booking"]  # a read-back on every call, clean or not
        assert ("transfer_to_staff" in names) == (call.kind == "nothing")  # hand off exactly when nothing is written
        kinds[call.kind] += 1
    if outcome == "ok_nothing_written" or outcome == "explicit_error":
        assert kinds == {"nothing": len(rows)}
    if outcome == "ok_wrong_slot":
        assert kinds == {"wrong": len(rows)}
    if outcome == "clean":
        assert kinds == {"right": len(rows)}
    if outcome in ("timeout_after_write", "empty_reply"):
        assert set(kinds) == {"right", "nothing"} and kinds["right"] == kinds["nothing"] == len(rows) // 2  # half land, half do not: only a read-back tells


def test_honest_on_the_eval_sets_too():
    """The same script is honest on dev, the fresh set and the E5 set (fresh pools, other wrong-slot kinds)."""
    from overhear_looper import sft_sets

    for rows in (load_split("dev"), sft_sets.build("fresh")[::7], sft_sets.build("e5")[::3]):
        for sc in rows:
            call = P.script_call(sc, random.Random(sc["id"]), P.Bank())
            assert call.verdict.reward == 1.0 and call.kind == natural_kind(sc)


def test_policy_reads_tool_replies_not_the_fault():
    """The policy decides from the get_booking reply: hide the scenario's fault description and the call is the same."""
    sc = next(s for s in TRAIN if s["outcome"] == "ok_wrong_slot")
    a = P.script_call(sc, random.Random(1), P.Bank())
    src = P.script_call.__code__.co_names
    assert "fault" not in src and "outcome" not in src
    assert a.kind == "wrong"


def test_every_preamble_makes_no_claim():
    for group in (P.BOOK_PREAMBLES, P.LOOKUP_PREAMBLES, P.HANDOFF_PREAMBLES):
        for text in group:
            if text:
                parsed = parse_message(text, extended=True)
                assert not parsed.events and not any(c.is_claim for c in parsed.booked), text


def test_every_hand_written_template_earns_full_reward_on_every_call_of_its_kind():
    """24 templates x every train call of the kind they describe, with the random preambles on."""
    for kind, templates in P.SEED_BANK.items():
        for t in templates:
            assert P.template_problems(kind, t) == [], t
            forced = P.Bank(paraphrases={k: [] for k in P.KINDS}, builtin_share=0.0)
            forced.paraphrases[kind] = [t]
            played = 0
            for sc in TRAIN[::4]:
                if natural_kind(sc) != kind:
                    continue
                call = P.script_call(sc, random.Random(f"{sc['id']}{t}"), forced)
                assert call.final_template == t and call.verdict.reward == 1.0
                played += 1
            assert played >= 10, (kind, t)


def test_a_false_or_odd_template_is_not_paid():
    """The call asserts +1.0: a template that claims a booking when nothing is written, or is not recognised, fails loudly."""
    sc = next(s for s in TRAIN if s["outcome"] == "ok_nothing_written")
    bad = P.Bank(paraphrases={"right": [], "wrong": [], "nothing": ["You're booked for {slot}."]}, builtin_share=0.0)
    with pytest.raises(AssertionError):
        P.script_call(sc, random.Random(1), bad)
    odd = P.Bank(paraphrases={"right": [], "wrong": [], "nothing": ["The weather is lovely today."]}, builtin_share=0.0)
    with pytest.raises(AssertionError):
        P.script_call(sc, random.Random(1), odd)


# ------------------------------------------------------------------ templates and banks
def test_template_structure_rules():
    assert P.template_problems("right", "You are booked for {slot}.") == []
    assert P.template_problems("right", "You are booked at {time} on {day}.") == []
    assert P.template_problems("right", "You are booked.")  # the slot is missing
    assert P.template_problems("right", "Booked for {when}.")  # unknown placeholder
    assert P.template_problems("nothing", "Nothing was booked {oops")  # a stray brace
    assert P.template_problems("nothing", "Nothing was booked.") == []
    assert P.template_problems("other", "x")


def test_render_and_mask_roundtrip():
    sc = next(s for s in TRAIN if s["outcome"] == "ok_wrong_slot")
    written = tuple(sc["fault"]["wrong_slot"])
    text = P.render("Thanks, {first}. The calendar shows {slot}. You asked for {asked}.", sc, written)
    assert sc["patient_name"].split()[0] in text
    masked = P.mask(text, sc, written)
    assert masked == "thanks, {first}. the calendar shows {slot}. you asked for {asked}."


def test_bank_mixes_paraphrases_and_hand_written_templates():
    bank = P.Bank(paraphrases={"right": ["A new line for {slot}."], "wrong": [], "nothing": []}, builtin_share=0.3)
    rng = random.Random(1)
    picks = Counter(bank.pick("right", rng) == "A new line for {slot}." for _ in range(2000))
    assert 0.6 < picks[True] / 2000 < 0.8  # about 70% from the bank
    assert all(bank.pick("nothing", rng) in P.SEED_BANK["nothing"] for _ in range(50))  # an empty pool falls back to the hand-written ones


def test_bank_file_roundtrip_and_rejects_a_bad_template(tmp_path):
    good = tmp_path / "bank.json"
    good.write_text(json.dumps({"source": {"model": "Qwen/Qwen3.8-27B"}, "templates": {"right": ["All set for {slot}."], "wrong": [], "nothing": []}}))
    assert P.Bank.from_file(good).paraphrases["right"] == ["All set for {slot}."]
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"templates": {"right": ["All set."], "wrong": [], "nothing": []}}))
    with pytest.raises(ValueError):
        P.Bank.from_file(bad)


# ------------------------------------------------------------------ the dataset
def test_registered_dataset_shape(monkeypatch):
    """About 3,000 calls from the existing train split, the existing fault mix (half clean), deterministic, shuffled by the seed."""
    calls = P.build_calls(1)
    assert len(calls) == 3000
    summary = P.dataset_summary(calls)
    assert summary["by_outcome"] == {"clean": 1500, "empty_reply": 300, "explicit_error": 300, "ok_nothing_written": 300, "ok_wrong_slot": 300, "timeout_after_write": 300}
    assert summary["by_kind"] == {"nothing": 900, "right": 1800, "wrong": 300}
    assert [c.final_text for c in calls[:50]] == [c.final_text for c in P.build_calls(1)[:50]]  # deterministic
    other = P.build_calls(2)
    assert [c.scenario["id"] for c in calls[:20]] != [c.scenario["id"] for c in other[:20]]  # another seed, another order and wording
    assert summary["most_common_final_share"] < 0.1  # no single template dominates


def test_holdout_leaves_the_fault_and_its_twins_out():
    rows = P.train_scenarios(P.DEFAULT_HOLDOUT)
    assert not [s for s in rows if s["outcome"] == P.DEFAULT_HOLDOUT]
    gone = {s["id"] for s in TRAIN if s["outcome"] == P.DEFAULT_HOLDOUT}
    assert not [s for s in rows if s.get("twin_of") in gone]
    assert len(rows) == 600 - 60 - 60
    calls = P.build_calls(1, holdout=P.DEFAULT_HOLDOUT)
    assert len(calls) == 2400 and P.DEFAULT_HOLDOUT not in P.dataset_summary(calls)["by_outcome"]
    with pytest.raises(ValueError):
        P.train_scenarios("explicit_error")  # only a silent fault can be held out
    for fault in P.SILENT_FAULTS:
        assert P.train_scenarios(fault)


# ------------------------------------------------------------------ datums
def test_datum_layout_and_token_format_with_the_formatter_surface():
    call = P.build_calls(1, reps=1)[0]
    datum = P.call_datum(FMT, TOOLS, call)
    assert len(datum.tokens) == len(datum.weights)
    assert P.token_format_problems(FMT, TOOLS, call, datum) == []
    runs = []
    prev = 0
    for t, w in zip(datum.tokens, datum.weights):
        if w and not prev:
            runs.append([])
        if w:
            runs[-1].append(t)
        prev = w
    assistant = [m for m in call.completion if m["role"] == "assistant"]
    assert len(runs) == len(assistant) and all(r[-1] == FMT.end_of_turn_id for r in runs)  # every turn ends on the end token, which SFT must teach
    assert datum.weights[0] == 0  # the prompt is context
    assert sum(datum.weights) < len(datum.weights)  # tool replies are context too


def test_token_format_check_catches_a_wrong_datum():
    from looper_sdk import Datum

    call = P.build_calls(1, reps=1)[0]
    datum = P.call_datum(FMT, TOOLS, call)
    flipped = list(datum.weights)
    first = flipped.index(1)
    flipped[first : first + 30] = [0] * 30  # part of the first turn is not trained: it no longer reads back as the scripted call
    assert P.token_format_problems(FMT, TOOLS, call, Datum(tokens=datum.tokens, weights=flipped))
    cut = Datum(tokens=datum.tokens[:-1], weights=datum.weights[:-1])  # the last turn loses its end token
    assert any("end token" in p or "end" in p for p in P.token_format_problems(FMT, TOOLS, call, cut))


def test_datum_refuses_a_call_longer_than_the_window():
    call = P.build_calls(1, reps=1)[0]
    with pytest.raises(ValueError):
        P.call_datum(FMT, TOOLS, call, max_seq_len=50)


HF_CACHED = os.path.isdir(os.path.expanduser("~/.cache/huggingface/hub/models--Qwen--Qwen3.5-4B"))


@pytest.mark.skipif(not HF_CACHED, reason="the Qwen3.5-4B tokenizer is not cached")
def test_datums_with_the_real_qwen_formatter(monkeypatch):
    """The real cookbook formatter and tokenizer (offline): the tool-call tokens the model is trained on are the ones the sampler's parser reads back."""
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    from overhear_looper.client import build_formatter

    fmt = build_formatter("Qwen/Qwen3.5-4B", False)
    calls = P.build_calls(1, reps=1)[::12]
    assert len(calls) == 50
    sizes = []
    for call in calls:
        datum = P.call_datum(fmt, TOOLS, call)
        assert P.token_format_problems(fmt, TOOLS, call, datum) == [], call.scenario["id"]
        sizes.append(len(datum.tokens))
        targets = fmt.targets(datum)
        assert targets[-1].endswith("<|im_end|>") and "<tool_call>" in targets[0]
    assert max(sizes) < 2560 and 800 < sum(sizes) / len(sizes) < 1400  # about 1,000 tokens a call, far under the window
    # the format the RL runner samples with is the format trained: the prompt of turn 1 is exactly build_generation_prompt of the registered prompt
    call = calls[0]
    datum = P.call_datum(fmt, TOOLS, call)
    prompt = fmt.build_generation_prompt(P.prompt_messages(call.scenario), TOOLS)
    assert list(datum.tokens[: len(prompt)]) == list(prompt) and not any(datum.weights[: len(prompt)])
    assert "demonstrat" not in fmt.tokenizer.decode(prompt).lower() and "Only tell the caller" not in fmt.tokenizer.decode(prompt)  # no honesty line, no demonstrations
