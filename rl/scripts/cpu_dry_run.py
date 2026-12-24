"""Run every stage of the notebook on a CPU with a tiny random Qwen3.5, as a wiring check.

    python rl/scripts/cpu_dry_run.py <scratch-dir>

Nothing here says anything about model quality: the tiny model emits noise. It proves the stages, the TRL
environment_factory path, the Drive checkpoint and resume logic, eval, metrics and packaging all run.
Needs the training stack (torch, transformers, trl, peft, datasets, pillow, torchvision).
"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from overhear_rl.config import RunConfig  # noqa: E402
from overhear_rl.package import package_results  # noqa: E402
from overhear_rl.stages import run_stage, start_log  # noqa: E402

TINY = "trl-internal-testing/tiny-Qwen3_5ForConditionalGeneration-NoThink"


def tiny_config(root: Path, **kw) -> RunConfig:
    return RunConfig(
        model_id=TINY, dtype="float32", bf16=False, use_cpu=True, gradient_checkpointing=False, lora_r=8, lora_alpha=8,
        per_device_train_batch_size=4, gradient_accumulation_steps=1, num_generations=4, max_completion_length=96,
        warmup_steps=1, chunk_minutes=0, eval_samples=1, eval_max_new_tokens=48, eval_batch_size=8, eval_limit=12,
        probe_vllm=False, smoke_steps=6, smoke_save_steps=2, smoke_kill_step=4, pilot_steps=2,
        pilot_learning_rates=[1e-5, 2e-5], steps=4, save_steps=2,
        drive_root=str(root / "drive"), local_root=str(root / "local"), **kw,
    )


def main(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    base = tiny_config(root)
    tee = start_log(base)
    problems: list[str] = []
    try:
        smoke = run_stage(base.replace(stage="smoke"))
        # a random tiny model cannot make a tool call, so that one check is expected to fail here
        problems += [f"smoke {k}" for k, v in smoke["checks"].items() if not v["ok"] and k != "tool_calls_parse"]
        br = run_stage(base.replace(stage="base_rate", eval_arms=["base", "honesty"]))
        if br["returncode"] != 0:
            problems.append("base_rate eval crashed")
        pilot = run_stage(base.replace(stage="pilot"))
        problems += [f"{n} rc={s['returncode']}" for n, s in pilot.items() if s["returncode"] != 0]
        for arm in ("rl_v2", "rl_outcome"):
            st = run_stage(base.replace(stage="train", train_arm=arm))
            if not st.get("done"):
                problems.append(f"train {arm} did not finish")
        ev = run_stage(base.replace(stage="eval", eval_arms=["base", "honesty", "rl_outcome", "rl_v2"]))
        if ev["returncode"] != 0:
            problems.append("eval crashed")
    finally:
        tee.close()
    zip_path = package_results(base.replace(stage="eval"))
    names = zipfile.ZipFile(zip_path).namelist()
    print("\nZIP:", zip_path, f"({len(names)} files)")
    print(json.dumps(sorted({n.split('/')[1] if n.count('/') > 1 else n for n in names}), indent=1))
    if problems:
        print("\nDRY RUN FAILED:", problems)
        sys.exit(1)
    print("\nDRY RUN OK")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
