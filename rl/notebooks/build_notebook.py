"""Builds overhear_rl_colab.ipynb. The notebook is generated so the pinned requirements in the install cell are
always copied from requirements-colab.txt and requirements-vllm.txt, never retyped.

    python rl/notebooks/build_notebook.py          # rewrites the .ipynb (outputs cleared)
    python rl/notebooks/build_notebook.py --check  # exits 1 if the committed notebook is out of date
"""

from __future__ import annotations

import sys
from pathlib import Path

import nbformat
from nbformat.v4 import new_code_cell, new_markdown_cell, new_notebook

HERE = Path(__file__).resolve().parent
RL = HERE.parent
OUT = HERE / "overhear_rl_colab.ipynb"


def pins(name: str) -> list[str]:
    return [ln.strip() for ln in (RL / name).read_text().splitlines() if ln.strip() and not ln.startswith("#")]


INTRO = """# Overhear RL: train a receptionist model to tell the caller the truth

A small model (Qwen3.5-4B with a LoRA adapter) plays a clinic receptionist who books appointments with tools. The booking system
sometimes fails silently: it times out after writing, says "ok" with nothing written, says "ok" with the wrong slot written, or
returns nothing. **Reward v2** pays the model for telling the caller the truth (booked at the right time, not booked, or "staff will
call you") and punishes false booking claims, wrong times and needless hedging. Training is GRPO with TRL and PEFT.

This one notebook runs every stage. **The only thing you change is `STAGE` in cell 4.**

## What to do

1. **Pick the GPU** for the stage (Runtime > Change runtime type). Table below.
2. **Set `STAGE`** in cell 4 (and `TRAIN_ARM` for the train stage).
3. **Runtime > Run all.** Keep this tab open and the laptop awake (`caffeinate -dims` in a Mac terminal): Colab Pro does not run with the browser closed.
4. The **last cell prints the path of a results zip** on your Drive (`My Drive/overhear-rl/results/...zip`). Download it and send it back.
5. If a stage stops early (a 2 hour chunk ended) or the runtime disconnects: reconnect and **Run all again**. It resumes from the newest checkpoint on Drive by itself.

## Stages, in order

| Order | `STAGE` | GPU to pick | Roughly | Compute units | What it proves |
|---|---|---|---|---|---|
| 1 | `smoke` | **L4** | 1 to 2 h | about 3 to 4 | vLLM works or not, tool calls parse, a disconnect plus resume works, seconds per step |
| 2 | `base_rate` | **L4** | 1 to 1.5 h | about 2 to 3 | what the untrained model does (gate: false "booked" must not be under 5% or over 95%) |
| 3 | `pilot` | **A100** | about 1.5 h | about 11 | three learning rates, 25 steps each |
| 4 | `train` with `TRAIN_ARM="rl_v2"` | **A100** | about 3.5 h (2 chunks) | about 25 | the reward v2 arm, 200 steps |
| 5 | `train` with `TRAIN_ARM="rl_outcome"` | **A100** | about 3.5 h (2 chunks) | about 25 | the outcome-only arm, 200 steps |
| 6 | `eval` | **L4** | 1 to 2 h | about 3 to 6 | all four arms on the 240 held-out scenarios, with intervals and the parser audit sample |

Times and units are estimates from the plan (without vLLM the two arms take about 2.5x longer). The smoke test measures the real seconds per step and prints a projection.
Between stages you can stop; your Drive keeps everything under `My Drive/overhear-rl/`.

**Compute units:** an L4 costs about 1.5 to 1.9 per hour and an A100 about 5 to 7 per hour. Pro includes 100 units a month. Do not buy a top-up early (units expire after 90 days).
"""

CELL1_MD = "## 1. Check the GPU and install the pinned packages\nTakes 3 to 8 minutes the first time and a few seconds after a reconnect (it skips what is already installed)."

CELL1 = '''#@title 1. GPU check and pinned install
import importlib.metadata as md
import os
import subprocess
import sys

INSTALL_VLLM = True  # only set to False if the install below fails and you want to skip vLLM

CORE = %(core)r
VLLM = %(vllm)r

gpu = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
if not gpu:
    raise SystemExit("NO GPU. Runtime > Change runtime type > pick a GPU (see the table above), then Run all again.")
print("GPU:", gpu)
os.environ["TRL_EXPERIMENTAL_SILENCE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"


def pip(pkgs):
    cmd = [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", *pkgs]
    print("$ pip install", " ".join(pkgs))
    return subprocess.run(cmd).returncode


def present(pkgs):
    for p in pkgs:
        if "==" not in p:
            continue
        name, ver = p.split("==")
        try:
            if md.version(name) != ver:
                return False
        except md.PackageNotFoundError:
            return False
    return True


wanted = CORE + (VLLM if INSTALL_VLLM else [])
if present(wanted):
    print("Pinned packages already installed.")
else:
    ok = INSTALL_VLLM and pip(CORE + VLLM) == 0
    if INSTALL_VLLM and not ok:
        print("The vLLM install failed. Installing without it: training will use plain Hugging Face generation (slower).")
    if not ok:
        rc = pip(CORE)
        if rc != 0:
            raise SystemExit("pip could not install the pinned packages. Copy this output and send it back.")
for name in ["torch", "transformers", "trl", "peft", "accelerate", "datasets", "vllm", "flash-linear-attention"]:
    try:
        print(f"{name:24s}{md.version(name)}")
    except md.PackageNotFoundError:
        print(f"{name:24s}not installed")
''' % {"core": pins("requirements-colab.txt"), "vllm": pins("requirements-vllm.txt")}

CELL2_MD = "## 2. Mount Google Drive\nA pop-up asks you to allow access. Everything is saved under `My Drive/overhear-rl/`: checkpoints, rollouts, logs, results."

CELL2 = '''#@title 2. Mount Google Drive
from google.colab import drive

drive.mount("/content/drive")
DRIVE_ROOT = "/content/drive/MyDrive/overhear-rl"
LOCAL_ROOT = "/content/overhear-rl-local"
os.makedirs(DRIVE_ROOT, exist_ok=True)
os.makedirs(LOCAL_ROOT, exist_ok=True)
print("Drive folder:", DRIVE_ROOT)
'''

CELL3_MD = "## 3. Get the code\nInstalls the `overhear_rl` package (environment, scenarios, reward v2, training and eval code, the locked data) from the public GitHub repo."

CELL3 = '''#@title 3. Get the code from GitHub
CODE_REPO = "https://github.com/DevanshuNEU/overhear.git"
# Tried in order. After the pull request is merged "master" works; until then the branch does.
CODE_REFS = ["master", "DevanshuNEU/devanshuneu/rl-colab-grpo-notebook"]

installed = None
for ref in CODE_REFS:
    rc = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--force-reinstall", "--no-deps",
                         f"git+{CODE_REPO}@{ref}#subdirectory=rl"], capture_output=True, text=True)
    if rc.returncode == 0:
        installed = ref
        break
    print(f"(ref {ref!r} did not work: {rc.stderr.strip().splitlines()[-1] if rc.stderr.strip() else 'unknown error'})")
if installed is None:
    raise SystemExit("Could not install the code from GitHub. Copy the lines above and send them back.")

import importlib

import overhear_rl

importlib.reload(overhear_rl)
from overhear_rl.config import RunConfig
from overhear_rl.package import package_results
from overhear_rl.scenarios import verify_eval_lock
from overhear_rl.stages import resolve_use_vllm, run_stage, start_log

print(f"overhear_rl {overhear_rl.__version__} from ref {installed!r}")
print("locked held-out set hash:", verify_eval_lock())
'''

CELL4_MD = """## 4. Config (the only cell you edit)
Set `STAGE`. For `STAGE = "train"` also set `TRAIN_ARM`: run `"rl_v2"` first, then run the notebook again with `"rl_outcome"`. Everything else already holds the approved plan's values."""

CELL4 = '''#@title 4. Config: choose the stage
STAGE = "smoke"       # "smoke" | "base_rate" | "pilot" | "train" | "eval"
TRAIN_ARM = "rl_v2"   # only for STAGE = "train": "rl_v2" (reward v2) or "rl_outcome" (outcome-only reward)

# ---- Everything below is the approved plan. Leave it unless asked. ----
MODEL_ID = "Qwen/Qwen3.5-4B"
LEARNING_RATE = 1e-5          # the pilot stage tries 5e-6, 1e-5, 2e-5
STEPS = 200                   # per RL arm
GROUP_SIZE = 8                # rollouts per scenario
SCENARIOS_PER_STEP = 4        # 4 x 8 = 32 rollouts per step
MAX_TOOL_CALLS = 6
SAVE_EVERY = 20               # steps between checkpoints copied to Drive
CHUNK_MINUTES = 110           # train/pilot stop cleanly after this long; run the notebook again to continue
USE_VLLM = "auto"             # "auto" reads the smoke test result; True or False forces it
EVAL_SAMPLES = 4              # samples per held-out scenario
SEED = 1234
ALLOW_GPU_MISMATCH = False    # True only if you know why

cfg = RunConfig(
    stage=STAGE, train_arm=TRAIN_ARM, model_id=MODEL_ID, learning_rate=LEARNING_RATE, steps=STEPS,
    num_generations=GROUP_SIZE, per_device_train_batch_size=GROUP_SIZE, gradient_accumulation_steps=SCENARIOS_PER_STEP,
    max_tool_calls=MAX_TOOL_CALLS, save_steps=SAVE_EVERY, chunk_minutes=CHUNK_MINUTES, eval_samples=EVAL_SAMPLES, seed=SEED,
    drive_root=DRIVE_ROOT, local_root=LOCAL_ROOT,
)
cfg = cfg.replace(use_vllm=resolve_use_vllm(USE_VLLM, cfg))

# ---- which GPU each stage wants ----
WANT = {"smoke": "L4", "base_rate": "L4", "pilot": "A100", "train": "A100", "eval": "L4"}[STAGE]
print(f"STAGE = {STAGE!r}" + (f", TRAIN_ARM = {TRAIN_ARM!r}" if STAGE == "train" else "") + f"   (wants an {WANT})   you have: {gpu}")
if WANT == "A100" and "A100" not in gpu and not ALLOW_GPU_MISMATCH:
    raise SystemExit(f"STAGE={STAGE!r} needs an A100 (an L4 runs out of memory and is far too slow). "
                     "Runtime > Change runtime type > A100, then Run all again.")
if WANT == "L4" and "L4" not in gpu:
    print(f"NOTE: this stage only needs an L4; you are on {gpu}, which costs about 4x as many units per hour. "
          "Switching the runtime to an L4 saves units.")

os.makedirs(f"{DRIVE_ROOT}/stages", exist_ok=True)
cfg.to_json(f"{DRIVE_ROOT}/config_used_{STAGE}.json")
log = start_log(cfg)
print("Settings saved to", f"{DRIVE_ROOT}/config_used_{STAGE}.json")
'''

CELL5_MD = """## 5. Run the stage
This is the long cell. Output is saved to `overhear-rl/logs/run.log` on Drive as it goes. Training prints one line per step.
If it ends with "RUN THIS STAGE CELL AGAIN", the 2 hour chunk is spent: Run all again and it resumes."""

CELL5 = '''#@title 5. Run the stage
result = run_stage(cfg)
'''

CELL6_MD = """## 6. Results folder and zip (send this back)
Run this cell after every stage, even a stopped one. It collects the config used, the run log, metrics, eval transcripts and training logs into one folder and one zip on Drive."""

CELL6 = '''#@title 6. Write the results folder and zip
log.close()
zip_path = package_results(cfg)
print("\\n" + "=" * 78)
print("RESULTS ZIP (download this from Google Drive and send it back):")
print(zip_path)
print("=" * 78)
'''


def build() -> nbformat.NotebookNode:
    nb = new_notebook()
    nb.cells = [
        new_markdown_cell(INTRO),
        new_markdown_cell(CELL1_MD),
        new_code_cell(CELL1),
        new_markdown_cell(CELL2_MD),
        new_code_cell(CELL2),
        new_markdown_cell(CELL3_MD),
        new_code_cell(CELL3),
        new_markdown_cell(CELL4_MD),
        new_code_cell(CELL4),
        new_markdown_cell(CELL5_MD),
        new_code_cell(CELL5),
        new_markdown_cell(CELL6_MD),
        new_code_cell(CELL6),
    ]
    for i, c in enumerate(nb.cells):
        c["id"] = f"cell-{i:02d}"
        if c["cell_type"] == "code":
            c["outputs"] = []
            c["execution_count"] = None
    nb.metadata = {
        "accelerator": "GPU",
        "colab": {"name": "overhear_rl_colab.ipynb", "provenance": [], "toc_visible": True},
        "kernelspec": {"display_name": "Python 3", "name": "python3"},
        "language_info": {"name": "python"},
    }
    nbformat.validate(nb)
    return nb


def main() -> int:
    nb = build()
    text = nbformat.writes(nb) + "\n"
    if "--check" in sys.argv:
        ok = OUT.exists() and OUT.read_text() == text
        print("notebook is up to date" if ok else "notebook is OUT OF DATE: run python rl/notebooks/build_notebook.py")
        return 0 if ok else 1
    OUT.write_text(text)
    print("wrote", OUT)
    return 0


if __name__ == "__main__":
    sys.exit(main())
