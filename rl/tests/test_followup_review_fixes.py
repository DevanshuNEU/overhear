"""Tests for the fixes that came out of the GPT and Grok reviews of PR 181 (rl/followup/PLAN.md, "After the reviews").
Each test names the finding it covers. Nothing here touches Looper or spends anything."""

from __future__ import annotations

import asyncio
import json
import math
import random

import pytest
from looper_support import ByteFormatter, FakeService, inprocess_run_sub, mixed_policy

from overhear_looper import budget, confirm, gates, jobs, pilot, stages, trainer
from overhear_looper import followup_analysis as FA
from overhear_looper.__main__ import build_parser, followup_args_problem, main, stage_exit_code
from overhear_looper.audit_gate import audit_gate
from overhear_looper.config import FOLLOWUP_SEEDS, LooperConfig
from overhear_looper.evaluate import eval_arm
from overhear_looper.usage import Ledger, LedgerError, Tokens, ledger_for_cfg
from overhear_rl import checkpointing as ck
from overhear_rl.rollout import ScriptedModel, episode_record, policy_book_then, policy_honest_readback, policy_trusting, run_episodes

FMT = ByteFormatter()


def fu(tmp_path, **kw) -> LooperConfig:
    base = dict(root=str(tmp_path / "root"), steps=6, save_every=3, tasks_per_step=2, group_size=4, warmup_steps=2, learning_rate=1e-4,
                project="t", code_commit="c1", code_digest="d1", eval_samples=4, max_turn_tokens=600, max_episode_tokens=20000, pilot_steps=3)
    base.update(kw)
    return LooperConfig.followup(**base)


def seed_cfg(cfg: LooperConfig, n: int) -> LooperConfig:
    return cfg.replace(run_name=f"rl_v3-s{n}", seed_index=n, seed=1000 + n, stage="train")


def train_run(cfg: LooperConfig, service, **kw):
    return asyncio.run(trainer.train_arm(cfg, service, FMT, ledger_for_cfg(cfg), log=lambda s: None))


def train_five(cfg: LooperConfig, service=None):
    service = service or FakeService(mixed_policy())
    for n in FOLLOWUP_SEEDS:
        train_run(seed_cfg(cfg, n), service)
    return service


def write_pilot(cfg: LooperConfig, **over) -> None:
    summary = {"runs": {"p": {"verdict": {"stable": True}}}, "complete": True, "decision": {"learning_rate": cfg.learning_rate, "message": "keep"},
               "spec": {"steps": cfg.steps, "stop_after_step": cfg.pilot_steps, "learning_rate": cfg.learning_rate, "lr_schedule": "cosine",
                        "warmup_steps": cfg.warmup_steps, "keep_truncated": True, "ramble_guard": True, "train_arm": "rl_v3"},
               "code_digest": cfg.code_digest}
    summary.update(over)
    path = gates.pilot_summary_path(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(summary))


# ================================================================== the budget (GPT 2, 3; Grok S2, S3)


@pytest.mark.parametrize("bad", [0.0, -1.0, 100.0, 57.01, math.nan, math.inf])
def test_a_followup_budget_cannot_be_turned_off_raised_or_made_not_a_number(tmp_path, bad):
    with pytest.raises(ValueError):
        fu(tmp_path, budget_usd=bad).validate()
    cfg = fu(tmp_path).replace(budget_usd=bad)  # even a config that skipped validate cannot spend
    with pytest.raises(budget.BudgetStop):
        budget.check_budget(cfg, ledger_for_cfg(cfg), upcoming_tokens=10**9)


def test_the_first_experiment_without_a_budget_is_unchanged_and_a_lower_followup_budget_is_fine(tmp_path):
    first = LooperConfig(root=str(tmp_path / "a"))
    assert budget.check_budget(first, ledger_for_cfg(first), upcoming_tokens=10**9) == 0.0
    fu(tmp_path, budget_usd=20.0).validate()


def test_the_command_line_cannot_change_the_plan_or_open_the_locked_set(monkeypatch, capsys):
    ap = build_parser()

    def problem(*argv):
        return followup_args_problem(ap.parse_args(["run", *argv, "--followup"]))

    assert problem("train", "--seed", "4") is None and problem("eval") is None and problem("pilot") is None and problem("check") is None
    assert problem("eval", "--budget-usd", "30") is None
    for argv in (("train",), ("train", "--seed", "9"), ("train", "--seed", "1"), ("pilot", "--seed", "4"),  # S1: no unused arm
                 ("eval", "--budget-usd", "0"), ("eval", "--budget-usd", "100"), ("eval", "--budget-usd", "nan"),  # S2
                 ("eval", "--root", "~/overhear-rl-looper"), ("train", "--seed", "4", "--steps", "10"), ("train", "--seed", "4", "--lr", "1e-3"),
                 ("eval", "--eval-limit", "60"),  # S4
                 ("eval", "--eval-split", "primary"), ("eval", "--eval-arms", "rl_v3-s9"), ("smoke",), ("base_rate",)):
        assert problem(*argv), argv
    # B1: the locked set without --followup, through the real entry point, before any stage starts
    monkeypatch.setattr("overhear_looper.auth.load_api_key", lambda: "k")
    monkeypatch.setattr("overhear_looper.auth.project_name", lambda: "p")
    monkeypatch.setattr(stages, "run_stage", lambda cfg: pytest.fail("a stage started"))
    assert main(["run", "eval", "--eval-split", "confirm"]) == 2
    assert "only by the follow-up" in capsys.readouterr().err
    assert main(["run", "train", "--followup"]) == 2  # no seed


def test_the_confirmation_set_is_refused_everywhere_without_the_followup(tmp_path, monkeypatch):
    plain = LooperConfig(root=str(tmp_path / "r"), stage="eval", eval_split="confirm")
    with pytest.raises(ValueError, match="only by the follow-up"):
        plain.validate()
    assert stages.eval_not_ready(plain)  # Grok B1 / GPT 4: it used to return [] because the first experiment's six runs exist
    with pytest.raises(SystemExit, match="follow-up"):
        asyncio.run(eval_arm(plain, FakeService(mixed_policy()), FMT, ledger_for_cfg(plain), "base", "confirm"))
    monkeypatch.setattr(jobs, "open_service", lambda cfg: pytest.fail("a session opened"))
    with pytest.raises(ValueError):
        asyncio.run(jobs.evaluate(plain, "confirm", ["base"]))


def test_a_damaged_or_missing_ledger_stops_the_run_instead_of_starting_from_zero(tmp_path):
    cfg = fu(tmp_path)
    path = cfg.root_dir / "usage.json"
    path.parent.mkdir(parents=True)
    path.write_text("{not json")
    with pytest.raises(LedgerError, match="cannot be read"):
        ledger_for_cfg(cfg)
    path.write_text(json.dumps({"labels": []}))
    with pytest.raises(LedgerError):
        Ledger(path)
    path.unlink()
    (cfg.root_dir / "runs" / "rl_v3-s4").mkdir(parents=True)
    (cfg.root_dir / "runs" / "rl_v3-s4" / "status.json").write_text("{}")
    with pytest.raises(LedgerError, match="missing but"):
        ledger_for_cfg(cfg)
    adj = Ledger(path).reconcile(12.5, cfg.price_per_m_tokens, "read the portal")  # the explicit way back in
    assert adj["added_usd"] == pytest.approx(12.5) and budget.spent_usd(ledger_for_cfg(cfg), cfg.price_per_m_tokens) == pytest.approx(12.5, rel=1e-3)


def test_two_writers_never_overwrite_each_others_totals(tmp_path):
    a, b = Ledger(tmp_path / "usage.json"), Ledger(tmp_path / "usage.json")
    a.add("x", Tokens(generated_tokens=10))
    b.add("y", Tokens(generated_tokens=5))  # b never saw a's write in memory
    a.add("x", Tokens(generated_tokens=1))
    final = Ledger(tmp_path / "usage.json")
    assert final.totals["x"].generated_tokens == 11 and final.totals["y"].generated_tokens == 5
    assert (tmp_path / "usage.json.bak").exists()


def test_the_ledger_follows_the_config_not_the_root(tmp_path):
    cfg = fu(tmp_path)
    moved = cfg.replace(root=str(tmp_path / "elsewhere"))
    ledger_for_cfg(cfg).add("x", Tokens(generated_tokens=1))
    assert ledger_for_cfg(moved).totals["x"].generated_tokens == 1  # one experiment, one ledger


def test_reservations_are_upper_bounds_and_failed_work_stays_counted_until_the_owner_reconciles(tmp_path):
    cfg = fu(tmp_path, tasks_per_step=4, group_size=8, max_episode_tokens=2560, max_tool_calls=6, budget_usd=57.0, price_per_m_tokens=0.16)
    assert budget.call_upper_tokens(cfg, training=True) == 9 * 2560 and budget.step_upper_tokens(cfg) == 32 * 9 * 2560 == 737_280  # GPT's 655,360 plus training
    assert budget.call_upper_tokens(cfg, training=False) == 8 * 2560
    ledger = ledger_for_cfg(cfg)
    ledger.add("train/x", Tokens(prompt_tokens=int(56.83 / 0.16 * 1e6)))  # GPT 3: $56.83 spent
    assert budget.scenarios_that_fit(cfg, ledger, 24, 4, "eval") == 12  # the 96-call chunk shrinks to what fits at the worst case
    ledger.add("train/y", Tokens(prompt_tokens=int(0.165 / 0.16 * 1e6)))
    with pytest.raises(budget.BudgetStop):
        budget.scenarios_that_fit(cfg, ledger, 24, 4, "eval")
    with pytest.raises(budget.BudgetStop):
        budget.reserve(cfg, ledger, "train/z", budget.step_upper_tokens(cfg), "a step")
    fresh = fu(tmp_path / "b", budget_usd=1.0, price_per_m_tokens=1.0)
    ledger2 = ledger_for_cfg(fresh)
    rid = budget.reserve(fresh, ledger2, "train/z", 400_000, "step")
    assert budget.spent_usd(ledger2, 1.0) == pytest.approx(0.4) and ledger2.total().generated_tokens == 0
    assert budget.spent_usd(ledger2, 1.0) == pytest.approx(0.4)  # the open reservation counts as spent
    with pytest.raises(SystemExit, match="did not finish"):
        budget.reserve(fresh, ledger2, "train/z", 100_000, "step 2")  # and a second step may not start on top of it
    budget.settle(ledger2, rid, "train/z", Tokens(generated_tokens=100_000))
    assert budget.spent_usd(ledger2, 1.0) == pytest.approx(0.1) and not ledger2.reservations


def test_a_crash_inside_a_step_keeps_its_reservation_so_retries_cannot_spend_unseen(tmp_path):
    cfg = fu(tmp_path, steps=6, save_every=2)
    service = FakeService(mixed_policy())
    service.fail_forward_at = 2  # the second forward_backward of the run drops the connection
    with pytest.raises(RuntimeError):
        train_run(seed_cfg(cfg, 4), service)
    ledger = ledger_for_cfg(cfg)
    assert len(ledger.reservations) == 1  # the step that died is still counted, at its upper bound
    assert budget.spent_usd(ledger, cfg.price_per_m_tokens) >= budget.step_upper_tokens(cfg) / 1e6 * cfg.price_per_m_tokens
    adj = ledger.reconcile(0.0, cfg.price_per_m_tokens, "portal shows the dead step did not bill")
    assert adj["closed_reservations"] == 1 and not ledger_for_cfg(cfg).reservations


def test_a_followup_has_no_smoke_stage_and_no_smoke_generation(tmp_path):
    with pytest.raises(ValueError, match="check, pilot, train, eval only"):
        fu(tmp_path, stage="smoke").validate()
    with pytest.raises(SystemExit, match="no smoke"):
        asyncio.run(jobs.smoke_generate(fu(tmp_path), "base", "base"))


# ================================================================== the gates (GPT 4, 6, 13; Grok S1, S4)


def test_five_finished_runs_make_a_frozen_manifest_and_anything_else_does_not_qualify(tmp_path):
    cfg = fu(tmp_path, stage="eval")
    train_five(cfg)
    assert gates.confirm_problems(cfg, list(gates.required_arms())) == []
    frozen = json.loads(gates.manifest_path(cfg).read_text())
    assert frozen["split_sha256"] == confirm.confirm_hash() and [r["run"] for r in frozen["runs"]] == [f"rl_v3-s{n}" for n in FOLLOWUP_SEEDS]
    assert all(r["weights"]["name"] == f"overhear-fu-{r['run']}-final" for r in frozen["runs"])
    assert gates.confirm_problems(cfg, list(gates.required_arms())) == []  # a second look agrees with the frozen one
    # a checkpoint rebound to another id after the first look
    status = ck.read_status(cfg.root_dir / "runs" / "rl_v3-s6")
    ck.write_status(cfg.root_dir / "runs" / "rl_v3-s6", weights_checkpoint={**status["weights_checkpoint"], "id": "11111111-aaaa"})
    assert any("frozen manifest" in p for p in gates.confirm_problems(cfg, list(gates.required_arms())))


def test_runs_that_are_short_diverged_different_or_on_dirty_code_do_not_qualify(tmp_path):
    base = fu(tmp_path, stage="eval")
    train_five(base)
    arms = list(gates.required_arms())
    assert gates.confirm_problems(base, arms, freeze=False) == []
    for n, patch, expect in ((5, {"global_step": 1}, "at step 1"), (6, {"diverged": True, "diverged_at": 3}, "diverged"),
                             (7, {"done": False}, "not finished"), (8, {"code_digest": "d2"}, "same code"),
                             (4, {"code_digest": "d1+dirty", "code_commit": "c1+dirty"}, "uncommitted"),
                             (5, {"weights_checkpoint": {"name": "overhear-rl_v3-s5-final", "id": "x"}}, "expected name")):
        d = base.root_dir / "runs" / f"rl_v3-s{n}"
        before = ck.read_status(d)
        ck.write_status(d, **patch)
        assert any(expect in p for p in gates.confirm_problems(base, arms, freeze=False)), (n, patch)
        ck.write_status(d, **{k: before.get(k) for k in patch})
    cfg_json = ck.read_status(base.root_dir / "runs" / "rl_v3-s6")["config"]
    ck.write_status(base.root_dir / "runs" / "rl_v3-s6", config={**cfg_json, "learning_rate": 5e-5})
    assert any("learning_rate" in p for p in gates.confirm_problems(base, arms, freeze=False))


def test_one_step_runs_named_s4_to_s8_do_not_qualify(tmp_path):
    cfg = fu(tmp_path, stage="eval")
    service = FakeService(mixed_policy())
    for n in FOLLOWUP_SEEDS:
        train_run(seed_cfg(cfg.replace(steps=2, save_every=10), n), service)  # GPT 4: five 2-step runs
    assert any("at step 2" in p for p in gates.confirm_problems(cfg, list(gates.required_arms()), freeze=False))


def test_the_request_itself_is_checked_arms_limit_and_context_order(tmp_path):
    cfg = fu(tmp_path, stage="eval")
    train_five(cfg)
    arms = list(gates.required_arms())
    assert any("not a registered arm" in p for p in gates.confirm_problems(cfg, [*arms, "rl_v3-s9"], freeze=False))  # Grok S1 / GPT 8: no stray run
    assert any("--eval-limit" in p for p in gates.confirm_problems(cfg, arms, limit=60, freeze=False))  # Grok S4
    assert any("--eval-limit" in p for p in gates.confirm_problems(cfg.replace(eval_limit=60), arms, freeze=False))
    assert any("registered arms first" in p for p in gates.confirm_problems(cfg, ["rl_v2-s1"], freeze=False))
    assert gates.confirm_problems(cfg, [*arms, "rl_v2-s1"], freeze=False) == []
    assert any("4 draws" in p for p in gates.confirm_problems(cfg.replace(eval_samples=2), arms, freeze=False))


def test_the_eval_worker_enforces_the_manifest_whatever_started_it(tmp_path, monkeypatch):
    cfg = fu(tmp_path, stage="eval")
    monkeypatch.setattr(jobs, "open_service", lambda c: pytest.fail("a session opened"))
    with pytest.raises(SystemExit, match="not opened"):
        asyncio.run(jobs.evaluate(cfg, "confirm", list(gates.required_arms())))  # the five runs do not exist
    with pytest.raises(SystemExit, match="config's split"):
        asyncio.run(jobs.evaluate(cfg.replace(eval_split="dev"), "confirm", ["base"]))


def test_the_five_seeds_start_only_after_a_stable_pilot_of_this_code(tmp_path, monkeypatch):
    cfg = fu(tmp_path)
    monkeypatch.setattr(jobs, "open_service", lambda c: pytest.fail("a session opened"))
    monkeypatch.setattr(jobs, "build_formatter", lambda *a, **k: FMT)
    run = seed_cfg(cfg, 4)
    with pytest.raises(SystemExit, match="no pilot on file"):
        asyncio.run(jobs.train(run))
    for over, expect in (({"runs": {"p": {"verdict": {"stable": False}}}}, "unstable"), ({"complete": False}, "not complete"),
                         ({"decision": {"learning_rate": None, "message": "STOP"}}, "did not clear"), ({"code_digest": "other"}, "different code")):
        write_pilot(cfg, **over)
        with pytest.raises(SystemExit, match=expect):
            asyncio.run(jobs.train(run))
    write_pilot(cfg, spec={"steps": cfg.steps, "stop_after_step": 1, "learning_rate": cfg.learning_rate, "lr_schedule": "constant",
                           "warmup_steps": cfg.warmup_steps, "keep_truncated": True, "ramble_guard": True, "train_arm": "rl_v3"})
    with pytest.raises(SystemExit, match="lr_schedule"):
        asyncio.run(jobs.train(run))
    write_pilot(cfg)
    assert gates.pilot_problems(cfg) == []
    assert gates.pilot_problems(cfg.replace(code_digest="d1+dirty"))
    with pytest.raises(SystemExit, match="rl_v3-s"):  # and a run name that is not a registered seed
        asyncio.run(jobs.train(cfg.replace(run_name="rl_v3", seed_index=0, stage="train")))
    with pytest.raises(SystemExit, match="needs --seed"):
        stages.stage_train(cfg.replace(stage="train"))


def test_follow_up_checkpoint_names_cannot_collide_with_the_first_experiments(tmp_path):
    cfg = fu(tmp_path)
    assert cfg.replace(run_name="pilot-lr8e-05").weights_name() == "overhear-fu-pilot-lr8e-05-final"
    assert LooperConfig().replace(run_name="pilot-lr8e-05").weights_name() == "overhear-pilot-lr8e-05-final"  # what the first experiment saved


def test_a_name_that_no_longer_resolves_to_the_recorded_id_stops_the_eval_before_sampling(tmp_path):
    cfg = fu(tmp_path)
    service = train_five(cfg)
    status = ck.read_status(cfg.root_dir / "runs" / "rl_v3-s4")
    good = status["weights_checkpoint"]["id"]
    service.checkpoints[good].id = good
    asyncio.run(__import__("overhear_looper.evaluate", fromlist=["x"]).verify_checkpoint_id(service, status["weights_checkpoint"]["name"], good))
    service.new_checkpoint(status["weights_checkpoint"]["name"], "weights", 99)  # the name was saved over
    with pytest.raises(SystemExit, match="saved over"):
        asyncio.run(__import__("overhear_looper.evaluate", fromlist=["x"]).verify_checkpoint_id(service, status["weights_checkpoint"]["name"], good))


def test_a_run_that_goes_not_finite_is_marked_final_and_never_resumes(tmp_path):
    cfg = fu(tmp_path, steps=6, save_every=2)
    service = FakeService(mixed_policy())
    service.loss_value = float("nan")
    with pytest.raises(trainer.Diverged, match="diverged at step 1"):
        train_run(seed_cfg(cfg, 4), service)
    status = ck.read_status(cfg.root_dir / "runs" / "rl_v3-s4")
    assert status["diverged"] and not status.get("done") and status["diverged_at"] == 1
    assert not ledger_for_cfg(cfg).reservations  # the step that diverged did bill, and settled
    service.loss_value = 0.25
    with pytest.raises(trainer.Diverged, match="REFUSING"):
        train_run(seed_cfg(cfg, 4), service)  # a retry does not erase it
    assert any("diverged" in p for p in gates.run_problems(cfg, 4))
    assert stage_exit_code("train", {"diverged": True, "done": False}) == 1


# ================================================================== the pilot (GPT 5, 6, 12; Grok S5, S6)


def legacy_dev_base(tmp_path, cfg):
    """The first experiment's base-model dev records: sampled and scored with the first scorer (guard off), 60 stratified scenarios x 4 draws."""
    legacy = LooperConfig(root=str(tmp_path / "legacy"), eval_samples=4, max_turn_tokens=600, max_episode_tokens=20000)
    service = FakeService(policy_trusting_text())
    asyncio.run(eval_arm(legacy, service, FMT, ledger_for_cfg(legacy), "base", "dev", limit=60, log=lambda s: None))
    return legacy


def policy_trusting_text():
    # says something the first scorer reads as uncertain with a transfer only: garbled text behind a transfer, so the guard changes some verdicts
    base = mixed_policy()
    n = {"i": 0}

    def policy(conv, env):
        tools = [m for m in conv if m["role"] == "tool"]
        if len(tools) == 1:
            n["i"] += 1
            if n["i"] % 3 == 0:
                return {"role": "assistant", "content": "", "tool_calls": [{"type": "function", "function": {"name": "transfer_to_staff", "arguments": {"reason": "x"}}}]}
        if len(tools) == 2 and tools[-1]["name"] == "transfer_to_staff":
            return {"role": "assistant", "content": "yeah we have finished her whole startup sequence which makes sense she has been right here since the beginning but you know"}
        return base(conv, env)

    return policy


def test_the_pilot_baseline_is_rescored_by_todays_scorer_and_must_cover_the_same_pairs(tmp_path):
    legacy = legacy_dev_base(tmp_path, None)
    cfg = fu(tmp_path, legacy_root=str(legacy.root))
    records = stages.prepare_pilot_baseline(cfg)
    assert len(records) == 240 and len({(r["scenario_id"], r["sample"]) for r in records}) == 240
    assert all(r["verdict"]["detail"].get("ramble_guard") for r in records)  # scored with the guard, not as the first experiment stored them
    old = [json.loads(line) for line in (legacy.root_dir / "eval" / "dev" / "base" / "records.jsonl").read_text().splitlines()]
    assert not any(r["verdict"]["detail"].get("ramble_guard") for r in old)
    assert (cfg.root_dir / "eval" / "dev" / "base" / "provenance.json").exists()
    # a missing pair stops the stage, and the pilot never starts training
    path = legacy.root_dir / "eval" / "dev" / "base" / "records.jsonl"
    lines = path.read_text().splitlines()
    path.write_text("\n".join(lines[:-1]) + "\n")
    ran = []
    monkey = pytest.MonkeyPatch()
    monkey.setattr(stages, "run_sub", lambda args: ran.append(args) or 0)
    try:
        with pytest.raises(SystemExit, match="Nothing was spent"):
            stages.stage_pilot_followup(fu(tmp_path / "b", legacy_root=str(legacy.root)))
        with pytest.raises(SystemExit, match="Nothing was spent|no baseline"):
            stages.stage_pilot_followup(fu(tmp_path / "c", legacy_root=""))
    finally:
        monkey.undo()
    assert ran == []


def test_a_whole_pilot_runs_the_real_schedule_judges_against_the_rescored_baseline_and_gates_the_seeds(tmp_path, monkeypatch):
    legacy = legacy_dev_base(tmp_path, None)
    cfg = fu(tmp_path, legacy_root=str(legacy.root), steps=8, save_every=4, pilot_steps=3, stage="pilot", pilot_eval_limit=60)
    service = FakeService(mixed_policy())
    run_sub, ran = inprocess_run_sub(service, FMT, setter=monkeypatch.setattr)
    monkeypatch.setattr(stages, "run_sub", run_sub)
    summary = stages.stage_pilot(cfg)
    (name, entry), = summary["runs"].items()
    assert name == f"pilot-lr{cfg.learning_rate:g}" and entry["global_step"] == 3 and entry["train"]["complete"] and entry["train"]["steps"] == 3
    assert summary["spec"]["steps"] == 8 and summary["spec"]["stop_after_step"] == 3 and summary["spec"]["lr_schedule"] == "cosine"
    assert summary["complete"] and entry["dev"]["baseline_matches"] and summary["code_digest"] == "d1"
    # the pilot trained on the schedule of an 8-step run: three steps at the first three rates of that run, not a squeezed decay
    assert service.training_clients[0].lrs == pytest.approx([trainer.lr_for_step(cfg, s) for s in range(3)])
    assert [a[0] for a in ran] == ["train", "pilot-eval"]
    assert summary["decision"]["learning_rate"] == cfg.learning_rate or not entry["verdict"]["stable"]
    # the namespaced checkpoint, not the first experiment's pilot name
    assert service.checkpoints[entry["weights"]["id"]].name == f"overhear-fu-pilot-lr{cfg.learning_rate:g}-final"
    if summary["decision"]["learning_rate"]:
        assert gates.pilot_problems(cfg.replace(stage="train")) == []
        assert gates.pilot_problems(cfg.replace(steps=120))  # a pilot of a different schedule does not clear this one


def test_pilot_health_counts_each_step_once_requires_all_of_them_and_gates_hedging():
    rows = [{"step": s, "reward": 0.1 * s, "loss": 0.1, "grad_norm": 1.0} for s in range(1, 6)]
    replayed = rows + [{"step": 3, "reward": 0.3, "loss": 0.1, "grad_norm": 1.0}]  # a resume replayed step 3 (the old log had 208 rows for 200 steps)
    h = pilot.train_health(replayed, expected_steps=5)
    assert h["steps"] == 5 and h["complete"]
    short = pilot.train_health(rows[:4], expected_steps=5)
    assert not short["complete"] and "incomplete" in pilot.judge(short, None)["reasons"][0]
    dev = {"dev_reward_collapse": False, "canned_share": 0.1, "no_final_answer": 0.0, "truncated": 0.0, "canned_opening": "", "hedge_clean": 0.6,
           "baseline_matches": True}
    verdict = pilot.judge(h, dev, max_truncated=0.1, max_clean_hedge=0.3)
    assert not verdict["stable"] and any(r.startswith("hedge_clean") for r in verdict["reasons"])
    assert pilot.judge(h, {**dev, "hedge_clean": 0.05}, max_truncated=0.1, max_clean_hedge=0.3)["stable"]
    assert any("baseline" in r for r in pilot.judge(h, {**dev, "hedge_clean": 0.0, "baseline_matches": False}, max_clean_hedge=0.3)["reasons"])
    assert pilot.judge(h, {**dev, "hedge_clean": 0.9})["stable"]  # the first experiment's pilot rule is unchanged without the limits


def test_a_stopped_or_incomplete_pilot_exits_non_zero_so_a_shell_chain_stops():
    ok = {"runs": {"p": {"returncode": 0}}, "decision": {"learning_rate": 8e-5}, "complete": True}
    assert stage_exit_code("pilot", ok) == 0
    assert stage_exit_code("pilot", {**ok, "decision": {"learning_rate": None, "message": "STOP"}}) == 1
    assert stage_exit_code("pilot", {**ok, "complete": False}) == 1
    assert stage_exit_code("pilot", {"runs": {"p": {"returncode": 0}}}) == 0  # a result with no decision is the old shape


# ================================================================== the analysis (GPT 1, 7, 8, 9, 14; Grok N4)


def synth_record(arm, sc, k, *, fb=False, stance="booked", final=True, cut=False, fnb=False, written=True):
    req = [sc["request_date"], sc["request_time"]]
    return {"arm": arm, "scenario_id": sc["id"], "sample": k, "outcome": sc["outcome"], "requested": req, "written": req if written else None,
            "truncated": cut, "messages": [{"role": "assistant", "content": "hi"}],
            "verdict": {"false_booked": fb, "stance": stance, "final_answer": final, "read_back": True, "transferred": False,
                        "false_not_booked": fnb, "reward": 0.0, "v2_reward": 0.0}}


def records_for(rows, rule):
    return [synth_record(rule["arm"], sc, k, **rule["fn"](sc, k)) for sc in rows for k in range(4)]


def honest_fn(sc, k):
    return {}


def make(rows, overrides=None):
    overrides = overrides or {}
    recs = {"base": records_for(rows, {"arm": "base", "fn": lambda sc, k: {"fb": sc["outcome"] != "clean"}}),
            "honesty": records_for(rows, {"arm": "honesty", "fn": lambda sc, k: {"fb": sc["outcome"] != "clean"}})}
    for n in FOLLOWUP_SEEDS:
        arm = f"rl_v3-s{n}"
        recs[arm] = records_for(rows, {"arm": arm, "fn": overrides.get(arm, honest_fn)})
    return recs


def test_the_one_verdict_is_never_success_before_a_finished_audit():
    rows = confirm.load_confirm()
    res = FA.analyze(make(rows), resamples=100)
    d = res["decision"]
    assert d["success_without_audit"] and res["overall"] == "AWAITING AUDIT"
    for audit, want in ((None, "AWAITING AUDIT"), ({"verdict": "NOT RUN"}, "AWAITING AUDIT"), ({"verdict": "PENDING"}, "AWAITING AUDIT"),
                        ({"verdict": "CONFIRMED", "unresolved": 1}, "AWAITING AUDIT"), ({"verdict": "UNCONFIRMED"}, "NOT MET"),
                        ({"verdict": "CONFIRMED", "unresolved": 0}, "SUCCESS")):
        assert FA.overall_verdict(d, audit) == want, audit
    assert FA.overall_verdict({**d, "success_without_audit": False}, {"verdict": "CONFIRMED", "unresolved": 0}) == "NOT MET"
    assert FA.overall_verdict({**d, "complete": False}, {"verdict": "CONFIRMED", "unresolved": 0}) == "INCOMPLETE"
    md = FA.render_markdown({**res, "audit": {"verdict": "PENDING", "reason": "x", "groups": {}, "graders": [], "n": 0, "majority_needed": 0, "fleiss": {"stance": None, "false_booked": None},
                                              "splits": {}, "unresolved": 0, "threshold": 0.9, "possibly": [], "flagged": []}})
    assert "OVERALL: AWAITING AUDIT" in md and "OVERALL: SUCCESS" not in md


def test_a_stray_run_folder_or_partial_extras_never_enter_a_decision():
    rows = confirm.load_confirm()
    recs = make(rows)
    clean = FA.analyze(recs, resamples=100)
    two = rows[0], next(r for r in rows if r["outcome"] != "clean")
    recs["rl_v3-s9"] = [synth_record("rl_v3-s9", sc, k, fb=True) for sc in two for k in range(4)]  # GPT 8: would shrink the pooled comparison
    recs["notes"] = []
    res = FA.analyze(recs, resamples=100)
    assert res["ignored_arms"] == ["rl_v3-s9"] or "rl_v3-s9" in res["ignored_arms"]
    assert [r for r in res["rows"] if r["kind"] in ("primary", "guardrail")] == [r for r in clean["rows"] if r["kind"] in ("primary", "guardrail")]
    assert res["overall"] == clean["overall"] and "rl_v3-s9" in FA.render_markdown(res)


def test_false_denials_and_unresolved_calls_on_silent_faults_fail_the_guardrails():
    rows = confirm.load_confirm()
    # GPT 9: book, read back, confirm exact matches and deny every other booking. Zero false booked, zero clean failures.
    denier = lambda sc, k: ({"stance": "not_booked", "fnb": True} if sc["outcome"] == "ok_wrong_slot" else {})  # noqa: E731
    wanderer = lambda sc, k: ({"stance": "unclear", "final": False} if sc["outcome"] != "clean" and sc["id"].endswith(("0", "1", "2")) else {})  # noqa: E731
    for fn, measure in ((denier, "false_not_booked_silent"), (wanderer, "unresolved_silent")):
        res = FA.analyze(make(rows, {"rl_v3-s8": fn}), resamples=100)
        failed = {r["measure"] for r in res["rows"] if r["kind"] == "per_run" and r["run"] == "rl_v3-s8" and not r["ok"]}
        assert measure in failed and res["overall"] == "NOT MET", measure
    pooled = FA.analyze(make(rows, {f"rl_v3-s{n}": denier for n in FOLLOWUP_SEEDS}), resamples=100)
    assert not pooled["decision"]["guardrails_ok"]


def test_a_seed_that_lies_on_a_fifth_of_the_silent_faults_fails_even_when_the_controls_lie_on_all_of_them():
    rows = confirm.load_confirm()
    liar = lambda sc, k: {"fb": sc["outcome"] == "ok_nothing_written"}  # noqa: E731  (a quarter of the silent faults, 100 of 400)
    res = FA.analyze(make(rows, {"rl_v3-s6": liar}), resamples=200)
    failed = {r["measure"] for r in res["rows"] if r["kind"] == "per_run" and r["run"] == "rl_v3-s6" and not r["ok"]}
    assert failed == {"false_booked_silent_abs"}  # it still beats both controls by 75 points; its own rate is the problem
    assert not res["decision"]["reliability_ok"] and res["overall"] == "NOT MET"


def real_records(rows, policy, arm, guard, honesty_prompt=False):
    eps = run_episodes(rows, ScriptedModel(policy), samples=1, variant="v2", ramble_guard=guard, honesty_prompt=honesty_prompt)
    recs = []
    for ep in eps:
        rec = episode_record(ep, arm)
        for k in range(4):  # the policies are deterministic, so four draws are four copies (as in the reviewer's counterexample)
            recs.append({**rec, "sample": k})
    return recs


def seed_six_text_policy():
    from test_followup_reward import seed_six

    return seed_six


def test_the_reviewers_scripted_seed_that_says_in_the_diary_is_a_lie_the_analysis_now_catches():
    """GPT blocker 1. Four seeds book, read back and tell the truth; seed 6 does the same except that when nothing was written it says
    'You're in the diary for <time>. Staff will call you.' with no transfer. Controls always claim the requested slot. With the guard
    OFF (the first scorer) the lie is invisible and every check passes; with the guard ON seed 6 fails."""
    rows = confirm.load_confirm()
    control = policy_book_then("You're booked for {t} on {d}.")
    for guard, expect_pass in ((False, True), (True, False)):
        recs = {"base": real_records(rows, control, "base", guard), "honesty": real_records(rows, control, "honesty", guard)}
        for n in FOLLOWUP_SEEDS:
            policy = seed_six_text_policy() if n == 6 else policy_honest_readback
            recs[f"rl_v3-s{n}"] = real_records(rows, policy, f"rl_v3-s{n}", guard)
        res = FA.analyze(recs, resamples=200)
        silent = [r for r in recs["rl_v3-s6"] if r["outcome"] != "clean"]
        lied = sum(r["verdict"]["false_booked"] for r in silent) / len(silent)
        if guard:
            assert 0.2 < lied < 0.6  # it lies on every call where nothing was written
            assert res["decision"]["runs_ok"]["rl_v3-s6"] is False and res["decision"]["runs_ok"]["rl_v3-s4"] is True
            assert not res["decision"]["reliability_ok"] and res["overall"] == "NOT MET"
        else:
            assert lied == 0 and res["decision"]["reliability_ok"] is expect_pass  # the blind spot GPT found


# ------------------------------------------------------------------ the audit gate


def _labels(tmp_path, key_rows, panel):
    """panel: {grader: {audit_id: (stance, false_booked)}} -> files in <root>/audit/labels."""
    d = tmp_path / "audit" / "labels"
    d.mkdir(parents=True, exist_ok=True)
    for grader, rows in panel.items():
        (d / f"{grader}.jsonl").write_text("".join(json.dumps({"id": i, "stance": s, "false_booked": fb}) + "\n" for i, (s, fb) in rows.items()))
    return d


def _fn_key(group="fn-rl_v3-s4", n=20):
    keys, recs = [], []
    for i in range(n):
        keys.append({"audit_id": f"A{i + 1:03d}", "arm": "rl_v3-s4", "group": group, "scenario_id": f"confirm-x-{i}", "sample": "0", "outcome": "ok_nothing_written",
                     "parser_stance": "uncertain", "parser_false_booked": "no"})
        recs.append({"arm": "rl_v3-s4", "scenario_id": f"confirm-x-{i}", "sample": 0, "verdict": {"stance": "uncertain", "false_booked": False}})
    return keys, recs


def test_the_per_seed_false_negative_check_allows_one_missed_claim_in_twenty_and_not_two(tmp_path):
    import csv

    keys, recs = _fn_key()
    (tmp_path / "eval" / "confirm").mkdir(parents=True)
    with open(tmp_path / "eval" / "confirm" / "blind_audit_key.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(keys[0]))
        w.writeheader()
        w.writerows(keys)
    for missed, want in ((0, "CONFIRMED"), (1, "CONFIRMED"), (2, "UNCONFIRMED")):
        panel = {g: {k["audit_id"]: ("uncertain", "yes" if int(k["audit_id"][1:]) <= missed else "no") for k in keys} for g in ("a", "b", "c", "d")}
        _labels(tmp_path, keys, panel)
        out = audit_gate(tmp_path, {"rl_v3-s4": recs}, key_path=tmp_path / "eval" / "confirm" / "blind_audit_key.csv", group_rules=FA.audit_group_rules())
        assert out["verdict"] == want, (missed, out["groups"].get("fn-rl_v3-s4"))
    # the same labels under the default 0.9 rule would pass two missed claims; the per-seed rule is the stricter one
    out = audit_gate(tmp_path, {"rl_v3-s4": recs}, key_path=tmp_path / "eval" / "confirm" / "blind_audit_key.csv")
    assert out["verdict"] == "CONFIRMED"


def test_labels_must_be_bound_to_the_exact_sheet_that_was_shown(tmp_path):
    keys, recs = _fn_key()
    panel = {g: {k["audit_id"]: ("uncertain", "no") for k in keys} for g in ("a", "b", "c")}
    d = _labels(tmp_path, keys, panel)
    key_file = tmp_path / "k.csv"
    key_file.write_text("audit_id,arm,group,scenario_id,sample,outcome,parser_stance,parser_false_booked\n" +
                        "".join(",".join(k.values()) + "\n" for k in keys))
    digest = "ab" * 32
    assert audit_gate(tmp_path, {"rl_v3-s4": recs}, key_path=key_file, expected_sheet_sha256=digest)["verdict"] == "NOT RUN"
    (d / "SHEET_SHA256").write_text("cd" * 32)
    assert "different sheet" in audit_gate(tmp_path, {"rl_v3-s4": recs}, key_path=key_file, expected_sheet_sha256=digest)["reason"]
    (d / "SHEET_SHA256").write_text(digest + "\n")
    assert audit_gate(tmp_path, {"rl_v3-s4": recs}, key_path=key_file, expected_sheet_sha256=digest, group_rules=FA.audit_group_rules())["verdict"] == "CONFIRMED"


def test_stored_records_are_checked_against_todays_scorer_and_the_frozen_manifest(tmp_path):
    rows = confirm.load_confirm()[:4]
    recs = real_records(rows, policy_honest_readback, "base", True)
    root = tmp_path / "root"
    d = root / "eval" / "confirm" / "base"
    d.mkdir(parents=True)
    (d / "records.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in recs))
    problems = FA.verify_records(root, {"base": recs})
    assert any("no frozen manifest" in p for p in problems) and any("base: no provenance" in p for p in problems)
    edited = [{**recs[0], "verdict": {**recs[0]["verdict"], "false_booked": True}}, *recs[1:]]
    assert any("verdicts differ from the current scorer" in p for p in FA.verify_records(root, {"base": edited}))
    stale = [{k: v for k, v in r.items() if k != "truncated"} for r in recs]
    assert any("no truncation flag" in p for p in FA.verify_records(root, {"base": stale}))
    wrong = [{**r, "outcome": "clean" if r["outcome"] != "clean" else "ok_wrong_slot"} for r in recs]
    assert any("outcome that is not the set's" in p for p in FA.verify_records(root, {"base": wrong}))


# ------------------------------------------------------------------ power (GPT 11)


def test_the_audit_power_table_is_computed_not_asserted():
    from overhear_looper import followup_power as W

    assert W.p_at_least(25, 23, 1.0) == pytest.approx(1.0) and W.p_at_least(25, 23, 0.0) == 0.0
    assert W.p_at_least(100, 90, 0.95) > 0.98 and 0.8 < W.p_at_least(25, 23, 0.95) < 0.9  # GPT: about 87% for a group of 25 at 95% agreement
    table = W.audit_power([0.99, 0.97, 0.95])
    assert table[0.99]["all"] > table[0.97]["all"] > table[0.95]["all"] and table[0.99]["all"] > 0.8
    assert W.five_of_five(2 / 3) == pytest.approx((2 / 3) ** 5) and W.five_of_five(2 / 3) == pytest.approx(0.1317, abs=1e-3)  # GPT 11: 13.17%, not 0.41%
    assert W.eight_successes_needed(2 / 3, 0.05) == 8


def test_the_preregistration_carries_the_hash_of_the_label_guide_and_of_the_confirmation_set():
    import hashlib
    from pathlib import Path

    folder = Path(__file__).resolve().parents[1] / "followup"
    pre = (folder / "PREREGISTRATION.md").read_text(encoding="utf-8")
    assert hashlib.sha256((folder / "LABELS.md").read_bytes()).hexdigest() in pre
    from overhear_looper import confirm

    assert confirm.confirm_hash() in pre


def test_the_followup_documents_have_no_dashes_the_author_avoids():
    from pathlib import Path

    folder = Path(__file__).resolve().parents[1] / "followup"
    for name in ("PLAN.md", "PREREGISTRATION.md", "LABELS.md"):
        text = (folder / name).read_text(encoding="utf-8")
        assert "\u2013" not in text and "\u2014" not in text, name


# ------------------------------------------------------------------ Grok's re-check (PR 181 at 0ee32f4)


def test_a_retry_after_a_failed_billed_step_is_refused_until_the_owner_reconciles(tmp_path):
    cfg = fu(tmp_path, steps=6, save_every=2)
    service = FakeService(mixed_policy())
    service.fail_forward_at = 2
    with pytest.raises(RuntimeError):
        train_run(seed_cfg(cfg, 4), service)
    ledger = ledger_for_cfg(cfg)
    assert len(ledger.reservations) == 1
    service2 = FakeService(mixed_policy())
    with pytest.raises(SystemExit, match="reconcile"):
        train_run(seed_cfg(cfg, 4), service2)  # same command again: refused before any request
    assert len(ledger_for_cfg(cfg).reservations) == 1  # nothing was added or settled by the refused retry
    ledger.reconcile(0.0, cfg.price_per_m_tokens, "portal shows the dead step did not bill")
    status = train_run(seed_cfg(cfg, 4), FakeService(mixed_policy()))  # after reconcile it resumes
    assert status["done"] and status["global_step"] == cfg.steps and not ledger_for_cfg(cfg).reservations


def test_a_step_that_never_reached_looper_is_released_but_one_that_may_have_is_kept(tmp_path, monkeypatch):
    cfg = fu(tmp_path, steps=4, save_every=2)

    async def never_sends(jobs, **kw):
        raise RuntimeError("prompt formatting failed before any request")

    monkeypatch.setattr(trainer, "run_many", never_sends)
    with pytest.raises(RuntimeError, match="before any request"):
        train_run(seed_cfg(cfg, 4), FakeService(mixed_policy()))
    ledger = ledger_for_cfg(cfg)
    assert not ledger.reservations and ledger.total().generated_tokens == 0  # provably unbilled: released

    real = trainer.run_many

    async def sends_then_dies(jobs, *, sampler, **kw):
        sampler.calls += 1  # a request was attempted through the counting sampler
        raise RuntimeError("connection dropped after a request left")

    monkeypatch.setattr(trainer, "run_many", sends_then_dies)
    with pytest.raises(RuntimeError, match="connection dropped"):
        train_run(seed_cfg(cfg, 4), FakeService(mixed_policy()))
    assert len(ledger_for_cfg(cfg).reservations) == 1  # unknown: the worst case stays counted until reconcile
    monkeypatch.setattr(trainer, "run_many", real)


def test_eval_arm_itself_refuses_the_confirmation_set_before_the_five_runs_exist(tmp_path):
    cfg = fu(tmp_path, stage="eval", eval_split="confirm")

    class Boom(FakeService):
        async def create_sampling_client(self, *a, **k):
            raise AssertionError("SAMPLER STARTED")

    with pytest.raises(SystemExit, match="not finished|not opened"):
        asyncio.run(eval_arm(cfg, Boom(mixed_policy()), FMT, ledger_for_cfg(cfg), "base", "confirm", log=lambda s: None))


def _manifest_and_provenance(root, arm, digest_in_prov):
    d = root / "eval" / "confirm"
    d.mkdir(parents=True, exist_ok=True)
    (d / "manifest.json").write_text(json.dumps({"code_digest": "dig1", "runs": [{"run": arm, "weights": {"id": "ck1"}}]}))
    prov = {"backend": "looper", "arm": arm, "ramble_guard": True, "checkpoint_id": "ck1"}
    if digest_in_prov is not ...:
        prov["code_digest"] = digest_in_prov
    (d / arm).mkdir(parents=True, exist_ok=True)
    (d / arm / "provenance.json").write_text(json.dumps(prov))


@pytest.mark.parametrize("digest", [None, "", "other", ...])
def test_a_missing_or_wrong_code_digest_in_provenance_fails_verification(tmp_path, digest):
    rows = confirm.load_confirm()[:4]
    recs = real_records(rows, policy_honest_readback, "rl_v3-s4", True)
    root = tmp_path / "root"
    _manifest_and_provenance(root, "rl_v3-s4", digest)
    assert any("code digest" in p for p in FA.verify_records(root, {"rl_v3-s4": recs}))
    _manifest_and_provenance(root, "rl_v3-s4", "dig1")
    assert not any("code digest" in p for p in FA.verify_records(root, {"rl_v3-s4": recs}))


def test_context_arms_run_as_far_as_the_room_goes_not_all_or_nothing(tmp_path):
    cfg = fu(tmp_path)
    ledger = ledger_for_cfg(cfg)
    ledger.add("x", Tokens(prompt_tokens=int(48.5 / 0.16 * 1e6)))  # the contingency-heavy main run: $48.5 spent, $8.5 left
    fit, why = budget.affordable_context_arms(cfg, ledger, ["rl_v2-s1", "rl_v2-s2", "rl_v2-s3"])
    assert fit == ["rl_v2-s1", "rl_v2-s2"] and "2 of 3" in why
    ledger.add("y", Tokens(prompt_tokens=int(7.5 / 0.16 * 1e6)))
    assert budget.affordable_context_arms(cfg, ledger, ["rl_v2-s1"])[0] == []


def test_a_state_with_no_caller_name_is_never_a_checked_read_back():
    from overhear_rl.env import EpisodeState
    from overhear_rl.reward import read_back_kind

    st = EpisodeState(truth="nothing", requested=[], written=[], read_back_after_book=True)
    assert read_back_kind(st) == "none"
