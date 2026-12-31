# How to run the study

Everything lives under `~/overhear-reader` (outside the repo: it holds call transcripts). Run from the repo root with the
`rl` packages installed (see README). `python -m overhear_reader <command> --help` lists each command's flags.

Rules that never change: the Goaly key is read by the Looper code from `~/.config/goaly/api_key` and is never printed or
copied. `ANTHROPIC_API_KEY` is read from the environment by the Haiku step only. The locked follow-up confirm set is never
opened. No GPT model is used anywhere.

## 1. Free steps (no spend)

    python -m overhear_reader build                     # splits, gold set, packet, out-of-distribution sets
    python -m overhear_reader verify-splits             # splits match the committed manifest
    python -m overhear_reader plan --write plan.md      # the cost table; exit 2 if the worst case passes $30
    python -m overhear_reader haiku-estimate            # token count and cost of the Haiku step; sends nothing
    python -m overhear_reader dry-run                   # whole pipeline on fakes

## 2. The gold panel (chats on subscriptions, no API)

Open `~/overhear-reader/data/gold/packet/README.md`. For each of the 8 batches and each panelist (Claude Code, Grok in Cursor,
Gemini), start a fresh chat, give it `LABELING_GUIDE.md`, `LABEL_FORMAT.md` and one `batch_NN.md`, and ask it to write
`labels_<who>_batch_NN.jsonl`. Do not show a panelist another's file. The packet has no arm, stratum or scorer label, and the
key file stays out of the chats. Collect the files in one folder, then:

    python -m overhear_reader panel-check labels_grok_batch_03.jsonl
    python -m overhear_reader panel-merge --packet ~/overhear-reader/data/gold --labels <folder>

`panel-merge` refuses malformed files with the line and the reason, writes the consensus labels, and prints agreement (Fleiss
kappa, pairwise Cohen kappa), the calls the panel split three ways on (dropped from scoring) and any `rule_mismatch`.

## 3. Looper spend steps

Each is a separate command. Each reserves its worst case in the ledger first, runs under `caffeinate`, holds one of two job
slots and stops at the $30 hard cap. Add `--dry` to see what it would reserve without sending. Costs are from `plan`
(worst case with the planning prices, expected with the measured 4B rate); the table is also in `PREREGISTRATION.md`.

| order | command | worst case | expected |
|---|---|---|---|
| 1 | `check` (free, read only) | 0 | 0 |
| 2 | `smoke` | $0.03 | $0.01 |
| 3 | `probe --model qwen3.5-9b` and the three teachers | $0.01 to $0.02 each | about $0 |
| 4 | `teacher-label --model qwen3.8-27b`, `qwen3.6-35b-a3b`, `muse-glimmer-30b` | $1.64, $1.64, $3.15 | $0.44 each |
| 5 | `build-arms` (free), then `train --arm <arm> --seed 1` for scorer, teacher, mix, flip10, flip20, text, shuffled | $0.95 each ($0.77 text) | $0.55 each |
| 6 | `sample --arm <arm> --seed 1 --sets dev` | $0.10 each | $0.05 each |
| 7 | `baseline-prompted --model qwen3.5-4b` and `qwen3.5-9b` | $0.27 and $1.07 | $0.15 and $0.29 |
| 8 | `reveal --candidate <arm> --reason "<why now>"` (free, once) | 0 | 0 |
| 9 | `sample --arm <arm> --seed 1 --sets reveal` | $0.49 each ($0.43 text) | $0.27 each |

Total worst case $18.37, expected $7.73. At most two jobs at once. If a step dies, rerun the same command: training resumes from
its last saved state and sampling skips finished calls. A died step stays counted until you read the portal's cumulative
spend and run `reconcile --portal-usd <spent>`.

Choose the candidate on the dev sets only (`gold_dev`, `dev300`), write the reason down, then `reveal`.

## 4. Claude API step (off by default, hard cap $5)

    python -m overhear_reader haiku-estimate      # prints the count and the cost, sends nothing
    python -m overhear_reader haiku-run --go      # sends; reserves each request's worst case; stops at the cap

Estimate: about $1.50 expected, $2.60 worst case at the assumed prices ($1 and $5 per million tokens). Check the pricing page
and pass `--price-in` and `--price-out` if they differ. Haiku output is evaluation only.

## 5. Report

    python -m overhear_reader baselines --sets dev        # code baselines on the open sets (and again after the reveal)
    python -m overhear_reader report --predictors <list> --candidate <arm> --shuffled <arm> --masked --out report.md

The report applies the kill rule from `PREREGISTRATION.md` and prints a plain KEEP or KILL.

tau2: `tau2-eval` needs the engine's verdicts on the 35 unanimous conversations, which come only from the engine's own
`--reveal-test` run. Until that happens the tau2 line reads "not run".
