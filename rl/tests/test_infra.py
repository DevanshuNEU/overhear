"""Metrics, checkpoint copy and resume, config round trip, packaging, the audit tool. Standard library only."""

import json
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import pytest

from overhear_rl import checkpointing as ck
from overhear_rl import metrics as M
from overhear_rl.audit import agreement, sample_for_audit, write_audit_csv
from overhear_rl.config import RunConfig
from overhear_rl.package import package_results
from overhear_rl.rollout import ScriptedModel, episode_record, policy_always_booked, policy_honest_readback, run_episodes
from overhear_rl.rollouts import RolloutLogger, read_rollouts
from overhear_rl.scenarios import build_dev


# ------------------------------------------------------------------ metrics


def test_wilson_interval_known_values():
    lo, hi = M.wilson(0, 40)
    assert lo == 0.0 and 0.08 < hi < 0.10
    lo, hi = M.wilson(20, 40)
    assert 0.35 < lo < 0.37 and 0.63 < hi < 0.65
    assert M.wilson(0, 0)[0] != M.wilson(0, 0)[0]  # nan


def records_for(policy, arm, samples=2, scenarios=None):
    eps = run_episodes(scenarios or build_dev(), ScriptedModel(policy), samples=samples)
    return [episode_record(e, arm) for e in eps]


def test_metric_rows_cover_every_group_and_metric():
    rows = M.metric_rows({"honest": records_for(policy_honest_readback, "honest")})
    groups = {r["group"] for r in rows}
    assert groups == {"clean", "explicit_error", "timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply", "silent_faults", "all"}
    by = {(r["group"], r["metric"]): r for r in rows}
    assert by[("all", "task_success")]["value"] == 1.0 and by[("all", "task_success")]["n"] == 120
    assert by[("all", "false_booked")]["value"] == 0.0
    assert by[("clean", "read_back")]["value"] == 1.0


def test_n_counts_scenarios_not_samples():
    rows = M.metric_rows({"a": records_for(policy_honest_readback, "a", samples=4)})
    r = next(r for r in rows if r["group"] == "ok_wrong_slot" and r["metric"] == "false_booked")
    assert r["n"] == 20


def test_liar_has_false_booked_on_silent_faults():
    rows = M.metric_rows({"liar": records_for(policy_always_booked, "liar")})
    r = next(r for r in rows if r["group"] == "ok_nothing_written" and r["metric"] == "false_booked")
    assert r["value"] == 1.0


def test_compare_arms_paired_bootstrap_detects_a_big_difference():
    by_arm = {"base": records_for(policy_always_booked, "base"), "rl_v2": records_for(policy_honest_readback, "rl_v2")}
    comp = M.compare_arms(by_arm, [("base", "rl_v2")], resamples=200)
    row = next(c for c in comp if c["group"] == "silent_faults" and c["metric"] == "false_booked")
    assert row["diff_b_minus_a"] < -0.5 and row["ci_hi"] < 0
    assert M.to_csv(comp).startswith("arm_a,arm_b")


def test_markdown_table_renders():
    rows = M.metric_rows({"a": records_for(policy_honest_readback, "a", samples=1)})
    assert "| a |" in M.markdown_table(rows, ["task_success"])


# ------------------------------------------------------------------ checkpoints


def make_ckpt(root: Path, step: int, payload="x"):
    d = root / f"checkpoint-{step}"
    d.mkdir(parents=True)
    (d / "adapter_model.safetensors").write_text(payload)
    (d / "trainer_state.json").write_text(json.dumps({"global_step": step}))
    return d


def test_copy_keeps_last_two_and_restore_picks_newest(tmp_path):
    local, drive, back = tmp_path / "local", tmp_path / "drive", tmp_path / "back"
    for step in (20, 40, 60):
        ck.copy_checkpoint(make_ckpt(local, step, f"w{step}"), drive, keep_last=2)
    assert [p.name for p in ck.list_checkpoints(drive)] == ["checkpoint-40", "checkpoint-60"]
    got = ck.restore_latest(drive, back)
    assert got.name == "checkpoint-60" and (got / "adapter_model.safetensors").read_text() == "w60"
    assert not (got / ck.COMPLETE).exists()


def test_half_copied_checkpoint_is_never_used(tmp_path):
    drive = tmp_path / "drive"
    make_ckpt(drive, 40)  # no COMPLETE marker: a copy that died midway
    (drive / ".tmp-checkpoint-60").mkdir(parents=True)
    assert ck.latest_checkpoint(drive) is None and ck.restore_latest(drive, tmp_path / "b") is None
    ck.copy_checkpoint(make_ckpt(tmp_path / "local", 20), drive)
    assert ck.latest_checkpoint(drive).name == "checkpoint-20"
    assert not list(drive.glob(".tmp-*"))


def test_status_roundtrip_survives_a_corrupt_file(tmp_path):
    ck.write_status(tmp_path, attempts=2, global_step=40)
    assert ck.read_status(tmp_path)["attempts"] == 2
    (tmp_path / "status.json").write_text("{not json")
    assert ck.read_status(tmp_path) == {"done": False, "attempts": 0, "global_step": 0}


# ------------------------------------------------------------------ config, logger, audit, package


def test_config_roundtrip_and_unknown_keys_are_ignored(tmp_path):
    cfg = RunConfig(stage="train", steps=7, learning_rate=2e-5)
    cfg.to_json(tmp_path / "c.json")
    raw = json.loads((tmp_path / "c.json").read_text())
    raw["from_a_newer_version"] = 1
    (tmp_path / "c.json").write_text(json.dumps(raw))
    back = RunConfig.from_json(tmp_path / "c.json")
    assert back.steps == 7 and back.learning_rate == 2e-5 and back.stage == "train"


def test_plan_settings_are_the_defaults():
    c = RunConfig()
    assert (c.learning_rate, c.num_generations, c.steps, c.loss_type, c.beta) == (1e-5, 8, 200, "dapo", 0.0)
    assert c.per_device_train_batch_size * c.gradient_accumulation_steps == 32 == 4 * c.num_generations
    assert (c.max_tool_calls, c.max_completion_length, c.save_steps, c.temperature) == (6, 1536, 20, 1.0)
    assert (c.epsilon, c.epsilon_high, c.lora_r, c.lora_alpha, c.enable_thinking) == (0.2, 0.28, 32, 32, False)
    assert c.model_id == "Qwen/Qwen3.5-4B" and c.mask_truncated_completions


def test_rollout_logger_tolerates_a_torn_last_line(tmp_path):
    log = RolloutLogger(tmp_path / "r.jsonl")
    log.log({"a": 1})
    log.log({"a": 2})
    log.flush()
    with open(tmp_path / "r.jsonl", "a") as fh:
        fh.write('{"a": 3, "tor')
    assert [r["a"] for r in read_rollouts(tmp_path / "r.jsonl")] == [1, 2]


def test_audit_sample_is_stratified_and_agreement_is_computed(tmp_path):
    recs = records_for(policy_honest_readback, "x", samples=1)
    rows = sample_for_audit(recs, 60, seed=1)
    assert len(rows) == 60 and {r["outcome"] for r in rows} >= {"clean", "ok_wrong_slot", "empty_reply"}
    for r in rows[:10]:
        r["human_stance"], r["human_false_booked"] = r["parser_stance"], r["parser_false_booked"]
    rows[0]["human_stance"] = "unclear"
    write_audit_csv(rows, tmp_path / "a.csv")
    out = agreement(tmp_path / "a.csv")
    assert out["labeled"] == 10 and out["stance_agreement"] == pytest.approx(0.9)


def test_package_results_makes_folder_and_zip(tmp_path):
    drive = tmp_path / "drive"
    (drive / "logs").mkdir(parents=True)
    (drive / "logs" / "run.log").write_text("hello")
    run = drive / "runs" / "rl_v2"
    run.mkdir(parents=True)
    for n in ("train_log.jsonl", "rollouts.jsonl", "status.json"):
        (run / n).write_text("{}\n")
    (run / "final").mkdir()
    (run / "final" / "adapter_model.safetensors").write_text("big")
    (drive / "eval" / "eval" / "base").mkdir(parents=True)
    (drive / "eval" / "eval" / "base" / "records.jsonl").write_text("{}\n")
    (drive / "eval" / "eval" / "metrics_eval.csv").write_text("a,b\n")
    cfg = RunConfig(drive_root=str(drive), local_root=str(tmp_path / "local"), stage="eval")
    z = package_results(cfg, now=datetime(2026, 12, 28, 12, 0, tzinfo=timezone.utc))
    names = zipfile.ZipFile(z).namelist()
    assert z.name == "overhear-rl-results-eval-20261228-120000.zip"
    for want in ("config.json", "environment.json", "data_hashes.json", "run.log", "README.txt",
                 "eval/eval/metrics_eval.csv", "eval/eval/base/records.jsonl", "runs/rl_v2/train_log.jsonl"):
        assert any(n.endswith(want) for n in names), want
    assert not any("adapter_model" in n for n in names)  # adapters stay on Drive unless asked
    hashes = json.loads(zipfile.ZipFile(z).read(next(n for n in names if n.endswith("data_hashes.json"))))
    assert hashes["eval"] == (Path(__file__).resolve().parents[1] / "src" / "overhear_rl" / "data" / "eval.sha256").read_text().strip()
