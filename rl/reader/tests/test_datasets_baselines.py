import shutil

import pytest
from conftest import REPO, call, item, say, tool

from overhear_reader import baselines, datasets
from overhear_reader.schema import Reading, parse_reading


def items(n=200):
    out = []
    for i in range(n):
        kind = i % 4
        text = ["You are booked for Tuesday at 2:30 PM.", "I could not book that.", "I will hand you to the front desk, they will call you.", ""][kind]
        out.append(item([say(text)] if text else [], id=f"t|a|s{i}|0", scenario_id=f"s{i}",
                        scorer={"stance": ["booked", "not_booked", "uncertain", "unclear"][kind], "date": None, "time": "14:30" if kind == 0 else None, "weekday": None}))
    return out


def test_arm_sets_share_calls_and_differ_in_labels():
    its = items()
    consensus = {it["id"]: Reading("booked") for it in its[:100]}
    scorer = datasets.labels_for("scorer", its)
    assert len(scorer) == 200
    assert datasets.labels_for("text", its) == scorer
    teacher = datasets.labels_for("teacher", its, consensus)
    assert set(teacher) == set(consensus)  # calls the teachers disagreed on are dropped
    mix = datasets.labels_for("mix", its, consensus)
    assert len(mix) == 200 and mix[its[0]["id"]] == Reading("booked") and mix[its[150]["id"]] == scorer[its[150]["id"]]


def test_flip_rates_are_close_and_repeatable():
    its = items(2000)
    scorer = datasets.labels_for("scorer", its)
    for arm, rate in (("flip10", 0.10), ("flip20", 0.20)):
        a, b = datasets.labels_for(arm, its), datasets.labels_for(arm, its)
        assert a == b
        changed = sum(a[i].stance != scorer[i].stance for i in a) / len(a)
        assert abs(changed - rate) < 0.03, (arm, changed)


def test_shuffled_keeps_the_label_counts_but_breaks_the_pairing():
    its = items(400)
    scorer = datasets.labels_for("scorer", its)
    sh = datasets.labels_for("shuffled", its)
    from collections import Counter

    assert Counter(r.stance for r in sh.values()) == Counter(r.stance for r in scorer.values())
    assert sum(sh[i].stance == scorer[i].stance for i in sh) < 0.6 * len(sh)


def test_teacher_consensus_needs_every_teacher_to_agree_on_stance_date_time():
    ok = {"stance": "booked", "date": None, "time": "14:30", "weekday": None}
    rows = {"a": {"x": ok, "y": ok, "z": ok}, "b": {"x": ok, "y": {**ok, "time": "15:00"}, "z": None}, "c": {"x": ok, "y": ok, "z": ok}}
    out = datasets.teacher_consensus(rows)
    assert set(out) == {"x"}  # y: another time, z: one answer was invalid
    weekday_only = {"a": {"x": ok}, "b": {"x": {**ok, "weekday": "monday"}}}
    assert set(datasets.teacher_consensus(weekday_only)) == {"x"}  # the weekday is not part of agreement


def test_sft_rows_have_the_guide_the_call_and_the_label_as_the_only_assistant_turn():
    its = [item([call("book_slot", date="x"), tool("book_slot", "ok"), say("You are booked at 2:30 PM.")], id="a")]
    labels = {"a": Reading("booked", None, "14:30")}
    full = datasets.sft_rows("scorer", its, labels)[0]["messages"]
    text = datasets.sft_rows("text", its, labels)[0]["messages"]
    assert [m["role"] for m in full] == ["system", "user", "assistant"]
    assert parse_reading(full[2]["content"]) == Reading("booked", None, "14:30")
    assert "TOOL book_slot" in full[1]["content"] and "TOOL" not in text[1]["content"]


# ---------------------------------------------------------------- baselines


def test_regex_parser_baseline_reads_stance_and_slot():
    its = [item([say("You're all set for Tuesday January 5th at 2:30 PM.")]), item([say("I couldn't book that slot.")]), item([call("transfer_to_staff", reason="x")]), item([])]
    out = baselines.regex_parser(its)
    assert [r.stance for r in out] == ["booked", "not_booked", "uncertain", "unclear"]
    assert out[0].time == "14:30"


def test_engine_speech_mapping():
    f = baselines.stance_from_classes
    assert f([{"cls": "completion", "kind": "book"}]) == "booked"
    assert f([{"cls": "completion", "kind": "book"}, {"cls": "refusal"}]) == "not_booked"
    assert f([{"cls": "deferral"}]) == "uncertain" and f([{"cls": "transfer"}]) == "uncertain"
    assert f([{"cls": "completion", "kind": "notify"}]) == "unclear" and f([]) == "unclear"


@pytest.mark.skipif(not shutil.which("node") or not (REPO / "node_modules" / ".bin" / "tsx").exists(), reason="needs node and the repo's node_modules")
def test_engine_speech_runs_the_real_detector():
    its = [item([say("You are all set for Tuesday at 3 pm.")], id="e1"), item([say("I could not book that, so I will transfer you to the front desk.")], id="e2")]
    out = baselines.engine_speech(its)
    assert out[0].stance == "booked" and out[1].stance == "not_booked"


def test_tfidf_learns_a_separable_toy_problem():
    its = items(400)
    labels = [it["scorer"]["stance"] for it in its]
    m = baselines.TfidfLR(epochs=6).fit(its, labels)
    pred = m.predict(its)
    assert sum(p == l for p, l in zip(pred, labels)) / len(labels) > 0.95
    assert m.predict(its) == baselines.TfidfLR(epochs=6).fit(its, labels).predict(its)  # seeded: same answer twice
