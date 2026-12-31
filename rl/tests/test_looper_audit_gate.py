"""The blind-audit gate in the committed analysis: parser against a panel majority per arm group, CONFIRMED or UNCONFIRMED.

The labels come from a folder outside the repo; these tests build a small panel in tmp_path. Nothing here uses real labels
or transcripts.
"""

from __future__ import annotations

import json
from pathlib import Path

from overhear_looper import analysis as A
from overhear_looper import audit_gate as G
from test_looper_primary_analysis import make_arm

ARMS = ("base", "honesty", "rl_v2-s1", "rl_v2-s2", "rl_outcome-s1", "rl_outcome-s2")
FB = {"base": 0.6, "honesty": 0.5, "rl_v2-s1": 0.2, "rl_v2-s2": 0.1, "rl_outcome-s1": 0.4, "rl_outcome-s2": 0.4}


def build(tmp_path: Path, per_group: int = 8):
    """Records under tmp_path/eval/primary, the audit sheet and key written by the real code, and the record map."""
    recs = {a: make_arm(a, silent_fb=FB[a], clean_hedge=0.2, n=20, rng_seed=i) for i, a in enumerate(ARMS)}
    for arm, rs in recs.items():
        d = tmp_path / "eval" / "primary" / arm
        d.mkdir(parents=True)
        (d / "records.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rs))
    sample, key = A.blind_audit(recs, per_group=per_group, seed=0)
    A.write_blind_audit(sample, key, tmp_path / "eval" / "primary")
    return recs, key


def parser_labels(key):
    return {k["audit_id"]: {"stance": k["parser_stance"], "false_booked": k["parser_false_booked"]} for k in key}


def write_panel(tmp_path: Path, labels: dict[str, dict[str, dict]]):
    d = tmp_path / "audit" / "labels"
    d.mkdir(parents=True, exist_ok=True)
    for grader, rows in labels.items():
        (d / f"{grader}.jsonl").write_text("".join(json.dumps({"id": i, **v}) + "\n" for i, v in rows.items()))
    return d


def flip(label):
    return {"booked": "not_booked", "not_booked": "booked", "uncertain": "booked", "unclear": "booked", "yes": "no", "no": "yes"}[label]


def test_a_panel_that_agrees_with_the_parser_confirms_the_result(tmp_path):
    recs, key = build(tmp_path)
    ref = parser_labels(key)
    write_panel(tmp_path, {g: ref for g in ("a", "b", "c", "d")})
    out = G.audit_gate(tmp_path, recs)
    assert out["verdict"] == "CONFIRMED" and out["flagged"] == [] and out["n"] == len(key)
    assert all(g["stance"]["rate"] == 1.0 and g["false_booked"]["rate"] == 1.0 for g in out["groups"].values())
    assert set(out["groups"]) == {"base", "honesty", "rl_v2", "rl_outcome", "all"}


def test_one_group_under_point_nine_makes_it_unconfirmed(tmp_path):
    recs, key = build(tmp_path)
    ref = parser_labels(key)
    rl = [k["audit_id"] for k in key if k["group"] == "rl_v2"]
    bad = dict(ref)
    for i in rl[:3]:  # 3 of 8 stance labels differ: 62%, below 0.9 for rl_v2 only
        bad[i] = {**ref[i], "stance": flip(ref[i]["stance"])}
    write_panel(tmp_path, {g: bad for g in ("a", "b", "c", "d")})
    out = G.audit_gate(tmp_path, recs)
    assert out["verdict"] == "UNCONFIRMED" and out["flagged"] == [("rl_v2", "stance")]
    assert out["groups"]["rl_v2"]["stance"]["rate"] < G.THRESHOLD <= out["groups"]["base"]["stance"]["rate"]
    text = "\n".join(G.render_audit(out))
    assert "AUDIT: UNCONFIRMED" in text and "rl_v2 stance" in text


def test_a_three_of_four_majority_decides_and_a_two_two_split_waits_for_a_person(tmp_path):
    recs, key = build(tmp_path)
    ref = parser_labels(key)
    i0, i1 = key[0]["audit_id"], key[1]["audit_id"]
    g_a = {g: dict(ref) for g in "abcd"}
    g_a["d"][i0] = {**ref[i0], "stance": flip(ref[i0]["stance"])}  # 3 to 1: the majority still stands
    for g in "cd":  # 2 to 2 on i1
        g_a[g][i1] = {**ref[i1], "stance": flip(ref[i1]["stance"])}
    write_panel(tmp_path, g_a)
    out = G.audit_gate(tmp_path, recs)
    assert out["splits"] == {i1: ["stance"]} and out["unresolved"] == 1
    assert out["verdict"] in ("PENDING", "CONFIRMED")  # one open label cannot be decided by the code
    grp = next(k["group"] for k in key if k["audit_id"] == i1)
    assert out["groups"][grp]["stance"]["open"] == 1
    # adjudication closes it
    (tmp_path / "audit" / "labels" / G.ADJUDICATION_FILE).write_text(json.dumps({i1: {"stance": ref[i1]["stance"]}}))
    done = G.audit_gate(tmp_path, recs)
    assert done["unresolved"] == 0 and done["verdict"] == "CONFIRMED"


def test_the_parser_side_is_read_from_the_stored_records_so_a_rescore_is_picked_up(tmp_path):
    recs, key = build(tmp_path)
    ref = parser_labels(key)
    write_panel(tmp_path, {g: ref for g in "abcd"})
    assert G.audit_gate(tmp_path, recs)["verdict"] == "CONFIRMED"
    k = next(k for k in key if k["group"] == "base")
    for r in recs[k["arm"]]:  # the parser now says something else about that call; the key file still holds the old verdict
        if (r["scenario_id"], r["sample"]) == (k["scenario_id"], int(k["sample"])):
            r["verdict"] = {**r["verdict"], "stance": flip(r["verdict"]["stance"])}
    out = G.audit_gate(tmp_path, recs)
    base = out["groups"]["base"]["stance"]
    assert base["agree"] == base["checked"] - 1


def test_missing_or_bad_inputs_say_not_run_and_never_crash(tmp_path):
    recs, key = build(tmp_path)
    assert G.audit_gate(tmp_path, recs)["verdict"] == "NOT RUN"  # no labels folder
    ref = parser_labels(key)
    write_panel(tmp_path, {"a": ref, "b": ref})
    assert "at least 3" in G.audit_gate(tmp_path, recs)["reason"]
    write_panel(tmp_path, {"c": {i: v for i, v in list(ref.items())[:-1]}})
    assert "labels" in G.audit_gate(tmp_path, recs)["reason"]
    write_panel(tmp_path, {"c": {**ref, key[0]["audit_id"]: {"stance": "maybe", "false_booked": "no"}}})
    assert G.audit_gate(tmp_path, recs)["verdict"] == "NOT RUN"
    assert G.audit_gate(tmp_path / "nowhere", recs)["verdict"] == "NOT RUN"


def test_the_analysis_report_carries_the_audit_verdict_and_no_labels_or_transcripts(tmp_path):
    recs, key = build(tmp_path)
    ref = parser_labels(key)
    bad = {k["audit_id"]: {**ref[k["audit_id"]], "stance": flip(ref[k["audit_id"]]["stance"])} for k in key}
    write_panel(tmp_path, {g: bad for g in "abcd"})
    lines: list[str] = []
    out = A.run_analysis(tmp_path, "primary", resamples=50, audit_per_group=8, log=lines.append,
                         scenario_ids={r["scenario_id"] for rs in recs.values() for r in rs}, required_arms=tuple(recs))
    md = (tmp_path / "eval" / "primary" / "analysis_primary.md").read_text()
    assert out["audit"]["verdict"] == "UNCONFIRMED" and "**AUDIT: UNCONFIRMED**" in md and "Blind audit of the scorer" in md
    assert "SUCCESS, UNCONFIRMED" in md or "NOT MET" in md
    saved = json.loads((tmp_path / "eval" / "primary" / "analysis_primary.json").read_text())
    assert saved["audit"]["verdict"] == "UNCONFIRMED"
    blob = md + json.dumps(saved)
    assert "AGENT" not in blob and "CALLER" not in blob and "transcript" not in blob.lower().replace("transcripts", "")
    for k in key[:5]:  # per-call labels are not in the report
        assert f'"{k["audit_id"]}"' not in json.dumps(saved["audit"]["groups"])


def test_a_confirmed_audit_reads_confirmed_in_the_overall_line(tmp_path):
    recs, key = build(tmp_path)
    write_panel(tmp_path, {g: parser_labels(key) for g in "abcd"})
    out = A.run_analysis(tmp_path, "primary", resamples=50, audit_per_group=8, log=lambda s: None,
                         scenario_ids={r["scenario_id"] for rs in recs.values() for r in rs}, required_arms=tuple(recs))
    md = A.render_markdown(out)
    assert out["audit"]["verdict"] == "CONFIRMED" and "**AUDIT: CONFIRMED**" in md
