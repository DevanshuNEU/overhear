"""One config object for every stage. The notebook's config cell fills it in and writes it to JSON; every
subprocess reads that JSON, so what ran is exactly what the results zip records."""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path

STAGES = ("smoke", "base_rate", "pilot", "train", "eval")
ARMS = ("base", "honesty", "rl_outcome", "rl_v2")  # the four arms of the plan


@dataclass
class RunConfig:
    # --- what to run
    stage: str = "smoke"
    train_arm: str = "rl_v2"  # for STAGE=train: rl_v2 (reward v2) or rl_outcome (outcome-only reward)
    eval_arms: list[str] = field(default_factory=lambda: list(ARMS))

    # --- model
    model_id: str = "Qwen/Qwen3.5-4B"
    dtype: str = "bfloat16"
    lora_r: int = 32
    lora_alpha: int = 32

    # --- GRPO settings from the plan
    learning_rate: float = 1e-5
    warmup_steps: int = 10
    steps: int = 200
    per_device_train_batch_size: int = 8
    gradient_accumulation_steps: int = 4  # 8 x 4 = 32 rollouts = 4 scenarios x group of 8
    num_generations: int = 8
    epsilon: float = 0.2
    epsilon_high: float = 0.28
    beta: float = 0.0
    loss_type: str = "dapo"
    mask_truncated_completions: bool = True
    max_tool_calls: int = 6
    max_completion_length: int = 1536
    temperature: float = 1.0
    enable_thinking: bool = False
    seed: int = 1234

    # --- speed and memory
    use_vllm: bool = False  # the smoke stage decides this and writes it back
    vllm_gpu_memory_utilization: float = 0.3
    vllm_max_model_length: int = 4096
    gradient_checkpointing: bool = True
    bf16: bool = True
    fp16: bool = False  # the T4 has no bf16: weights in float16, adapters in float32, loss scaling on
    profile: str = "full"  # "full" (A100 or L4, Qwen3.5-4B in bf16) or "t4" (Qwen3.5-2B in fp16); see PROFILES
    use_cpu: bool = False

    # --- checkpoints and chunks
    save_steps: int = 20
    keep_last_checkpoints: int = 1  # a checkpoint is about 0.8 GB; Drive Trash keeps what we delete
    save_final: bool = True  # False for smoke and pilot runs: they only need their logs
    chunk_minutes: float = 110.0  # stop cleanly after this long so a 2 hour session never dies mid-step
    kill_after_save_step: int = 0  # smoke test only: hard-exit after saving this step, to prove resume

    # --- eval
    eval_samples: int = 4
    eval_max_new_tokens: int = 512
    eval_batch_size: int = 32
    eval_limit: int = 0  # 0 = every scenario; a small number is for CPU dry runs only
    dev_scenarios: int = 120  # base_rate stage
    probe_vllm: bool = True  # smoke stage: test vLLM in a subprocess before choosing use_vllm
    smoke_steps: int = 12
    smoke_save_steps: int = 5
    smoke_kill_step: int = 10  # the smoke test "disconnects" after saving this step, then resumes
    pilot_steps: int = 25
    pilot_learning_rates: list[float] = field(default_factory=lambda: [5e-6, 1e-5, 2e-5])
    include_adapters_in_zip: bool = False

    # --- paths (set by the notebook; defaults suit local dry runs)
    drive_root: str = "/content/drive/MyDrive/overhear-rl"
    local_root: str = "/content/overhear-rl-local"
    run_name: str = ""  # sub folder for this training run, e.g. rl_v2 or pilot-lr1e-05
    data_dir: str = ""  # "" = the data committed in the package repo
    code_commit: str = ""  # the git commit of the installed code; the notebook fills it, every results zip records it

    def to_json(self, path: str | Path | None = None) -> str:
        s = json.dumps(asdict(self), indent=2, sort_keys=True)
        if path:
            Path(path).parent.mkdir(parents=True, exist_ok=True)
            Path(path).write_text(s + "\n")
        return s

    @classmethod
    def from_json(cls, path: str | Path) -> "RunConfig":
        raw = json.loads(Path(path).read_text())
        known = {f.name for f in fields(cls)}
        return cls(**{k: v for k, v in raw.items() if k in known})

    def replace(self, **kw) -> "RunConfig":
        d = asdict(self)
        d.update(kw)
        return RunConfig(**d)

    # --- derived paths
    @property
    def run_drive_dir(self) -> Path:
        return Path(self.drive_root) / "runs" / (self.run_name or self.train_arm)

    @property
    def run_local_dir(self) -> Path:
        return Path(self.local_root) / "runs" / (self.run_name or self.train_arm)

    @property
    def reward_variant(self) -> str:
        return "outcome_only" if self.train_arm == "rl_outcome" else "v2"


# --------------------------------------------------------------------------- hardware profiles

# "full" is the approved plan: Qwen3.5-4B, bf16, vLLM where it works. "t4" is the fallback for a Colab that only
# offers a T4 (16 GB, no bf16): a smaller model of the same family, fp16, plain Hugging Face generation. The two
# are different experiments (see HOW_TO_RUN), so they never share a Drive folder.
PROFILES: dict[str, dict] = {
    "full": {},
    "t4": dict(
        model_id="Qwen/Qwen3.5-2B", dtype="float16", bf16=False, fp16=True, use_vllm=False, probe_vllm=False,
        eval_batch_size=16, profile="t4",
    ),
}
SMALL_GPU = re.compile(r"\b(?:T4|V100|P100|K80|P4)\b")


def profile_for_gpu(name: str, memory_mib: int | None) -> str:
    """"t4" for a GPU without bf16 or with under 20 GB; "full" for an L4, A100, H100 or anything bigger."""
    if SMALL_GPU.search((name or "").upper()):
        return "t4"
    if memory_mib is not None and memory_mib < 20000:
        return "t4"
    return "full"


def apply_profile(cfg: RunConfig, profile: str) -> RunConfig:
    if profile not in PROFILES:
        raise ValueError(f"profile must be one of {list(PROFILES)}, got {profile!r}")
    return cfg.replace(**{**PROFILES[profile], "profile": profile})
