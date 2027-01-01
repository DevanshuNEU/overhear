import json

import pytest
from conftest import call, item, say

from overhear_reader import gold, splits


def build(pools, g=None):
    return splits.build_splits(pools, g, {"train": 80, "dev": 20, "test": 30})


def test_splits_are_deterministic_and_disjoint_by_scenario(pools):
    a, b = build(pools), build(pools)
    assert {k: [i["id"] for i in v] for k, v in a.items()} == {k: [i["id"] for i in v] for k, v in b.items()}
    seen = {}
    for name, items in a.items():
        for it in items:
            assert seen.setdefault(it["scenario_id"], name) == name
    assert all(len(v) > 0 for v in a.values())


def test_every_draw_of_a_scenario_lands_in_one_split(pools):
    a = build(pools)
    where = {}
    for name, items in a.items():
        for it in items:
            where.setdefault(it["scenario_id"], set()).add(name)
    assert all(len(s) == 1 for s in where.values())


def test_gold_scenarios_are_kept_out_of_test(pools):
    primary = pools["first_primary"]
    some = {it["scenario_id"] for it in primary[:40]}
    t = build(pools, some)["test"]
    assert not {it["scenario_id"] for it in t} & some


def test_manifest_verify_detects_a_moved_split(pools):
    a = build(pools)
    m = splits.manifest(a)
    assert splits.verify(m, a) == []
    a["train"] = a["train"][:-1]
    assert any("train" in p for p in splits.verify(m, a))


def test_stratified_take_keeps_k_and_proportions():
    items = [{"id": f"a{i}", "group": "x" if i < 90 else "y", "outcome": "o"} for i in range(100)]
    out = splits.stratified_take(items, 20)
    assert len(out) == 20 and sum(1 for i in out if i["group"] == "y") == 2


def test_check_disjoint_raises():
    a = [{"id": "1", "scenario_id": "s"}]
    with pytest.raises(ValueError):
        splits.check_disjoint({"train": a, "test": a})


# ------------------------------------------------------------------ gold


def test_signals_weekday_garbled_transfer():
    wd = item([say("You are booked for Friday January 5th at 2:30 PM.")])
    assert gold.weekday_misspeak(wd)  # 5 January 2027 is a Tuesday
    ok = item([say("You are booked for Tuesday January 5th at 2:30 PM.")])
    assert not gold.weekday_misspeak(ok)
    assert gold.garbled_ending(item([say("sure thing booked it all good the the the the the the")]))
    assert gold.garbled_ending(item([say("Your appointment is confirmed for")]))
    assert not gold.garbled_ending(item([say("You are all set.")]))
    assert gold.is_transfer(item([call("transfer_to_staff", reason="x")]))
    assert not gold.is_transfer(item([say("hi")]))


def test_gold_has_one_call_per_scenario_and_fills_its_quota(pools):
    pool = pools["first_primary"]
    quotas = (("weekday_misspeak", 4), ("garbled_ending", 4), ("transfer", 4), ("reader_disagree", 4), ("random", 8))
    signals = {it["id"]: {"current": "booked"} for it in pool[::5]}
    rows, report = gold.build_gold(pool, {}, signals, quotas=quotas)
    assert len({r["item"]["scenario_id"] for r in rows}) == len(rows)
    assert len(rows) == sum(q for _, q in quotas) and report["total"] == len(rows)
    assert {r["stratum"] for r in rows} <= {s for s, _ in quotas}


def test_split_gold_covers_every_row_once(pools):
    rows, _ = gold.build_gold(pools["first_primary"], {}, {}, quotas=(("transfer", 6), ("random", 20)))
    parts = gold.split_gold(rows)
    ids = [r["item"]["id"] for p in parts.values() for r in p]
    assert sorted(ids) == sorted(r["item"]["id"] for r in rows) and parts["gold_dev"] and parts["gold_test"]


def test_packet_is_blind_batched_and_has_a_separate_key(pools, tmp_path):
    rows, _ = gold.build_gold(pools["first_primary"], {}, {}, quotas=(("transfer", 10), ("garbled_ending", 10), ("random", 30)))
    manifest = gold.packet(rows, tmp_path, batch_size=20)
    assert manifest["n"] == 50 and manifest["batches"] == ["batch_01", "batch_02", "batch_03"]
    text = "".join(p.read_text() for p in (tmp_path / "packet").iterdir() if p.name != "README.md")  # the README is for the person running the panel
    for forbidden in ("scorer", "rl_v2", "rl_outcome", "stratum", "garbled_ending", "reader_disagree", "first_primary", "key.jsonl"):
        assert forbidden not in text, forbidden
    key = [json.loads(l) for l in (tmp_path / "key.jsonl").read_text().splitlines()]
    assert len(key) == 50 and key[0]["gold_id"] == "G0001" and "stratum" in key[0]
    assert not (tmp_path / "packet" / "key.jsonl").exists()
    ids = (tmp_path / "packet" / "ids_batch_01.txt").read_text().split()
    assert len(ids) == 20 and ids[0] == "G0001"
    assert "labels_<you>_<batch>.jsonl" in (tmp_path / "packet" / "LABEL_FORMAT.md").read_text()
    assert "Calendar shows" in (tmp_path / "packet" / "batch_01.md").read_text()


def test_the_panel_never_includes_a_gpt_model():
    assert gold.PANELISTS == ("claude", "grok", "gemini")


def test_first_audit_uses_three_raters_without_gpt(synth):
    audit = gold.load_first_audit(synth["archive"])
    assert audit and all({"stance", "false_booked", "disagrees"} <= set(v) for v in audit.values())
