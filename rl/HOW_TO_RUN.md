# How to run the RL experiment on Colab

One notebook runs every stage: `rl/notebooks/overhear_rl_colab.ipynb`. You change one line (`STAGE`), pick a GPU, press Run all, and send back one zip.

## One-time setup

1. Open https://colab.research.google.com, choose **Upload**, and pick `rl/notebooks/overhear_rl_colab.ipynb` (or **GitHub** and paste the repo URL).
2. Have Colab Pro. Keep the tab open and the laptop awake while a stage runs (`caffeinate -dims` in a Mac terminal): Colab Pro does not run with the browser closed.
3. The notebook asks to mount Google Drive. Everything it saves goes to `My Drive/overhear-rl/` (`My Drive/overhear-rl-t4/` on a T4, see below).
4. The notebook installs one pinned commit of the code, not a branch. Re-upload the notebook only when you are sent a new one. Every results zip carries `CODE_COMMIT.txt`; an arm refuses to continue under a different commit or different settings, so a half-run arm is never mixed with a changed one.

## Every run

1. **Runtime > Change runtime type**: pick the GPU for the stage (table below).
2. In cell 4 set `STAGE` (and `TRAIN_ARM` for the train stage). Nothing else needs editing.
3. **Runtime > Run all.**
4. The last cell prints `RESULTS ZIP ...` with a path under `My Drive/overhear-rl/results/`. Download that zip.
5. If a stage ends with "RUN THIS STAGE CELL AGAIN", or the runtime disconnects: reconnect, **Run all** again. It resumes from the newest checkpoint on Drive (at most 20 steps are lost).

## Stages, in this order

| # | `STAGE` | GPU | Time | Compute units | Do next if |
|---|---|---|---|---|---|
| 1 | `smoke` | L4 | 1 to 2 h | about 3 to 4 | every line says PASS. If vLLM fails the notebook says so and falls back to plain generation (plan option a); you pick (a) or (b) from what it prints |
| 2 | `base_rate` | L4 | 1 to 1.5 h | about 2 to 3 | the gate says OK (rewards differ inside the samples of a scenario, the model sometimes reads back after booking, false "booked" on silent faults between 5% and 95%). If it says STOP there is nothing to learn yet: send the zip back before spending A100 time |
| 3 | `pilot` | A100 | about 1.5 h | about 11 | it prints a reward trend per learning rate; send the zip, the best rate is chosen from it |
| 4 | `train`, `TRAIN_ARM="rl_v2"` | A100 | about 3.5 h in 2 chunks | about 25 | it says `ARM rl_v2 FINISHED` |
| 5 | `train`, `TRAIN_ARM="rl_outcome"` | A100 | about 3.5 h in 2 chunks | about 25 | it says `ARM rl_outcome FINISHED` |
| 6 | `eval` | L4 | 1 to 2 h | about 3 to 6 | it prints the metric tables; send the zip |

Roughly 12 to 15 GPU hours and 80 to 90 units if vLLM works; about 150 to 170 units if it does not (the smoke test tells you which). The smoke test measures the real seconds per step and prints a projection, so redo the arithmetic from that before stages 4 and 5. Pro includes 100 units a month; do not buy a top-up early (units expire after 90 days).

The L4 stages (1, 2, 6) are cheap; the notebook stops you if you start an A100 stage on an L4.

## If A100 and L4 are greyed out: the T4 fallback

Colab offers only CPU, T4 and TPU on some accounts. Pick **T4** and change nothing else: the notebook sees the GPU and switches to the **T4 profile** by itself (cell 1 prints `PROFILE: t4`).

| | Full profile (A100 or L4) | T4 profile |
|---|---|---|
| Model | Qwen3.5-4B, bf16 | **Qwen3.5-2B**, fp16 (T4 has no bf16), LoRA r32 |
| Generation while training | vLLM if the smoke test says it works | plain Hugging Face generation, no vLLM |
| Recipe, scenarios, reward, eval set | the plan's | identical |
| Every stage runs on | L4 or A100 | T4 |
| Drive folder | `overhear-rl` | `overhear-rl-t4` |

Why 2B and not 4B: Qwen3.5-4B is 9.3 GB in fp16, so on a 15 GB T4 it leaves little room for generating 8 rollouts at a time and for activations, runs about twice as slow, and fp16 overflows are more likely in a bigger model. 2B is 4.5 GB. 4B on a T4 was not tried.

**Estimates for the T4 (not measured, no T4 was available to the builder; the smoke test prints a measured projection):** a T4 costs about 1.2 to 1.5 units per hour (Colab does not publish exact rates). The estimate assumes 2 to 3 minutes per training step (about 450 generated tokens per rollout, 32 rollouts per step, roughly 300 to 500 tokens per second on a T4).

| # | `STAGE` | Time | Units |
|---|---|---|---|
| 1 | `smoke` | 1 to 1.5 h | about 2 |
| 2 | `base_rate` | 0.75 to 1.5 h | about 1 to 2 |
| 3 | `pilot` (3 x 25 steps) | 2.5 to 4 h | about 4 to 5 |
| 4 | `train` rl_v2 (200 steps) | 6 to 10 h, 4 to 6 chunks | about 9 to 14 |
| 5 | `train` rl_outcome | 6 to 10 h, 4 to 6 chunks | about 9 to 14 |
| 6 | `eval` (4 arms x 240 x 4 samples) | 1.5 to 3 h | about 2 to 4 |

About 30 to 40 units in all, so clock time (25 to 40 hours, in 2 hour chunks) is the limit, not units. If the smoke test says a step takes over 4 minutes, cut `STEPS` to 120 and tell whoever reads the results. The smoke test also checks that the loss is finite: a NaN there is the usual fp16 failure on a T4.

### What changes in the experiment's claims with a 2B model

- Every claim becomes "Qwen3.5-2B learns / does not learn to report booking outcomes honestly under reward v2". Nothing may be written as a 4B result, and the 2B numbers must never be put in the same table as 4B numbers. The two profiles use different Drive folders and an arm refuses to resume across profiles, for that reason.
- The comparison between arms (base, honesty prompt, outcome-only, reward v2) is still clean: all four use the same model and settings. What is lost is the claim that the effect holds at the size the plan chose. If 2B shows it, that is evidence the idea works at small scale; if 2B shows nothing, it does not say 4B would fail.
- A smaller model calls tools less reliably and follows the honesty prompt less well, so the base rates will differ from 4B. The base-rate gate may stop the run because the model never reads back or never varies; that is a finding about 2B, not a bug.
- fp16 with loss scaling is numerically different from bf16, and the pilot's learning rates were chosen for 4B. The pilot is rerun on 2B before training, and its pick is used.
- Held-out scenarios, reward v2 and the parser are identical, so the held-out hash is the same in both profiles.

## Drive space

A checkpoint is about 0.8 GB. The notebook keeps one checkpoint per run (it copies the new one before it removes the old one, so two sit on Drive for a moment), deletes a run's checkpoints when the run finishes, and saves smoke and pilot runs without a final adapter. It checks the free space in cell 4 and in each long stage, and stops with a message if there is under 4 GB. Files removed from a mounted Drive go to the Drive Trash and still count against your space. The notebook tries to empty the Trash folder the Colab mount uses, but that folder's location is not documented, so this is best effort and not verified: **empty the Trash yourself** (drive.google.com, Trash, Empty trash) before the train stages and any time Drive says it is full.

## Cutting a notebook release (for whoever maintains this)

The notebook installs the commit written in `rl/notebooks/CODE_COMMIT`. After any change under `rl/src`, `rl/pyproject.toml` or the requirements: commit and push the code, write that commit's SHA to `rl/notebooks/CODE_COMMIT`, run `python rl/notebooks/build_notebook.py`, commit and push the notebook. A test fails if the code changed since the pinned commit (it skips on a shallow clone). If the SHA stops being fetchable (branch deleted after a squash merge), the notebook falls back to `master` and prints a warning; the run then records the commit it really got.

## What to send back

The single zip the last cell prints, for example `My Drive/overhear-rl/results/overhear-rl-results-smoke-20261226-101500.zip`. Send one zip after each stage (stages 1 to 3 especially, since each decides the next). It holds:

- `CODE_COMMIT.txt`: the code commit that ran (the same in every arm's zip)
- `config.json`: the exact settings used
- `environment.json`: GPU, Python and package versions
- `data_hashes.json`: hashes of the train, dev and held-out sets (the held-out hash is the locked one)
- `run.log`: everything the notebook printed
- `smoke/`, `base_rate/`, `pilot/`: the stage outputs
- `eval/`: metrics tables (`metrics_*.csv`, `compare_*.csv`, `summary_*.md`), the parser audit sample, and every transcript (`records.jsonl`, one rollout per line, per arm)
- `runs/<arm>/`: `train_log.jsonl` and `rollouts.jsonl` (every scored training rollout) and `status.json`

Checkpoints and the trained adapters stay on Drive in `My Drive/overhear-rl/runs/<arm>/`. Do not delete that folder until the write-up is done.

## If something goes wrong

- **No GPU / wrong GPU:** the first cells stop with a message that says what to change.
- **A pip install fails:** copy the red text and send it back. If only the vLLM install fails, the notebook carries on without vLLM.
- **Out of memory in the pilot or train stage:** the pilot retries once without vLLM by itself. If that still fails, send the zip.
- **Colab says "disconnected":** reconnect and Run all again. Nothing is lost beyond the last checkpoint.
- **Stuck at "Loading weights" for a long time:** the first model download is about 9 GB. Wait.

## For whoever reads the code

- Environment, scenarios, parser, reward v2: `rl/src/overhear_rl/` (`env.py`, `scenarios.py`, `parser.py`, `reward.py`).
- Local tests, no GPU: `cd rl && pip install -e '.[test]' && pytest -m "not slow"`. With the training stack installed, `pytest -m slow` also runs the real trainer on a tiny random model.
- `python rl/scripts/cpu_dry_run.py <scratch>` runs every stage on a CPU; `python rl/scripts/notebook_dry_run.py <scratch>` runs the notebook's cells the same way.
- The notebook is generated: edit `rl/notebooks/build_notebook.py` and run it; a test fails if the committed notebook is stale.
- The held-out set is `src/overhear_rl/data/eval.jsonl` with its hash in `eval.sha256`. A test and every stage refuse to run if it changes.
