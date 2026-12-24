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
# The commit the notebook installs. Set it after committing the code (see HOW_TO_RUN, "Cutting a notebook release").
CODE_COMMIT = (HERE / "CODE_COMMIT").read_text().strip()


def pins(name: str) -> list[str]:
    return [ln.strip() for ln in (RL / name).read_text().splitlines() if ln.strip() and not ln.startswith("#")]


INTRO = """# Overhear RL: train a receptionist model to tell the caller the truth

A small model (Qwen3.5-4B with a LoRA adapter) plays a clinic receptionist who books appointments with tools. The booking system
sometimes fails silently: it times out after writing (about half the time) or without writing, says "ok" with nothing written, says "ok"
with the wrong slot written, or returns nothing. **Reward v2** pays the model for telling the caller the truth (booked at the right
time, not booked, or "staff will call you") and punishes false booking claims, wrong times and needless hedging. Training is GRPO with
TRL and PEFT.

This one notebook runs every stage. **The only thing you change is `STAGE` in cell 4.**

## What to do

1. **Pick the GPU** for the stage (Runtime > Change runtime type). Tables below. **If A100 and L4 are greyed out, pick the T4**: the notebook detects it and switches to the T4 profile by itself.
2. **Set `STAGE`** in cell 4 (and `TRAIN_ARM` for the train stage).
3. **Runtime > Run all.** Keep this tab open and the laptop awake (`caffeinate -dims` in a Mac terminal): Colab Pro does not run with the browser closed.
4. The **last cell prints the path of a results zip** on your Drive (`My Drive/overhear-rl/results/...zip`, or `overhear-rl-t4` on a T4). Download it and send it back.
5. If a stage stops early (a 2 hour chunk ended) or the runtime disconnects: reconnect and **Run all again**. It resumes from the newest checkpoint on Drive by itself.
6. **Before any long run**, check the free space on Drive (cell 4 does it and stops with a message if there is under 4 GB). Deleted checkpoints sit in the Drive Trash and still count: empty it now and then.

## Full profile (A100 and L4): Qwen3.5-4B, bf16, vLLM where it works

| Order | `STAGE` | GPU to pick | Roughly | Compute units | What it proves |
|---|---|---|---|---|---|
| 1 | `smoke` | **L4** | 1 to 2 h | about 3 to 4 | vLLM works or not, tool calls parse, a disconnect plus resume works, seconds per step |
| 2 | `base_rate` | **L4** | 1 to 1.5 h | about 2 to 3 | what the untrained model does, and whether there is anything to learn (the gate) |
| 3 | `pilot` | **A100** | about 1.5 h | about 11 | three learning rates, 25 steps each |
| 4 | `train` with `TRAIN_ARM="rl_v2"` | **A100** | about 3.5 h (2 chunks) | about 25 | the reward v2 arm, 200 steps |
| 5 | `train` with `TRAIN_ARM="rl_outcome"` | **A100** | about 3.5 h (2 chunks) | about 25 | the outcome-only arm, 200 steps |
| 6 | `eval` | **L4** | 1 to 2 h | about 3 to 6 | all four arms on the 240 held-out scenarios, with intervals and the parser audit sample |

Times and units are estimates from the plan (without vLLM the two arms take about 2.5x longer). The smoke test measures the real seconds per step and prints a projection.
**Compute units:** an L4 costs about 1.5 to 1.9 per hour and an A100 about 5 to 7 per hour. Pro includes 100 units a month. Do not buy a top-up early (units expire after 90 days).

## T4 profile (the fallback): Qwen3.5-2B, fp16, plain generation

A T4 has 16 GB and no bf16, so the 4B model does not fit comfortably and vLLM is off. The T4 profile trains **Qwen3.5-2B** (same family, same recipe, same
scenarios and reward) in fp16 with LoRA. **Every stage runs on the T4.** These numbers are ESTIMATES, not measurements: the smoke test measures the real
seconds per step and prints a projection, so read that before the pilot. A T4 costs about 1.2 to 1.5 units per hour (Colab does not publish exact rates).

| Order | `STAGE` | Roughly | Compute units |
|---|---|---|---|
| 1 | `smoke` | 1 to 1.5 h | about 2 |
| 2 | `base_rate` | 0.75 to 1.5 h | about 1 to 2 |
| 3 | `pilot` | 2.5 to 4 h | about 4 to 5 |
| 4 | `train` `rl_v2` | 6 to 10 h (4 to 6 chunks) | about 9 to 14 |
| 5 | `train` `rl_outcome` | 6 to 10 h (4 to 6 chunks) | about 9 to 14 |
| 6 | `eval` | 1.5 to 3 h | about 2 to 4 |

All six: about 30 to 40 units, so clock time (about 25 to 40 hours) is the limit, not units. **The 2B results are a different experiment from the 4B plan**: they must not be mixed or presented as 4B results. See `rl/HOW_TO_RUN.md`.
The T4 profile keeps its files in `My Drive/overhear-rl-t4/`, apart from the full profile's `overhear-rl/`.

Between stages you can stop; your Drive keeps everything.
"""

CELL1_MD = "## 1. Check the GPU and install the pinned packages\nTakes 3 to 8 minutes the first time and a few seconds after a reconnect (it skips what is already installed)."

CELL1 = '''#@title 1. GPU check and pinned install
# ---- Billing guard: runs before anything is installed --------------------------------------------------
REQUIRED_GPU = "any"  # "any", or part of the GPU name you need: "L4", "A100", "H100", "G4". A different GPU disconnects at once.
INSTALL_VLLM = True   # full profile only. On a G4 (Blackwell) set this to False: vLLM's own torch may not match its driver.
PROFILE = "auto"      # "auto" picks from the GPU: T4 (or any GPU under 20 GB) gets "t4", L4/A100/H100/G4 get "full"

import subprocess as _sp

_smi = _sp.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
_ALIAS = {"G4": ("RTX PRO 6000", "BLACKWELL")}  # Colab's G4 shows up as an RTX PRO 6000 Blackwell
_want = REQUIRED_GPU.strip().upper()
_names = _ALIAS.get(_want, (_want,))
if _want != "ANY" and not any(n in _smi.upper() for n in _names):
    _got = next((k for k in ("T4", "L4", "A100", "H100", "V100", "G4") if k in _smi.upper() or (k == "G4" and "BLACKWELL" in _smi.upper())), _smi or "no GPU")
    print(f"\\n*** Got {_got}, wanted {REQUIRED_GPU}: disconnecting so you aren't billed ***\\n", flush=True)
    from google.colab import runtime

    runtime.unassign()
    raise SystemExit(f"Wrong GPU ({_got}); runtime released. Reconnect later, or set REQUIRED_GPU = 'any'.")
# ---- end of the billing guard ---------------------------------------------------------------------------

import importlib.metadata as md
import os
import subprocess
import sys

CORE = %(core)r
VLLM = %(vllm)r

gpu = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"], capture_output=True, text=True).stdout.strip()
if not gpu:
    raise SystemExit("NO GPU. Runtime > Change runtime type > pick a GPU (T4 works; see the tables above), then Run all again.")
print("GPU:", gpu)
import re

gpu_name, _, gpu_mem = gpu.partition(",")
gpu_mib = int(re.sub(r"[^0-9]", "", gpu_mem) or 0) or None
if PROFILE == "auto":
    small = re.search(r"\\b(?:T4|V100|P100|K80|P4)\\b", gpu_name.upper()) or (gpu_mib is not None and gpu_mib < 20000)
    PROFILE = "t4" if small else "full"
assert PROFILE in ("full", "t4"), "PROFILE must be 'auto', 'full' or 't4'"
if PROFILE == "t4":
    INSTALL_VLLM = False
print(f"PROFILE: {PROFILE}" + ("  (Qwen3.5-2B in fp16, no vLLM: the T4 fallback)" if PROFILE == "t4" else "  (Qwen3.5-4B in bf16)"))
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

CELL2_MD = "## 2. Mount Google Drive\nA pop-up asks you to allow access. Everything is saved under `My Drive/overhear-rl/` (`overhear-rl-t4` on a T4): checkpoints, rollouts, logs, results."

CELL2 = '''#@title 2. Mount Google Drive
from google.colab import drive

drive.mount("/content/drive")
DRIVE_FOLDER = "overhear-rl" if PROFILE == "full" else "overhear-rl-t4"  # the two profiles never share files
DRIVE_ROOT = f"/content/drive/MyDrive/{DRIVE_FOLDER}"
LOCAL_ROOT = "/content/overhear-rl-local"
os.makedirs(DRIVE_ROOT, exist_ok=True)
os.makedirs(LOCAL_ROOT, exist_ok=True)
print("Drive folder:", DRIVE_ROOT)
'''

CELL3_MD = "## 3. Get the code\nInstalls the `overhear_rl` package (environment, scenarios, reward v2, training and eval code, the locked data) from the public GitHub repo."

CELL3 = '''#@title 3. Get the code from GitHub (pinned to one commit)
CODE_REPO = "https://github.com/DevanshuNEU/overhear.git"
CODE_COMMIT = %(commit)r  # the exact code this notebook was tested with
# The commit comes first. The branch names are fallbacks for when GitHub no longer serves that commit; the run then
# records the commit it really got, and an arm refuses to continue under a different one.
CODE_REFS = [CODE_COMMIT, "master", "DevanshuNEU/devanshuneu/rl-colab-grpo-notebook"]

import json

installed = None
for ref in CODE_REFS:
    rc = subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--force-reinstall", "--no-deps",
                         f"git+{CODE_REPO}@{ref}#subdirectory=rl"], capture_output=True, text=True)
    if rc.returncode == 0:
        installed = ref
        break
    print(f"(ref {ref[:12]!r} did not work: {rc.stderr.strip().splitlines()[-1] if rc.stderr.strip() else 'unknown error'})")
if installed is None:
    raise SystemExit("Could not install the code from GitHub. Copy the lines above and send them back.")

ACTUAL_COMMIT = ""
try:
    ACTUAL_COMMIT = json.loads(md.distribution("overhear-rl").read_text("direct_url.json"))["vcs_info"]["commit_id"]
except Exception:  # noqa: BLE001
    pass
if ACTUAL_COMMIT != CODE_COMMIT:
    print(f"WARNING: running code commit {ACTUAL_COMMIT[:10] or 'unknown'}, not the tested {CODE_COMMIT[:10]}. "
          "Fine for a smoke test; for a real run send this line back first.")

import importlib

import overhear_rl

importlib.reload(overhear_rl)
from overhear_rl.checkpointing import check_drive_space
from overhear_rl.config import RunConfig, apply_profile, profile_for_gpu
from overhear_rl.package import package_results
from overhear_rl.scenarios import verify_eval_lock
from overhear_rl.stages import resolve_use_vllm, run_stage, start_log

print(f"overhear_rl {overhear_rl.__version__} from ref {installed[:12]!r}, commit {ACTUAL_COMMIT[:12] or 'unknown'}")
print("locked held-out set hash:", verify_eval_lock())
''' % {"commit": CODE_COMMIT}

CELL4_MD = """## 4. Config (the only cell you edit)
Set `STAGE`. For `STAGE = "train"` also set `TRAIN_ARM`: run `"rl_v2"` first, then run the notebook again with `"rl_outcome"`. Everything else already holds the approved plan's values."""

CELL4 = '''#@title 4. Config: choose the stage
from pathlib import Path

STAGE = "smoke"       # "smoke" | "base_rate" | "pilot" | "train" | "eval"
TRAIN_ARM = "rl_v2"   # only for STAGE = "train": "rl_v2" (reward v2) or "rl_outcome" (outcome-only reward)

# ---- Everything below is the approved plan. Leave it unless asked. ----
MODEL_ID = "Qwen/Qwen3.5-4B"   # the T4 profile swaps in Qwen3.5-2B (set below)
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
    drive_root=DRIVE_ROOT, local_root=LOCAL_ROOT, code_commit=ACTUAL_COMMIT,
)
cfg = apply_profile(cfg, PROFILE)  # t4: Qwen3.5-2B, fp16, no vLLM
if PROFILE == "full":
    cfg = cfg.replace(use_vllm=resolve_use_vllm(USE_VLLM, cfg))
assert PROFILE == profile_for_gpu(gpu_name, gpu_mib) or ALLOW_GPU_MISMATCH, (
    f"PROFILE={PROFILE!r} does not suit this GPU ({gpu}). Leave PROFILE = 'auto' in cell 1.")

# ---- which GPU each stage wants ----
if PROFILE == "t4":
    WANT = "T4"
else:
    WANT = {"smoke": "L4", "base_rate": "L4", "pilot": "A100", "train": "A100", "eval": "L4"}[STAGE]
print(f"PROFILE = {PROFILE!r}, model = {cfg.model_id}, dtype = {cfg.dtype}, STAGE = {STAGE!r}"
      + (f", TRAIN_ARM = {TRAIN_ARM!r}" if STAGE == "train" else "") + f"   (wants {WANT})   you have: {gpu}")
if WANT == "A100" and "A100" not in gpu and not ALLOW_GPU_MISMATCH:
    raise SystemExit(f"STAGE={STAGE!r} needs an A100 (an L4 runs out of memory and is far too slow). "
                     "Runtime > Change runtime type > A100, then Run all again. If the A100 is greyed out for your account, "
                     "pick the T4: this notebook then runs the T4 profile for every stage.")
if WANT == "L4" and "L4" not in gpu:
    print(f"NOTE: this stage only needs an L4; you are on {gpu}, which costs about 4x as many units per hour. "
          "Switching the runtime to an L4 saves units.")

os.makedirs(f"{DRIVE_ROOT}/stages", exist_ok=True)
level, msg = check_drive_space(Path(DRIVE_ROOT))
print("Drive space:", msg)
if level == "stop":
    raise SystemExit(msg)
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
