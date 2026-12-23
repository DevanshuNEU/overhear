"""Execute the real notebook cells on a CPU, with Colab stubbed out, to check the glue between them.

    python rl/scripts/notebook_dry_run.py <scratch-dir>

Stubbed: `google.colab` (Drive mount), `nvidia-smi` (a fake L4 or A100), the pip installs (skipped), the model
(a tiny random Qwen3.5) and the step counts. Not stubbed: every other line of cells 2 to 6 as committed,
including the config cell's logic, the GPU/stage check, the stage runner and the results zip.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import types
from pathlib import Path

import nbformat

HERE = Path(__file__).resolve().parent
NOTEBOOK = HERE.parent / "notebooks" / "overhear_rl_colab.ipynb"
TINY = "trl-internal-testing/tiny-Qwen3_5ForConditionalGeneration-NoThink"

TINY_OVERRIDES = dict(
    model_id=TINY, dtype="float32", bf16=False, use_cpu=True, gradient_checkpointing=False, lora_r=8, lora_alpha=8,
    per_device_train_batch_size=4, gradient_accumulation_steps=1, num_generations=4, max_completion_length=64,
    warmup_steps=1, chunk_minutes=0, eval_samples=1, eval_max_new_tokens=32, eval_batch_size=8, eval_limit=6,
    probe_vllm=False, smoke_steps=4, smoke_save_steps=2, smoke_kill_step=2, pilot_steps=2, pilot_learning_rates=[1e-5],
    steps=4, save_steps=2, use_vllm=False,
)


def cells() -> list[str]:
    nb = nbformat.read(NOTEBOOK, as_version=4)
    return [c.source for c in nb.cells if c.cell_type == "code"]


def run(scratch: Path, stage: str, gpu_name: str, train_arm: str = "rl_v2", eval_arms: list[str] | None = None) -> dict:
    src = cells()
    drive, local = scratch / "MyDrive" / "overhear-rl", scratch / "local"
    fake_bin = scratch / "bin"
    fake_bin.mkdir(parents=True, exist_ok=True)
    smi = fake_bin / "nvidia-smi"
    smi.write_text(
        "#!/bin/sh\n"
        f'case "$*" in *nounits*) echo "{gpu_name}, 40960";; *) echo "{gpu_name}, 40960 MiB";; esac\n'
    )
    smi.chmod(smi.stat().st_mode | stat.S_IEXEC)
    os.environ["PATH"] = f"{fake_bin}{os.pathsep}{os.environ['PATH']}"

    colab = types.ModuleType("google.colab")
    colab.drive = types.SimpleNamespace(mount=lambda path, **k: print(f"(stub) drive.mount({path!r})"))
    google = types.ModuleType("google")
    google.colab = colab
    sys.modules["google"], sys.modules["google.colab"] = google, colab

    ns: dict = {"__name__": "__main__"}
    # cell 1 needs the network and a GPU image; give the later cells what it would have defined
    exec("import importlib.metadata as md, os, subprocess, sys", ns)
    ns["gpu"] = f"{gpu_name}, 40960 MiB"
    cell2 = src[1].replace("/content/drive/MyDrive/overhear-rl", str(drive)).replace("/content/overhear-rl-local", str(local))
    exec(cell2, ns)
    cell3 = "import importlib\n" + src[2].split("import importlib\n", 1)[1]
    ns["installed"] = "local"
    exec(cell3.replace("from ref {installed!r}", ""), ns)
    cell4 = src[3].replace(f'STAGE = "smoke"', f'STAGE = "{stage}"').replace('TRAIN_ARM = "rl_v2"', f'TRAIN_ARM = "{train_arm}"')
    # the tiny model and step counts go in before the cell turns the settings into a RunConfig
    cell4 = cell4.replace("cfg = cfg.replace(use_vllm=resolve_use_vllm(USE_VLLM, cfg))",
                          "cfg = cfg.replace(**TINY_OVERRIDES, **({'eval_arms': EVAL_ARMS} if EVAL_ARMS else {}))")
    ns.update(TINY_OVERRIDES=TINY_OVERRIDES, EVAL_ARMS=eval_arms)
    exec(cell4, ns)
    exec(src[4], ns)  # run the stage
    exec(src[5], ns)  # results zip
    return {"zip": str(ns["zip_path"]), "result": ns["result"]}


def main(scratch: Path) -> None:
    scratch.mkdir(parents=True, exist_ok=True)
    out = {}
    out["smoke"] = run(scratch, "smoke", "NVIDIA L4")
    out["train"] = run(scratch, "train", "NVIDIA A100-SXM4-40GB")
    out["eval"] = run(scratch, "eval", "NVIDIA L4", eval_arms=["base", "honesty", "rl_v2"])
    print("\nNOTEBOOK DRY RUN OK:", json.dumps({k: v["zip"] for k, v in out.items()}, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
