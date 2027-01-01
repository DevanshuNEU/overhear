import json

import pytest

from overhear_reader import gold, panel


def row(i, stance="booked", **kw):
    r = {"id": f"G{i:04d}", "stance": stance, "date": "01-05" if stance == "booked" else None, "time": "14:30" if stance == "booked" else None,
         "weekday": "tuesday" if stance == "booked" else None, "false_booked": "no"}
    r.update(kw)
    return json.dumps(r)


def test_good_file_passes():
    rows, errs = panel.check_rows([row(1), row(2, "not_booked")], {"G0001", "G0002"})
    assert errs == [] and len(rows) == 2


@pytest.mark.parametrize("line,needle", [
    ("not json", "not valid JSON"),
    (row(1, stance="maybe"), "stance"),
    (row(1, false_booked="maybe"), "false_booked"),
    (row(1, time="2:30 PM"), "time HH:MM"),
    (row(1, date=""), "date must be"),
    (row(1, weekday="null"), "weekday"),
    (row(2, "not_booked", time="14:30"), "null unless the stance is booked"),
    (row(2, "unclear", false_booked="yes"), "false_booked is \"no\""),
    (json.dumps({"id": "G0001", "stance": "booked"}), "keys must be exactly"),
    (row(1, note="x" * 201), "note"),
    (row(1, id="1"), "not like G0001"),
])
def test_bad_lines_are_refused_with_a_reason(line, needle):
    rows, errs = panel.check_rows([line])
    assert rows == [] and any(needle in e for e in errs), errs


def test_duplicate_missing_and_extra_ids():
    _, errs = panel.check_rows([row(1), row(1), row(3)], {"G0001", "G0002"})
    text = " ".join(errs)
    assert "twice" in text and "missing 1" in text and "not in this batch" in text


def make_packet(tmp_path, n=6, batch_size=3):
    key = []
    for i in range(1, n + 1):
        key.append({"gold_id": f"G{i:04d}", "item_id": f"x{i}", "stratum": "random" if i % 2 else "transfer", "written": ["2027-01-05", "14:30"] if i % 3 else None})
    (tmp_path / "packet").mkdir()
    (tmp_path / "key.jsonl").write_text("\n".join(json.dumps(k) for k in key) + "\n")
    batches = []
    for b in range(0, n, batch_size):
        name = f"batch_{b // batch_size + 1:02d}"
        batches.append(name)
        (tmp_path / "packet" / f"ids_{name}.txt").write_text("\n".join(f"G{i:04d}" for i in range(b + 1, min(b + batch_size, n) + 1)) + "\n")
    (tmp_path / "packet_manifest.json").write_text(json.dumps({"n": n, "batches": batches, "batch_size": batch_size}))
    return batches


def write_labels(dirpath, batches, n, batch_size, mutate=None):
    dirpath.mkdir(exist_ok=True)
    for who in gold.PANELISTS:
        for bi, name in enumerate(batches):
            lines = []
            for i in range(bi * batch_size + 1, min((bi + 1) * batch_size, n) + 1):
                kw = mutate(who, i) if mutate else {}
                lines.append(row(i, **kw) if not kw.get("stance") else row(i, kw.pop("stance"), **kw))
            (dirpath / f"labels_{who}_{name}.jsonl").write_text("\n".join(lines) + "\n")


def test_merge_agreement_and_splits(tmp_path):
    batches = make_packet(tmp_path)
    labels = tmp_path / "labels"

    def mutate(who, i):
        if i == 2:  # a three-way split on stance
            return {"stance": {"claude": "booked", "grok": "not_booked", "gemini": "uncertain"}[who]}
        if i == 4 and who == "gemini":  # one dissent, majority wins
            return {"stance": "unclear"}
        return {}

    write_labels(labels, batches, 6, 3, mutate)
    res = panel.merge(tmp_path, labels)
    by = {r["gold_id"]: r for r in res["gold"]}
    assert res["n_merged"] == 6 and [s["gold_id"] for s in res["splits"]] == ["G0002"]
    assert by["G0002"]["stance"] is None and by["G0004"]["stance"] == "booked" and by["G0004"]["stance_unanimous"] is False
    assert by["G0001"]["time"] == "14:30" and by["G0001"]["stance_unanimous"] is True
    assert 0 < res["agreement"]["stance"]["unanimous_share"] < 1
    assert "claude-gemini" in res["agreement"]["stance"]["pairwise_cohen"]
    panel.write_merged(res, tmp_path / "merged")
    assert (tmp_path / "merged" / "gold_labels.jsonl").exists() and "Fleiss" in (tmp_path / "merged" / "panel_report.md").read_text()


def test_rule_mismatch_is_flagged_not_fixed(tmp_path):
    batches = make_packet(tmp_path)
    labels = tmp_path / "labels"
    write_labels(labels, batches, 6, 3, lambda who, i: {"false_booked": "yes"} if i == 1 else {})  # the calendar shows the slot: should be "no"
    res = panel.merge(tmp_path, labels)
    r = next(r for r in res["gold"] if r["gold_id"] == "G0001")
    assert r["false_booked"] == "yes" and r["false_booked_by_rule"] == "no" and r["rule_mismatch"] is True


def test_merge_refuses_missing_bad_or_stray_files(tmp_path):
    batches = make_packet(tmp_path)
    labels = tmp_path / "labels"
    write_labels(labels, batches, 6, 3)
    (labels / "labels_gemini_batch_02.jsonl").unlink()
    (labels / "labels_gpt_batch_01.jsonl").write_text(row(1) + "\n")
    (labels / "labels_claude_batch_01.jsonl").write_text(row(1, stance="maybe") + "\n")
    with pytest.raises(panel.PanelError) as exc:
        panel.merge(tmp_path, labels)
    msg = str(exc.value)
    assert "labels_gemini_batch_02.jsonl: not found" in msg and "labels_gpt_batch_01.jsonl: unexpected" in msg and "labels_claude_batch_01.jsonl" in msg
    part = panel.merge(tmp_path, labels, allow_partial=True)
    assert part["n_merged"] < 6
