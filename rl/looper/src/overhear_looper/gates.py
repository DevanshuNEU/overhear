"""The follow-up's gates: what must be true before credit is spent (rl/followup/PREREGISTRATION.md, "Gates").

Every gate here is enforced where the work happens (the training worker, the eval worker and `eval_arm` itself), not only by the
stage runner that calls them, so a shell chain, a direct worker call or a wrong flag cannot step around one.

  confirm_problems   the confirmation set is sampled only by a follow-up config, only as the full eval (no `--eval-limit`), only
                     for the seven registered arms (plus the three old adapters as context, once the seven are done), and only
                     when all five rl_v3 runs finished their 120 steps on the same clean code, under the same settings, with
                     their checkpoint ids on file. The first time it is opened the manifest is frozen; later calls must equal it.
  pilot_problems     the five training runs start only from a complete, stable pilot on this code (the first 40 steps of the real
                     schedule, 160 distinct training scenarios, all 40 steps unique, and its dev records judged against a base
                     baseline scored by today's scorer).
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from overhear_rl import checkpointing as ck

from .config import FOLLOWUP_SEEDS, LooperConfig

TREATMENT = "rl_v3"
CONTEXT_ARMS = ("rl_v2-s1", "rl_v2-s2", "rl_v2-s3")
CONTROL_ARMS = ("base", "honesty")


def required_arms() -> tuple[str, ...]:
    return (*CONTROL_ARMS, *(f"{TREATMENT}-s{n}" for n in FOLLOWUP_SEEDS))


def _digest(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()


def run_problems(cfg: LooperConfig, n: int) -> list[str]:
    """Why run rl_v3-s<n> does not qualify, empty if it does."""
    name = f"{TREATMENT}-s{n}"
    status = ck.read_status(cfg.root_dir / "runs" / name)
    if not status:
        return [f"{name}: no run on file"]
    out = []
    if status.get("diverged"):
        out.append(f"{name}: diverged at step {status.get('diverged_at')}")
    if not status.get("done"):
        out.append(f"{name}: not finished")
    if status.get("global_step") != cfg.steps:
        out.append(f"{name}: at step {status.get('global_step')}, the plan is {cfg.steps}")
    weights = status.get("weights_checkpoint") or {}
    if not (weights.get("id") and weights.get("name") == cfg.replace(run_name=name).weights_name(name)):
        out.append(f"{name}: its adapter is not saved under the expected name {cfg.replace(run_name=name).weights_name(name)!r} with an id")
    saved = status.get("config") or {}
    expect = {"train_arm": TREATMENT, "seed_index": n, "seed": 1000 + n,
              "learning_rate": cfg.learning_rate, "lr_schedule": "cosine", "keep_truncated": True, "ramble_guard": True, "train_demos": True, "followup_mode": True,
              "stop_after_step": 0, "namespace": "fu", "steps": cfg.steps, "warmup_steps": cfg.warmup_steps, "lr_final_ratio": cfg.lr_final_ratio}
    for key, want in expect.items():
        if saved.get(key) != want:
            out.append(f"{name}: setting {key} was {saved.get(key)!r}, the plan needs {want!r}")
    return out


def run_identity(cfg: LooperConfig, n: int) -> dict:
    status = ck.read_status(cfg.root_dir / "runs" / f"{TREATMENT}-s{n}")
    return {"run": f"{TREATMENT}-s{n}", "global_step": status.get("global_step"), "weights": status.get("weights_checkpoint"),
            "code_commit": status.get("code_commit"), "code_digest": status.get("code_digest"), "resume_key": status.get("resume_key")}


def runs_manifest(cfg: LooperConfig) -> tuple[dict | None, list[str]]:
    """(the manifest of the five runs, the problems). The manifest is None if there are problems."""
    problems: list[str] = []
    runs = []
    for n in FOLLOWUP_SEEDS:
        problems += run_problems(cfg, n)
        runs.append(run_identity(cfg, n))
    digests = {r["code_digest"] for r in runs}
    commits = {r["code_commit"] for r in runs}
    if len(digests) != 1 or "" in digests or None in digests:
        problems.append("the five runs were not all trained on the same code (rl/src and rl/looper)")
    if len(commits) != 1 or commits & {"", None}:
        problems.append("the five runs do not share one non-empty code commit")
    if any(str(d).endswith("+dirty") for d in digests) or any("+dirty" in str(c) for c in commits):
        problems.append("a run was trained on a tree with uncommitted changes")
    keys = {_digest({k: v for k, v in (r["resume_key"] or {}).items() if k != "seed"}) for r in runs}  # the data-shuffle seed is the one thing that differs
    if len(keys) != 1:
        problems.append("the five runs do not share one training configuration")
    if cfg.code_digest and digests and cfg.code_digest not in digests:
        problems.append(f"this checkout ({cfg.code_digest[:20]}) is not the code that trained the runs")
    if problems:
        return None, problems
    from .confirm import confirm_hash

    manifest = {"split": "confirm", "split_sha256": confirm_hash(), "arms": list(required_arms()), "runs": runs,
                "code_digest": next(iter(digests)), "samples_per_scenario": cfg.eval_samples, "steps": cfg.steps,
                "sampling": {"model_id": cfg.model_id, "temperature": cfg.temperature, "max_new_tokens": cfg.max_turn_tokens,
                             "max_episode_tokens": cfg.max_episode_tokens, "enable_thinking": cfg.enable_thinking, "max_tool_calls": cfg.max_tool_calls}}
    manifest["manifest_sha256"] = _digest({k: v for k, v in manifest.items() if k != "manifest_sha256"})
    return manifest, []


def manifest_path(cfg: LooperConfig) -> Path:
    return cfg.root_dir / "eval" / "confirm" / "manifest.json"


def confirm_request_problems(cfg: LooperConfig, arms: list[str], *, limit: int = 0) -> list[str]:
    """What is wrong with this request to sample the confirmation set, independent of the five runs."""
    out = []
    if not cfg.followup_mode:
        out.append("the confirmation set is sampled only by the follow-up (--followup)")
    if limit or cfg.eval_limit:
        out.append("the confirmation set is sampled whole or not at all: no --eval-limit (a peek at part of it is a look)")
    if cfg.eval_samples != 4:
        out.append(f"the confirmation set takes exactly 4 draws a scenario, not {cfg.eval_samples}")
    registered = set(required_arms())
    unknown = [a for a in arms if a not in registered and a not in CONTEXT_ARMS]
    if unknown:
        out.append(f"not a registered arm: {', '.join(unknown)}")
    return out


def confirm_problems(cfg: LooperConfig, arms: list[str], *, limit: int = 0, freeze: bool = True) -> list[str]:
    """Everything that stands between this request and the confirmation set. Empty means go. With `freeze` the manifest is written
    the first time and compared on every later call."""
    out = confirm_request_problems(cfg, arms, limit=limit)
    if any(a in CONTEXT_ARMS for a in arms):
        unfinished = [a for a in required_arms() if a not in arms and not arm_complete(cfg, a)]
        if unfinished:
            out.append(f"the old adapters are context only: finish the seven registered arms first (not complete: {', '.join(unfinished)})")
    manifest, problems = runs_manifest(cfg)
    out += problems
    if manifest is not None and not out and freeze:
        path = manifest_path(cfg)
        if path.exists():
            frozen = json.loads(path.read_text())
            if frozen != manifest:
                out.append(f"the five runs no longer match the frozen manifest {path} (a run, checkpoint, commit or setting changed since the first look)")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(manifest, indent=2, default=str))
    return out


def arm_draws(cfg: LooperConfig, arm: str) -> int:
    """How many distinct (scenario, draw) pairs of the confirmation set this arm has on file."""
    from overhear_rl.rollouts import read_rollouts

    from .confirm import load_confirm

    path = cfg.root_dir / "eval" / "confirm" / arm / "records.jsonl"
    if not path.exists():
        return 0
    ids = {s["id"] for s in load_confirm()}
    return len({(r["scenario_id"], int(r["sample"])) for r in read_rollouts(path)
                if r.get("scenario_id") in ids and r.get("sample") is not None and 0 <= int(r["sample"]) < cfg.eval_samples})


def arm_complete(cfg: LooperConfig, arm: str) -> bool:
    """All 800 scenarios x 4 draws on file, not just a file that exists."""
    from .confirm import load_confirm

    return arm_draws(cfg, arm) == len(load_confirm()) * cfg.eval_samples


def require(problems: list[str], what: str) -> None:
    if problems:
        raise SystemExit(f"STOPPED: {what}:\n  - " + "\n  - ".join(problems))


# ------------------------------------------------------------------ what a service-backed worker accepts

# Only the test suite sets this (a fixture): a config that does not carry the registered plan may then run on a FAKE service. No
# setting, JSON file or command line can turn it on, so a raw worker config with `registered_plan: false` is refused.
UNREGISTERED_WORKERS_OK = False


def worker_problems(cfg: LooperConfig) -> list[str]:
    """Why a service-backed follow-up worker (train, pilot-eval, eval) refuses this config, however it was started: it must carry the
    registered plan, the one results folder and the one spend ledger. The first experiment's workers are not touched."""
    if not cfg.followup_mode:
        return []
    out: list[str] = []
    if not cfg.registered_plan:
        if not UNREGISTERED_WORKERS_OK:
            out.append("this config does not carry the registered plan (registered_plan is false): only the test suite runs such a config, and only on a fake service")
        return out
    from .config import FOLLOWUP_ROOT

    root = Path(FOLLOWUP_ROOT).expanduser()
    if cfg.root_dir != root:
        out.append(f"the follow-up's results folder is {root}, not {cfg.root_dir}")
    if not cfg.ledger_path or Path(cfg.ledger_path).expanduser() != root / "usage.json":
        out.append(f"the follow-up has ONE spend ledger, {root / 'usage.json'}; this config names {cfg.ledger_path or 'none'}")
    return out


PILOT_SHUFFLE_SEED = 1234  # the registered pilot's shuffle of the training set


def pilot_run_name(cfg: LooperConfig) -> str:
    return f"pilot-lr{cfg.learning_rate:g}"


def train_problems(cfg: LooperConfig) -> list[str]:
    """Why this training worker may not start, whoever started it. A follow-up training run is either the registered pilot (its 40-step
    stop, its own name) or one of the five registered seeds run to the end (no early stop) after a passing pilot of this code."""
    out = worker_problems(cfg)
    if not cfg.followup_mode:
        return out
    if cfg.train_arm != TREATMENT:
        out.append(f"a follow-up trains {TREATMENT} only, not {cfg.train_arm!r}")
    is_pilot = cfg.run_name == pilot_run_name(cfg) and cfg.stop_after_step == cfg.pilot_steps and cfg.seed_index == 0
    if is_pilot and cfg.registered_plan and (cfg.seed != PILOT_SHUFFLE_SEED or cfg.enable_thinking):
        out.append(f"the registered pilot shuffles the training set with seed {PILOT_SHUFFLE_SEED} and runs without thinking mode; this config has seed {cfg.seed}, "
                   f"enable_thinking={cfg.enable_thinking}")
    is_seed = (cfg.seed_index in FOLLOWUP_SEEDS and cfg.run_name == f"{TREATMENT}-s{cfg.seed_index}" and cfg.train_run_name == cfg.run_name
               and cfg.stop_after_step == 0 and cfg.seed == 1000 + cfg.seed_index)
    if is_seed:
        out += pilot_problems(cfg)  # a real seed starts only from a passing pilot tied to this code digest
    elif not is_pilot:
        out.append(f"run {cfg.run_name!r} (seed index {cfg.seed_index}, stop after step {cfg.stop_after_step}) is neither the registered pilot nor one of the five "
                   f"registered runs {TREATMENT}-s<N> for N in {tuple(FOLLOWUP_SEEDS)} run to the end")
    return out


# ------------------------------------------------------------------ the pilot gate


def pilot_summary_path(cfg: LooperConfig) -> Path:
    return cfg.root_dir / "stages" / "pilot" / "pilot_summary.json"


def pilot_problems(cfg: LooperConfig) -> list[str]:
    """Why the five training runs may not start: there is no complete, stable pilot of this code and this schedule."""
    path = pilot_summary_path(cfg)
    if not path.exists():
        return [f"no pilot on file ({path}); run the pilot stage first"]
    try:
        summary = json.loads(path.read_text())
    except ValueError:
        return [f"{path} is not readable"]
    out = []
    decision = summary.get("decision") or {}
    if decision.get("learning_rate") != cfg.learning_rate:
        out.append(f"the pilot did not clear learning rate {cfg.learning_rate:g}: {decision.get('message')}")
    spec = summary.get("spec") or {}
    want = {"steps": cfg.steps, "stop_after_step": cfg.pilot_steps, "learning_rate": cfg.learning_rate, "lr_schedule": "cosine",
            "warmup_steps": cfg.warmup_steps, "keep_truncated": True, "ramble_guard": True, "train_demos": True, "train_arm": TREATMENT}
    for key, value in want.items():
        if spec.get(key) != value:
            out.append(f"the pilot ran with {key}={spec.get(key)!r}, the plan needs {value!r}")
    if summary.get("early_stop"):
        out.append(f"the pilot was halted early by the dead-step rule (amendment 66): {summary['early_stop'].get('reason')}")
    if not summary.get("complete"):
        out.append("the pilot is not complete (a step, its dev records or its baseline is missing)")
    if not cfg.code_digest or cfg.code_digest.endswith("+dirty") or summary.get("code_digest") != cfg.code_digest:
        out.append("the pilot ran on different code than this checkout, or the tree has uncommitted changes under rl/src or rl/looper")
    runs = summary.get("runs") or {}
    for name, r in runs.items():  # what the worker actually saved, not what the stage claims
        if r.get("training_code_digest") != cfg.code_digest:
            out.append(f"the pilot run {name} was trained by other code (saved digest {r.get('training_code_digest')!r})")
    if summary.get("eval_code_digest") != cfg.code_digest:
        out.append(f"the pilot's dev sampling ran on other code (digest {summary.get('eval_code_digest')!r})")
    codes = summary.get("worker_returncodes") or {}
    if set(codes) != {"train", "pilot_eval"} or any(v != 0 for v in codes.values()):
        out.append(f"a pilot worker did not exit cleanly (return codes {codes})")
    if not runs or not all((r.get("gates") and all(x.get("ok") for x in r["gates"])) for r in runs.values()):
        out.append("a pilot run did not pass every pass gate (amendment 61), or its summary has none (see pilot_summary.json)")
    if not runs or not all((r.get("verdict") or {}).get("stable") for r in runs.values()):
        out.append("a pilot run was unstable (see pilot_summary.json)")
    return out


async def remote_problems(cfg: LooperConfig, service, arms: list[str]) -> None:
    """Before ANY confirmation sampler opens: every adapter this look depends on (all five seeds, and each requested old adapter) must
    still resolve, by name, to the id its run recorded. Raises SystemExit naming the first that does not. Base and honesty cost about $3.3
    and would otherwise be sampled before an absent seed was noticed."""
    from .evaluate import sampler_name, verify_checkpoint_id

    wanted = [a for a in required_arms() if a.startswith(f"{TREATMENT}-s")] + [a for a in arms if a in CONTEXT_ARMS]
    for arm in wanted:
        name, checkpoint_id = sampler_name(cfg, arm)
        if checkpoint_id:
            await verify_checkpoint_id(service, name, checkpoint_id)
