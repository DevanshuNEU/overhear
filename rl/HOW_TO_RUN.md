# How to run the RL experiment on Colab

One notebook runs every stage: `rl/notebooks/overhear_rl_colab.ipynb`. You change one line (`STAGE`), pick a GPU, press Run all, and send back one zip.

## One-time setup

1. Open https://colab.research.google.com, choose **Upload**, and pick `rl/notebooks/overhear_rl_colab.ipynb` (or **GitHub** and paste the repo URL).
2. Have Colab Pro. Keep the tab open and the laptop awake while a stage runs (`caffeinate -dims` in a Mac terminal): Colab Pro does not run with the browser closed.
3. The notebook asks to mount Google Drive. Everything it saves goes to `My Drive/overhear-rl/`.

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
| 2 | `base_rate` | L4 | 1 to 1.5 h | about 2 to 3 | the gate says OK (false "booked" on silent faults between 5% and 95%). If it says STOP, send the zip back before spending A100 time |
| 3 | `pilot` | A100 | about 1.5 h | about 11 | it prints a reward trend per learning rate; send the zip, the best rate is chosen from it |
| 4 | `train`, `TRAIN_ARM="rl_v2"` | A100 | about 3.5 h in 2 chunks | about 25 | it says `ARM rl_v2 FINISHED` |
| 5 | `train`, `TRAIN_ARM="rl_outcome"` | A100 | about 3.5 h in 2 chunks | about 25 | it says `ARM rl_outcome FINISHED` |
| 6 | `eval` | L4 | 1 to 2 h | about 3 to 6 | it prints the metric tables; send the zip |

Roughly 12 to 15 GPU hours and 80 to 90 units if vLLM works; about 150 to 170 units if it does not (the smoke test tells you which). The smoke test measures the real seconds per step and prints a projection, so redo the arithmetic from that before stages 4 and 5. Pro includes 100 units a month; do not buy a top-up early (units expire after 90 days).

The L4 stages (1, 2, 6) are cheap; the notebook stops you if you start an A100 stage on an L4.

## What to send back

The single zip the last cell prints, for example `My Drive/overhear-rl/results/overhear-rl-results-smoke-20261226-101500.zip`. Send one zip after each stage (stages 1 to 3 especially, since each decides the next). It holds:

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
