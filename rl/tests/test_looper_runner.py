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

    # when every call is cut off there is nothing to train on, and it says so
    tiny = cfg_for(tmp_path / "t2", steps=1, save_every=10, max_turn_tokens=20, max_episode_tokens=20000)
    with pytest.raises(RuntimeError, match="nothing to train on"):
        train(tiny, FakeService(policy_honest_readback))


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
