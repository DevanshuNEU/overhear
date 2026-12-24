"""Stage orchestration: smoke, base_rate, pilot, train, eval.

The notebook calls `run_stage(cfg)`. Anything heavy (training, eval, the vLLM probe) runs in a subprocess of
`python -m overhear_rl.cli`, so the notebook kernel never loads torch, GPU memory is clean for each job, and
a crash in one job is reported instead of killing the session. Output is teed to Drive (`logs/run.log`).
"""

from __future__ import annotations

import json
import math
import shutil
import statistics
import subprocess
import sys
import time
from pathlib import Path

from . import checkpointing as ck
from .config import STAGES, RunConfig
from .evaluate import MIN_MIXED_SHARE, base_rate_gate, records_path
from .rollouts import read_rollouts
from .scenarios import verify_eval_lock


# --------------------------------------------------------------------------- plumbing


class Tee:
    """Mirror everything printed in this process (and its subprocesses) into a file on Drive."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(path, "a", encoding="utf-8")
        self.stdout, self.stderr = sys.stdout, sys.stderr
        self.fh.write(f"\n===== log opened {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())} =====\n")

    def write(self, s: str) -> int:
        self.stdout.write(s)
        self.fh.write(s)
        return len(s)

    def flush(self) -> None:
        self.stdout.flush()
        self.fh.flush()

    def isatty(self) -> bool:
        return False

    def close(self) -> None:
        sys.stdout, sys.stderr = self.stdout, self.stderr
        self.fh.close()


def start_log(cfg: RunConfig) -> Tee:
    tee = Tee(Path(cfg.drive_root) / "logs" / "run.log")
    sys.stdout = sys.stderr = tee  # type: ignore[assignment]
    return tee


def run_sub(args: list[str], quiet: bool = False) -> int:
    """Run `python -m overhear_rl.cli ...` and stream its output into our (teed) stdout."""
    proc = subprocess.Popen(
        [sys.executable, "-u", "-m", "overhear_rl.cli", *args],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        if quiet and not line.startswith("[overhear]"):
            continue
        print(line, end="", flush=True)
    return proc.wait()


def write_cfg(cfg: RunConfig, name: str) -> str:
    path = Path(cfg.local_root) / "configs" / f"{name}.json"
    cfg.to_json(path)
    return str(path)


def stage_dir(cfg: RunConfig, name: str) -> Path:
    d = Path(cfg.drive_root) / "stages" / name
    d.mkdir(parents=True, exist_ok=True)
    return d


def gpu_summary() -> dict:
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=20
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        out = ""
    mem = None
    if out:
        try:
            mem = int(float(out.splitlines()[0].rsplit(",", 1)[1].strip()))
        except (IndexError, ValueError):
            pass
    return {"gpu": out or None, "gpu_memory_mib": mem}


BIG_GPU_MIB = 30_000  # an A100 40 GB or better; an L4 (24 GB) cannot hold training plus a second copy of the weights in vLLM


def resolve_use_vllm(setting, cfg: RunConfig) -> bool:
    """USE_VLLM in the notebook: "auto" reads what the smoke test found, True/False force it."""
    if setting in (True, False):
        return bool(setting)
    override = Path(cfg.drive_root) / "stages" / "vllm_override.json"
    if override.exists():
        print("USE_VLLM=auto: a pilot run crashed with vLLM and was redone without it, so use_vllm=False", flush=True)
        return False
    smoke = Path(cfg.drive_root) / "stages" / "smoke" / "smoke.json"
    if smoke.exists():
        found = bool(json.loads(smoke.read_text()).get("use_vllm"))
        print(f"USE_VLLM=auto: the smoke test found vLLM {'works' if found else 'does not work'}, so use_vllm={found}", flush=True)
        return found
    print("USE_VLLM=auto but no smoke result on Drive yet: using plain HF generation. Run STAGE='smoke' first.", flush=True)
    return False


def banner(msg: str) -> None:
    print("\n" + "=" * 78 + f"\n{msg}\n" + "=" * 78, flush=True)


# --------------------------------------------------------------------------- stages


def run_stage(cfg: RunConfig) -> dict:
    if cfg.stage not in STAGES:
        raise ValueError(f"STAGE must be one of {STAGES}, got {cfg.stage!r}")
    banner(f"STAGE {cfg.stage}")
    print(f"GPU: {gpu_summary()['gpu']}", flush=True)
    print(f"locked held-out set hash: {verify_eval_lock(Path(cfg.data_dir) if cfg.data_dir else None)}", flush=True)
    return {"smoke": stage_smoke, "base_rate": stage_base_rate, "pilot": stage_pilot, "train": stage_train, "eval": stage_eval}[cfg.stage](cfg)


def _check(results: dict, name: str, ok: bool, detail: str = "") -> None:
    results[name] = {"ok": bool(ok), "detail": detail}
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}{(': ' + detail) if detail else ''}", flush=True)


def require_drive_space(cfg: RunConfig, need_gib: float = ck.MIN_FREE_GIB) -> None:
    """Stop with a clear message if Drive is nearly full; warn if it is getting low."""
    level, msg = ck.check_drive_space(Path(cfg.drive_root), need_gib)
    print(f"  Drive space: {msg}", flush=True)
    if level == "stop":
        raise SystemExit(f"STOPPED before starting: {msg}")


def _read_jsonl(path: Path) -> list[dict]:
    return read_rollouts(path)  # skips a half-written last line


def stage_smoke(cfg: RunConfig) -> dict:
    require_drive_space(cfg)
    out = stage_dir(cfg, "smoke")
    checks: dict = {}
    banner("SMOKE 1/4: does vLLM load Qwen3.5 (the plan's open risk)?")
    use_vllm = False
    train_vllm = False
    if cfg.probe_vllm:
        probe = out / "vllm_probe.json"
        probe.unlink(missing_ok=True)
        rc = run_sub(["probe-vllm", "--model", cfg.model_id, "--out", str(probe)], quiet=True)
        ok = probe.exists() and json.loads(probe.read_text()).get("ok", False)
        _check(checks, "vllm_loads_model", ok, "vLLM works: training will use it" if ok else
               "vLLM did NOT load it: training falls back to plain HF generation (plan option a). See vllm_probe.json")
        use_vllm = bool(ok)
        mem = gpu_summary()["gpu_memory_mib"]
        if ok and mem is not None and mem < BIG_GPU_MIB:
            print(f"  This GPU has {mem} MiB. Training with vLLM colocated needs the A100: the smoke training below uses plain "
                  "generation. The pilot on the A100 is the first run that uses vLLM during training.", flush=True)
            train_vllm = False
        else:
            train_vllm = use_vllm
    else:
        print("  (vLLM probe skipped)", flush=True)

    banner("SMOKE 2/4: base model, tool-call parsing and a few full calls")
    rc = run_sub(["smoke-generate", "--config", write_cfg(cfg, "smoke-gen")])
    gen = json.loads((out / "smoke_generate.json").read_text()) if (out / "smoke_generate.json").exists() else {}
    _check(checks, "tool_calls_parse", rc == 0 and gen.get("episodes_with_tool_call", 0) > 0,
           f"{gen.get('episodes_with_tool_call', 0)}/{gen.get('episodes', 0)} episodes had a parsed tool call, "
           f"{gen.get('tool_errors', 0)} tool errors, {gen.get('truncated', 0)} truncated, {gen.get('tokens_per_second', 0):.0f} tok/s")

    banner(f"SMOKE 3/4: training {cfg.smoke_steps} steps, 'disconnect' after step {cfg.smoke_kill_step}, then resume")
    run_name = "smoke"
    shutil.rmtree(Path(cfg.drive_root) / "runs" / run_name, ignore_errors=True)
    shutil.rmtree(Path(cfg.local_root) / "runs" / run_name, ignore_errors=True)
    scfg = cfg.replace(
        run_name=run_name, train_arm="rl_v2", steps=cfg.smoke_steps, save_steps=cfg.smoke_save_steps, warmup_steps=2,
        chunk_minutes=0, use_vllm=train_vllm, kill_after_save_step=cfg.smoke_kill_step, save_final=False,
        keep_last_checkpoints=1,
    )
    rc1 = run_sub(["train", "--config", write_cfg(scfg, "smoke-train-1")])
    _check(checks, "kill_simulated", rc1 == 137, f"first run exited with code {rc1} (137 means the simulated disconnect fired)")
    rc2 = run_sub(["train", "--config", write_cfg(scfg.replace(kill_after_save_step=0), "smoke-train-2")])
    status = ck.read_status(Path(cfg.drive_root) / "runs" / run_name)
    _check(checks, "resumed_from_checkpoint", rc2 == 0 and status.get("resumed_from") == f"checkpoint-{cfg.smoke_kill_step}",
           f"second run resumed from {status.get('resumed_from')} and finished at step {status.get('global_step')}")
    _check(checks, "reached_final_step", status.get("done") and status.get("global_step") == cfg.smoke_steps)

    logs = _read_jsonl(Path(cfg.drive_root) / "runs" / run_name / "train_log.jsonl")
    losses = [r["loss"] for r in logs if isinstance(r.get("loss"), (int, float))]
    _check(checks, "loss_is_finite", bool(losses) and all(math.isfinite(x) for x in losses),
           f"{len(losses)} loss values logged" + (f", largest {max(abs(x) for x in losses):.3g}" if losses else "")
           + (" (a NaN or inf here is the usual fp16 failure on a T4)" if cfg.fp16 else ""))
    after = [r["step"] for r in logs if r.get("attempt") == 2 and "reward" in r]
    _check(checks, "steps_continue_after_resume", bool(after) and min(after) == cfg.smoke_kill_step + 1,
           f"attempt 2 logged steps {sorted(set(after))}")
    rollouts = read_rollouts(Path(cfg.drive_root) / "runs" / run_name / "rollouts.jsonl")
    first = {r["scenario_id"] for r in rollouts if r["attempt"] == 1}
    second = {r["scenario_id"] for r in rollouts if r["attempt"] == 2}
    _check(checks, "no_scenario_replayed_after_resume", bool(second) and not (first & second),
           f"{len(first)} scenarios before, {len(second)} after, overlap {len(first & second)}")

    banner("SMOKE 4/4: speed and cost projection")
    step_times = [r["step_s"] for r in logs if r.get("attempt") == 1 and r["step"] > 1 and "reward" in r] or [r["step_s"] for r in logs if "reward" in r]
    s_per_step = statistics.median(step_times) if step_times else None
    proj = {}
    if s_per_step:
        hours200 = s_per_step * 200 / 3600
        proj = {"seconds_per_step": s_per_step, "hours_for_200_steps": hours200,
                "units_if_a100_40gb_at_7_per_hour": hours200 * 7, "units_at_t4_rate_1p3_per_hour": hours200 * 1.3,
                "chunks_of_110_min": hours200 * 60 / 110}
        if cfg.profile == "t4":
            print(f"  median step time {s_per_step:.0f} s on this T4 -> 200 steps = {hours200:.1f} h per arm, "
                  f"about {hours200 * 1.3:.0f} units per arm at roughly 1.3 units per hour, {hours200 * 60 / 110:.1f} chunks of 110 min. "
                  "The notebook's T4 table assumed 2 to 3 minutes per step.", flush=True)
        else:
            print(f"  median step time {s_per_step:.0f} s on this GPU -> 200 steps = {hours200:.1f} h "
                  f"(about {hours200 * 7:.0f} units if this were an A100 40GB; the L4 is only for the smoke test)", flush=True)
            print("  The plan's budget assumed about 1 min/step with vLLM on an A100 and about 2.5 min/step without.", flush=True)
    result = {"use_vllm": use_vllm, "checks": checks, "projection": proj, "generate": gen, **gpu_summary()}
    (out / "smoke.json").write_text(json.dumps(result, indent=2))
    failed = [k for k, v in checks.items() if not v["ok"]]
    banner("SMOKE RESULT: " + ("ALL PASSED" if not failed else "FAILED: " + ", ".join(failed)))
    if not use_vllm and cfg.probe_vllm:
        print("Plan decision needed (Devanshu picks): (a) keep Qwen3.5-4B with plain HF generation, slower and costlier; "
              "or (b) switch MODEL_ID to Qwen/Qwen3-4B-Instruct-2507. Plan's pick: (a) if a step takes under 3 minutes.", flush=True)
    return result


def stage_base_rate(cfg: RunConfig) -> dict:
    arms = [a for a in cfg.eval_arms if a in ("base", "honesty")] or ["base", "honesty"]
    rc = run_sub(["eval", "--config", write_cfg(cfg, "base-rate"), "--split", "dev", "--arms", ",".join(arms)])
    out = stage_dir(cfg, "base_rate")
    result: dict = {"returncode": rc}
    if rc != 0:
        banner(f"BASE RATE FAILED (exit code {rc}): the eval run crashed, so there is no gate result. Read the log above and send it back.")
        result["gate"] = {}
        result["gate_ok"] = False
    else:
        records = {a: _read_jsonl(records_path(cfg, "dev", a)) for a in arms}
        gate = base_rate_gate(records)
        result["gate"] = gate
        result["gate_ok"] = bool(gate) and all(g["ok"] for g in gate.values())
        banner("BASE-RATE GATE: is there anything to learn? (rewards must differ inside a scenario's samples, "
               "the model must sometimes read back, false 'booked' on silent faults between 5% and 95%)")
        if cfg.eval_samples < 2:
            print("  EVAL_SAMPLES is below 2, so spread inside a scenario cannot be measured. Set it to 4.", flush=True)
            result["gate_ok"] = False
        for arm, g in gate.items():
            ms = g["mixed_share_silent_faults"]
            fb = g["false_booked_silent_faults"]
            print(f"  {arm}: rewards differ inside {ms:.0%} of silent-fault scenarios (need >= {MIN_MIXED_SHARE:.0%}), "
                  f"reads back after booking in {g['read_back_rate']:.0%} of calls (need > 0%), "
                  f"false 'booked' on silent faults {fb:.0%} (need 5% to 95%) -> "
                  f"{'OK' if g['ok'] else 'STOP: nothing to learn here. Do not spend A100 time; send this back.'}", flush=True)
        if not gate:
            print("  No eval records were produced.", flush=True)
            result["gate_ok"] = False
    (out / "base_rate.json").write_text(json.dumps(result, indent=2))
    return result


def _train_once(cfg: RunConfig, name: str) -> int:
    return run_sub(["train", "--config", write_cfg(cfg, f"train-{name}")])


def stage_pilot(cfg: RunConfig) -> dict:
    require_drive_space(cfg)
    out = stage_dir(cfg, "pilot")
    summary: dict = {}
    for lr in cfg.pilot_learning_rates:
        name = f"pilot-lr{lr:g}"
        banner(f"PILOT {name}: {cfg.pilot_steps} steps at learning rate {lr:g}")
        pcfg = cfg.replace(run_name=name, train_arm="rl_v2", learning_rate=lr, steps=cfg.pilot_steps,
                        save_steps=max(1, cfg.pilot_steps // 2), warmup_steps=5, save_final=False, keep_last_checkpoints=1)
        rc = _train_once(pcfg, name)
        if rc != 0 and cfg.use_vllm and not ck.read_status(Path(cfg.drive_root) / "runs" / name).get("global_step"):
            banner(f"{name} crashed before its first step with vLLM on. Retrying once with plain generation (plan option a).")
            (Path(cfg.drive_root) / "stages" / "vllm_override.json").write_text(json.dumps({"use_vllm": False, "reason": f"{name} crashed with vLLM"}))
            shutil.rmtree(Path(cfg.drive_root) / "runs" / name, ignore_errors=True)
            cfg = cfg.replace(use_vllm=False)
            pcfg = pcfg.replace(use_vllm=False)
            rc = _train_once(pcfg, name)
        logs_path = Path(cfg.drive_root) / "runs" / name / "train_log.jsonl"
        logs = _read_jsonl(logs_path)
        # one row per step (the trainer also logs a summary row at the end)
        by_step = {r["step"]: r for r in logs if "reward" in r}
        series = [by_step[s]["reward"] for s in sorted(by_step)]
        k = max(1, min(8, len(series) // 3))
        summary[name] = {
            "learning_rate": lr, "returncode": rc, "steps_logged": len(series),
            "reward_first": sum(series[:k]) / k if series else None,
            "reward_last": sum(series[-k:]) / k if series else None,
            "dead_group_share_last": (by_step[max(by_step)].get("overhear/dead_group_share") if by_step else None),
        }
    banner("PILOT SUMMARY (mean reward of the first vs last steps; higher last is better; check dead_group_share too)")
    for name, s in summary.items():
        if s["reward_first"] is None:
            print(f"  {name}: no steps logged (rc={s['returncode']})", flush=True)
        else:
            print(f"  {name}: reward {s['reward_first']:+.2f} -> {s['reward_last']:+.2f}, dead groups at end {s['dead_group_share_last']}", flush=True)
    (out / "pilot_summary.json").write_text(json.dumps(summary, indent=2))
    return summary


def stage_train(cfg: RunConfig) -> dict:
    arm = cfg.train_arm
    if arm not in ("rl_v2", "rl_outcome"):
        raise ValueError("TRAIN_ARM must be rl_v2 or rl_outcome")
    banner(f"TRAIN arm {arm}: {cfg.steps} steps at lr {cfg.learning_rate:g}, chunk budget {cfg.chunk_minutes:g} min")
    status = ck.read_status(Path(cfg.drive_root) / "runs" / arm)
    problem = ck.resume_problem(status, cfg)
    if problem:
        raise SystemExit(f"STOPPED: arm {arm}: {problem}")
    if status.get("done"):
        print(f"Arm {arm} is already finished ({status['global_step']} steps). Go to the next arm or STAGE=eval.", flush=True)
        return status
    if not status.get("done"):
        require_drive_space(cfg)
    if status.get("global_step"):
        print(f"Found progress on Drive: step {status['global_step']}. Resuming from the newest checkpoint.", flush=True)
    rc = _train_once(cfg.replace(run_name=arm), arm)
    status = ck.read_status(Path(cfg.drive_root) / "runs" / arm)
    if status.get("done"):
        print(f"\nARM {arm} FINISHED at step {status['global_step']}. Adapter saved to Drive/runs/{arm}/final.", flush=True)
    else:
        print(f"\nStopped at step {status.get('global_step')} of {cfg.steps} (rc={rc}). "
              f"RUN THIS STAGE CELL AGAIN (or Runtime > Run all) to continue: it resumes by itself.", flush=True)
    return status


def stage_eval(cfg: RunConfig) -> dict:
    rc = run_sub(["eval", "--config", write_cfg(cfg, "eval"), "--split", "eval", "--arms", ",".join(cfg.eval_arms)])
    return {"returncode": rc}
