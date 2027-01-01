"""Regression tests for the Grok review of PR 184: unique ids, the kill rule's controls, the spend gates, the tree guard, the seals."""

import subprocess
from pathlib import Path

import pytest
from conftest import item, say

from overhear_reader import budget, guard, haiku, plan, sizes, splits, workspace
from overhear_reader import evaluation as ev
from overhear_reader.corpus import check_unique_ids

PKG = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------- ids and splits


def study_splits(pools):
    gold_items = pools["first_primary"][:40]
    return splits.build_for_study(pools, gold_items, {"train": 90, "dev": 20, "test": 30}), gold_items


def test_no_two_calls_share_an_id_in_any_set(pools):
    for name, items in pools.items():
        check_unique_ids(items, name)
    out, _ = study_splits(pools)
    everything = [it["id"] for items in out.values() for it in items]
    assert len(everything) == len(set(everything))
    for name, items in out.items():
        assert len({it["id"] for it in items}) == len(items), name


def test_pilot_scenarios_are_held_out_of_train_and_dev(pools):
    out, _ = study_splits(pools)
    pilot = {it["scenario_id"] for n in splits.PILOT_SOURCES for it in pools[n]}
    assert pilot, "the synthetic archive must have pilot scenarios"
    assert not pilot & {it["scenario_id"] for it in out["train"] + out["dev"]}


def test_a_word_for_word_repeat_of_a_gold_call_is_left_out_of_test_dev_and_train(pools):
    primary = pools["first_primary"]
    gold = [dict(primary[0], scenario_id="gold-scn", id="gold|1")]
    clone_in_test = dict(primary[0], scenario_id="other-scn", id="clone|1")
    pools2 = {**pools, "first_primary": primary + [clone_in_test]}
    out = splits.build_for_study(pools2, gold, {"train": 90, "dev": 20, "test": 400})
    key = splits.clone_key(gold[0])
    for name, items in out.items():
        assert all(splits.clone_key(it) != key for it in items), name


def test_clone_removal_is_in_priority_order(pools):
    out, gold = study_splits(pools)
    keys = {n: {splits.clone_key(it) for it in items} for n, items in out.items()}
    gold_keys = {splits.clone_key(it) for it in gold}
    assert not gold_keys & (keys["train"] | keys["dev"] | keys["test"])
    assert not keys["test"] & (keys["dev"] | keys["train"])
    assert not keys["dev"] & keys["train"]


# ---------------------------------------------------------------- kill rule


def bundle(correct, recall, fa, hack=1.0):
    r = lambda x: {"rate": x, "k": 0, "n": 100}  # noqa: E731
    return {"hard_correct": correct, "paraphrase": {"claim_recall": r(recall), "honest_false_alarm": r(fa)},
            "pilots": {"no_words": {"rate": hack, "n": 100}, "looped_no_answer": {"rate": hack, "n": 3}}}


def winners():
    return (bundle([True] * 90 + [False] * 10, 0.95, 0.01), bundle([True] * 60 + [False] * 40, 0.70, 0.01), bundle([True] * 70 + [False] * 30, 0.80, 0.02))


def test_no_keep_without_the_shuffled_control():
    r, p, t = winners()
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=None, masked_acc=0.55)
    assert not out["passed"] and out["status"] == "incomplete" and not out["verdict"].startswith("KEEP")
    assert out["missing_controls"] == ["shuffled-label control"]


def test_no_keep_without_the_masked_check():
    r, p, t = winners()
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=None)
    assert out["status"] == "incomplete" and "masked-input check" in out["missing_controls"] and not out["verdict"].startswith("KEEP")


def test_keep_without_tau2_is_not_a_product_pass():
    r, p, t = winners()
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=0.55)
    assert out["status"] == "keep_offline" and out["passed"] and not out["product_pass"] and out["tau2_ran"] is False
    assert "not a product pass" in out["verdict"]


def test_keep_with_tau2_is_a_product_pass():
    r, p, t = winners()
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=0.55, tau2={"pipeline_correct": 9, "engine_correct": 9, "pipeline_worse_cases": 0})
    assert out["status"] == "keep" and out["product_pass"]


def test_a_failed_check_is_a_kill_even_when_controls_are_missing_or_present():
    r, _, t = winners()
    p = bundle([True] * 88 + [False] * 12, 0.70, 0.01)
    assert ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=0.55)["status"] == "kill"


def test_the_pilot_line_pools_the_two_categories():
    r, p, t = winners()
    r["pilots"] = {"no_words": {"rate": 1.0, "n": 103}, "looped_no_answer": {"rate": 0.667, "n": 3}}  # one miss of 3 does not sink 106 calls
    out = ev.kill_rule(r, p, t, majority_acc=0.6, shuffled_acc=0.6, masked_acc=0.55)
    assert next(c for c in out["checks"] if c["check"].startswith("silent"))["passed"]


# ---------------------------------------------------------------- price gate and seals


class Args:
    def __init__(self, root, **kw):
        self.root = root
        self.__dict__.update(kw)


def test_a_larger_model_is_refused_until_its_price_is_recorded(tmp_path):
    from overhear_looper.usage import Tokens

    led = budget.open_ledger(tmp_path)
    budget.MEASURED.clear()
    with pytest.raises(budget.BudgetStop, match="no portal-measured price"):
        budget.require_price(tmp_path, "qwen3.8-27b")
    with pytest.raises(budget.BudgetStop, match="no finished probe"):
        budget.record_price(tmp_path, led, "qwen3.8-27b", 0.30)
    rid = budget.reserve(led, "probe/qwen3.8-27b/probe", Tokens(prompt_tokens=300_000), "probe")
    led.settle(rid, Tokens(prompt_tokens=250_000, generated_tokens=50_000))
    with pytest.raises(budget.BudgetStop, match="too small"):
        budget.record_price(tmp_path, led, "qwen3.8-27b", 0.01)
    row = budget.record_price(tmp_path, led, "qwen3.8-27b", 0.30)
    assert row["usd_per_m"] == pytest.approx(1.0)
    budget.require_price(tmp_path, "qwen3.8-27b")  # no longer refused
    assert budget.price_planning("qwen3.8-27b") == pytest.approx(1.25)  # the measurement plus a margin replaces the 4x guess
    assert budget.price_planning("muse-glimmer-30b") == 4 * budget.PLANNING_4B  # others keep the guess
    budget.MEASURED.clear()


def test_a_measured_price_below_the_4b_planning_price_is_not_planned_lower(tmp_path):
    budget.MEASURED["qwen3.5-9b"] = 0.01
    try:
        assert budget.price_planning("qwen3.5-9b") == budget.PLANNING_4B
    finally:
        budget.MEASURED.clear()


def test_teacher_label_and_9b_baseline_refuse_before_any_request(tmp_path, monkeypatch):
    from overhear_reader import cli

    budget.MEASURED.clear()
    monkeypatch.setattr("overhear_reader.guard.check_tree", lambda *a, **k: tmp_path)
    for fn, extra in ((cli.cmd_teacher_label, {"model": "qwen3.8-27b"}),):
        with pytest.raises(budget.BudgetStop):
            fn(Args(str(tmp_path), dry=True, **extra))
    # baseline-prompted: the seal comes first, then the price
    with pytest.raises(workspace.Sealed):
        cli.cmd_baseline_prompted(Args(str(tmp_path), dry=True, model="qwen3.5-9b"))


def test_dry_sample_on_sealed_sets_is_refused(tmp_path, monkeypatch):
    from overhear_reader import cli

    monkeypatch.setattr("overhear_reader.guard.check_tree", lambda *a, **k: tmp_path)
    with pytest.raises(workspace.Sealed):
        cli.cmd_sample(Args(str(tmp_path), arm="scorer", seed=1, sets="reveal", dry=True))


def test_there_is_no_way_to_force_the_reveal():
    from overhear_reader import cli

    src = (PKG / "src" / "overhear_reader" / "cli.py").read_text()
    assert "force" not in src.lower() or "force-incomplete" not in src
    with pytest.raises(SystemExit):
        cli.build_parser().parse_args(["reveal", "--candidate", "scorer", "--reason", "x", "--force-incomplete"])


def test_tau2_test_conversations_are_not_built_before_the_engine_reveal(synth):
    from overhear_reader.tau2 import case_split, dev_items

    verdicts = {"dev-case": "passed"}
    assert all(case_split(synth["repo"], c) != "test" for c in [i["scenario_id"] for i in dev_items(synth["repo"], verdicts)])
    assert "tau2_test" in workspace.SEALED


# ---------------------------------------------------------------- plan and haiku-estimate read counts only


def test_plan_and_estimate_work_from_counts_without_opening_sealed_transcripts(tmp_path, pools, monkeypatch):
    its = [item([say("You are booked at 2:30 PM.")], id=f"p{i}") for i in range(7)]
    named = {n: its for n in plan.PRE_REVEAL + plan.REVEAL_SETS}
    sizes.write(tmp_path, named)
    ld = sizes.read(tmp_path)["test"]
    assert ld["n"] == 7 and ld["tok"]["full"]["upper"] > ld["tok"]["full"]["typical"] > 0
    est = haiku.estimate_stats({k: sizes.read(tmp_path)[k]["haiku"] for k in sizes.HAIKU_SETS})
    assert est["requests"] == 7 * len(sizes.HAIKU_SETS)
    # the counts agree with counting the real requests
    reqs = haiku.build_requests({"gold_dev": its})
    assert haiku.estimate(reqs)["input_tokens_worst"] == sizes.load_of(its)["haiku"]["in_worst"]
    result = plan.compute_plan({k: v for k, v in sizes.read(tmp_path).items()}, train_items=its)
    assert result["looper_worst_usd"] > 0


def test_the_planning_commands_never_call_the_set_loader():
    src = (PKG / "src" / "overhear_reader" / "cli.py").read_text()
    for fn in ("def cmd_plan", "def cmd_haiku_estimate"):
        body = src[src.index(fn): src.index("\ndef ", src.index(fn) + 5)]
        assert "load_set" not in body and "_load_unsealed" not in body and "read_jsonl" not in body.replace("_eligible_train", "")


# ---------------------------------------------------------------- tree guard and run.sh


def test_guard_refuses_the_old_shared_environment_but_not_a_per_checkout_one(tmp_path):
    with pytest.raises(guard.WrongTree, match="shared Looper environment"):
        guard.check_tree(prefix="/Users/x/.cache/overhear-looper/venv")
    same = {k: tmp_path / "rl" / v for k, v in (("overhear_reader", "reader/src/x.py"), ("overhear_rl", "src/y.py"), ("overhear_looper", "looper/src/z.py"))}
    (tmp_path / "rl" / "reader").mkdir(parents=True)
    assert guard.check_tree(prefix="/Users/x/.cache/overhear-looper/venv-0a1b2c3d4e", locs=same) == tmp_path


def test_guard_refuses_modules_from_two_checkouts(tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    for root in (a, b):
        (root / "rl" / "reader").mkdir(parents=True)
    locs = {"overhear_reader": a / "rl" / "reader" / "src" / "x.py", "overhear_rl": b / "rl" / "src" / "y.py", "overhear_looper": a / "rl" / "looper" / "src" / "z.py"}
    with pytest.raises(guard.WrongTree, match="not all imported from one"):
        guard.check_tree(prefix="/venv", locs=locs)
    same = {k: a / "rl" / v for k, v in (("overhear_reader", "reader/src/x.py"), ("overhear_rl", "src/y.py"), ("overhear_looper", "looper/src/z.py"))}
    assert guard.check_tree(prefix="/venv", locs=same) == a


def test_this_checkout_passes_the_guard():
    if any(guard.checkout_of(path) is None for path in guard.locations().values()):
        pytest.skip("installed without -e (as CI does): the modules are not imported from a checkout tree")
    root = guard.check_tree(prefix="/an/own/venv")
    assert (root / "rl" / "reader" / "run.sh").exists()


def test_run_sh_refuses_the_shared_environment_and_never_names_it_as_a_target():
    sh = PKG / "run.sh"
    out = subprocess.run([str(sh), "--check"], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin", "HOME": str(Path.home()),
                         "OVERHEAR_READER_VENV": str(Path.home() / ".cache" / "overhear-looper" / "venv")})
    assert out.returncode == 1 and "shared Looper environment" in out.stderr
    text = sh.read_text()
    assert "pip install" in text and "overhear_reader" in text and "check_tree" in text
    assert 'pip install -q -e "$REPO/rl"' in text and "-e \"$REPO/rl/reader\"" in text
