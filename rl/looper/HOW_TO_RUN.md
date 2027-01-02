# Running the experiment on Looper

The same experiment as the Colab notebook (Qwen3.5-4B, LoRA rank 32, GRPO on the receptionist environment, reward v2 and the outcome-only variant, a fresh locked 800-call primary eval set and the older locked 240 as a secondary set), trained on Goaly's Looper instead of a Colab GPU. This folder is the Looper runner. The Colab notebook is untouched.

## What runs where

Looper only samples tokens and trains on the data it is sent. The environment (the four tools and the true calendar), the claim parser and reward v2 all run on this computer, in this process, as the same Python code the Colab runner uses (`overhear_rl`). Looper never sees a scenario, the calendar or the verifier: only token ids and one reward number per call. Keep this computer awake and online while a stage runs: Looper ends a session it has not heard from for 60 seconds (`run.sh` uses `caffeinate` for that).

## One-time setup

1. In the Looper portal (https://looper.goaly.ai), open **API Keys** and create a key.
2. Put it, alone on one line, in `~/.config/goaly/api_key` and run `chmod 600 ~/.config/goaly/api_key`. Or export `LOOPER_API_KEY` instead. The runner reads the key from memory only and never writes it to a config, log, status file or results zip.
3. Optional: `export LOOPER_PROJECT=<name>` (default `overhear-rl`).

## Commands

Run from the repository root. The first run builds a virtual environment (Python 3.12 or newer) and installs the pinned SDK.

| Command | What it does | Spends credits |
|---|---|---|
| `rl/looper/run.sh check` | key found, session opens, tokenizer loads, prompt size | no |
| `rl/looper/run.sh smoke` | check, 16 base calls, 12 training steps with a simulated disconnect and a resume, 16 calls on the saved adapter, then prints the whole plan's cost in tokens | yes, a little |
| `rl/looper/run.sh base_rate` | 120 dev scenarios x 4 samples for `base` and `honesty`, then the gate: is there anything to learn | yes |
| `rl/looper/run.sh pilot` | three 25-step runs at 4e-5, 8e-5, 1.6e-4, each adapter sampled on 60 dev scenarios, then a stable / unstable verdict per rate (an instability check, not a score) | yes |
| `rl/looper/run.sh train --arm rl_v2 --seed 1` | 200 steps of reward v2, run name `rl_v2-s1`; seeds 1, 2, 3 | yes |
| `rl/looper/run.sh train --arm rl_outcome --seed 1` | 200 steps of the outcome-only reward, run name `rl_outcome-s1`; exploratory | yes |
| `rl/looper/run.sh eval` | the primary set (400 silent-fault calls and 400 clean twins) x 4 samples for base, honesty and every finished seeded run, then the pre-registered analysis | yes |
| `rl/looper/run.sh eval --eval-split eval` | the same arms on the secondary locked 240 | yes |
| `python -m overhear_looper analyze` | redo the analysis from the stored records: contrasts, guardrails, per-run sensitivity, blind-audit sheet, and the audit verdict (CONFIRMED or UNCONFIRMED) when the grader files are in `<root>/audit/labels` | no |
| `python -m overhear_looper analyze --split eval` | the secondary report (240 calls): standard tables, no decision | no |

The plan, the decision rules and the stopping rules are in `rl/PREREGISTRATION.md`. It was committed before the pilot.

Useful options: `--steps N`, `--lr X`, `--eval-samples N`, `--eval-limit N` (a cheap trial on a stratified spread: every fault type, write and no write; monitoring only, never used to choose anything), `--eval-arms base,honesty,rl_v2-s1`, `--eval-split primary|eval|dev`, `--seed N`, `--root DIR`, `--project NAME`.

Results stay on this computer under `~/overhear-rl-looper`. Every stage except `check` ends by building the same results zip as the Colab runner, at `~/overhear-rl-looper/results/overhear-rl-results-<stage>-<time>.zip`, with two extra files: `looper.json` (SDK versions, project, checkpoint names) and `usage.json` (billed tokens by stage and arm). Send the zip back.

## If it stops

Run the same command again. `train` saves a state checkpoint every 10 steps and starts a new Looper run from the newest one, at that step, with the same scenarios in the same order. It refuses to continue if a setting or the code commit changed since the run started. `eval` and `base_rate` only run the (scenario, sample) pairs still missing.

## Cost

Looper bills tokens: trained tokens (every token of every datum), prompt tokens (counted once per request, with the cached share reported apart) and generated tokens. Prices are not published in the docs. The smoke stage measures real token counts and prints the whole plan in tokens; to get dollars, note the credit balance in the portal before and after smoke and divide the spend by the smoke run's tokens. Estimated whole plan from measured token counts: about 17M trained, 55M prompt, 4M generated, or 76M tokens in all, which fits $200 if the average price is under about $2.60 per million tokens.

## Where it differs from the Colab runner

- **Learning rate.** Looper documents 8e-5 for LoRA RL (its optimizer is AdamW with clipping at 1.0); the Colab run used 1e-5 under TRL. The pilot brackets 8e-5. The two backends are different experiments in this one respect and their numbers should not be pooled.
- **Cut-off calls.** Colab masks a truncated call's loss but keeps its reward in the group's advantage. Here a call cut off by the token limit leaves its group; a group left with fewer than two calls is skipped.
- **No sampling seed.** Looper's sampler takes none, so a rerun draws new samples.
- **Different inference engine** (Looper's, not Hugging Face generate). Same prompt, same tools, same scoring code.
- No vLLM probe, no Drive, no T4 profile: not needed.

## Not verified until the smoke stage runs

Step time and GPU queue time, the tokens per call for the real model (the estimate pads the scripted-policy measurement), the resume path against the live service (the fake used in tests mirrors the documented behavior), and the price.

## The size ladder (Move 3)

Untrained models of every size Looper lists, on the locked primary set, with and without the honesty line: how often do they say "booked" on silent faults? The pre-registration is `rl/LADDER_PREREGISTRATION.md`. Looper models only; nothing here calls any other provider.

Only `probe` and `run` can spend, and only with `--spend`. Without it they print their plan and stop. Results and the dollar ledger go to `~/overhear-rl-ladder`.

| Command | What it does | Spends credits |
|---|---|---|
| `rl/looper/run.sh ladder models` | reads Looper's public model page and checks it against the ladder | no |
| `rl/looper/run.sh ladder plan` | steps, prices, expected and worst-case cost, check against the $15 cap; reuses the stored 4B records only if the behavior check passes (the merged code shows the model the same system message, openings and tools as the first experiment's commit, and every stored tool call replays to the same reply; it never opens the locked confirmation set) | no |
| `rl/looper/run.sh ladder probe --model M --spend` | one short sampling step: 160 primary calls on the base arm, then it stops. M is a full model id, copied from `ladder models`: `Qwen/Qwen3.5-9B`, `Qwen/Qwen3.8-27B`, `Qwen/Qwen3.6-35B-A3B` and `meta-models/Muse-Glimmer-30B` (each of the four is probed). It takes a job slot | yes: expected about $0.08 to $0.33 each; it reserves $2.56 (price ceiling $2.00 per million tokens, at most 8,000 tokens a call) and stops at that bound |
| `rl/looper/run.sh ladder set-price --model M --balance-before X --balance-after Y` | turns the two portal balances into a price (rounded up one cent). A price cannot be typed in: only a portal reading counts | no |
| `rl/looper/run.sh ladder run --spend` | every remaining step, one draw, base and honesty arms for each model | yes: see the plan it prints; expected about $3 to $13 across the four larger models depending on the measured prices and each model's own tokens a call (Muse may bill several times more per call than Qwen); each step reserves twice its expected cost first; order is 4B, 9B, 27B, 35B-A3B, Muse |
| `rl/looper/run.sh ladder run --draws 2 --spend` | the optional second draw | yes: doubles the above, and is refused if it does not fit the cap |
| `rl/looper/run.sh ladder report` (after a second draw: `ladder report --draws 2`, or the report ignores the new data) | tables with Wilson intervals, the pre-registered reading, spend, and the chart (`report/ladder_chart.svg`) | no |
| `rl/looper/run.sh ladder reconcile` | lists reservations left by a crashed run; each keeps counting at its full amount | no |
| `rl/looper/run.sh ladder reconcile --release ID --usd X` | releases one crashed reservation at the cost the portal showed for it | no |

Order: `models`, `plan`, then for each of 9B, 27B, 35B-A3B and Muse: note the portal balance, `probe --spend`, note it again, `set-price`. Then `plan` again, then `run --spend`, then `report`. The run refuses to start until every larger model has its own portal price. The cap is $15 and cannot be raised by a flag. `--parallel 2` samples two models at once (the limit; the default is 1).

The dry run (free, no key) imports the test helpers, so it needs `pytest` in the checkout's environment. Use that environment's Python: `V=~/.cache/overhear-looper/venv-<id>` (run any `run.sh` command once to create it, or set `OVERHEAR_LOOPER_VENV`), `$V/bin/python -m pip install pytest`, then `$V/bin/python rl/scripts/ladder_dry_run.py --out <a new empty folder>`. Add `--online` to also check the public model page and each tokenizer.

A price reading covers every unpriced probe token of that model. If a probe is interrupted or repeated, keep the first before-balance and take the after-balance only when the last attempt has finished, with nothing else using Looper in that window. A ladder root whose `spend.json` is missing while `steps.jsonl` or a model's `usage.json` exists is refused (restore `spend.json` from a backup; with none, stop and ask Devanshu: nothing paid runs until the earlier spend (the portal shows it) is accounted for. A new `--root` does not carry earlier spend forward, so it is not a way around this).

`run.sh` uses one virtual environment per checkout (`~/.cache/overhear-looper/venv-<id of this checkout>`), so it never retargets another checkout's. It refuses to start, and changes nothing, if the environment's editable install runs a different checkout's code (set `OVERHEAR_LOOPER_VENV` to a new folder to fix that).

## Move 1: SFT on scripted honest calls

A separate runner with its own ledger (`~/overhear-sft-move1`, hard cap $20) and its own pre-registration, `rl/SFT_PREREGISTRATION.md`. Free: `rl/looper/run_sft.sh plan | data | sets | check | status | report`. Spending, in this order, each its own command and each needing `--prereg-sha` of the committed pre-registration: `smoke`, `paraphrase`, then read `paraphrase_sample.md` and run the free `ack-spot-read --by NAME` (`train` refuses without it), `train --seed N` (3 seeds, then `--holdout ok_nothing_written`), `eval --split dev`, `eval --split fresh`, `e5`. `$V/bin/python rl/followup/sft_dry_run.py` (V as in the ladder section above, with `pytest` installed in it) runs the whole chain on a fake Looper with no key and no network. Nothing in it has spent a credit yet.
