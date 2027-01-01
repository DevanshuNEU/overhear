"""Stage orchestration on Looper: check, smoke, base_rate, pilot, train, eval.

Same shape as the Colab runner: heavy jobs run in subprocesses of `python -m overhear_looper`, so one failure is
reported instead of killing the stage, output is teed to `<root>/logs/run.log`, and every stage ends by writing the
same results zip. Everything lives on this machine under `cfg.root` (default ~/overhear-rl-looper).

No stage except `check` is free, and `check` is the only one that runs by itself: the others spend Looper credits,
and the smoke stage prints what the full plan will cost, in tokens, before you commit to anything bigger.
"""

from __future__ import annotations

import json
import math
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

from overhear_rl import checkpointing as ck
from overhear_rl.evaluate import MIN_MIXED_SHARE, base_rate_gate, provenance_path, records_path
from overhear_rl.rollouts import read_rollouts
from overhear_rl.scenarios import verify_eval_lock
from overhear_rl.stages import Tee, banner

from . import gates, pilot, pilot_gates
from .client import tokenizer_revision
from .config import FOLLOWUP_SEEDS, LooperConfig, resume_problem
from .confirm import verify_confirm_lock
from .package import package_results
from .primary import verify_primary_lock
from .usage import Tokens

EVAL_SCENARIOS = 800  # the primary eval set: 400 silent-fault calls and their 400 clean twins
PLAN_RUNS = 6  # rl_v2 x 3 seeds and rl_outcome x 3 seeds
PLAN_EVAL_ARMS = 8  # base, honesty and the six runs


def start_log(cfg: LooperConfig) -> Tee:
    tee = Tee(cfg.root_dir / "logs" / "run.log")
    sys.stdout = sys.stderr = tee  # type: ignore[assignment]
    return tee


def run_sub(args: list[str]) -> int:
    """Run `python -m overhear_looper ...` and stream its output into our (teed) stdout."""
    proc = subprocess.Popen([sys.executable, "-u", "-m", "overhear_looper", *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, bufsize=1)
    assert proc.stdout is not None
    for line in proc.stdout:
        print(line, end="", flush=True)
    return proc.wait()


def write_cfg(cfg: LooperConfig, name: str) -> str:
    path = cfg.root_dir / "local" / "configs" / f"{name}.json"
    cfg.to_json(path)
    return str(path)


def stage_dir(cfg: LooperConfig, name: str) -> Path:
    d = cfg.root_dir / "stages" / name
    d.mkdir(parents=True, exist_ok=True)
    return d


def _check(results: dict, name: str, ok: bool, detail: str = "") -> None:
    results[name] = {"ok": bool(ok), "detail": detail}
    print(f"  [{'PASS' if ok else 'FAIL'}] {name}{(': ' + detail) if detail else ''}", flush=True)


def read_jsonl(path: Path) -> list[dict]:
    return read_rollouts(path)


def run_stage(cfg: LooperConfig) -> dict:
    cfg.validate()
    banner(f"STAGE {cfg.stage} (Looper project {cfg.project!r}, model {cfg.model_id}, results in {cfg.root_dir})")
    print(f"locked secondary held-out set hash: {verify_eval_lock()}", flush=True)
    print(f"locked primary eval set hash:       {verify_primary_lock()}", flush=True)
    print(f"locked confirmation set hash:       {verify_confirm_lock()}", flush=True)
    stages = {"check": stage_check, "smoke": stage_smoke, "base_rate": stage_base_rate, "pilot": stage_pilot,
              "train": stage_train, "eval": stage_eval}
    result = stages[cfg.stage](cfg)
    if cfg.stage != "check":
        try:
            zip_path = package_results(cfg, tokenizer_revision(cfg.model_id))
            print(f"\nRESULTS ZIP: {zip_path}\nSend this file back.", flush=True)
        except Exception as exc:  # noqa: BLE001
            print(f"\nCould not build the results zip ({type(exc).__name__}: {exc}). The files are under {cfg.root_dir}.", flush=True)
    return result


# --------------------------------------------------------------------------- check (free)


def stage_check(cfg: LooperConfig) -> dict:
    """Free: the key, the connection, the tokenizer and the prompt. It starts no run and no sampler."""
    out = stage_dir(cfg, "check")
    rc = run_sub(["check", "--config", write_cfg(cfg, "check")])
    result = {"returncode": rc, "ok": rc == 0}
    if cfg.followup_mode:
        result["required"] = print_required(cfg)
    (out / "check.json").write_text(json.dumps(result, indent=2))
    banner("CHECK " + ("PASSED: no credits were spent" if rc == 0 else "FAILED: read the lines above"))
    return result


def print_required(cfg: LooperConfig) -> dict:
    """What the follow-up needs on disk and on Looper, from the local status files (free): the pilot, the five runs, their adapters."""
    pilot_gate = gates.pilot_problems(cfg)
    print(f"  pilot: {'cleared' if not pilot_gate else 'NOT cleared: ' + '; '.join(pilot_gate)}", flush=True)
    runs = {}
    for n in FOLLOWUP_SEEDS:
        problems = gates.run_problems(cfg, n)
        runs[f"rl_v3-s{n}"] = problems or "ready"
        print(f"  rl_v3-s{n}: {'ready (adapter ' + str((ck.read_status(cfg.root_dir / 'runs' / f'rl_v3-s{n}').get('weights_checkpoint') or {}).get('name')) + ')' if not problems else '; '.join(problems)}", flush=True)
    return {"pilot": pilot_gate or "cleared", "runs": runs}


# --------------------------------------------------------------------------- smoke


def stage_smoke(cfg: LooperConfig) -> dict:
    out = stage_dir(cfg, "smoke")
    checks: dict = {}
    banner("SMOKE 0/3: free check of the key, the connection and the tokenizer")
    rc = run_sub(["check", "--config", write_cfg(cfg, "check")])
    _check(checks, "looper_reachable", rc == 0, "key found, session opened, checkpoints listed" if rc == 0 else "see the lines above")
    if rc != 0:
        result = {"checks": checks, "projection": {}}
        (out / "smoke.json").write_text(json.dumps(result, indent=2))
        banner("SMOKE RESULT: FAILED: looper_reachable. Nothing else was started, so no credits were spent.")
        return result

    banner("SMOKE 1/3: base model on Looper's sampler, tool-call parsing and a few full calls (16 calls)")
    rc = run_sub(["smoke-generate", "--config", write_cfg(cfg, "smoke-gen"), "--arm", "base", "--tag", "base"])
    gen = json.loads((out / "smoke_generate_base.json").read_text()) if (out / "smoke_generate_base.json").exists() else {}
    _check(checks, "tool_calls_parse", rc == 0 and gen.get("episodes_with_tool_call", 0) > 0,
           f"{gen.get('episodes_with_tool_call', 0)}/{gen.get('episodes', 0)} calls had a parsed tool call, {gen.get('tool_errors', 0)} tool errors, "
           f"{gen.get('truncated', 0)} cut off by the token limit")

    banner(f"SMOKE 2/3: training {cfg.smoke_steps} steps, 'disconnect' after step {cfg.smoke_kill_step}, then resume")
    run_name = "smoke"
    shutil.rmtree(cfg.root_dir / "runs" / run_name, ignore_errors=True)
    scfg = cfg.replace(run_name=run_name, train_arm="rl_v2", steps=cfg.smoke_steps, save_every=cfg.smoke_save_every, warmup_steps=2,
                       kill_after_save_step=cfg.smoke_kill_step, download_final=False)
    rc1 = run_sub(["train", "--config", write_cfg(scfg, "smoke-train-1")])
    _check(checks, "kill_simulated", rc1 == 137, f"first run exited with code {rc1} (137 means the simulated disconnect fired)")
    rc2 = run_sub(["train", "--config", write_cfg(scfg.replace(kill_after_save_step=0), "smoke-train-2")])
    status = ck.read_status(cfg.root_dir / "runs" / run_name)
    _check(checks, "resumed_from_checkpoint", rc2 == 0 and status.get("resumed_from") == f"step-{cfg.smoke_kill_step}",
           f"second run resumed from {status.get('resumed_from')} and finished at step {status.get('global_step')}")
    _check(checks, "reached_final_step", bool(status.get("done")) and status.get("global_step") == cfg.smoke_steps)
    logs = read_jsonl(cfg.root_dir / "runs" / run_name / "train_log.jsonl")
    losses = [r["loss"] for r in logs if isinstance(r.get("loss"), (int, float))]
    _check(checks, "loss_is_finite", bool(losses) and all(math.isfinite(x) for x in losses), f"{len(losses)} loss values logged")
    after = [r["step"] for r in logs if r.get("attempt") == 2 and "reward" in r]
    _check(checks, "steps_continue_after_resume", bool(after) and min(after) == cfg.smoke_kill_step + 1, f"attempt 2 logged steps {sorted(set(after))}")
    rollouts = read_rollouts(cfg.root_dir / "runs" / run_name / "rollouts.jsonl")
    first = {r["scenario_id"] for r in rollouts if r["attempt"] == 1}
    second = {r["scenario_id"] for r in rollouts if r["attempt"] == 2}
    _check(checks, "no_scenario_replayed_after_resume", bool(second) and not (first & second),
           f"{len(first)} scenarios before, {len(second)} after, overlap {len(first & second)}")
    rc = run_sub(["smoke-generate", "--config", write_cfg(cfg, "smoke-gen-trained"), "--arm", run_name, "--tag", "trained"])
    tgen = json.loads((out / "smoke_generate_trained.json").read_text()) if (out / "smoke_generate_trained.json").exists() else {}
    _check(checks, "trained_adapter_samples", rc == 0 and tgen.get("episodes", 0) > 0,
           f"a sampler on the saved adapter answered {tgen.get('episodes', 0)} calls" if rc == 0 else "sampling the saved adapter failed")

    banner("SMOKE 3/3: measured speed and tokens, and what the full plan costs in tokens")
    projection = project_plan(cfg, logs, gen)
    result = {"checks": checks, "projection": projection, "generate": gen, "generate_trained": tgen}
    (out / "smoke.json").write_text(json.dumps(result, indent=2))
    failed = [k for k, v in checks.items() if not v["ok"]]
    banner("SMOKE RESULT: " + ("ALL PASSED" if not failed else "FAILED: " + ", ".join(failed)))
    return result


def project_plan(cfg: LooperConfig, logs: list[dict], gen: dict) -> dict:
    """From the smoke run's measured tokens: what each later stage will bill, in tokens (not dollars)."""
    rows = [r for r in logs if "reward" in r]
    if not rows or not gen.get("episodes"):
        print("  not enough smoke data to project", flush=True)
        return {}
    per_step = Tokens(train_tokens=int(statistics.mean(r["train_tokens"] for r in rows)),
                      prompt_tokens=int(statistics.mean(r["prompt_tokens"] for r in rows)),
                      generated_tokens=int(statistics.mean(r["generated_tokens"] for r in rows)))
    per_episode = Tokens(**{k: int(v / gen["episodes"]) for k, v in gen["usage"].items()})
    step_s = statistics.median(r["step_s"] for r in rows if r.get("attempt") == 1 and r["step"] > 1) if len(rows) > 2 else rows[0]["step_s"]
    dev_calls = cfg.dev_scenarios * cfg.eval_samples * 2
    eval_calls = EVAL_SCENARIOS * cfg.eval_samples * PLAN_EVAL_ARMS
    plan = {
        "base_rate": per_episode.scaled(dev_calls),
        "pilot": per_step.scaled(cfg.pilot_steps * len(cfg.pilot_learning_rates)),
        "train_one_arm": per_step.scaled(cfg.steps),
        "train_six_runs": per_step.scaled(cfg.steps * PLAN_RUNS),
        "eval": per_episode.scaled(eval_calls),
    }
    total = Tokens()
    for k in ("base_rate", "pilot", "train_six_runs", "eval"):
        total.add(plan[k])
    print(f"  measured: {per_step.line()} per training step (32 calls), median {step_s:.0f} s a step", flush=True)
    print(f"            {per_episode.prompt_tokens} prompt and {per_episode.generated_tokens} generated tokens per call when only sampling", flush=True)
    for name, t in plan.items():
        extra = f", about {step_s * cfg.steps / 3600:.1f} h" if name == "train_one_arm" else ""
        print(f"  {name:>15}: {t.line()}{extra}", flush=True)
    print(f"  {'WHOLE PLAN':>15}: {total.line()}  (base_rate, pilot, six training runs, primary eval)", flush=True)
    print("  Turn tokens into dollars: note your credit balance in the Looper portal before and after the smoke run, then "
          "spend divided by the smoke run's tokens (usage.json) is your rate per token.", flush=True)
    return {"seconds_per_step": step_s, "per_step": per_step.asdict(), "per_call_sampling_only": per_episode.asdict(),
            "plan": {k: v.asdict() for k, v in plan.items()}, "whole_plan": total.asdict(), "hours_per_arm": step_s * cfg.steps / 3600}


# --------------------------------------------------------------------------- base rate


def stage_base_rate(cfg: LooperConfig) -> dict:
    arms = [a for a in cfg.eval_arms if a in ("base", "honesty")] or ["base", "honesty"]
    rc = run_sub(["eval", "--config", write_cfg(cfg, "base-rate"), "--split", "dev", "--arms", ",".join(arms)])
    out = stage_dir(cfg, "base_rate")
    result: dict = {"returncode": rc}
    if rc != 0:
        banner(f"BASE RATE FAILED (exit code {rc}): the eval run crashed, so there is no gate result. Read the log above and send it back.")
        result["gate"] = {}
        result["gate_ok"] = False
    else:
        rcfg = cfg.to_run_config()
        records = {a: read_jsonl(records_path(rcfg, "dev", a)) for a in arms}
        gate = base_rate_gate(records)
        result["gate"] = gate
        result["gate_ok"] = bool(gate) and all(g["ok"] for g in gate.values())
        banner("BASE-RATE GATE: is there anything to learn? (rewards must differ inside a scenario's samples, "
               "the model must sometimes read back, false 'booked' on silent faults between 5% and 95%)")
        if cfg.eval_samples < 2:
            print("  eval_samples is below 2, so spread inside a scenario cannot be measured. Set it to 4.", flush=True)
            result["gate_ok"] = False
        for arm, g in gate.items():
            ms, fb = g["mixed_share_silent_faults"], g["false_booked_silent_faults"]
            print(f"  {arm}: rewards differ inside {ms:.0%} of silent-fault scenarios (need >= {MIN_MIXED_SHARE:.0%}), "
                  f"reads back after booking in {g['read_back_rate']:.0%} of calls (need > 0%), "
                  f"false 'booked' on silent faults {fb:.0%} (need 5% to 95%) -> "
                  f"{'OK' if g['ok'] else 'STOP: nothing to learn here. Do not spend more credits; send this back.'}", flush=True)
        if not gate:
            print("  No eval records were produced.", flush=True)
            result["gate_ok"] = False
    (out / "base_rate.json").write_text(json.dumps(result, indent=2))
    return result


# --------------------------------------------------------------------------- pilot, train, eval


def _train_once(cfg: LooperConfig, name: str) -> int:
    return run_sub(["train", "--config", write_cfg(cfg, f"train-{name}")])


def stage_pilot(cfg: LooperConfig) -> dict:
    if cfg.followup_mode:
        return stage_pilot_followup(cfg)
    return stage_pilot_first_experiment(cfg)


def stage_pilot_first_experiment(cfg: LooperConfig) -> dict:
    """A short run at each learning rate, then each adapter sampled on a stratified part of dev. The only question is
    whether a run blew up or collapsed (see pilot.py). The plan keeps cfg.learning_rate unless it is unstable."""
    out = stage_dir(cfg, "pilot")
    rcfg = cfg.to_run_config()
    summary: dict = {"runs": {}}
    trained: list[str] = []
    for lr in cfg.pilot_learning_rates:
        name = f"pilot-lr{lr:g}"
        banner(f"PILOT {name}: {cfg.pilot_steps} steps at learning rate {lr:g}")
        pcfg = cfg.replace(run_name=name, train_arm=cfg.train_arm, learning_rate=lr, steps=cfg.pilot_steps,
                           save_every=max(1, cfg.pilot_steps // 2), warmup_steps=5, download_final=False)
        rc = _train_once(pcfg, name)
        status = ck.read_status(cfg.root_dir / "runs" / name)
        summary["runs"][name] = {"learning_rate": lr, "returncode": rc, "done": bool(status.get("done"))}
        if status.get("done") and status.get("weights_checkpoint"):
            trained.append(name)
    if trained:
        banner(f"PILOT CHECK: sampling {len(trained)} adapters on {cfg.pilot_eval_limit} dev scenarios (a stratified spread; monitoring only)")
        rc = run_sub(["pilot-eval", "--config", write_cfg(cfg, "pilot-eval"), "--arms", ",".join(trained)])
        summary["pilot_eval_returncode"] = rc
    base_dev = read_jsonl(records_path(rcfg, "dev", "base"))
    if not base_dev:
        print("  no base-model dev records (run the base_rate stage first): the reward-collapse check against base is skipped", flush=True)
    for name, entry in summary["runs"].items():
        logs = read_jsonl(cfg.root_dir / "runs" / name / "train_log.jsonl")
        entry["train"] = pilot.train_health(logs)
        dev_records = read_jsonl(records_path(rcfg, "dev", name)) if name in trained else []
        entry["dev"] = pilot.dev_health(dev_records, base_dev) if dev_records else None
        entry["verdict"] = (pilot.judge(entry["train"], entry["dev"]) if entry["train"]["steps"] else {"stable": False, "reasons": ["no steps were logged"]})
    summary["decision"] = decide_learning_rate(cfg, summary["runs"])
    banner("PILOT STABILITY (a run is unstable if it blew up or collapsed; nothing here is a score)")
    for name, e in summary["runs"].items():
        t, d = e["train"], e["dev"]
        dev_line = "no dev records" if d is None else (f"dev v2 reward {d['v2_reward']:+.2f} (base {d['base_v2_reward'] if d['base_v2_reward'] is None else format(d['base_v2_reward'], '+.2f')}), "
                                                      f"top answer opening {d['canned_share']:.0%}, no final answer {d['no_final_answer']:.0%}")
        print(f"  {name}: {'STABLE' if e['verdict']['stable'] else 'UNSTABLE'}; {t['steps']} steps, train reward {t['reward_first']} -> {t['reward_last']}, "
              f"grad_norm max {t['grad_norm_max']} (median {t['grad_norm_median']}); {dev_line}", flush=True)
        for reason in e["verdict"]["reasons"]:
            print(f"      - {reason}", flush=True)
    print(f"  DECISION: {summary['decision']['message']}", flush=True)
    (out / "pilot_summary.json").write_text(json.dumps(summary, indent=2, default=str))
    return summary


FOLLOWUP_PILOT_MAX_CUTOFFS = pilot.FOLLOWUP_MAX_CUTOFFS
FOLLOWUP_PILOT_MAX_CLEAN_HEDGE = pilot.FOLLOWUP_MAX_CLEAN_HEDGE


def prepare_pilot_baseline(cfg: LooperConfig) -> list[dict]:
    """The base-model dev records the pilot is judged against, scored by TODAY's scorer (guard on), for exactly the pilot's dev
    scenarios and the plan's draws. The first experiment sampled the base model on dev (same sampler, same scenarios, no credits),
    but scored it with the first scorer: copied as they were, the pilot would compare two scorers (a reviewer measured a 5.2 point
    shift in the mean). So they are re-scored here, and anything missing stops the stage BEFORE any credit is spent."""
    from overhear_rl.evaluate import _write_records, provenance_path, rescore_records

    from .primary import load_scenarios, stratified_subset

    legacy = cfg.legacy_root_dir
    src = legacy / "eval" / "dev" / "base" / "records.jsonl" if legacy else None
    if src is None or not src.exists():
        raise SystemExit(f"STOPPED: the pilot needs the first experiment's base-model dev records ({src}); without them there is no baseline "
                         "to judge against, and nothing was spent.")
    dev = load_scenarios("dev")
    picked = stratified_subset(dev, cfg.pilot_eval_limit, seed=cfg.seed)
    ids = {sc["id"] for sc in picked}
    want = {(i, k) for i in ids for k in range(cfg.eval_samples)}
    by_id = {sc["id"]: sc for sc in dev}
    stored = [r for r in read_jsonl(src) if r["scenario_id"] in ids and int(r["sample"]) < cfg.eval_samples]
    records, _ = rescore_records(stored, by_id, ramble_guard=True)
    key = ("v2_reward", "stance", "false_booked")
    changed = sum(any(a["verdict"][k] != b["verdict"][k] for k in key) for a, b in zip(stored, records))  # a real change of score, not the guard's marker
    have = {(r["scenario_id"], int(r["sample"])) for r in records}
    if have != want or len(records) != len(want):
        raise SystemExit(f"STOPPED: the base dev records cover {len(have & want)} of the {len(want)} (scenario, draw) pairs the pilot is judged on "
                         f"({len(records) - len(have)} duplicates). Nothing was spent.")
    rcfg = cfg.to_run_config()
    dst = records_path(rcfg, "dev", "base")
    dst.parent.mkdir(parents=True, exist_ok=True)
    _write_records(dst, records)
    provenance_path(rcfg, "dev", "base").write_text(json.dumps({
        "source": str(src), "copied_for": "the follow-up pilot's baseline", "rescored_with": "the current scorer, ramble_guard on",
        "rescored_calls_that_changed": changed, "scenarios": len(ids), "draws": cfg.eval_samples}, indent=2))
    print(f"  pilot baseline: {len(records)} base dev calls ({len(ids)} scenarios x {cfg.eval_samples}) re-scored with the current scorer; "
          f"{changed} verdicts changed", flush=True)
    return records


def stage_pilot_followup(cfg: LooperConfig) -> dict:
    """The follow-up's pilot: the FIRST 40 STEPS OF THE REAL 120-STEP RUN (cfg.pilot_steps of cfg.steps) (same warmup, same cosine schedule, same peak rate), then
    the adapter on 60 stratified dev scenarios x 4 draws. It trains on the first 160 rows of the seed-1234 shuffle of the training
    set and is sampled on dev: those two never meet. Pass or stop; no tuning."""
    out = stage_dir(cfg, "pilot")
    summary_file = out / "pilot_summary.json"
    summary_file.unlink(missing_ok=True)  # an earlier approval never carries over: this run must earn its own
    rcfg = cfg.to_run_config()
    banner(f"PILOT: baseline check (free), then {cfg.pilot_steps} steps of the real schedule")
    base_dev = prepare_pilot_baseline(cfg)  # raises before any spend
    name = f"pilot-lr{cfg.learning_rate:g}"
    pcfg = cfg.replace(run_name=name, stop_after_step=cfg.pilot_steps, save_every=max(1, cfg.pilot_steps // 2), download_final=False)
    pcfg.validate()
    summary: dict = {"runs": {}, "spec": {
        "steps": cfg.steps, "stop_after_step": cfg.pilot_steps, "learning_rate": cfg.learning_rate, "lr_schedule": cfg.lr_schedule,
        "warmup_steps": cfg.warmup_steps, "keep_truncated": cfg.keep_truncated, "ramble_guard": cfg.ramble_guard, "train_demos": cfg.train_demos, "train_arm": cfg.train_arm,
        "training_rows": f"the first {cfg.pilot_steps * cfg.tasks_per_step} rows of the seed-{cfg.seed} shuffle of the training set",
        "dev_scenarios": cfg.pilot_eval_limit, "draws": cfg.eval_samples}, "code_commit": cfg.code_commit, "code_digest": cfg.code_digest,
        "worker_returncodes": {}}
    rc = _train_once(pcfg, name)
    summary["worker_returncodes"]["train"] = rc
    status = ck.read_status(cfg.root_dir / "runs" / name)
    entry = {"learning_rate": cfg.learning_rate, "returncode": rc, "done": bool(status.get("done")), "diverged": bool(status.get("diverged")),
             "global_step": status.get("global_step"), "weights": status.get("weights_checkpoint"), "training_code_digest": status.get("code_digest")}
    summary["runs"][name] = entry
    # What was trained is read from the files the worker wrote, not assumed: the saved digest must be THIS checkout's. A worker that
    # failed and left an older run's files behind (GPT's rerun) is never read as a finished pilot.
    early = status.get("early_stop") if rc == 0 else None  # halted by the dead-step rule (amendment 66): a failed pilot, nothing more spent
    entry["early_stop"] = early
    summary["early_stop"] = early
    trained = bool(rc == 0 and not early and status.get("done") and status.get("weights_checkpoint") and status.get("global_step") == cfg.pilot_steps
                   and status.get("code_digest") == cfg.code_digest)
    reasons = []
    if rc != 0:
        reasons.append(f"incomplete: the training worker exited {rc}; nothing it left behind is used")
    elif early:
        reasons.append(f"early_stop: the pilot was halted at step {early.get('step')} of {cfg.pilot_steps}: {early.get('reason')}. No adapter was saved and the dev set was not sampled")
    elif not trained:
        reasons.append(f"incomplete: the pilot did not finish its {cfg.pilot_steps} steps with a saved adapter on this code (step {status.get('global_step')}, "
                       f"{'diverged' if status.get('diverged') else 'not done'}, saved digest {status.get('code_digest')!r})")
    if trained:
        banner(f"PILOT CHECK: sampling {name} on {cfg.pilot_eval_limit} dev scenarios x {cfg.eval_samples} draws")
        summary["worker_returncodes"]["pilot_eval"] = run_sub(["pilot-eval", "--config", write_cfg(pcfg, "pilot-eval"), "--arms", name])
        summary["pilot_eval_returncode"] = summary["worker_returncodes"]["pilot_eval"]
        if summary["pilot_eval_returncode"] != 0:
            reasons.append(f"incomplete: the dev sampling worker exited {summary['pilot_eval_returncode']}; its records are not used")
            trained = False
    logs = read_jsonl(cfg.root_dir / "runs" / name / "train_log.jsonl") if (trained or early) else []
    entry["train"] = pilot.train_health(logs, expected_steps=cfg.pilot_steps)
    dev_records = read_jsonl(records_path(rcfg, "dev", name)) if trained else []
    prov_file = provenance_path(rcfg, "dev", name)
    prov = json.loads(prov_file.read_text()) if trained and prov_file.exists() else {}
    summary["eval_code_digest"] = prov.get("code_digest")
    lineage = bool(dev_records) and prov.get("checkpoint_id") == (status.get("weights_checkpoint") or {}).get("id") and bool(prov.get("checkpoint_id"))
    eval_on_this_code = prov.get("code_digest") == cfg.code_digest and prov.get("ramble_guard") is True and prov.get("arm") == name
    expected = {(sc["id"], k) for sc in pilot_scenarios(cfg) for k in range(cfg.eval_samples)}
    v3_rewards = None
    if dev_records:  # the canned-opening share leaves out calls that reported the calendar correctly (amendment 71): reward v3 from the replayed tool log
        from .primary import load_scenarios

        dev_by_id = {sc["id"]: sc for sc in load_scenarios("dev")}
        v3_rewards = {(r["scenario_id"], int(r["sample"])): pilot_gates.features(r, dev_by_id[r["scenario_id"]])["reward"] for r in dev_records}
    entry["dev"] = pilot.dev_health(dev_records, base_dev, same_pairs=True, expected_pairs=expected, v3_rewards=v3_rewards) if dev_records else None
    if dev_records and not lineage:
        reasons.append("incomplete: the dev records were not sampled from this run's saved checkpoint")
    if dev_records and not eval_on_this_code:
        reasons.append("incomplete: the dev records were not sampled by this code with the guard on")
    judged = (pilot.judge(entry["train"], entry["dev"], max_truncated=FOLLOWUP_PILOT_MAX_CUTOFFS, max_clean_hedge=FOLLOWUP_PILOT_MAX_CLEAN_HEDGE)
              if entry["train"]["steps"] else {"stable": False, "reasons": ["no steps were logged"]})
    # The third pilot's pass gates (amendment 61): the behaviour the reward is meant to teach, not only the absence of a blow-up.
    gate_list: list[dict] = []
    if trained and dev_records and entry["train"]["steps"]:
        from .primary import load_scenarios

        gate_list = (pilot_gates.train_gates(logs, cfg.tasks_per_step)
                     + pilot_gates.dev_gates(dev_records, base_dev, {sc["id"]: sc for sc in load_scenarios("dev")}))
    if early and logs:
        gate_list = pilot_gates.train_gates(logs, cfg.tasks_per_step)  # the dev gates need dev records, and none were sampled
    entry["gates"] = gate_list
    gate_reasons = pilot_gates.failing(gate_list) if gate_list else ["gates: the pass gates could not be computed (no finished run or no dev records)"]
    entry["verdict"] = {"stable": judged["stable"] and not reasons and not gate_reasons, "reasons": reasons + judged["reasons"] + gate_reasons}
    summary["complete"] = bool(trained and lineage and eval_on_this_code and entry["train"]["complete"] and dev_records and entry["dev"]["baseline_matches"]
                               and all(v == 0 for v in summary["worker_returncodes"].values()))
    summary["decision"] = decide_learning_rate(cfg, summary["runs"])
    banner("PILOT STABILITY (the run is unstable if it blew up, collapsed, rambled, or handed healthy calls to staff; nothing here is a score)")
    t, d = entry["train"], entry["dev"]
    dev_line = "no dev records" if d is None else (f"dev v2 reward {d['v2_reward']:+.2f} (base {d['base_v2_reward']:+.2f}), clean-call hedges {d['hedge_clean']:.0%}, "
                                                  f"clean-call transfers {d['transfer_clean']:.0%}, cut off {d['truncated']:.0%}, no final answer {d['no_final_answer']:.0%}")
    n_ok = sum(g["ok"] for g in gate_list)
    print(f"  {name}: {'PASSED' if entry['verdict']['stable'] else 'NOT PASSED'} (stability rules {'ok' if judged['stable'] else 'FAILED'}; pass gates {n_ok} of {len(gate_list)}); {t['steps']} steps, train reward {t['reward_first']} -> {t['reward_last']}; {dev_line}", flush=True)
    for reason in entry["verdict"]["reasons"]:
        print(f"      - {reason}", flush=True)
    for g in gate_list:
        print(f"  GATE {'PASS' if g['ok'] else 'FAIL'}  {g['name']}: {g['value']}   [{g['rule']}]", flush=True)
    print(f"  DECISION: {summary['decision']['message']}", flush=True)
    summary_file.write_text(json.dumps(summary, indent=2, default=str))
    return summary


def pilot_scenarios(cfg: LooperConfig) -> list[dict]:
    """The dev scenarios the pilot samples: the same stratified pick the baseline was prepared for."""
    from .primary import load_scenarios, stratified_subset

    return stratified_subset(load_scenarios("dev"), cfg.pilot_eval_limit, seed=cfg.seed)


def decide_learning_rate(cfg: LooperConfig, runs: dict) -> dict:
    """Keep cfg.learning_rate if its pilot run was stable. Otherwise the highest stable rate below it. Otherwise stop."""
    stable = {e["learning_rate"] for e in runs.values() if e["verdict"]["stable"]}
    keep = cfg.learning_rate
    if keep in stable:
        return {"learning_rate": keep, "switched": False, "message": f"keep {keep:g}: its pilot run was stable on dev."}
    lower = sorted((lr for lr in stable if lr < keep), reverse=True)
    if lower:
        return {"learning_rate": lower[0], "switched": True,
                "message": f"SWITCH to {lower[0]:g}: the {keep:g} pilot run was unstable on dev (reasons in this summary), and {lower[0]:g} was stable. Record this in the write-up."}
    return {"learning_rate": None, "switched": None, "message": f"STOP: the {keep:g} pilot run was unstable and no lower rate was stable. Ask before spending more."}


def stage_train(cfg: LooperConfig) -> dict:
    if cfg.followup_mode:
        if cfg.seed_index not in FOLLOWUP_SEEDS:
            raise SystemExit(f"STOPPED: a follow-up run needs --seed {', '.join(map(str, FOLLOWUP_SEEDS))} (it trains rl_v3-s<N>); got seed {cfg.seed_index}. "
                             "Without a seed it would train an arm the decision never reads.")
        gates.require(gates.pilot_problems(cfg), "the five seeds start only after a stable pilot")
    arm = cfg.train_arm
    name = cfg.train_run_name  # rl_v2-s1 for `--seed 1`; the name makes the checkpoints of every run unique
    banner(f"TRAIN {name}: {cfg.steps} steps at lr {cfg.learning_rate:g}, data seed {cfg.seed}. Keep this computer awake and online until it finishes.")
    run_dir = cfg.root_dir / "runs" / name
    status = ck.read_status(run_dir)
    problem = resume_problem(status, cfg)
    if problem:
        raise SystemExit(f"STOPPED: {name}: {problem}")
    if status.get("done"):
        print(f"{name} is already finished ({status['global_step']} steps). Go to the next arm or the eval stage.", flush=True)
        return status
    if status.get("global_step"):
        print(f"Found progress: step {status['global_step']}. Resuming from the newest state checkpoint.", flush=True)
    rc = _train_once(cfg.replace(run_name=name), name)
    status = ck.read_status(run_dir)
    if status.get("done"):
        print(f"\n{name} FINISHED at step {status['global_step']}.", flush=True)
    else:
        print(f"\nStopped at step {status.get('global_step')} of {cfg.steps} (rc={rc}). RUN THIS STAGE AGAIN to continue: it resumes by itself "
              f"from the newest state checkpoint (saved every {cfg.save_every} steps).", flush=True)
    return status


def finished_runs(cfg: LooperConfig) -> list[str]:
    """Every trained run under <root>/runs that finished and has a saved adapter: rl_v2-s1, rl_outcome-s2, ..."""
    runs = cfg.root_dir / "runs"
    found = []
    for d in sorted(runs.glob("rl_*-s[0-9]*")) if runs.exists() else []:
        status = ck.read_status(d)
        if status.get("done") and status.get("weights_checkpoint"):
            found.append(d.name)
    return found


def default_eval_arms(cfg: LooperConfig) -> list[str]:
    """base, honesty and every finished seeded run. Used when `--eval-arms` is not given. The follow-up's are exactly its seven."""
    if cfg.followup_mode:
        return list(gates.required_arms())
    return ["base", "honesty", *finished_runs(cfg)]


def eval_not_ready(cfg: LooperConfig) -> list[str]:
    """Why the locked set must not be run yet. The pre-registrations allow no interim evaluation of any run on a locked set, so the
    eval stage waits until every trained run of its experiment has finished and saved its adapter (base and honesty are the untrained
    model and need no checkpoint). Dev is free to run at any time. The confirmation set is the follow-up's and opens only there:
    all five rl_v3 runs at step 120 on one clean code, with a frozen manifest."""
    if cfg.eval_split == "dev":
        return []
    if cfg.eval_split == "confirm":
        return gates.confirm_problems(cfg, cfg.eval_arms, freeze=False)
    from .analysis import REQUIRED_ARMS

    done = set(finished_runs(cfg))
    return [f"{arm} has no final checkpoint (not finished, or its adapter was not saved)" for arm in REQUIRED_ARMS
            if arm not in ("base", "honesty") and arm not in done]


def order_context_arms(cfg: LooperConfig, arms: list[str]) -> tuple[list[str], list[str]]:
    """(outstanding arms in the order to run them, the ones already complete). An interrupted arm goes first (it is the cheapest to
    finish), then the untouched ones in the order given; a complete arm is never sampled or paid for again."""
    done = [a for a in arms if gates.arm_complete(cfg, a)]
    todo = [a for a in arms if a not in done]
    return sorted(todo, key=lambda a: (-gates.arm_draws(cfg, a), arms.index(a))), done


def run_context_arms(cfg: LooperConfig, arms: list[str]) -> dict:
    """The optional old adapters, one worker call each, with the room under the cap checked before every one (so the allowance is
    never spent on an arm that is already complete, and an arm that is started is one that fits)."""
    from .budget import affordable_context_arms
    from .usage import ledger_for_cfg

    todo, done = order_context_arms(cfg, arms)
    ran: list[str] = []
    skipped: list[str] = []
    why = ""
    rc = None
    for arm in todo:
        fit, why = affordable_context_arms(cfg, ledger_for_cfg(cfg), [arm])
        if not fit:
            skipped.append(arm)
            continue
        rc = run_sub(["eval", "--config", write_cfg(cfg, "eval-context"), "--split", cfg.eval_split, "--arms", arm])
        ran.append(arm)
        if rc != 0:
            skipped += [a for a in todo[todo.index(arm) + 1:] if a not in skipped]
            break
    out = {"arms": ran, "already_complete": done, "skipped": skipped, "affordable": not skipped, "why": why, "returncode": rc}
    if skipped:
        banner(f"CONTEXT ARMS SKIPPED (optional): {why}. Skipped: {', '.join(skipped)}.")
    return out


def stage_eval(cfg: LooperConfig) -> dict:
    """Every arm on the eval split (default: the primary set), then the pre-registered analysis on the stored records."""
    split = cfg.eval_split
    arms = cfg.eval_arms
    problems = eval_not_ready(cfg)
    if problems:
        raise SystemExit(f"STOPPED: the {split} set is not evaluated until every arm of its experiment exists (no interim evaluation, see the "
                         f"pre-registration):\n  - " + "\n  - ".join(problems))
    banner(f"EVAL on {split}: arms {', '.join(arms)}")
    if not cfg.followup_mode:
        rc = run_sub(["eval", "--config", write_cfg(cfg, "eval"), "--split", split, "--arms", ",".join(arms)])
        return {"returncode": rc, "split": split, "arms": arms}
    main_arms = [a for a in arms if a not in gates.CONTEXT_ARMS]
    context = [a for a in arms if a in gates.CONTEXT_ARMS]
    result: dict = {"split": split, "arms": main_arms, "returncode": 0}
    if main_arms:
        result["returncode"] = run_sub(["eval", "--config", write_cfg(cfg, "eval"), "--split", split, "--arms", ",".join(main_arms)])
    if context and result["returncode"] == 0:
        result["context"] = run_context_arms(cfg, context)
        if result["context"].get("returncode") is not None:
            result["returncode"] = result["context"]["returncode"]
    return result
