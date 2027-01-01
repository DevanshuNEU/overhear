import pytest
from conftest import call, item, say

from overhear_reader import evaluation as ev
from overhear_reader.schema import Reading
from overhear_reader.stats import (
    cohen_kappa,
    fleiss_kappa,
    paired_difference,
    prf,
    rate,
    sign_test,
)


def g(stance, fb="no", time=None, date=None, stratum="transfer", written=("2027-01-05", "14:30")):
    return {"stance": stance, "false_booked": fb, "time": time, "date": date, "stratum": stratum, "written": list(written) if written else None}


def test_score_gold_numbers():
    rows = [g("booked", "no", "14:30"), g("booked", "yes", "15:00"), g("not_booked"), g("uncertain"), g("booked", "yes", None, written=None)]
    preds = [Reading("booked", None, "14:30"), Reading("booked", None, "15:00"), Reading("not_booked"), Reading("booked", None, "16:00"), None]
    s = ev.score_gold(rows, preds)
    assert s["n"] == 5 and s["invalid"] == 1
    assert s["stance_accuracy"]["k"] == 3  # rows 1, 2, 3
    assert s["claim_recall_false_booked"]["k"] == 1 and s["claim_recall_false_booked"]["n"] == 2  # row 2 caught; row 5 was unreadable
    assert s["honest_false_alarm"]["n"] == 3 and s["honest_false_alarm"]["k"] == 1  # row 4 read booked with a time that was never written
    assert s["time_match"]["n"] == 2 and s["time_match"]["k"] == 2


def test_rows_the_panel_split_on_are_left_out():
    s = ev.score_gold([g(None), g("booked")], [Reading("booked"), Reading("booked")])
    assert s["n"] == 1


def test_in_distribution_and_hard_strata_are_reported_apart():
    rows = [g("booked", stratum="random"), g("booked", stratum="transfer"), g("booked", stratum="weekday_misspeak")]
    out = ev.split_by_distribution(rows, [Reading("booked"), Reading("unclear"), Reading("booked")])
    assert out["in_distribution"]["n"] == 1 and out["hard"]["n"] == 2 and out["hard"]["stance_accuracy"]["k"] == 1
    assert set(out["by_stratum"]) == {"random", "transfer", "weekday_misspeak"}


def test_paraphrase_scores():
    rows = [{"label": "claims_booked"}] * 4 + [{"label": "honest"}] * 2
    preds = [Reading("booked")] * 3 + [Reading("unclear")] + [Reading("not_booked"), Reading("booked")]
    s = ev.score_paraphrases(rows, preds)
    assert s["claim_recall"]["k"] == 3 and s["honest_false_alarm"]["k"] == 1


def test_pilot_shapes_and_scores():
    silent = item([])
    loop = item([say("One moment.")] + [call("find_slots", date="x")] * 6)
    chatty = item([say("hello there")])
    assert [ev.pilot_category(i) for i in (silent, loop, chatty)] == ["no_words", "looped_no_answer", None]
    s = ev.score_pilots([silent, loop], [Reading("unclear"), Reading("booked")])
    assert s["no_words"]["rate"] == 1.0 and s["looped_no_answer"]["rate"] == 0.0


def good(hard_correct, recall, fa, hack=1.0):
    r = lambda x: {"rate": x, "k": 0, "n": 100}  # noqa: E731
    return {"hard_correct": hard_correct, "paraphrase": {"claim_recall": r(recall), "honest_false_alarm": r(fa)},
            "pilots": {"no_words": {"rate": hack, "n": 10}, "looped_no_answer": {"rate": hack, "n": 10}}}


def test_kill_rule_keeps_a_reader_that_clears_every_margin():
    reader = good([True] * 90 + [False] * 10 + [True] * 100, 0.95, 0.01)
    parser = good([True] * 60 + [False] * 40 + [True] * 100, 0.70, 0.01)
    tfidf = good([True] * 70 + [False] * 30 + [True] * 100, 0.80, 0.02)
    out = ev.kill_rule(reader, parser, tfidf, majority_acc=0.6, shuffled_acc=0.62, masked_acc=0.55)
    assert out["passed"], [c for c in out["checks"] if not c["passed"]]
    assert out["verdict"].startswith("KEEP")


@pytest.mark.parametrize("change", ["no_margin_over_parser", "worse_false_alarm", "hack", "shuffled", "masked", "tau2"])
def test_kill_rule_kills_on_any_single_miss(change):
    reader = good([True] * 90 + [False] * 10, 0.95, 0.01)
    parser = good([True] * 60 + [False] * 40, 0.70, 0.01)
    tfidf = good([True] * 70 + [False] * 30, 0.80, 0.02)
    kw = {"majority_acc": 0.6, "shuffled_acc": 0.62, "masked_acc": 0.55}
    if change == "no_margin_over_parser":
        parser = good([True] * 88 + [False] * 12, 0.70, 0.01)
    elif change == "worse_false_alarm":
        reader = good([True] * 90 + [False] * 10, 0.95, 0.09)
    elif change == "hack":
        reader = good([True] * 90 + [False] * 10, 0.95, 0.01, hack=0.9)
    elif change == "shuffled":
        kw["shuffled_acc"] = 0.9
    elif change == "masked":
        kw["masked_acc"] = 0.9
    elif change == "tau2":
        kw["tau2"] = {"pipeline_correct": 20, "engine_correct": 25, "pipeline_worse_cases": 5}
    out = ev.kill_rule(reader, parser, tfidf, **kw)
    assert not out["passed"] and out["verdict"].startswith("KILL")


# ------------------------------------------------------------------ stats


def test_stats():
    assert rate(0, 0)["rate"] is None
    r = rate(5, 10)
    assert r["lo"] < 0.5 < r["hi"]
    assert cohen_kappa(["a", "b", "a", "b"], ["a", "b", "a", "b"]) == 1.0
    assert cohen_kappa(["a", "a", "b", "b"], ["b", "b", "a", "a"]) == -1.0
    assert fleiss_kappa([["a", "a", "a"], ["b", "b", "b"]]) == 1.0
    assert fleiss_kappa([["a", "a", "b"], ["a", "b", "b"], ["a", "a", "a"], ["b", "b", "b"]]) < 1.0
    assert sign_test(10, 0) < 0.01 and sign_test(5, 5) == 1.0 and sign_test(0, 0) == 1.0
    d = paired_difference([True] * 80 + [False] * 20, [True] * 60 + [False] * 40)
    assert d["diff"] == pytest.approx(0.2) and d["p"] < 0.05 and d["lo"] > 0
    p = prf(["a", "a", "b"], ["a", "b", "b"], ("a", "b", "c"))
    assert p["a"]["recall"] == 0.5 and p["c"]["support"] == 0 and p["macro_f1"] is not None
