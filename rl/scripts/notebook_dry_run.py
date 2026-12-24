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
    model_id=TINY, dtype="float32", bf16=False, fp16=False, use_cpu=True, gradient_checkpointing=False, lora_r=8, lora_alpha=8,
    per_device_train_batch_size=4, gradient_accumulation_steps=1, num_generations=4, max_completion_length=64,
    warmup_steps=1, chunk_minutes=0, eval_samples=1, eval_max_new_tokens=32, eval_batch_size=8, eval_limit=6,
    probe_vllm=False, smoke_steps=4, smoke_save_steps=2, smoke_kill_step=2, pilot_steps=2, pilot_learning_rates=[1e-5],
    steps=4, save_steps=2, use_vllm=False,
)


def cells() -> list[str]:
    nb = nbformat.read(NOTEBOOK, as_version=4)
    return [c.source for c in nb.cells if c.cell_type == "code"]


def run(scratch: Path, stage: str, gpu_name: str, gpu_mib: int = 40960, train_arm: str = "rl_v2", eval_arms: list[str] | None = None) -> dict:
    src = cells()
    mydrive, local = scratch / "MyDrive", scratch / "local"
    fake_bin = scratch / "bin"
    fake_bin.mkdir(parents=True, exist_ok=True)
    smi = fake_bin / "nvidia-smi"
    smi.write_text(
        "#!/bin/sh\n"
        f'case "$*" in *nounits*) echo "{gpu_name}, {gpu_mib}";; *) echo "{gpu_name}, {gpu_mib} MiB";; esac\n'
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
    ns["gpu"] = f"{gpu_name}, {gpu_mib} MiB"
    ns.update(PROFILE="auto", INSTALL_VLLM=True)
    exec("import re", ns)
    cell1_head = src[0].split("print(\"GPU:\", gpu)\n", 1)[1].split("os.environ[", 1)[0]
    exec(cell1_head, ns)  # the profile detection lines of cell 1
    cell2 = src[1].replace('f"/content/drive/MyDrive/{DRIVE_FOLDER}"', 'f"' + str(mydrive) + '/{DRIVE_FOLDER}"').replace("/content/overhear-rl-local", str(local))
    exec(cell2, ns)
    cell3 = "import importlib\n" + src[2].split("import importlib\n", 1)[1]
    ns["installed"] = "local"
    ns["ACTUAL_COMMIT"] = "d" * 40
    exec(cell3, ns)
    cell4 = src[3].replace(f'STAGE = "smoke"', f'STAGE = "{stage}"').replace('TRAIN_ARM = "rl_v2"', f'TRAIN_ARM = "{train_arm}"')
    # the tiny model and step counts go in after the profile is applied (the profile itself is exercised)
    cell4 = cell4.replace("# ---- which GPU each stage wants ----",
                          "PROFILE_CHECK = (cfg.model_id, cfg.dtype, cfg.fp16, cfg.use_vllm)\n"
                          "cfg = cfg.replace(**TINY_OVERRIDES, **({'eval_arms': EVAL_ARMS} if EVAL_ARMS else {}))\n"
                          "# ---- which GPU each stage wants ----")
    ns.update(TINY_OVERRIDES=TINY_OVERRIDES, EVAL_ARMS=eval_arms)
    exec(cell4, ns)
    exec(src[4], ns)  # run the stage
    exec(src[5], ns)  # results zip
    return {"zip": str(ns["zip_path"]), "result": ns["result"], "profile": ns["PROFILE"], "profile_check": ns["PROFILE_CHECK"]}


def main(scratch: Path) -> None:
    scratch.mkdir(parents=True, exist_ok=True)
    out = {}
    out["smoke"] = run(scratch / "a", "smoke", "NVIDIA L4", 23034)
    assert out["smoke"]["profile"] == "full" and out["smoke"]["profile_check"][0] == "Qwen/Qwen3.5-4B", out["smoke"]
    out["train"] = run(scratch / "b", "train", "NVIDIA A100-SXM4-40GB", 40960)
    out["eval"] = run(scratch / "c", "eval", "NVIDIA L4", 23034, eval_arms=["base", "honesty"])
    assert out["eval"]["result"]["returncode"] == 0, out["eval"]["result"]
    assert out["train"]["result"].get("done"), out["train"]["result"]
    # a T4 picks the fallback profile by itself: Qwen3.5-2B, fp16, no vLLM, its own Drive folder
    out["t4_smoke"] = run(scratch / "d", "smoke", "Tesla T4", 15360)
    assert out["t4_smoke"]["profile"] == "t4", out["t4_smoke"]
    assert out["t4_smoke"]["profile_check"] == ("Qwen/Qwen3.5-2B", "float16", True, False), out["t4_smoke"]
    assert "overhear-rl-t4" in out["t4_smoke"]["zip"], out["t4_smoke"]
    out["t4_pilot"] = run(scratch / "e", "pilot", "Tesla T4", 15360)  # the pilot does not demand an A100 on a T4
    assert all(s["returncode"] == 0 for s in out["t4_pilot"]["result"].values()), out["t4_pilot"]["result"]
    print("\nNOTEBOOK DRY RUN OK:", json.dumps({k: v["zip"] for k, v in out.items()}, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
