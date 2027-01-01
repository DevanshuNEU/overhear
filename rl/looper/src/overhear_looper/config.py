"""One config for every Looper stage, written to JSON for each subprocess (the same pattern as the Colab runner).

It never holds the API key. The Looper project name is not secret and is recorded with the results.
"""

from __future__ import annotations

import json
import math
import subprocess
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path

from overhear_rl.config import ARMS, RunConfig

STAGES = ("check", "smoke", "base_rate", "pilot", "train", "eval")
TRAIN_ARMS = ("rl_v2", "rl_outcome", "rl_v3")  # rl_v3 is the follow-up experiment's arm (rl/followup/PLAN.md)
EVAL_SPLITS = ("primary", "eval", "dev", "confirm")
MODEL_ID = "Qwen/Qwen3.5-4B"  # the smallest model Looper lists; LoRA rank up to 32 on it
SEED_BASE = 1000  # `--seed N` shuffles the training data with 1000 + N, the same for every arm of seed N
FOLLOWUP_SEEDS = (4, 5, 6, 7, 8)  # shuffle seeds 1004 to 1008; the first experiment used 1 to 3
FOLLOWUP_STEPS = 120
FOLLOWUP_LEARNING_RATE = 4e-5  # the peak rate (amendment 65): the first experiment's 8e-5 collapsed two pilots at steps 15 to 19
FOLLOWUP_ROOT = "~/overhear-rl-followup"
FIRST_EXPERIMENT_ROOT = "~/overhear-rl-looper"
FOLLOWUP_BUDGET_USD = 57.0  # at price_per_m_tokens; the owner approved $60. A follow-up run can lower this stop, never raise or remove it
FOLLOWUP_STAGES = ("check", "pilot", "train", "eval")  # no smoke (unguarded generation) and no base_rate: the pilot copies the dev records
REGISTERED_FIELDS = ("steps", "learning_rate", "warmup_steps", "lr_schedule", "lr_final_ratio", "tasks_per_step", "group_size", "max_episode_tokens",
                     "max_turn_tokens", "max_tool_calls", "eval_samples", "pilot_steps", "pilot_eval_limit", "temperature", "model_id", "lora_rank",
                     "namespace", "train_arm", "keep_truncated", "ramble_guard", "train_demos", "loss", "clip_low", "clip_high", "max_grad_norm")  # what a follow-up run may not change (budget can only go down)
FOLLOWUP_PILOT_STEPS = 40  # the pilot is the first 40 steps of the real 120-step schedule
MAX_LORA_RANK = {"Qwen/Qwen3.5-4B": 32, "Qwen/Qwen3.5-9B": 128}


@dataclass
class LooperConfig:
    # --- what to run
    stage: str = "smoke"
    train_arm: str = "rl_v2"  # rl_v2 (reward v2) or rl_outcome (outcome-only reward)
    eval_arms: list[str] = field(default_factory=lambda: list(ARMS))

    # --- model and Looper project
    model_id: str = MODEL_ID
    lora_rank: int = 32
    project: str = "overhear-rl"

    # --- GRPO settings: the Colab plan's, with Looper's own learning rate
    learning_rate: float = 8e-5  # Looper's documented LoRA RL rate; Colab's TRL run used 1e-5, a different optimizer setup
    warmup_steps: int = 10
    steps: int = 200
    tasks_per_step: int = 4  # 4 scenarios x group of 8 = 32 episodes a step, as in the Colab plan
    group_size: int = 8
    loss: str = "dapo"  # dapo = grpo with clip_high 0.28
    clip_low: float = 0.2
    clip_high: float = 0.28
    max_tool_calls: int = 6
    max_turn_tokens: int = 512  # one assistant turn
    max_episode_tokens: int = 2560  # the prompt (about 800 tokens), every turn and every tool reply together
    temperature: float = 1.0  # Looper's RL loss needs 1.0
    enable_thinking: bool = False
    seed: int = 1234  # the data-shuffle seed; `--seed N` sets it to SEED_BASE + N so arms of one seed see the same order
    seed_index: int = 0  # N from `--seed N` (0 = unseeded run); the run is named <arm>-s<N>
    max_grad_norm: float = 1.0
    betas: tuple[float, float] = (0.9, 0.95)

    # --- the follow-up experiment's switches (rl/followup). Every default is the first experiment's, so a run that does
    # not set them behaves, and resumes, exactly as before.
    lr_schedule: str = "constant"  # "constant" (after the warmup), or "cosine": decay to lr_final_ratio x learning_rate by the last step
    lr_final_ratio: float = 0.1
    keep_truncated: bool = False  # a call cut off by the token limit stays in its group and trains (the first experiment dropped it)
    ramble_guard: bool = False  # the scorer guard in overhear_rl.reward: a transfer behind rambling text is "unclear"
    train_demos: bool = False  # TRAINING prompts only: the one-line booking rule and two demonstration calls (overhear_rl.env.demo_messages). The confirmation set and the controls never get them; the demo-prompt test (rl/followup/DEMO_PROMPT_TEST.md) is the one place dev gets them
    legacy_root: str = ""  # the first experiment's root: a finished adapter there can be sampled here (context arms only)
    budget_usd: float = 0.0  # 0 = no guard (the first experiment only). Otherwise stop before the ledger, at price_per_m_tokens, would pass this
    followup_mode: bool = False  # the follow-up experiment: the budget guard cannot be off, the confirmation set opens only here, seeds 4 to 8
    ledger_path: str = ""  # where the spend ledger lives; "" = <root>/usage.json. The follow-up pins it, whatever --root is
    namespace: str = ""  # a prefix on every checkpoint name this run saves, so a project that keeps the first experiment's names is not touched
    stop_after_step: int = 0  # 0 = train to `steps`. The pilot sets 40: it runs the first 40 steps of the 120-step schedule and stops
    registered_plan: bool = True  # follow-up only: the settings must be the registered ones. Only tests and the dry run (short runs) turn it off
    price_per_m_tokens: float = 0.16  # dollars per million tokens, planning rate: 7% above the 0.150 measured in the first experiment

    # --- Looper sizing and timing
    train_sampler_concurrency: int = 64  # sequences the training sampler generates at once (32 episodes run at a time)
    eval_sampler_concurrency: int = 256
    episodes_in_flight: int = 96  # episodes the client runs at once in eval
    start_timeout_s: float = 2 * 60 * 60  # a run or sampler waits in Looper's GPU queue (waiting costs nothing); 20 minutes was not enough once
    step_timeout_s: float = 600.0
    checkpoint_timeout_s: float = 15 * 60

    # --- checkpoints
    save_every: int = 10  # a state checkpoint every this many steps; a lost session resumes from the newest
    kill_after_save_step: int = 0  # smoke only: hard-exit after saving this step, to prove resume
    download_final: bool = True  # copy the trained adapter to this machine when an arm finishes

    # --- eval
    eval_samples: int = 4
    eval_limit: int = 0  # 0 = every scenario; a limit is stratified and for monitoring only, never for choosing anything
    eval_split: str = "primary"  # what the eval stage runs: primary (800 calls) or eval (the secondary, locked 240)
    dev_scenarios: int = 120
    smoke_steps: int = 12
    smoke_save_every: int = 5
    smoke_kill_step: int = 10
    pilot_steps: int = 25
    pilot_learning_rates: list[float] = field(default_factory=lambda: [4e-5, 8e-5, 1.6e-4])
    pilot_eval_limit: int = 60  # dev scenarios (stratified) each pilot adapter is sampled on, as an instability check

    # --- where results go (all on this machine)
    root: str = "~/overhear-rl-looper"
    run_name: str = ""
    code_commit: str = ""
    code_digest: str = ""  # tree ids of rl/src and rl/looper at the checked-out commit ("" = unknown); "+dirty" when they have uncommitted changes

    # ------------------------------------------------------------------ the follow-up experiment
    @classmethod
    def followup(cls, **kw) -> "LooperConfig":
        """The follow-up experiment's settings (rl/followup/PLAN.md): reward v3 on 120 steps with a cosine decay, cut-off calls kept
        in their groups, the scorer guard on, results in their own root (so the $60 ledger is this experiment's alone), the first
        experiment's root as the place to find its adapters, and a hard stop on spend."""
        base: dict = dict(stage="eval", train_arm="rl_v3", steps=FOLLOWUP_STEPS, lr_schedule="cosine", lr_final_ratio=0.1, keep_truncated=True,
                          ramble_guard=True, train_demos=True, learning_rate=FOLLOWUP_LEARNING_RATE, root=FOLLOWUP_ROOT, legacy_root=FIRST_EXPERIMENT_ROOT, eval_split="confirm",
                          budget_usd=FOLLOWUP_BUDGET_USD, followup_mode=True, namespace="fu", pilot_steps=FOLLOWUP_PILOT_STEPS,
                          eval_arms=["base", "honesty", *(f"rl_v3-s{n}" for n in FOLLOWUP_SEEDS)])
        base.update(kw)
        if not base.get("ledger_path"):
            base["ledger_path"] = str(Path(base["root"]).expanduser() / "usage.json")
        return cls(**base)

    # ------------------------------------------------------------------ io
    def to_json(self, path: str | Path | None = None) -> str:
        s = json.dumps(asdict(self), indent=2, sort_keys=True)
        if path:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_text(s + "\n")
        return s

    @classmethod
    def from_json(cls, path: str | Path) -> "LooperConfig":
        raw = json.loads(Path(path).read_text())
        known = {f.name for f in fields(cls)}
        cfg = cls(**{k: v for k, v in raw.items() if k in known})
        cfg.betas = tuple(cfg.betas)  # type: ignore[assignment]
        return cfg

    def replace(self, **kw) -> "LooperConfig":
        d = asdict(self)
        d.update(kw)
        d["betas"] = tuple(d["betas"])
        return LooperConfig(**d)

    def validate(self) -> None:
        if self.stage not in STAGES:
            raise ValueError(f"stage must be one of {STAGES}, got {self.stage!r}")
        if self.train_arm not in TRAIN_ARMS:
            raise ValueError(f"train_arm must be one of {TRAIN_ARMS}")
        if self.eval_split not in EVAL_SPLITS:
            raise ValueError(f"eval_split must be one of {EVAL_SPLITS}")
        if self.lr_schedule not in ("constant", "cosine"):
            raise ValueError("lr_schedule must be constant or cosine")
        if not 0.0 <= self.lr_final_ratio <= 1.0:
            raise ValueError("lr_final_ratio must be between 0 and 1")
        if not math.isfinite(self.budget_usd) or self.budget_usd < 0 or not math.isfinite(self.price_per_m_tokens) or self.price_per_m_tokens <= 0:
            raise ValueError("budget_usd must be a finite number, 0 or more, and price_per_m_tokens a finite number above 0")
        if self.eval_split == "confirm" and not self.followup_mode:
            raise ValueError("the confirmation set is sampled only by the follow-up experiment (--followup): it is locked, and nothing is to see it before the five seeds finish")
        if self.followup_mode:
            if not 0 < self.budget_usd <= FOLLOWUP_BUDGET_USD:
                raise ValueError(f"a follow-up run needs a budget above 0 and at most ${FOLLOWUP_BUDGET_USD:.0f}, got {self.budget_usd!r}")
            if self.price_per_m_tokens < 0.16:
                raise ValueError("a follow-up run budgets at $0.16 a million tokens or more")
            if self.train_arm != "rl_v3" or not (self.ramble_guard and self.keep_truncated):
                raise ValueError("a follow-up run is reward v3 with the scorer guard on and cut-off calls kept")
            if not self.ledger_path:
                raise ValueError("a follow-up run has one spend ledger: ledger_path must be set")
            if self.stage not in FOLLOWUP_STAGES:
                raise ValueError(f"the follow-up runs {', '.join(FOLLOWUP_STAGES)} only, not {self.stage!r}")
            if self.eval_split not in ("confirm", "dev"):
                raise ValueError("a follow-up run samples the confirmation set (or dev for the pilot), not the first experiment's sets")
            if self.registered_plan:
                plan = LooperConfig.followup()
                off = [f"{f}={getattr(self, f)!r} (registered: {getattr(plan, f)!r})" for f in REGISTERED_FIELDS if getattr(self, f) != getattr(plan, f)]
                if off:
                    raise ValueError("the follow-up runs only its registered plan; these settings differ: " + "; ".join(off))
        elif self.train_arm == "rl_v3":
            raise ValueError("rl_v3 is the follow-up's arm: it trains only under --followup (budget guard, pilot gate, registered settings)")
        if self.stop_after_step < 0 or self.stop_after_step > self.steps:
            raise ValueError("stop_after_step must be between 0 and steps")
        if self.seed_index < 0:
            raise ValueError("seed_index must be 0 or a positive number")
        limit = MAX_LORA_RANK.get(self.model_id)
        if limit is not None and not 1 <= self.lora_rank <= limit:
            raise ValueError(f"{self.model_id} takes a LoRA rank of 1 to {limit}, got {self.lora_rank}")
        if self.temperature != 1.0:
            raise ValueError("Looper's RL loss trains at temperature 1.0")
        if self.group_size < 2:
            raise ValueError("group_size must be at least 2: GRPO compares the episodes of a group")
        if self.max_episode_tokens < 1024:
            raise ValueError("max_episode_tokens is below 1024: the prompt alone is about 800 tokens")

    # ------------------------------------------------------------------ derived
    @property
    def root_dir(self) -> Path:
        return Path(self.root).expanduser()

    @property
    def train_run_name(self) -> str:
        return f"{self.train_arm}-s{self.seed_index}" if self.seed_index else self.train_arm

    @property
    def run_dir(self) -> Path:
        return self.root_dir / "runs" / (self.run_name or self.train_arm)

    @property
    def reward_variant(self) -> str:
        return {"rl_outcome": "outcome_only", "rl_v3": "v3"}.get(self.train_arm, "v2")

    @property
    def legacy_root_dir(self) -> Path | None:
        return Path(self.legacy_root).expanduser() if self.legacy_root else None

    @property
    def tokens_per_step(self) -> int:
        # a whole step's calls, at about 1500 tokens each; Looper needs room for at least one sequence of the longest length
        return max(self.tasks_per_step * self.group_size * 1536, self.max_episode_tokens)

    def weights_name(self, arm: str | None = None) -> str:
        return f"overhear-{self.namespace + '-' if self.namespace else ''}{arm or self.run_name or self.train_arm}-final"

    def state_name(self, step: int) -> str:
        return f"overhear-{self.namespace + '-' if self.namespace else ''}{self.run_name or self.train_arm}-state-{step}"

    def to_run_config(self) -> RunConfig:
        """The Colab runner's config object, so its eval, metrics, gate and results-zip code runs unchanged.
        Only paths and the few fields those functions read are meaningful."""
        return RunConfig(
            stage="eval", train_arm=self.train_arm, eval_arms=list(self.eval_arms), model_id=self.model_id, dtype="bfloat16",
            lora_r=self.lora_rank, lora_alpha=self.lora_rank, learning_rate=self.learning_rate, warmup_steps=self.warmup_steps,
            steps=self.steps, num_generations=self.group_size, epsilon=self.clip_low, epsilon_high=self.clip_high,
            loss_type=self.loss, max_tool_calls=self.max_tool_calls, max_completion_length=self.max_episode_tokens,
            temperature=self.temperature, enable_thinking=self.enable_thinking, seed=self.seed, profile="looper",
            eval_samples=self.eval_samples, eval_max_new_tokens=self.max_turn_tokens, eval_limit=self.eval_limit,
            dev_scenarios=self.dev_scenarios, drive_root=str(self.root_dir), local_root=str(self.root_dir / "local"),
            run_name=self.run_name, code_commit=self.code_commit,
        )


RESUME_KEYS = (
    "model_id", "lora_rank", "learning_rate", "warmup_steps", "tasks_per_step", "group_size", "loss", "clip_low", "clip_high",
    "max_tool_calls", "max_turn_tokens", "max_episode_tokens", "temperature", "enable_thinking", "seed", "max_grad_norm",
    "betas", "train_arm", "lr_schedule", "lr_final_ratio", "keep_truncated", "ramble_guard", "train_demos", "namespace",
)


def resume_key(cfg: LooperConfig) -> dict:
    keys = RESUME_KEYS + (("steps",) if cfg.lr_schedule == "cosine" else ())  # a decay is laid over the run's length; a constant rate is not
    return {k: (list(v) if isinstance(v := getattr(cfg, k), tuple) else v) for k in keys}


def resume_problem(status: dict, cfg: LooperConfig) -> str | None:
    """Why a run with progress must not continue under `cfg`, or None."""
    if not (status.get("global_step") or status.get("done")):
        return None
    old_commit, new_commit = status.get("code_commit") or "", cfg.code_commit or ""
    old_digest, new_digest = status.get("code_digest") or "", cfg.code_digest or ""
    if old_digest and new_digest:  # a commit that changes only docs or tests does not stop a run from resuming
        if old_digest != new_digest:
            return (f"its code (rl/src and rl/looper) changed since it started ({old_digest[:12]} -> {new_digest[:12]}). Check out the commit "
                    f"{old_commit[:10]} to continue it, or start over under a new run root.")
    elif old_commit and new_commit and old_commit != new_commit:
        return (f"it started on code commit {old_commit[:10]} and this is {new_commit[:10]}. Check out {old_commit[:10]} to "
                "continue it, or start over under a new run root.")
    old_key = status.get("resume_key")
    if old_key:
        new_key = resume_key(cfg)
        diff = [f"{k}: {old_key[k]!r} -> {new_key[k]!r}" for k in old_key if k in new_key and old_key[k] != new_key[k]]
        if diff:
            return "its settings changed since it started (" + "; ".join(diff) + "). Set them back, or start over under a new root."
    return None


def git_commit(repo: Path | None = None) -> str:
    """The checked-out commit of this repository, with '+dirty' when tracked files under rl/ have uncommitted changes."""
    here = repo or Path(__file__).resolve().parents[4]
    try:
        head = subprocess.run(["git", "-C", str(here), "rev-parse", "HEAD"], capture_output=True, text=True, timeout=20)
        if head.returncode != 0:
            return ""
        dirty = subprocess.run(["git", "-C", str(here), "status", "--porcelain", "--", "rl"], capture_output=True, text=True, timeout=20)
        return head.stdout.strip() + ("+dirty" if dirty.stdout.strip() else "")
    except (OSError, subprocess.SubprocessError):
        return ""


def code_digest(repo: Path | None = None) -> str:
    """Identifies the code a run trained or sampled with: the tree ids of rl/src and rl/looper at HEAD, plus "+dirty" if either has
    uncommitted changes (a dirty tree is not a reproducible run, and the follow-up refuses one). "" when git cannot say."""
    here = repo or Path(__file__).resolve().parents[4]
    try:
        trees = []
        for sub in ("rl/src", "rl/looper"):
            r = subprocess.run(["git", "-C", str(here), "rev-parse", f"HEAD:{sub}"], capture_output=True, text=True, timeout=20)
            if r.returncode != 0:
                return ""
            trees.append(r.stdout.strip())
        dirty = subprocess.run(["git", "-C", str(here), "status", "--porcelain", "--", "rl/src", "rl/looper"], capture_output=True, text=True, timeout=20)
        return "-".join(t[:20] for t in trees) + ("+dirty" if dirty.stdout.strip() else "")
    except (OSError, subprocess.SubprocessError):
        return ""
