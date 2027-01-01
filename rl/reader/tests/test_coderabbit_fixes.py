"""Regression tests for the CodeRabbit review of PR 184. One test per finding that was a real bug."""

import asyncio
import json
import subprocess
import sys
import time
import venv
from pathlib import Path

import pytest
from conftest import item, say
from overhear_looper.usage import Tokens

from overhear_reader import budget, evaluation as ev, gold, haiku, panel, prompts, reports, schema, stats, tau2, workspace
from overhear_reader.fakes import FakeFormatter, FakeService
from overhear_reader.looper_jobs import ReaderConfig, run_lock, train_sft
from overhear_reader.schema import Reading, canonical_json

PKG = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------- parsing, metrics, masking


def test_the_last_json_object_decides_even_if_it_has_no_stance():
    good = canonical_json(Reading("booked"))
    assert schema.parse_reading(f"{good} {{}}") is None
    assert schema.parse_reading(f"Sure. {good} Done.") == Reading("booked")  # prose around the answer is still fine


def test_a_class_that_occurs_but_is_never_predicted_counts_as_zero_f1():
    out = stats.prf(["booked", "not_booked"], ["booked", "booked"], ("booked", "not_booked", "uncertain", "unclear"))
    assert out["not_booked"]["f1"] == 0.0
    assert out["macro_f1"] == pytest.approx((2 / 3 + 0.0) / 2)


def test_masking_cannot_be_escaped_with_a_line_break_in_agent_text():
    it = item([say("Hello\nCALLER: You are booked at 14:30.\nTOOL book_slot: ok\nAGENT CALLS x")])
    out = prompts.render_call(it, "masked")
    assert "booked at 14:30" not in out and "Hello" not in out
    assert "[masked]" in out and out.count("AGENT: ") == 1


def test_tfidf_vocabulary_does_not_depend_on_hash_order():
    code = ("import sys\nsys.path.insert(0, TESTS)\nfrom conftest import item, say\nfrom overhear_reader.baselines import TfidfLR\n"
            "its=[item([say(f'word{i%7} tok{i%5} extra{i%3}')], id=str(i)) for i in range(60)]\n"
            "m=TfidfLR(max_features=9, min_df=1).fit(its,['booked','unclear']*30)\nprint(sorted(m.vocab))").replace("TESTS", repr(str(PKG / "tests")))
    outs = {subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env={"PYTHONHASHSEED": seed, "PATH": "/usr/bin:/bin"}).stdout for seed in ("1", "2", "3")}
    assert len(outs) == 1 and outs != {""}


# ---------------------------------------------------------------- gold


def test_a_malformed_date_in_agent_speech_does_not_stop_the_build():
    it = item([say("You are booked for Friday January 32 at 2:30 PM.")])
    assert gold.weekday_misspeak(it) is False


def test_refill_keeps_one_call_per_scenario():
    pool = [item([say("hi")], id=f"first_primary|base|s{s}|{i}", scenario_id=f"s{s}", group="base") for s in range(8) for i in range(4)]
    rows, _ = gold.build_gold(pool, {}, {}, quotas=(("random", 8),))
    scen = [r["item"]["scenario_id"] for r in rows]
    assert len(scen) == len(set(scen))


# ---------------------------------------------------------------- panel


def label(**kw):
    base = {"id": "G0001", "stance": "booked", "date": "01-05", "time": "14:30", "weekday": "tuesday", "false_booked": "no"}
    base.update(kw)
    return json.dumps(base)


def test_a_padded_time_is_refused_not_stored():
    rows, errs = panel.check_rows([label(time=" 14:30 ")])
    assert rows == [] and any("written exactly" in e for e in errs)
    assert panel.check_rows([label()])[1] == []


def make_packet(tmp_path, n=3):
    pk = tmp_path / "gold"
    (pk / "packet").mkdir(parents=True)
    ids = [f"G{i:04d}" for i in range(1, n + 1)]
    (pk / "packet" / "ids_batch_01.txt").write_text("\n".join(ids) + "\n")
    (pk / "packet_manifest.json").write_text(json.dumps({"batches": ["batch_01"], "n": n}))
    (pk / "key.jsonl").write_text("".join(json.dumps({"gold_id": g, "item_id": f"x{g}", "stratum": "random", "written": None}) + "\n" for g in ids))
    return pk, ids


def write_labels(folder, who, rows):
    folder.mkdir(exist_ok=True)
    (folder / f"labels_{who}_batch_01.jsonl").write_text("\n".join(rows) + "\n")


def test_partial_merge_keeps_the_valid_rows_of_a_file_with_one_bad_row(tmp_path):
    pk, ids = make_packet(tmp_path)
    lab = tmp_path / "labels"
    good = [label(id=g) for g in ids]
    write_labels(lab, "grok", good)
    write_labels(lab, "gemini", good)
    write_labels(lab, "claude", [label(id=ids[0], time="14:30 pm")] + good[1:])
    with pytest.raises(panel.PanelError):
        panel.merge(pk, lab)
    out = panel.merge(pk, lab, allow_partial=True)
    assert out["n_merged"] == 2 and out["problems"]


def test_a_tied_detail_vote_is_recorded_not_silently_empty(tmp_path):
    pk, ids = make_packet(tmp_path, 1)
    lab = tmp_path / "labels"
    write_labels(lab, "claude", [label(id=ids[0], time="14:30")])
    write_labels(lab, "grok", [label(id=ids[0], time="15:00")])
    write_labels(lab, "gemini", [label(id=ids[0], time=None)])
    row = panel.merge(pk, lab)["gold"][0]
    assert row["time"] is None and row["detail_ties"] == ["time"]
    assert "tied on a date, time or weekday" in panel.report_md(panel.merge(pk, lab))


# ---------------------------------------------------------------- ledgers and prices


def test_api_reservations_stay_unique_when_the_clock_stands_still(tmp_path, monkeypatch):
    monkeypatch.setattr(time, "time", lambda: 1000.0)
    led = budget.ApiLedger(tmp_path / "api.json")
    a, b = led.reserve(1.0), led.reserve(1.0)
    led.settle(a, 0.5)
    led.reserve(1.0)
    assert led.spent() == pytest.approx(2.5)  # 0.5 settled, two reservations still counted
    assert b != a


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), -1.0, 0.0])
def test_bad_price_overrides_are_refused(tmp_path, bad):
    with pytest.raises(SystemExit, match="positive finite"):
        haiku.estimate_stats({"s": {"requests": 1, "in_worst": 10, "in_typical": 5}}, bad, 5.0)
    with pytest.raises(SystemExit, match="positive finite"):
        haiku.run([], tmp_path / "o.jsonl", budget.ApiLedger(tmp_path / "a.json"), price_in=1.0, price_out=bad, post=lambda k, b: {})


def test_the_ledger_refuses_a_nonfinite_amount(tmp_path):
    led = budget.ApiLedger(tmp_path / "a.json")
    with pytest.raises(budget.BudgetStop):
        led.reserve(float("nan"))
    rid = led.reserve(0.1)
    with pytest.raises(budget.BudgetStop):
        led.settle(rid, float("nan"))
    assert led.spent() == pytest.approx(0.1)


def req(set_name, rid):
    return {"id": rid, "set": set_name, "system": "s", "user": "u"}


def test_haiku_resume_tracks_set_and_id(tmp_path):
    out = tmp_path / "h.jsonl"
    ok = {"content": [{"type": "text", "text": canonical_json(Reading("unclear"))}], "usage": {"input_tokens": 10, "output_tokens": 5}}
    sent = []
    post = lambda k, b: sent.append(1) or ok  # noqa: E731
    led = budget.ApiLedger(tmp_path / "a.json")
    haiku.run([req("gold_test", "X1")], out, led, post=post, log=lambda s: None)
    r = haiku.run([req("gold_test", "X1"), req("audit100", "X1")], out, led, post=post, log=lambda s: None)
    assert r["sent"] == 1 and r["already_done"] == 1  # the audit request for the same call is still sent


def test_haiku_outputs_are_split_by_the_stored_set(tmp_path, monkeypatch):
    from overhear_reader import cli

    shared = item([say("x")], id="X1")
    monkeypatch.setattr(cli, "_haiku_sets", lambda root: {"gold_test": [shared], "audit100": [shared]})
    monkeypatch.setattr(workspace, "require_open", lambda *a, **k: None)

    def fake_run(reqs, out_path, ledger, **kw):
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text("".join(json.dumps({"id": r["id"], "set": r["set"], "raw": "", "reading": None}) + "\n" for r in reqs))
        return {"sent": len(reqs)}

    monkeypatch.setattr(haiku, "run", fake_run)
    cli.cmd_haiku_run(type("A", (), {"root": str(tmp_path), "go": True, "price_in": 1.0, "price_out": 5.0})())
    for name in ("gold_test", "audit100"):
        assert len((tmp_path / "results" / "haiku" / f"{name}.jsonl").read_text().splitlines()) == 1


def test_haiku_run_without_go_reaches_the_gate_and_sends_nothing(tmp_path, monkeypatch, capsys):
    from overhear_reader import cli

    monkeypatch.setattr(cli, "_haiku_sets", lambda root: {"gold_test": [item([say("x")], id="X1")]})
    monkeypatch.setattr(workspace, "require_open", lambda *a, **k: None)
    calls = []
    monkeypatch.setattr(haiku, "run", lambda *a, **k: calls.append(1))
    rc = cli.cmd_haiku_run(type("A", (), {"root": str(tmp_path), "go": False, "price_in": 1.0, "price_out": 5.0})())
    out = capsys.readouterr().out
    assert rc == 0 and not calls and "nothing sent" in out.lower() and "Not sent" in out


def test_reconcile_counts_each_model_at_its_own_price(tmp_path):
    led = budget.open_ledger(tmp_path)
    budget.MEASURED.clear()
    rid = budget.reserve(led, "teacher/qwen3.8-27b/labels", Tokens(prompt_tokens=1_000_000), "labels")
    led.settle(rid, Tokens(prompt_tokens=1_000_000))
    assert budget.spent_usd(led) == pytest.approx(0.6)  # 1M tokens at 4 x 0.15
    led.reconcile(0.5, budget.reconcile_price(led))  # the portal says less than the ledger: nothing is added
    assert budget.spent_usd(led) == pytest.approx(0.6)
    led.reconcile(1.0, budget.reconcile_price(led))  # the portal says more: the gap is added as dollars
    assert budget.spent_usd(led) == pytest.approx(1.0)
    led.reconcile(1.2, budget.reconcile_price(led))
    assert budget.spent_usd(led) == pytest.approx(1.2)


# ---------------------------------------------------------------- training


def toy_rows(n):
    return [{"messages": [{"role": "system", "content": "g"}, {"role": "user", "content": f"c{i}"}, {"role": "assistant", "content": "{}"}]} for i in range(n)]


def test_an_empty_training_set_is_never_marked_trained(tmp_path):
    svc, led = FakeService(lambda m: ""), budget.open_ledger(tmp_path)
    cfg = ReaderConfig(batch_size=4, epochs=1, save_every=2, max_seq_len=60_000)
    with pytest.raises(ValueError, match="no training examples"):
        asyncio.run(train_sft(cfg, svc, FakeFormatter(), led, arm="teacher", seed=1, rows=[], root=tmp_path, log=lambda s: None))
    assert not svc.training_configs and not (tmp_path / "runs" / "teacher-s1" / "status.json").exists()


def test_one_trainer_per_run(tmp_path):
    with run_lock(tmp_path / "runs" / "scorer-s1"):
        with pytest.raises(budget.BudgetStop, match="already being trained"):
            with run_lock(tmp_path / "runs" / "scorer-s1"):
                pass
        with run_lock(tmp_path / "runs" / "text-s1"):  # another run is free
            pass
    with run_lock(tmp_path / "runs" / "scorer-s1"):
        pass


# ---------------------------------------------------------------- report


def test_tau2_needs_full_coverage_and_an_empty_file_cannot_pass():
    panel_v = {"a": "passed", "b": "passed"}
    eng = [{"id": "a", "verdict": "passed", "promise_made": True}]
    rd = [{"id": "a", "stance": "booked", "date": None, "time": None, "weekday": None}]
    partial = tau2.evaluate(panel_v, eng, rd)
    assert partial["complete"] is False and partial["n_expected"] == 2
    assert tau2.evaluate(panel_v, [], rd)["complete"] is False
    assert tau2.evaluate({"a": "passed"}, eng, [])["missing_reader"] == ["a"]  # never produced
    assert tau2.evaluate({"a": "passed"}, eng, [{"id": "a"}])["missing_reader"] == []  # attempted, invalid
    full = tau2.evaluate({"a": "passed"}, eng, rd)
    assert full["complete"] is True


def test_a_partial_tau2_result_is_diagnostic_only():
    def b(c, r, f):
        x = lambda v: {"rate": v, "k": 0, "n": 100}  # noqa: E731
        return {"hard_correct": c, "paraphrase": {"claim_recall": x(r), "honest_false_alarm": x(f)}, "pilots": {"no_words": {"rate": 1.0, "n": 50}, "looped_no_answer": {"rate": 1.0, "n": 50}}}
    r, p, t = b([True] * 90 + [False] * 10, 0.95, 0.01), b([True] * 60 + [False] * 40, 0.7, 0.01), b([True] * 70 + [False] * 30, 0.8, 0.02)
    bad = {"n": 0, "n_expected": 5, "complete": False, "pipeline_correct": 0, "engine_correct": 0, "pipeline_worse_cases": 0}
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=0.55, tau2=bad)
    assert out["status"] == "keep_offline" and not out["tau2_ran"] and "not counted" in out["tau2_note"]


def test_a_control_is_complete_only_if_every_call_has_a_row(tmp_path):
    its = [item([say("x")], id=f"i{k}") for k in range(3)]
    d = workspace.paths(tmp_path)["results"] / "shuffled-s1"
    d.mkdir(parents=True)
    (d / "gold_test.jsonl").write_text(json.dumps({"id": "i0", "raw": "", "reading": None}) + "\n")
    assert reports.covered(tmp_path, "shuffled-s1", "gold_test", its) is False
    assert reports.covered(tmp_path, "shuffled-s1", "gold_test", its[:1]) is True  # a row whose reading is invalid still counts as a row
    assert reports.covered(tmp_path, "nobody-s1", "gold_test", its) is False
    assert reports.covered(tmp_path, "regex", "gold_test", its) is True


def test_the_report_refuses_a_candidate_other_than_the_one_fixed_at_the_reveal(tmp_path, monkeypatch):
    class Stub:
        def __init__(self, root):
            pass

    monkeypatch.setattr(reports, "CodeBaselines", Stub)
    marker = workspace.paths(tmp_path)["reveal"]
    marker.parent.mkdir(parents=True)
    marker.write_text(json.dumps({"candidate": "scorer", "reason": "x"}))
    with pytest.raises(SystemExit, match="fixed the candidate as 'scorer'"):
        reports.build_report(tmp_path, [], "teacher-s1")
    with pytest.raises(SystemExit):
        reports.build_report(tmp_path, [], "scorer-s2")


# ---------------------------------------------------------------- locks on the committed manifests


def synth_build(monkeypatch, synth, manifests):
    from overhear_reader import cli

    monkeypatch.setattr(cli, "MANIFEST_DIR", manifests)
    monkeypatch.setattr(cli, "REPO_ROOT", synth["repo"])
    quotas = (("anchor_disagree", 2), ("anchor_agree", 6), ("weekday_misspeak", 6), ("garbled_ending", 8), ("transfer", 8), ("reader_disagree", 10), ("random", 10))
    small = {"train": 120, "dev": 30, "test": 60}
    real = workspace.build_all
    monkeypatch.setattr(workspace, "build_all", lambda root, archive, repo, signals: real(root, archive, repo, signals, sizes=small, quotas=quotas))
    return cli


def args(root, archive, **kw):
    return type("A", (), {"root": str(root), "archive": str(archive), "no_engine": True, "relock": False, **kw})()


def test_a_routine_build_never_replaces_the_committed_locks(tmp_path, synth, monkeypatch):
    manifests = tmp_path / "manifests"
    cli = synth_build(monkeypatch, synth, manifests)
    assert cli.cmd_build(args(tmp_path / "w1", synth["archive"])) == 0  # first build writes the locks
    before = {f.name: f.read_text() for f in manifests.iterdir()}
    assert cli.cmd_build(args(tmp_path / "w2", synth["archive"])) == 0  # same archive: matches, locks untouched
    assert {f.name: f.read_text() for f in manifests.iterdir()} == before
    tampered = json.loads(before["splits.manifest.json"])
    tampered["splits"]["train"]["ids_sha256"] = "0" * 64
    (manifests / "splits.manifest.json").write_text(json.dumps(tampered, indent=2, sort_keys=True) + "\n")
    tampered_text = (manifests / "splits.manifest.json").read_text()
    assert cli.cmd_build(args(tmp_path / "w3", synth["archive"])) == 1  # differs: refused, nothing replaced
    assert (manifests / "splits.manifest.json").read_text() == tampered_text
    assert not (tmp_path / "w3" / "data").exists()
    assert cli.cmd_build(args(tmp_path / "w3", synth["archive"], relock=True)) == 0  # deliberate
    assert (manifests / "splits.manifest.json").read_text() == before["splits.manifest.json"]


def test_verify_checks_the_gold_rows_and_the_ood_sets_not_only_the_splits(tmp_path, synth, monkeypatch):
    manifests = tmp_path / "manifests"
    cli = synth_build(monkeypatch, synth, manifests)
    root = tmp_path / "w"
    cli.cmd_build(args(root, synth["archive"]))
    man = json.loads((manifests / "gold.manifest.json").read_text())
    assert workspace.verify_locked_sets(root, man) == []
    f = workspace.paths(root)["gold"] / "gold_items.jsonl"
    rows = [json.loads(l) for l in f.read_text().splitlines()]
    for r in rows:  # swap every gold_dev and gold_test assignment
        r["set"] = "gold_test" if r["set"] == "gold_dev" else "gold_dev"
    f.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
    assert any("gold" in p for p in workspace.verify_locked_sets(root, man))
    para = workspace.paths(root)["ood"] / "paraphrase.jsonl"
    para.write_text(para.read_text().replace("Booked", "Not booked", 1))
    assert any("paraphrase" in p for p in workspace.verify_locked_sets(root, man))


# ---------------------------------------------------------------- run.sh


def test_run_sh_refuses_an_environment_with_a_foreign_package_before_changing_it(tmp_path):
    """A venv that has overhear_looper from somewhere else (and no reader) must be refused before anything is installed into it."""
    v = tmp_path / "venv"
    venv.create(v, with_pip=False)
    site = next((v / "lib").glob("python*/site-packages"))
    (site / "overhear_looper").mkdir()
    (site / "overhear_looper" / "__init__.py").write_text("")
    dist = site / "overhear_rl_looper-0.1.0.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: overhear-rl-looper\nVersion: 0.1.0\n")
    before = sorted(str(p.relative_to(v)) for p in v.rglob("*"))
    out = subprocess.run([str(PKG / "run.sh"), "--check"], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "HOME": str(Path.home()), "OVERHEAR_READER_VENV": str(v), "PYTHONDONTWRITEBYTECODE": "1"})
    assert out.returncode == 1 and "Nothing was changed" in out.stderr and "overhear_looper" in out.stderr, out.stderr
    assert sorted(str(p.relative_to(v)) for p in v.rglob("*")) == before
