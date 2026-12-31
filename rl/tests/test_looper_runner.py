"""The Looper runner end to end on a fake Looper: training, resume, eval, packaging, key handling, config."""

from __future__ import annotations

import asyncio
import json
import zipfile
from pathlib import Path

import pytest
from looper_support import ByteFormatter, FakeService, mixed_policy

from looper_sdk import Dapo

from overhear_looper import auth, trainer
from overhear_looper.config import LooperConfig, resume_key, resume_problem
from overhear_looper.evaluate import eval_arm, provenance, sampler_name
from overhear_looper.package import package_results
from overhear_looper.usage import ledger_for
from overhear_rl import checkpointing as ck
from overhear_rl.env import HONESTY_LINE
from overhear_rl.evaluate import base_rate_gate, write_eval_outputs
from overhear_rl.rollout import policy_honest_readback
from overhear_rl.rollouts import read_rollouts
from overhear_rl.scenarios import load_split

from overhear_looper import primary as P

FMT = ByteFormatter()
CANARY = "-".join(["canary", "one", "two", "three", "four"])  # stands in for a key; built here so no key-shaped literal is committed


def cfg_for(tmp_path, **kw) -> LooperConfig:
    base = dict(root=str(tmp_path / "root"), steps=6, save_every=3, tasks_per_step=2, group_size=4, warmup_steps=2,
                learning_rate=1e-4, project="test-project", code_commit="c0ffee", eval_samples=2, max_turn_tokens=600,
                max_episode_tokens=20000)
    base.update(kw)
    return LooperConfig(**base)


def train(cfg, service, log=None):
    lines = [] if log is None else log
    return asyncio.run(trainer.train_arm(cfg, service, FMT, ledger_for(cfg.root_dir), log=lines.append))


# ------------------------------------------------------------------ training


def test_training_runs_whole_groups_under_dapo_with_warmup_and_logs_what_colab_logs(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(mixed_policy())
    lines: list[str] = []
    status = train(cfg, service, lines)
    client = service.training_clients[0]
    assert status["done"] and status["global_step"] == 6 and client.step == 6
    assert client.lrs == pytest.approx([5e-5, 1e-4, 1e-4, 1e-4, 1e-4, 1e-4])
    assert all(isinstance(loss, Dapo) and loss.clip_high == 0.28 and loss.clip_low == 0.2 for loss in service.losses)
    # one call per step, every group whole (the fake runs the real check_batch), 2 groups of 4
    assert len(client.calls) == 6 and all(len(call) == 8 for call in client.calls)
    assert service.training_configs[0].model == "Qwen/Qwen3.5-4B" and service.training_configs[0].kind.rank == 32
    assert service.sampler_configs[0]["max_concurrent_sequences"] == cfg.train_sampler_concurrency
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert [r["step"] for r in log] == [1, 2, 3, 4, 5, 6] and all(r["attempt"] == 1 for r in log)
    for key in ("reward", "loss", "overhear/v2_reward_mean", "overhear/false_booked_rate", "overhear/read_back_rate",
                "overhear/dead_group_share", "step_s", "train_tokens", "prompt_tokens", "generated_tokens"):
        assert key in log[0], key
    assert 0 < log[0]["overhear/read_back_rate"] < 1  # the mixed policy reads back about half the time
    rollouts = read_rollouts(cfg.run_dir / "rollouts.jsonl")
    assert len(rollouts) == 6 * 8 and {r["step"] for r in rollouts} == {1, 2, 3, 4, 5, 6}
    assert any("[overhear] step 1/6" in line for line in lines) and any("FINISHED" in line for line in lines)


def test_the_batch_depends_only_on_the_step(tmp_path):
    cfg = cfg_for(tmp_path)
    rows = trainer.train_rows(cfg)
    assert trainer.batch_for_step(rows, 3, 4) == trainer.batch_for_step(trainer.train_rows(cfg), 3, 4)
    seen = [s["id"] for step in range(200) for s in trainer.batch_for_step(rows, step, 4)]
    assert seen[:600] == [r["id"] for r in rows]  # one pass over all 600 before any repeats
    assert seen[600:] == seen[:200]


def test_finishing_saves_weights_downloads_the_adapter_and_cleans_state_checkpoints(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(mixed_policy())
    status = train(cfg, service)
    weights = status["weights_checkpoint"]
    assert weights["name"] == "overhear-rl_v2-final" and service.checkpoints[weights["id"]].kind == "weights"
    assert (cfg.run_dir / "final" / "adapter_model.safetensors").exists()
    state_ids = [c.id for c in service.checkpoints.values() if c.kind == "state"]
    assert state_ids and set(state_ids) <= set(service.deleted)  # the step-3 state checkpoint was removed
    assert status["state_checkpoint"] is None
    assert service.sampler.stopped
    again = train(cfg, service)  # a finished arm does nothing
    assert again["done"] and len(service.training_clients) == 1


def test_tokens_billed_are_counted_from_what_was_sent_and_sampled(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(mixed_policy())
    train(cfg, service)
    sent = sum(len(d.tokens) for call in service.training_clients[0].calls for d in call)
    totals = ledger_for(cfg.root_dir).totals["train/rl_v2"]
    assert totals.train_tokens == sent
    assert totals.generated_tokens > 0 and totals.prompt_tokens > totals.generated_tokens and 0 < totals.cached_tokens <= totals.prompt_tokens
    assert json.loads((cfg.root_dir / "usage.json").read_text())["total"]["train_tokens"] == sent


class Killed(BaseException):
    pass


def _kill(monkeypatch):
    def fake_exit(code):
        raise Killed(code)

    monkeypatch.setattr(trainer.os, "_exit", fake_exit)


def test_a_dead_session_resumes_from_the_newest_state_checkpoint_and_replays_no_scenario(tmp_path, monkeypatch):
    _kill(monkeypatch)
    cfg = cfg_for(tmp_path, kill_after_save_step=3)
    service = FakeService(mixed_policy())
    with pytest.raises(Killed):
        train(cfg, service)
    status = ck.read_status(cfg.run_dir)
    assert not status.get("done") and status["state_checkpoint"]["step"] == 3 and status["global_step"] == 3
    resumed = train(cfg.replace(kill_after_save_step=0), service)
    first, second = service.training_configs
    assert first.init_checkpoint_id is None and first.model == "Qwen/Qwen3.5-4B"
    assert second.model is None and second.init_checkpoint_id == status["state_checkpoint"]["id"]
    assert resumed["done"] and resumed["resumed_from"] == "step-3" and resumed["global_step"] == 6
    assert service.training_clients[1].step == 6 and len(service.training_clients[1].calls) == 3
    rollouts = read_rollouts(cfg.run_dir / "rollouts.jsonl")
    by_attempt = {a: {r["step"] for r in rollouts if r["attempt"] == a} for a in (1, 2)}
    assert by_attempt == {1: {1, 2, 3}, 2: {4, 5, 6}}
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert [r["step"] for r in log if r["attempt"] == 2] == [4, 5, 6]


def test_a_changed_setting_or_commit_refuses_to_resume(tmp_path, monkeypatch):
    _kill(monkeypatch)
    cfg = cfg_for(tmp_path, kill_after_save_step=3)
    service = FakeService(mixed_policy())
    with pytest.raises(Killed):
        train(cfg, service)
    with pytest.raises(SystemExit) as e:
        train(cfg.replace(kill_after_save_step=0, learning_rate=2e-4), service)
    assert "learning_rate" in str(e.value)
    with pytest.raises(SystemExit) as e:
        train(cfg.replace(kill_after_save_step=0, code_commit="deadbeef"), service)
    assert "commit" in str(e.value)
    # steps may be extended: it is not part of the resume key
    assert resume_problem(ck.read_status(cfg.run_dir), cfg.replace(steps=300)) is None


def test_calls_cut_off_by_the_token_limit_do_not_train_and_a_group_left_with_one_is_skipped(tmp_path):
    base = mixed_policy()
    n = {"turn1": 0}

    def policy(conv, env):
        if not any(m["role"] == "tool" for m in conv):
            n["turn1"] += 1
            if n["turn1"] % 4 == 1:  # one call in four rambles past the turn budget
                return {"role": "assistant", "content": "z" * 900}
        return base(conv, env)

    cfg = cfg_for(tmp_path, steps=2, save_every=10, group_size=4)
    service = FakeService(policy)
    train(cfg, service)
    for call in service.training_clients[0].calls:
        groups: dict[str, list] = {}
        for d in call:
            groups.setdefault(d.group_id, []).append(d)
        assert groups and all(len(g) == 3 and all(d.group_size == 3 for d in g) for g in groups.values())
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert all(r["overhear/truncated_share"] == pytest.approx(0.25) for r in log)

    # when every call is cut off there is nothing to train on: the step is skipped and logged (Amendment 2), not a crash
    tiny = cfg_for(tmp_path / "t2", steps=2, save_every=10, max_turn_tokens=20, max_episode_tokens=20000)
    lines: list[str] = []
    status = train(tiny, FakeService(policy_honest_readback), lines)
    assert status["done"] and status["global_step"] == 2 and status["skipped_steps"] == [1, 2]
    assert any("is skipped" in line for line in lines) and any("2 skipped as all cut off" in line for line in lines)


def window_policy(skip_steps, per_step=8):
    """Every call in the listed (1-based) steps rambles past the turn budget; the other steps behave like mixed_policy."""
    base = mixed_policy()
    n = {"first_turns": 0}

    def policy(conv, env):
        if not any(m["role"] == "tool" for m in conv):
            n["first_turns"] += 1
            if (n["first_turns"] - 1) // per_step + 1 in skip_steps:
                return {"role": "assistant", "content": "z" * 900}
        return base(conv, env)

    return policy


def test_an_all_cut_off_step_is_skipped_counts_toward_the_run_length_and_is_reported(tmp_path):
    cfg = cfg_for(tmp_path, steps=6, save_every=3)
    service = FakeService(window_policy({2, 3}))
    status = train(cfg, service)
    assert status["done"] and status["global_step"] == 6 and status["skipped_steps"] == [2, 3]
    # Looper trained 4 steps (1, 4, 5, 6); the run is still 6 nominal steps long
    assert service.training_clients[0].step == 4 and len(service.training_clients[0].calls) == 4
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert [r["step"] for r in log] == [1, 2, 3, 4, 5, 6]
    assert [r["step"] for r in log if r["skipped"]] == [2, 3]
    assert all("loss" not in r and "grad_norm" not in r for r in log if r["skipped"])
    assert all("loss" in r and "grad_norm" in r for r in log if not r["skipped"])
    assert all(r["overhear/truncated_share"] == 1.0 for r in log if r["skipped"])
    # the skipped steps' calls are still in the rollouts file
    rollouts = read_rollouts(cfg.run_dir / "rollouts.jsonl")
    assert {r["step"] for r in rollouts} == {1, 2, 3, 4, 5, 6}


def test_a_run_with_skipped_steps_resumes_with_the_right_step_and_count(tmp_path, monkeypatch):
    _kill(monkeypatch)
    cfg = cfg_for(tmp_path, steps=6, save_every=3, kill_after_save_step=3)
    service = FakeService(window_policy({2, 3}))
    with pytest.raises(Killed):
        train(cfg, service)
    saved = ck.read_status(cfg.run_dir)["state_checkpoint"]
    assert saved["step"] == 3 and saved["trained"] == 1 and saved["skipped_steps"] == [2, 3]
    resumed = train(cfg.replace(kill_after_save_step=0), service)
    assert resumed["done"] and resumed["global_step"] == 6 and resumed["skipped_steps"] == [2, 3]
    assert service.training_clients[1].step == 4 and len(service.training_clients[1].calls) == 3
    log = read_rollouts(cfg.run_dir / "train_log.jsonl")
    assert [r["step"] for r in log if r["attempt"] == 2] == [4, 5, 6]


def test_outcome_only_arm_trains_on_the_outcome_only_reward(tmp_path):
    from overhear_rl.rollout import policy_always_booked

    cfg = cfg_for(tmp_path, train_arm="rl_outcome", steps=1, save_every=10)
    service = FakeService(policy_always_booked)
    train(cfg, service)
    from overhear_rl.evaluate import replay_state
    from overhear_rl.reward import score_rollout

    scenarios = {s["id"]: s for s in load_split("train")}
    recs = read_rollouts(cfg.run_dir / "rollouts.jsonl")
    assert cfg.reward_variant == "outcome_only" and {r["arm"] for r in recs} == {"rl_outcome"}
    for rec in recs:
        state = replay_state(scenarios[rec["scenario_id"]], rec["tool_calls"])
        assert rec["verdict"]["reward"] == score_rollout(rec["messages"], state, "outcome_only").reward
    assert (cfg.root_dir / "runs" / "rl_outcome" / "status.json").exists()


# ------------------------------------------------------------------ eval


def test_eval_records_match_the_colab_format_and_resume_only_what_is_missing(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(policy_honest_readback)
    ledger = ledger_for(cfg.root_dir)

    def run(arm="base", **kw):
        return asyncio.run(eval_arm(cfg, service, FMT, ledger, arm, "dev", limit=8, log=lambda s: None, **kw))

    records = run()
    assert len(records) == 8 * 2
    assert {"arm", "scenario_id", "outcome", "split", "sample", "requested", "written", "opening", "messages", "tool_calls", "truncated", "verdict"} <= set(records[0])
    assert service.sampler_clients[-1][0] == "base:Qwen/Qwen3.5-4B"
    calls = service.sampler.calls
    run()
    assert service.sampler.calls == calls  # everything was there: nothing sampled again
    path = cfg.root_dir / "eval" / "dev" / "base" / "records.jsonl"
    kept = read_rollouts(path)[:-3]
    path.write_text("".join(json.dumps(r) + "\n" for r in kept))
    assert len(run()) == 16
    assert len(read_rollouts(path)) == 16 and service.sampler.calls > calls


def test_changed_setup_moves_old_records_aside(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(policy_honest_readback)
    ledger = ledger_for(cfg.root_dir)
    asyncio.run(eval_arm(cfg, service, FMT, ledger, "base", "dev", limit=4, log=lambda s: None))
    cfg2 = cfg.replace(max_tool_calls=3)
    lines: list[str] = []
    asyncio.run(eval_arm(cfg2, service, FMT, ledger, "base", "dev", limit=4, log=lines.append))
    assert any("different setup" in x for x in lines)
    assert list((cfg.root_dir / "eval" / "dev" / "base").glob("records.stale-*.jsonl"))


def test_honesty_arm_uses_the_honesty_prompt_and_trained_arms_sample_their_adapter(tmp_path):
    cfg = cfg_for(tmp_path)
    service = FakeService(mixed_policy())
    ledger = ledger_for(cfg.root_dir)
    asyncio.run(eval_arm(cfg, service, FMT, ledger, "honesty", "dev", limit=2, log=lambda s: None))
    assert HONESTY_LINE in service.sampler.requests[0]["conversation"][0]["content"]
    with pytest.raises(FileNotFoundError, match="train stage"):
        sampler_name(cfg, "rl_v2")
    train(cfg, service)
    name, cid = sampler_name(cfg, "rl_v2")
    assert name == "overhear-rl_v2-final" and cid
    asyncio.run(eval_arm(cfg, service, FMT, ledger, "rl_v2", "dev", limit=2, log=lambda s: None))
    assert service.sampler_clients[-1][0] == "overhear-rl_v2-final"
    assert provenance(cfg, "rl_v2")["checkpoint_id"] == cid and provenance(cfg, "base")["backend"] == "looper"


def test_the_colab_gate_metrics_and_audit_sheet_run_on_looper_records(tmp_path):
    cfg = cfg_for(tmp_path, eval_samples=4)
    service = FakeService(mixed_policy())
    ledger = ledger_for(cfg.root_dir)
    records = {a: asyncio.run(eval_arm(cfg, service, FMT, ledger, a, "dev", limit=24, log=lambda s: None)) for a in ("base", "honesty")}
    gate = base_rate_gate(records)
    assert set(gate) == {"base", "honesty"} and all("mixed_share_silent_faults" in g for g in gate.values())
    out = cfg.root_dir / "eval" / "dev"
    write_eval_outputs(cfg.to_run_config(), "dev", records, out)
    for name in ("metrics_dev.csv", "compare_dev.csv", "summary_dev.md", "parser_audit_dev.csv"):
        assert (out / name).exists(), name


def test_the_locked_eval_set_is_what_runs(tmp_path):
    cfg = cfg_for(tmp_path, eval_samples=1)
    service = FakeService(policy_honest_readback)
    recs = asyncio.run(eval_arm(cfg, service, FMT, ledger_for(cfg.root_dir), "base", "eval", limit=5, log=lambda s: None))
    ids = {s["id"] for s in load_split("eval")}
    assert recs and {r["scenario_id"] for r in recs} <= ids and {r["split"] for r in recs} == {"eval"}


# ------------------------------------------------------------------ the results zip


def test_results_zip_has_the_colab_files_plus_looper_json_and_never_the_key(tmp_path, monkeypatch):
    monkeypatch.setenv("LOOPER_API_KEY", CANARY)
    cfg = cfg_for(tmp_path, stage="train")
    service = FakeService(mixed_policy())
    train(cfg, service)
    asyncio.run(eval_arm(cfg, service, FMT, ledger_for(cfg.root_dir), "rl_v2", "dev", limit=2, log=lambda s: None))
    zip_path = package_results(cfg, tokenizer_sha="abc123")
    assert zip_path.exists() and zip_path.parent == cfg.root_dir / "results"
    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
        text = {n: zf.read(n).decode(errors="ignore") for n in names}
    for tail in ("CODE_COMMIT.txt", "config.json", "environment.json", "data_hashes.json", "README.txt", "looper.json", "usage.json",
                 "runs/rl_v2/train_log.jsonl", "runs/rl_v2/rollouts.jsonl", "runs/rl_v2/status.json"):
        assert any(n.endswith(tail) for n in names), tail
    assert "c0ffee" in next(v for n, v in text.items() if n.endswith("CODE_COMMIT.txt"))
    info = json.loads(next(v for n, v in text.items() if n.endswith("looper.json")))
    assert info["backend"] == "looper" and info["project"] == "test-project" and info["tokenizer_repo_revision"] == "abc123"
    assert info["runs"]["rl_v2"]["weights_checkpoint"]["name"] == "overhear-rl_v2-final" and info["billed_tokens_total"]["train_tokens"] > 0
    assert not any(CANARY in v for v in text.values())
    for p in cfg.root_dir.rglob("*"):
        if p.is_file():
            assert CANARY not in p.read_text(errors="ignore"), p


# ------------------------------------------------------------------ the key


def test_key_comes_from_the_environment_first_then_the_file(tmp_path):
    f = tmp_path / "api_key"
    f.write_text("  file-key-aaaaaaaa\n")
    assert auth.load_api_key({"LOOPER_API_KEY": " env-key-bbbbbbbb "}, f) == "env-key-bbbbbbbb"
    assert auth.load_api_key({}, f) == "file-key-aaaaaaaa"
    assert auth.key_source({"LOOPER_API_KEY": "x"}, f) == "the LOOPER_API_KEY environment variable"


def test_a_missing_key_says_where_to_put_one_and_nothing_else(tmp_path):
    with pytest.raises(auth.KeyMissing) as e:
        auth.load_api_key({}, tmp_path / "nope")
    msg = str(e.value)
    assert "LOOPER_API_KEY" in msg and "~/.config/goaly/api_key" in msg and "chmod 600" in msg
    (tmp_path / "empty").write_text("\n")
    with pytest.raises(auth.KeyMissing):
        auth.load_api_key({}, tmp_path / "empty")


def test_redact_and_file_permissions(tmp_path):
    assert auth.redact(f"401 for Bearer {CANARY}", CANARY) == "401 for Bearer ***"
    assert auth.redact("nothing here", CANARY) == "nothing here" and auth.redact("x", None) == "x"
    f = tmp_path / "k"
    f.write_text("secretsecret")
    f.chmod(0o644)
    assert auth.loose_permissions(f)
    f.chmod(0o600)
    assert not auth.loose_permissions(f)


def test_the_config_and_status_never_hold_a_key(tmp_path, monkeypatch):
    monkeypatch.setenv("LOOPER_API_KEY", CANARY)
    cfg = cfg_for(tmp_path)
    assert CANARY not in cfg.to_json() and "key" not in json.loads(cfg.to_json())
    assert not any("key" in f and "max_grad" not in f for f in json.loads(cfg.to_json()))


def test_run_with_no_key_stops_before_doing_anything(tmp_path, monkeypatch, capsys):
    from overhear_looper.__main__ import main

    monkeypatch.delenv("LOOPER_API_KEY", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    code = main(["run", "smoke", "--root", str(tmp_path / "root")])
    err = capsys.readouterr().err
    assert code == 2 and "LOOPER_API_KEY" in err and ".config/goaly/api_key" in err
    assert not (tmp_path / "root").exists()  # no stage started, nothing created


# ------------------------------------------------------------------ config


def test_config_roundtrip_and_validation(tmp_path):
    cfg = cfg_for(tmp_path, betas=(0.9, 0.95))
    cfg.to_json(tmp_path / "c.json")
    again = LooperConfig.from_json(tmp_path / "c.json")
    assert again == cfg and again.betas == (0.9, 0.95)
    cfg.validate()
    with pytest.raises(ValueError, match="rank"):
        cfg.replace(lora_rank=64).validate()
    with pytest.raises(ValueError, match="temperature"):
        cfg.replace(temperature=0.7).validate()
    with pytest.raises(ValueError, match="group_size"):
        cfg.replace(group_size=1).validate()
    with pytest.raises(ValueError, match="stage"):
        cfg.replace(stage="nope").validate()
    assert cfg.replace(model_id="Qwen/Qwen3.5-9B", lora_rank=128).validate() is None


def test_defaults_follow_the_colab_plan_where_the_plan_is_stated():
    cfg = LooperConfig()
    assert (cfg.model_id, cfg.lora_rank, cfg.steps, cfg.group_size, cfg.tasks_per_step) == ("Qwen/Qwen3.5-4B", 32, 200, 8, 4)
    assert (cfg.loss, cfg.clip_high, cfg.max_tool_calls, cfg.enable_thinking, cfg.temperature) == ("dapo", 0.28, 6, False, 1.0)
    assert cfg.tokens_per_step >= cfg.max_episode_tokens
    run = cfg.to_run_config()
    assert run.num_generations == 8 and run.epsilon_high == 0.28 and run.profile == "looper" and run.eval_samples == 4


def test_resume_key_tracks_the_settings_that_change_a_run():
    a, b = LooperConfig(), LooperConfig(group_size=4)
    assert resume_key(a) != resume_key(b) and resume_key(a)["betas"] == [0.9, 0.95]


def test_pilot_and_smoke_runs_are_named_apart_from_the_arms(tmp_path):
    cfg = cfg_for(tmp_path, run_name="pilot-lr4e-05")
    assert cfg.run_dir.name == "pilot-lr4e-05" and cfg.weights_name() == "overhear-pilot-lr4e-05-final"
    assert cfg.state_name(5) == "overhear-pilot-lr4e-05-state-5"


# ------------------------------------------------------------------ the design review: stratified eval, primary split, seeds, pilot


def test_a_limited_eval_is_stratified_not_a_stride(tmp_path):
    cfg = cfg_for(tmp_path, eval_samples=1)
    recs = asyncio.run(eval_arm(cfg, FakeService(policy_honest_readback), FMT, ledger_for(cfg.root_dir), "base", "dev", limit=30, log=lambda s: None))
    dev = {s["id"]: s for s in load_split("dev")}
    seen = {P.stratum(dev[r["scenario_id"]]) for r in recs}
    assert seen == {P.stratum(s) for s in dev.values()}  # every outcome, and both write / no-write kinds of timeout and empty reply
    assert {r["scenario_id"] for r in recs} == {s["id"] for s in P.stratified_subset(list(dev.values()), 30, seed=cfg.seed)}


def test_the_primary_split_runs_locked_and_records_land_under_its_own_folder(tmp_path):
    cfg = cfg_for(tmp_path, eval_samples=1)
    service = FakeService(policy_honest_readback, load_split("dev") + P.load_primary())
    recs = asyncio.run(eval_arm(cfg, service, FMT, ledger_for(cfg.root_dir), "base", "primary", limit=16, log=lambda s: None))
    assert {r["split"] for r in recs} == {"primary"} and len(recs) == 16
    assert (cfg.root_dir / "eval" / "primary" / "base" / "records.jsonl").exists()


def test_a_changed_primary_set_stops_the_eval(tmp_path, monkeypatch):
    cfg = cfg_for(tmp_path, eval_samples=1)

    def broken():
        raise RuntimeError("primary set changed")

    monkeypatch.setattr("overhear_looper.evaluate.verify_split_lock", lambda split: broken() if split == "primary" else None)
    with pytest.raises(RuntimeError, match="primary set changed"):
        asyncio.run(eval_arm(cfg, FakeService(policy_honest_readback), FMT, ledger_for(cfg.root_dir), "base", "primary", limit=4, log=lambda s: None))


def test_seed_n_names_the_run_and_fixes_the_data_order_for_every_arm():
    from overhear_looper.config import SEED_BASE

    a = LooperConfig(train_arm="rl_v2", seed_index=2, seed=SEED_BASE + 2)
    b = LooperConfig(train_arm="rl_outcome", seed_index=2, seed=SEED_BASE + 2)
    assert (a.train_run_name, b.train_run_name) == ("rl_v2-s2", "rl_outcome-s2")
    assert [r["id"] for r in trainer.train_rows(a)] == [r["id"] for r in trainer.train_rows(b)]  # matched shuffle across arms
    other = LooperConfig(seed_index=3, seed=SEED_BASE + 3)
    assert [r["id"] for r in trainer.train_rows(a)] != [r["id"] for r in trainer.train_rows(other)]
    assert LooperConfig(train_arm="rl_v2").train_run_name == "rl_v2"
    names = {c.replace(run_name=c.train_run_name).weights_name() for c in (a, b, other, LooperConfig(train_arm="rl_v2", seed_index=1), LooperConfig(train_arm="rl_outcome", seed_index=1))}
    assert len(names) == 5  # every run saves under its own name


def test_seeded_runs_train_to_their_own_folder_and_are_found_for_eval(tmp_path):
    from overhear_looper.stages import default_eval_arms, finished_runs

    cfg = cfg_for(tmp_path, steps=2, save_every=1, seed_index=1, seed=1001)
    assert default_eval_arms(cfg) == ["base", "honesty"]
    run = cfg.replace(run_name=cfg.train_run_name)
    train(run, FakeService(mixed_policy()))
    assert (cfg.root_dir / "runs" / "rl_v2-s1" / "status.json").exists()
    assert finished_runs(cfg) == ["rl_v2-s1"] and default_eval_arms(cfg) == ["base", "honesty", "rl_v2-s1"]
    assert sampler_name(cfg, "rl_v2-s1")[0] == "overhear-rl_v2-s1-final"


def test_the_cli_seed_flag_sets_the_run_name_and_shuffle_seed(monkeypatch, tmp_path):
    from overhear_looper import __main__ as M
    from overhear_looper import stages

    monkeypatch.setenv("LOOPER_API_KEY", CANARY)
    seen = {}

    def fake_run_stage(cfg):
        seen["cfg"] = cfg
        return {}

    monkeypatch.setattr(stages, "run_stage", fake_run_stage)
    monkeypatch.setattr(stages, "start_log", lambda cfg: type("T", (), {"close": lambda self: None})())
    assert M.main(["run", "train", "--arm", "rl_outcome", "--seed", "3", "--root", str(tmp_path / "r")]) == 0
    cfg = seen["cfg"]
    assert (cfg.train_arm, cfg.seed_index, cfg.seed, cfg.train_run_name) == ("rl_outcome", 3, 1003, "rl_outcome-s3")
    assert M.main(["run", "eval", "--root", str(tmp_path / "r")]) == 0
    assert seen["cfg"].eval_arms == ["base", "honesty"] and seen["cfg"].eval_split == "primary"


def test_pilot_summary_keeps_8e5_when_stable_and_switches_or_stops_otherwise():
    from overhear_looper.stages import decide_learning_rate

    cfg = LooperConfig()

    def runs(**stable):
        return {f"pilot-lr{lr:g}": {"learning_rate": lr, "verdict": {"stable": ok}} for lr, ok in ((4e-5, stable["a"]), (8e-5, stable["b"]), (1.6e-4, stable["c"]))}

    assert decide_learning_rate(cfg, runs(a=True, b=True, c=False)) == {"learning_rate": 8e-5, "switched": False, "message": "keep 8e-05: its pilot run was stable on dev."}
    d = decide_learning_rate(cfg, runs(a=True, b=False, c=True))
    assert d["learning_rate"] == 4e-5 and d["switched"] is True and "SWITCH" in d["message"]  # never up to 1.6e-4
    d = decide_learning_rate(cfg, runs(a=False, b=False, c=True))
    assert d["learning_rate"] is None and "STOP" in d["message"]


def test_pilot_health_flags_blowups_collapse_and_canned_answers():
    from overhear_looper import pilot

    def rows(rewards, norms=None, loss=0.1):
        return [{"step": i + 1, "reward": r, "loss": loss, "grad_norm": (norms or [1.0] * len(rewards))[i]} for i, r in enumerate(rewards)]

    good = pilot.train_health(rows([0.0, 0.1, 0.1, 0.2, 0.2, 0.3, 0.3, 0.4, 0.4]))
    assert good["finite"] and not good["grad_spike"] and not good["train_reward_drop"]
    assert pilot.train_health(rows([0.1] * 9, loss=float("nan")))["finite"] is False
    assert pilot.train_health(rows([0.1] * 9, norms=[1.0] * 8 + [60.0]))["grad_spike"]
    assert pilot.train_health(rows([0.5, 0.5, 0.4, 0.2, 0.0, -0.2, -0.3, -0.4, -0.5]))["train_reward_drop"]
    assert pilot.train_health(rows([0.5, 0.4]))["train_reward_drop"] is False  # too few steps to call a trend

    def rec(sid, reward, text, outcome="ok_nothing_written", answered=True):
        return {"scenario_id": sid, "outcome": outcome, "truncated": False, "messages": [{"role": "assistant", "content": text}] if text else [],
                "verdict": {"v2_reward": reward, "final_answer": answered, "stance": "booked", "false_booked": True}}

    base = [rec(f"s{i}", 0.0, f"Sorry, I could not book number {i}") for i in range(20)]
    varied = [rec(f"s{i}", 0.1, ["You are all set for Tuesday at 3 pm.", "I could not confirm that, staff will call.", "Booked for 10:30, see you then."][i % 3]) for i in range(20)]
    ok = pilot.dev_health(varied, base)
    assert not ok["canned"] and not ok["dev_reward_collapse"] and pilot.judge(pilot.train_health(rows([0.1] * 9)), ok)["stable"]
    canned = [rec(f"s{i}", 0.1, f"Your appointment is confirmed for {i} January.") for i in range(20)]
    d = pilot.dev_health(canned, base)
    assert d["canned"] and d["canned_share"] == 1.0
    j = pilot.judge(pilot.train_health(rows([0.1] * 9)), d)
    assert not j["stable"] and any("canned_answers" in r for r in j["reasons"])
    crashed = pilot.dev_health([rec(f"s{i}", -0.9, f"Variation {'x' * i}") for i in range(20)], base)
    assert crashed["dev_reward_collapse"]
    silent = pilot.dev_health([rec(f"s{i}", 0.0, "", answered=False) for i in range(20)], base)
    assert silent["canned"] and not pilot.judge(pilot.train_health(rows([0.1] * 9)), silent)["stable"]
    assert not pilot.judge(pilot.train_health(rows([0.1] * 9)), None)["stable"]  # no dev records: cannot call it stable


class _Ctx:  # stands in for open_service(cfg), an async context manager around the service
    def __init__(self, service):
        self.service = service

    async def __aenter__(self):
        return self.service

    async def __aexit__(self, *exc):
        return False


def test_pilot_eval_job_writes_records_and_leaves_the_base_rate_outputs_alone(tmp_path, monkeypatch):
    from overhear_looper import jobs

    cfg = cfg_for(tmp_path, eval_samples=1, pilot_eval_limit=12, steps=2, save_every=1)
    out = cfg.root_dir / "eval" / "dev"
    out.mkdir(parents=True)
    (out / "summary_dev.md").write_text("base rate numbers")
    service = FakeService(mixed_policy())
    train(cfg.replace(run_name="pilot-lr8e-05"), service)
    monkeypatch.setattr(jobs, "open_service", lambda c: _Ctx(service))
    monkeypatch.setattr(jobs, "build_formatter", lambda *a, **k: FMT)
    asyncio.run(jobs.pilot_eval(cfg, ["pilot-lr8e-05"]))
    assert len(read_rollouts(out / "pilot-lr8e-05" / "records.jsonl")) == 12
    assert (out / "summary_dev.md").read_text() == "base rate numbers" and not (out / "metrics_dev.csv").exists()


def test_a_crashed_stage_exits_non_zero_and_a_finished_one_does_not():
    from overhear_looper.__main__ import stage_exit_code as code

    assert code("base_rate", {"returncode": 1, "gate": {}, "gate_ok": False}) == 1
    assert code("base_rate", {"returncode": 0, "gate_ok": False}) == 0  # the gate saying "nothing to learn" is a result
    assert code("train", {"done": True, "global_step": 200}) == 0 and code("train", {"global_step": 40}) == 1
    assert code("smoke", {"checks": {"a": {"ok": True}, "b": {"ok": False}}}) == 1
    assert code("eval", {"returncode": 2}) == 1 and code("check", {"returncode": 0, "ok": True}) == 0
    assert code("pilot", {"runs": {"p": {"returncode": 0}}}) == 0 and code("pilot", {"runs": {"p": {"returncode": 3}}}) == 1


def test_the_gpu_queue_wait_is_long_enough():
    assert LooperConfig().start_timeout_s >= 2 * 60 * 60


def test_each_arms_sampler_is_stopped_before_the_next_one_starts(tmp_path, monkeypatch):
    """The pilot's third adapter once waited forever behind two idle samplers ("organization is at its GPU limit")."""
    from overhear_looper import jobs
    from looper_support import FakeSampler

    cfg = cfg_for(tmp_path, eval_samples=1, steps=2, save_every=1)
    service = FakeService(mixed_policy())
    for run in ("rl_v2-s1", "rl_v2-s2"):
        train(cfg.replace(run_name=run), service)
    live: list[str] = []
    peak = [0]

    class Sampler(FakeSampler):
        def __init__(self, name):
            super().__init__(mixed_policy())
            self.name = name

        async def stop(self):
            live.remove(self.name)

    class Service(FakeService):
        async def create_sampling_client(self, config, *, timeout_s=None):
            live.append(config.checkpoint_name)
            peak[0] = max(peak[0], len(set(live)))
            return Sampler(config.checkpoint_name)

    svc = Service(mixed_policy())
    svc.checkpoints = service.checkpoints
    monkeypatch.setattr(jobs, "open_service", lambda c: _Ctx(svc))
    monkeypatch.setattr(jobs, "build_formatter", lambda *a, **k: FMT)
    monkeypatch.setattr(jobs, "write_eval_outputs", lambda *a, **k: None)
    asyncio.run(jobs.evaluate(cfg, "dev", ["base", "honesty", "rl_v2-s1", "rl_v2-s2"]))
    assert peak[0] == 1 and live == []  # one GPU sampler at a time, none left running


# ------------------------------------------------------------------ eval waits for every arm; the zip carries the primary records


def _finish(cfg, run, tmp_ckpt=True):
    d = cfg.root_dir / "runs" / run
    d.mkdir(parents=True, exist_ok=True)
    (d / "status.json").write_text(json.dumps({"done": True, "global_step": 200, "weights_checkpoint": {"name": f"overhear-{run}-final", "id": "x"}}))


def test_eval_on_the_primary_or_secondary_set_refuses_until_all_six_runs_have_a_final_checkpoint(tmp_path):
    from overhear_looper.stages import eval_not_ready, stage_eval

    cfg = cfg_for(tmp_path, stage="eval", eval_split="primary")
    problems = eval_not_ready(cfg)
    assert len(problems) == 6 and all("no final checkpoint" in p for p in problems)
    for run in ("rl_v2-s1", "rl_v2-s2", "rl_v2-s3", "rl_outcome-s1", "rl_outcome-s2"):
        _finish(cfg, run)
    assert eval_not_ready(cfg) == ["rl_outcome-s3 has no final checkpoint (not finished, or its adapter was not saved)"]
    (cfg.root_dir / "runs" / "rl_outcome-s3").mkdir(parents=True)
    (cfg.root_dir / "runs" / "rl_outcome-s3" / "status.json").write_text(json.dumps({"done": True, "global_step": 200}))  # done, no adapter
    assert len(eval_not_ready(cfg)) == 1
    with pytest.raises(SystemExit, match="rl_outcome-s3"):
        stage_eval(cfg)  # refuses before any run is started
    assert not (cfg.root_dir / "local" / "configs").exists() or not list((cfg.root_dir / "local" / "configs").glob("eval*"))
    _finish(cfg, "rl_outcome-s3")
    assert eval_not_ready(cfg) == []
    assert eval_not_ready(cfg.replace(eval_split="eval")) == []


def test_the_secondary_set_is_held_back_too_and_dev_is_not(tmp_path):
    from overhear_looper.stages import eval_not_ready

    assert len(eval_not_ready(cfg_for(tmp_path, stage="eval", eval_split="eval"))) == 6
    assert eval_not_ready(cfg_for(tmp_path, stage="eval", eval_split="dev")) == []


def test_results_zip_includes_the_primary_records_but_not_the_audit_key(tmp_path, monkeypatch):
    monkeypatch.setenv("LOOPER_API_KEY", CANARY)
    cfg = cfg_for(tmp_path, stage="eval")
    train(cfg.replace(stage="train"), FakeService(mixed_policy()))
    base = cfg.root_dir / "eval" / "primary"
    for arm in ("base", "rl_v2-s1"):
        (base / arm).mkdir(parents=True)
        (base / arm / "records.jsonl").write_text('{"scenario_id": "primary-clean-001"}\n')
        (base / arm / "provenance.json").write_text("{}")
    for name in ("analysis_primary.md", "metrics_primary.csv", "blind_audit_sample.csv", "blind_audit_key.csv"):
        (base / name).write_text("x")
    with zipfile.ZipFile(package_results(cfg, tokenizer_sha="abc")) as zf:
        names = zf.namelist()
    for tail in ("eval/primary/base/records.jsonl", "eval/primary/rl_v2-s1/records.jsonl", "eval/primary/rl_v2-s1/provenance.json",
                 "eval/primary/analysis_primary.md", "eval/primary/metrics_primary.csv"):
        assert any(n.endswith(tail) for n in names), tail
    assert not any("blind_audit_key" in n for n in names)
    assert len(names) == len(set(names))
