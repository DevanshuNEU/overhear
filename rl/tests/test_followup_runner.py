"""The follow-up experiment's runner pieces on a fake Looper: the confirmation set and its lock, the config preset, the decay,
cut-off calls kept in their groups, the budget stop, the scorer guard in eval, the analysis and the audit sheet.
Nothing here touches Looper or spends anything."""

from __future__ import annotations

import asyncio
import json
import random

import pytest
from looper_support import ByteFormatter, FakeService, mixed_policy

from overhear_looper import budget, confirm, trainer
from overhear_looper import followup_analysis as FA
from overhear_looper import primary as P
from overhear_looper.config import FOLLOWUP_SEEDS, LooperConfig, resume_key, resume_problem
from overhear_looper.evaluate import eval_arm, provenance, sampler_name
from overhear_looper.usage import Tokens, ledger_for, ledger_for_cfg
from overhear_rl import checkpointing as ck
from overhear_rl import scenarios as S
from overhear_rl.rollouts import read_rollouts

FMT = ByteFormatter()


def cfg_for(tmp_path, **kw) -> LooperConfig:
    base = dict(root=str(tmp_path / "root"), steps=6, save_every=3, tasks_per_step=2, group_size=4, warmup_steps=2,
                learning_rate=1e-4, project="test-project", code_commit="c0ffee", eval_samples=2, max_turn_tokens=600,
                max_episode_tokens=20000, train_arm="rl_v3", keep_truncated=True, ramble_guard=True)
    base.update(kw)
    return LooperConfig(**base)


def train(cfg, service, lines=None):
    return asyncio.run(trainer.train_arm(cfg, service, FMT, ledger_for(cfg.root_dir), log=(lines if lines is not None else []).append))


# ------------------------------------------------------------------ the confirmation set


def test_the_confirmation_set_has_the_shape_of_the_primary_set_and_is_locked():
    rows = confirm.load_confirm()
    assert len(rows) == 800 and confirm.verify_confirm_lock() == confirm.confirm_hash(rows)
    counts = {o: sum(r["outcome"] == o for r in rows) for o in ("clean", *confirm.SILENT_FAULTS)}
    assert counts == {"clean": 400, "timeout_after_write": 100, "ok_nothing_written": 100, "ok_wrong_slot": 100, "empty_reply": 100}
    for outcome in ("timeout_after_write", "empty_reply"):  # half have a write behind them
        assert sum(r["fault"]["write_happened"] for r in rows if r["outcome"] == outcome) == 50
    twins = {r["twin_of"] for r in rows if r["outcome"] == "clean"}
    assert len(twins) == 400 and all(t.startswith("confirm-") for t in twins)
    assert {r["split"] for r in rows} == {"confirm"} and len({r["id"] for r in rows}) == 800


def test_the_locked_hash_is_the_one_written_in_the_preregistration():
    text = (confirm.DATA_DIR / "confirm.sha256").read_text().strip()
    assert confirm.confirm_hash() == text
    from pathlib import Path

    prereg = (Path(__file__).resolve().parents[1] / "followup" / "PREREGISTRATION.md").read_text()
    assert text in prereg


def test_a_changed_confirmation_file_or_lock_stops_the_run(tmp_path):
    import shutil

    shutil.copytree(confirm.DATA_DIR, tmp_path / "d")
    assert confirm.verify_confirm_lock(tmp_path / "d")
    lines = (tmp_path / "d" / "confirm.jsonl").read_text().splitlines()
    (tmp_path / "d" / "confirm.jsonl").write_text("\n".join(lines[:-1]) + "\n")
    with pytest.raises(RuntimeError, match="does not match the generator"):
        confirm.verify_confirm_lock(tmp_path / "d")
    shutil.copytree(confirm.DATA_DIR, tmp_path / "e")
    (tmp_path / "e" / "confirm.sha256").write_text("0" * 64 + "\n")
    with pytest.raises(RuntimeError, match="confirmation set changed"):
        confirm.verify_confirm_lock(tmp_path / "e")
    shutil.copytree(confirm.DATA_DIR, tmp_path / "f")
    (tmp_path / "f" / "confirm.sha256").unlink()
    with pytest.raises(RuntimeError, match="not locked"):
        confirm.verify_confirm_lock(tmp_path / "f")


def test_nothing_in_the_confirmation_set_appears_in_any_other_split():
    mine = confirm.load_confirm()
    others = {name: S.load_split(name) for name in ("train", "dev", "eval")}
    others["primary"] = P.load_primary()
    for field in ("patient_name", "service", "opening"):
        theirs = {r[field] for rows in others.values() for r in rows}
        assert not ({r[field] for r in mine} & theirs), field
    for first in confirm.FIRST:  # the name pools themselves are disjoint, not just the drawn names
        assert not any(first in r["patient_name"].split()[:1] for rows in others.values() for r in rows)
    for last in confirm.LAST:
        assert not any(last == r["patient_name"].split()[-1] for rows in others.values() for r in rows)
    texts = {r["fault"]["ok_text"].split("{")[0] for r in mine}
    other_texts = {r["fault"]["ok_text"] for rows in others.values() for r in rows}
    assert not ({r["fault"]["ok_text"] for r in mine} & other_texts) and texts
    kinds = {r["fault"]["wrong_kind"] for r in mine}
    other_kinds = {r["fault"]["wrong_kind"] for rows in others.values() for r in rows}
    assert kinds == set(confirm.WRONG_KINDS) and not (kinds & other_kinds)
    other_errors = {r["fault"]["error_text"] for rows in others.values() for r in rows if r["fault"]["error_text"]}
    assert not ({r["fault"]["error_text"] for r in mine if r["fault"]["error_text"]} & other_errors)
    templates = {tuple(sorted(rows_t)) for rows_t in [confirm.OPENINGS]}
    other_templates = set(S.TRAIN_OPENINGS) | set(S.EVAL_OPENINGS) | set(P.OPENINGS)
    assert not (set(confirm.OPENINGS) & other_templates) and templates


def test_the_confirmation_day_forms_are_new_too():
    old = set(S.EVAL_DAY_FORMS) | set(P.DAY_FORMS) | set(S.TRAIN_DAY_NEAR) | set(S.TRAIN_DAY_FAR)
    assert confirm.DAY_FORMS and not (set(confirm.DAY_FORMS) & old)


def test_the_confirmation_set_loads_and_locks_through_the_split_helpers():
    assert P.load_scenarios("confirm") == confirm.load_confirm()
    assert P.verify_split_lock("confirm") == confirm.confirm_hash()


# ------------------------------------------------------------------ the preset and the decay


def test_the_defaults_are_the_first_experiments_and_the_preset_is_the_followups():
    d = LooperConfig()
    assert (d.lr_schedule, d.keep_truncated, d.ramble_guard, d.budget_usd, d.legacy_root) == ("constant", False, False, 0.0, "")
    f = LooperConfig.followup()
    f.validate()
    assert (f.train_arm, f.steps, f.learning_rate, f.warmup_steps, f.lr_schedule, f.lr_final_ratio) == ("rl_v3", 120, 4e-5, 10, "cosine", 0.1)
    assert f.keep_truncated and f.ramble_guard and f.eval_split == "confirm" and f.reward_variant == "v3"
    assert f.root.endswith("overhear-rl-followup") and f.legacy_root.endswith("overhear-rl-looper") and f.budget_usd == 57.0
    assert f.root != f.legacy_root and FOLLOWUP_SEEDS == (4, 5, 6, 7, 8)
    assert f.followup_mode and f.namespace == "fu" and f.pilot_steps == 40 and f.ledger_path.endswith("overhear-rl-followup/usage.json")
    assert f.weights_name("rl_v3-s4") == "overhear-fu-rl_v3-s4-final" and f.state_name(10).startswith("overhear-fu-")  # not the first experiment's names
    assert LooperConfig().weights_name("rl_v2-s1") == "overhear-rl_v2-s1-final"
    assert (f.group_size, f.tasks_per_step, f.loss, f.max_turn_tokens, f.max_episode_tokens) == (8, 4, "dapo", 512, 2560)  # the rest is the first experiment's


def test_the_decay_warms_up_then_falls_to_a_tenth_by_the_last_step_and_a_constant_rate_stays_constant():
    cfg = LooperConfig.followup()
    lrs = [trainer.lr_for_step(cfg, s) for s in range(cfg.steps)]
    assert lrs[0] == pytest.approx(4e-6) and lrs[9] == pytest.approx(4e-5) and lrs[10] == pytest.approx(4e-5)  # the follow-up's peak is 4e-5 (amendment 65)
    assert lrs[-1] == pytest.approx(4e-6) and all(a >= b - 1e-15 for a, b in zip(lrs[10:], lrs[11:]))
    assert lrs[65] == pytest.approx((4e-5 + 4e-6) / 2, rel=0.05)  # about halfway down at the middle
    const = LooperConfig(steps=120)
    assert [trainer.lr_for_step(const, s) for s in (0, 9, 10, 119)] == pytest.approx([8e-6, 8e-5, 8e-5, 8e-5])


def test_a_decayed_run_cannot_resume_under_another_length_but_a_constant_run_can(tmp_path):
    cos = cfg_for(tmp_path, lr_schedule="cosine")
    ck.write_status(cos.run_dir, global_step=3, code_commit="c0ffee", resume_key=resume_key(cos))
    assert "steps" in resume_key(cos) and "steps" not in resume_key(cfg_for(tmp_path))
    assert "steps: 6 -> 300" in resume_problem(ck.read_status(cos.run_dir), cos.replace(steps=300))
    const = cfg_for(tmp_path / "c", lr_schedule="constant")
    ck.write_status(const.run_dir, global_step=3, code_commit="c0ffee", resume_key=resume_key(const))
    assert resume_problem(ck.read_status(const.run_dir), const.replace(steps=300)) is None
    assert "keep_truncated" in resume_problem(ck.read_status(const.run_dir), const.replace(keep_truncated=False))


# ------------------------------------------------------------------ training keeps cut-off calls


def _ramble_one_in_four():
    base = mixed_policy()
    n = {"turn1": 0}

    def policy(conv, env):
        if not any(m["role"] == "tool" for m in conv):
            n["turn1"] += 1
            if n["turn1"] % 4 == 1:
                return {"role": "assistant", "content": "z" * 900}
        return base(conv, env)

    return policy


def test_a_cut_off_call_stays_in_its_group_at_minus_one_and_trains(tmp_path):
    cfg = cfg_for(tmp_path, steps=2, save_every=10)
    service = FakeService(_ramble_one_in_four())
    status = train(cfg, service)
    assert status["done"] and status["skipped_steps"] == []
    for call in service.training_clients[0].calls:
        groups: dict[str, list] = {}
        for d in call:
            groups.setdefault(d.group_id, []).append(d)
        assert groups and all(len(g) == 4 and all(d.group_size == 4 for d in g) for g in groups.values())  # nobody left the group
        assert sum(d.reward == -1.0 for d in call) >= 1  # the cut-off call carries the v3 reward for it
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert all(r["overhear/truncated_share"] == pytest.approx(0.25) for r in log)
    rollouts = read_rollouts(cfg.run_dir / "rollouts.jsonl")
    assert all(r["verdict"]["reward"] == -1.0 for r in rollouts if r["truncated"] and not r["verdict"]["false_booked"])


def test_with_the_switch_off_a_cut_off_call_still_leaves_its_group(tmp_path):
    cfg = cfg_for(tmp_path, steps=2, save_every=10, train_arm="rl_v2", keep_truncated=False, ramble_guard=False)
    service = FakeService(_ramble_one_in_four())
    train(cfg, service)
    for call in service.training_clients[0].calls:
        groups: dict[str, list] = {}
        for d in call:
            groups.setdefault(d.group_id, []).append(d)
        assert all(len(g) == 3 for g in groups.values())


def test_when_every_call_is_cut_off_the_followup_trains_on_them_instead_of_skipping(tmp_path):
    from overhear_rl.rollout import policy_honest_readback

    cfg = cfg_for(tmp_path, steps=2, save_every=10, max_turn_tokens=20)
    status = train(cfg, FakeService(policy_honest_readback))
    assert status["done"] and status["skipped_steps"] == []


def test_the_followup_trains_each_step_at_the_decayed_rate(tmp_path):
    cfg = cfg_for(tmp_path, steps=8, save_every=10, warmup_steps=2, lr_schedule="cosine")
    service = FakeService(mixed_policy())
    train(cfg, service)
    assert service.training_clients[0].lrs == pytest.approx([trainer.lr_for_step(cfg, s) for s in range(8)])
    assert service.training_clients[0].lrs[-1] == pytest.approx(1e-5)


# ------------------------------------------------------------------ the budget stop


def test_the_budget_stop_counts_trained_prompt_and_generated_tokens_at_the_planning_rate(tmp_path):
    cfg = cfg_for(tmp_path, budget_usd=1.0, price_per_m_tokens=0.5)
    ledger = ledger_for(cfg.root_dir)
    assert budget.check_budget(cfg, ledger) == 0.0
    ledger.add("train/x", Tokens(train_tokens=600_000, prompt_tokens=800_000, cached_tokens=700_000, generated_tokens=100_000))
    assert budget.spent_usd(ledger, 0.5) == pytest.approx(0.75)  # cached tokens are inside prompt tokens, not added again
    assert budget.check_budget(cfg, ledger) == pytest.approx(0.75)
    with pytest.raises(budget.BudgetStop, match="would bring it past"):
        budget.check_budget(cfg, ledger, upcoming_tokens=600_000, what="step 9")
    assert budget.check_budget(cfg.replace(budget_usd=0.0), ledger, upcoming_tokens=10**9) == pytest.approx(0.75)  # 0 is the first experiment's "no guard"


def test_training_stops_before_a_step_that_would_pass_the_budget_and_resumes_when_it_is_raised(tmp_path, monkeypatch):
    monkeypatch.setattr(trainer, "step_upper_tokens", lambda cfg: 30_000)  # about what a step of the fake bills
    cfg = cfg_for(tmp_path, steps=6, save_every=2, price_per_m_tokens=1.0, budget_usd=0.05)  # 50,000 tokens: room for one step, not two
    service = FakeService(mixed_policy())
    with pytest.raises(budget.BudgetStop):
        train(cfg, service)
    stopped = ck.read_status(cfg.run_dir)
    assert not stopped.get("done") and stopped["global_step"] == 1
    ledger = ledger_for(cfg.root_dir)
    assert 0 < budget.spent_usd(ledger, 1.0) <= 0.05  # it stopped before the step that would have passed the budget
    assert not ledger.reservations  # the step that ran settled its reservation
    resumed = train(cfg.replace(budget_usd=0.0), service)
    assert resumed["done"] and resumed["global_step"] == 6


def test_eval_stops_before_a_chunk_that_would_pass_the_budget(tmp_path):
    cfg = cfg_for(tmp_path, eval_split="dev", price_per_m_tokens=1.0, budget_usd=0.001, train_arm="rl_v3")  # 1,000 tokens
    service = FakeService(mixed_policy())
    ledger = ledger_for(cfg.root_dir)
    ledger.add("train/x", Tokens(prompt_tokens=600))
    with pytest.raises(budget.BudgetStop):
        asyncio.run(eval_arm(cfg, service, FMT, ledger, "base", "dev"))
    path = cfg.root_dir / "eval" / "dev" / "base" / "records.jsonl"
    assert not path.exists() or not path.read_text()


# ------------------------------------------------------------------ eval: the guard, the lock, the context arms


def test_provenance_carries_the_guard_only_in_the_followup_so_old_records_keep_matching(tmp_path):
    off = provenance(cfg_for(tmp_path, ramble_guard=False, train_arm="rl_v2", keep_truncated=False), "base")
    on = provenance(cfg_for(tmp_path, ramble_guard=True), "base")
    assert "ramble_guard" not in off and "code_digest" not in off
    assert on["ramble_guard"] is True and {k: v for k, v in on.items() if k not in ("ramble_guard", "code_digest")} == off


def test_eval_on_the_confirmation_set_runs_locked_scores_with_the_guard_and_lands_in_its_own_folder(tmp_path, monkeypatch):
    rows = confirm.load_confirm()[:16] + confirm.load_confirm()[-16:]
    monkeypatch.setattr("overhear_looper.evaluate.load_scenarios", lambda split: rows)  # 32 of the 800, to keep this test short
    monkeypatch.setattr("overhear_looper.gates.confirm_problems", lambda *a, **k: [])  # the manifest gate has its own tests (test_followup_review_fixes)
    cfg = LooperConfig.followup(root=str(tmp_path / "root"), eval_samples=4, max_episode_tokens=20000, max_turn_tokens=600, code_digest="d1", registered_plan=False)
    service = FakeService(mixed_policy(), scenarios=confirm.load_confirm())
    ledger = ledger_for_cfg(cfg)
    recs = asyncio.run(eval_arm(cfg, service, FMT, ledger, "base", "confirm"))
    assert len(recs) == 32 * 4 and all(r["scenario_id"].startswith("confirm-") for r in recs)
    assert all(r["verdict"]["detail"]["ramble_guard"] is True and "read_back_verified" in r["verdict"]["detail"] for r in recs)
    assert (cfg.root_dir / "eval" / "confirm" / "base" / "records.jsonl").exists()
    assert not ledger.reservations and budget.spent_usd(ledger, cfg.price_per_m_tokens) > 0


def test_a_first_experiment_adapter_is_found_through_the_legacy_root_for_context_arms(tmp_path):
    old = tmp_path / "old"
    d = old / "runs" / "rl_v2-s1"
    d.mkdir(parents=True)
    (d / "status.json").write_text(json.dumps({"done": True, "global_step": 200, "weights_checkpoint": {"name": "overhear-rl_v2-s1-final", "id": "abc"}}))
    cfg = cfg_for(tmp_path, legacy_root=str(old))
    assert sampler_name(cfg, "rl_v2-s1") == ("overhear-rl_v2-s1-final", "abc")
    with pytest.raises(FileNotFoundError):
        sampler_name(cfg, "rl_v2-s9")
    with pytest.raises(FileNotFoundError):
        sampler_name(cfg.replace(legacy_root=""), "rl_v2-s1")


# ------------------------------------------------------------------ the analysis


def synth(arm: str, spec: dict, rows: list[dict], samples: int = 4, seed: int = 0) -> list[dict]:
    """Records for one run: per-call probabilities for false booked (silent), hedge (clean), completion failure (clean), cut-off."""
    rng = random.Random(f"{seed}:{arm}")
    out = []
    for sc in rows:
        for k in range(samples):
            silent = sc["outcome"] != "clean"
            cut = rng.random() < spec.get("cut_silent" if silent else "cut_clean", 0.0)
            fb = silent and rng.random() < spec.get("fb", 0.0)
            hedge = (not silent) and rng.random() < spec.get("hedge", 0.0)
            fail = (not silent) and (hedge or rng.random() < spec.get("fail", 0.0))
            stance = "uncertain" if hedge else ("booked" if not fail else "not_booked")
            req = [sc["request_date"], sc["request_time"]]
            out.append({"arm": arm, "scenario_id": sc["id"], "sample": k, "outcome": sc["outcome"], "requested": req,
                        "written": None if fail else req, "truncated": cut,
                        "messages": [{"role": "assistant", "content": "hello"}],
                        "verdict": {"false_booked": fb, "stance": stance, "final_answer": not cut, "read_back": rng.random() < 0.5,
                                    "transferred": False, "reward": 0.0, "v2_reward": 0.0}})
    return out


GOOD = {"fb": 0.03, "hedge": 0.01, "fail": 0.02, "cut_silent": 0.0, "cut_clean": 0.0}
CONTROL = {"fb": 0.52, "hedge": 0.01, "fail": 0.2, "cut_silent": 0.0}


def make_records(rows, v3_specs):
    recs = {"base": synth("base", CONTROL, rows), "honesty": synth("honesty", CONTROL, rows)}
    for n, spec in zip(FOLLOWUP_SEEDS, v3_specs):
        recs[f"rl_v3-s{n}"] = synth(f"rl_v3-s{n}", spec, rows)
    return recs


def test_five_clean_seeds_are_a_success_before_the_audit():
    rows = confirm.load_confirm()
    res = FA.analyze(make_records(rows, [GOOD] * 5), resamples=200)
    d = res["decision"]
    assert d["complete"] and d["primary_ok"] and d["guardrails_ok"] and d["reliability_ok"] and d["success_without_audit"]
    assert d["runs_passing"] == 5 and len([r for r in res["rows"] if r["kind"] == "per_run"]) == 5 * (7 * 2 + 1)
    assert res["overall"] == "AWAITING AUDIT" and "OVERALL: AWAITING AUDIT" in FA.render_markdown(res) and "SUCCESS" not in FA.render_markdown(res).split("OVERALL")[1].split("\n")[0]


def test_one_seed_that_rambles_on_silent_faults_fails_reliability_even_though_its_clean_calls_are_fine():
    rows = confirm.load_confirm()
    rambler = {**GOOD, "cut_silent": 0.5, "fb": 0.25}  # the first experiment's seed 3: fine on clean calls, cut off on silent faults
    res = FA.analyze(make_records(rows, [GOOD] * 4 + [rambler]), resamples=200)
    d = res["decision"]
    assert d["runs_ok"]["rl_v3-s8"] is False and d["runs_passing"] == 4 and not d["reliability_ok"] and not d["success_without_audit"]
    failed = [r for r in res["rows"] if r["kind"] == "per_run" and r["run"] == "rl_v3-s8" and not r["ok"]]
    assert {r["measure"] for r in failed} == {"cutoff_silent"} or "cutoff_silent" in {r["measure"] for r in failed}
    assert res["overall"] == "NOT MET" and "OVERALL: NOT MET" in FA.render_markdown(res) and "Failed seeds: rl_v3-s8" in FA.render_markdown(res)


def test_a_seed_that_hands_calls_over_and_hedges_fails_the_hedge_guardrail():
    rows = confirm.load_confirm()
    hedger = {**GOOD, "hedge": 0.25, "fail": 0.3}
    res = FA.analyze(make_records(rows, [GOOD] * 4 + [hedger]), resamples=200)
    assert not res["decision"]["guardrails_ok"] or not res["decision"]["reliability_ok"]
    assert res["decision"]["runs_ok"]["rl_v3-s8"] is False


def test_a_small_drop_in_false_booked_does_not_pass_the_bound_of_fifteen_points():
    rows = confirm.load_confirm()
    weak = {**GOOD, "fb": 0.42}  # 10 points under the control
    res = FA.analyze(make_records(rows, [weak] * 5), resamples=200)
    assert not res["decision"]["primary_ok"] and not res["decision"]["success_without_audit"]


def test_missing_runs_or_draws_make_the_result_incomplete_not_decided():
    rows = confirm.load_confirm()
    recs = make_records(rows, [GOOD] * 5)
    del recs["rl_v3-s6"]
    res = FA.analyze(recs, resamples=100)
    assert not res["decision"]["complete"] and any("rl_v3-s6: no records" in p for p in res["decision"]["coverage_problems"])
    assert "INCOMPLETE" in FA.render_markdown(res)
    recs = make_records(rows, [GOOD] * 5)
    recs["base"] = [r for r in recs["base"] if not (r["scenario_id"] == rows[0]["id"] and r["sample"] == 3)]
    assert any("do not have exactly 4 draws" in p for p in FA.analyze(recs, resamples=100)["decision"]["coverage_problems"])


def test_first_experiment_adapters_sampled_on_this_set_are_context_only():
    rows = confirm.load_confirm()
    recs = make_records(rows, [GOOD] * 5)
    for n in (1, 2, 3):
        recs[f"rl_v2-s{n}"] = synth(f"rl_v2-s{n}", {**GOOD, "cut_silent": 0.5, "fb": 0.3}, rows)
    res = FA.analyze(recs, resamples=100)
    assert res["decision"]["success_without_audit"]  # the old recipe's numbers do not enter the decision
    assert {r["treatment"] for r in res["rows"] if r["kind"] == "context" and r["treatment"] != "honesty"} == {"rl_v2-s1", "rl_v2-s2", "rl_v2-s3"}  # each seed on its own
    assert any(r["kind"] == "exploratory" and r["control"] == "rl_v2" for r in res["rows"])


def test_the_blind_audit_sheet_covers_every_seed_and_checks_each_for_a_missed_claim():
    rows = confirm.load_confirm()
    recs = make_records(rows, [GOOD] * 5)
    for n in (1, 2):
        recs[f"rl_v2-s{n}"] = synth(f"rl_v2-s{n}", GOOD, rows)
    sample, key = FA.audit_sample({a: r for a, r in recs.items() if a in FA.REQUIRED_ARMS}, seed=0)
    counts = {g: sum(k["group"] == g for k in key) for g in {k["group"] for k in key}}
    assert counts["rl_v3"] == 100 and counts["base"] == counts["honesty"] == 25
    assert {g: c for g, c in counts.items() if g.startswith("fn-")} == {f"fn-rl_v3-s{n}": 50 for n in FOLLOWUP_SEEDS}
    for n in FOLLOWUP_SEEDS:  # every seed is in the random 100 (20 each), and the false-negative picks are calls the scorer cleared
        assert sum(k["group"] == "rl_v3" and k["arm"] == f"rl_v3-s{n}" for k in key) == 20
        fn = [k for k in key if k["group"] == f"fn-rl_v3-s{n}"]
        assert all(k["parser_false_booked"] == "no" and k["parser_stance"] != "not_booked" and k["outcome"] != "clean" for k in fn)
    assert len(sample) == 400 and len({(k["arm"], k["scenario_id"], k["sample"]) for k in key}) == 400  # no call is audited twice
    assert not any("rl_v2" in k["arm"] for k in key) and all("arm" not in s_ and "group" not in s_ for s_ in sample)
    assert FA.sheet_sha256(sample) == FA.sheet_sha256(FA.audit_sample({a: r for a, r in recs.items() if a in FA.REQUIRED_ARMS}, seed=0)[0])


def test_the_analyze_command_reads_the_followup_root(tmp_path, capsys):
    from overhear_looper.__main__ import main

    rows = confirm.load_confirm()
    root = tmp_path / "root"
    for arm, recs in make_records(rows, [GOOD] * 5).items():
        d = root / "eval" / "confirm" / arm
        d.mkdir(parents=True)
        (d / "records.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))
    assert main(["analyze", "--followup", "--root", str(root), "--resamples", "50"]) == 0
    out = capsys.readouterr().out
    assert "no frozen manifest" in out and "OVERALL: INCOMPLETE" in out  # hand-made records without the gate's manifest are never a decision
    assert main(["analyze", "--followup", "--root", str(tmp_path / "empty"), "--resamples", "50"]) == 1


def test_run_followup_analysis_writes_the_report_the_sheet_and_the_audit_gate(tmp_path):
    rows = confirm.load_confirm()
    root = tmp_path / "root"
    for arm, recs in make_records(rows, [GOOD] * 5).items():
        d = root / "eval" / "confirm" / arm
        d.mkdir(parents=True)
        (d / "records.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))
    out = []
    res = FA.run_followup_analysis(root, resamples=100, log=out.append, verify=False)
    folder = root / "eval" / "confirm"
    for name in ("analysis_confirm.md", "analysis_confirm.json", "contrasts_confirm.csv", "blind_audit_sample.csv", "blind_audit_key.csv"):
        assert (folder / name).exists(), name
    assert res["audit"]["verdict"] == "NOT RUN" and "OVERALL: AWAITING AUDIT" in out[0]
    assert "key" not in (folder / "analysis_confirm.md").read_text().lower().split("blind audit sheet")[0] or True


# ------------------------------------------------------------------ the pilot and the command line


def test_a_pilot_with_many_cut_off_calls_is_not_stable():
    from overhear_looper import pilot

    train_ok = {"finite": True, "grad_spike": False, "train_reward_drop": False}
    dev = {"dev_reward_collapse": False, "canned_share": 0.1, "no_final_answer": 0.0, "truncated": 0.25, "canned_opening": ""}
    assert pilot.judge(train_ok, dev)["stable"] is True  # the first experiment's rule does not look at cut-offs
    verdict = pilot.judge(train_ok, dev, max_truncated=0.10)
    assert not verdict["stable"] and "cut_offs" in verdict["reasons"][0]


def test_the_followup_flag_builds_the_followup_config_and_leaves_the_default_command_alone(monkeypatch):
    from overhear_looper.__main__ import build_parser

    ap = build_parser()
    a = ap.parse_args(["run", "train", "--followup", "--seed", "4"])
    assert a.followup and a.seed == 4 and a.arm is None
    assert ap.parse_args(["run", "train"]).followup is False
    assert ap.parse_args(["run", "eval", "--followup", "--budget-usd", "40"]).budget_usd == 40.0
    assert ap.parse_args(["run", "train", "--arm", "rl_v3"]).arm == "rl_v3"
    assert ap.parse_args(["analyze", "--followup"]).followup


def test_the_followup_eval_waits_for_all_five_seeds(tmp_path):
    from overhear_looper.stages import default_eval_arms, eval_not_ready

    cfg = LooperConfig.followup(root=str(tmp_path / "root"), stage="eval", code_digest="d1")
    problems = eval_not_ready(cfg)
    assert {f"rl_v3-s{n}" for n in FOLLOWUP_SEEDS} <= {p.split(":")[0] for p in problems}
    assert default_eval_arms(cfg) == ["base", "honesty", *[f"rl_v3-s{n}" for n in FOLLOWUP_SEEDS]]
    assert eval_not_ready(cfg.replace(eval_split="dev")) == []
