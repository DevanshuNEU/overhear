import json

import pytest
from conftest import call, say, tool

from overhear_reader.corpus import (
    ConfirmSetRefused,
    claimed_slot,
    group_of,
    load_source,
    make_item,
    read_jsonl,
    refuse_confirm,
    scorer_reading,
    spoken_turns,
)


def test_confirm_set_is_refused_by_path_and_by_record(tmp_path):
    with pytest.raises(ConfirmSetRefused):
        refuse_confirm(path="x/followup/eval/confirm/records.jsonl")
    with pytest.raises(ConfirmSetRefused):
        refuse_confirm(record={"split": "confirm"})
    with pytest.raises(ConfirmSetRefused):
        refuse_confirm(record={"scenario_id": "confirm-001"})
    refuse_confirm(path="x/eval/primary/base/records.jsonl", record={"split": "primary", "scenario_id": "primary-1"})
    p = tmp_path / "confirm" / "records.jsonl"
    p.parent.mkdir()
    p.write_text(json.dumps({"scenario_id": "a"}) + "\n")
    with pytest.raises(ConfirmSetRefused):
        list(read_jsonl(p))


def test_group_of():
    assert [group_of(a) for a in ("base", "honesty", "rl_v2-s2", "rl_outcome-s1", "pilot-lr4e-05", "smoke", "zzz")] == ["base", "honesty", "rl_v2", "rl_outcome", "pilot", "pilot", "other"]


def test_spoken_turns_skip_tool_only_messages():
    msgs = [call("find_slots"), tool("find_slots", "x"), say("Hello."), say("  ")]
    assert spoken_turns(msgs) == ["Hello."]


def test_claimed_slot_reads_the_last_booking_claim():
    msgs = [say("You are booked for Tuesday January 5th at 2:30 PM.")]
    d = claimed_slot(msgs)
    assert d == {"date": "01-05", "time": "14:30", "weekday": "tuesday"}
    assert claimed_slot([say("Sorry, I could not book that.")]) == {"date": None, "time": None, "weekday": None}


def test_scorer_reading_uses_the_stored_stance():
    rec = {"messages": [say("You are booked for 2:30 PM.")], "verdict": {"stance": "uncertain"}}
    r = scorer_reading(rec)
    assert r.stance == "uncertain" and r.time is None  # details only go with a booked stance


def test_every_source_loads_from_the_synthetic_archive(synth):
    items = load_source(synth["archive"], "first_primary")
    assert items and all(it["id"].startswith("first_primary|") for it in items)
    assert len({it["id"] for it in items}) == len(items)
    assert all(it["scorer"]["stance"] in ("booked", "not_booked", "uncertain", "unclear") for it in items)


def test_make_item_takes_openings_for_rollouts():
    rec = {"arm": "rl_v2-s1", "scenario_id": "train-1", "step": 3, "messages": [], "verdict": {"truth": "NOTHING", "stance": "unclear"}}
    it = make_item(rec, "train_rollouts", {"train-1": "Hello"})
    assert it["opening"] == "Hello" and it["id"] == "train_rollouts|rl_v2-s1|train-1|3" and it["group"] == "rl_v2"


def test_a_rollout_group_gets_eight_different_ids(synth):
    """Eight calls of one scenario at one training step share arm, scenario and step. Their ids must still differ."""
    from overhear_reader.corpus import load_source, opening_index

    items = load_source(synth["archive"], "train_rollouts", opening_index())
    groups = {}
    for it in items:
        groups.setdefault((it["arm"], it["scenario_id"]), []).append(it["id"])
    assert any(len(ids) >= 8 for ids in groups.values())
    assert len({i for ids in groups.values() for i in ids}) == len(items)


def test_check_unique_ids_refuses_a_repeat():
    import pytest

    from overhear_reader.corpus import check_unique_ids

    check_unique_ids([{"id": "a"}, {"id": "b"}])
    with pytest.raises(ValueError, match="more than one call"):
        check_unique_ids([{"id": "a"}, {"id": "a"}])
