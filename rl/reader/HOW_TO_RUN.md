# How to run the study

Everything lives under `~/overhear-reader` (outside the repo: it holds call transcripts). Run every command through
`rl/reader/run.sh`. It builds an environment of its own in `~/overhear-reader/venv-<id>` (one per checkout), installs THIS checkout's `rl/`, `rl/looper`
and `rl/reader` into it, and refuses to start unless `overhear_reader`, `overhear_rl` and `overhear_looper` all import from this
tree. It never touches `~/.cache/overhear-looper/venv`, which other workers use and which may point at another checkout. The spend
commands run the same check themselves, so a bare `python -m overhear_reader` from the wrong environment also stops.

    rl/reader/run.sh --check          # install if needed, print where each module is imported from, run nothing
    rl/reader/run.sh <command> ...    # every command below

`run.sh <command> --help` lists each command's flags. Rules that never change: the Goaly key is read by the Looper code from
`~/.config/goaly/api_key` and never printed or copied. `ANTHROPIC_API_KEY` is read from the environment by the Haiku step only.
The locked follow-up confirm set is never opened. No GPT model is used anywhere.

## 1. Free steps (no spend)

    rl/reader/run.sh build                     # splits, gold set, packet, out-of-distribution sets, sizes.json
                                               # never replaces the committed manifests; `--relock` does, as a deliberate deviation
    rl/reader/run.sh verify-splits             # splits, gold rows (text and partition) and ood sets match the committed manifests
    rl/reader/run.sh plan --write plan.md      # the cost table from stored counts; exit 2 if the worst case passes $30
    rl/reader/run.sh haiku-estimate            # token count and cost of the Haiku step; sends nothing
    rl/reader/run.sh dry-run                   # whole pipeline on fakes

`plan` and `haiku-estimate` read `sizes.json` (counts written at build time), not the sealed sets' transcripts.

## 2. The gold panel (chats on subscriptions, no API)

**Give each panelist the folder `~/overhear-reader/data/gold/packet/` and nothing above it.** The folder above holds `key.jsonl` and
`gold_items.jsonl`, which carry the stratum, the arm, the outcome and the scorer's reading. The packet is 8 batches of 50
(`batch_01.md` to `batch_08.md`), the labeling guide, the label format and `README.md`.

For each batch and each panelist (Claude Code, Grok in Cursor, Gemini), start a fresh chat, give it `LABELING_GUIDE.md`,
`LABEL_FORMAT.md` and one `batch_NN.md`, and ask it to write `labels_<who>_batch_NN.jsonl`. Do not show a panelist another's file.
Collect the files in one folder, then:

    rl/reader/run.sh panel-check labels_grok_batch_03.jsonl
    rl/reader/run.sh panel-merge --packet ~/overhear-reader/data/gold --labels <folder>

`panel-merge` refuses malformed files with the line and the reason, writes the consensus labels, and prints agreement (Fleiss
kappa, pairwise Cohen kappa), the calls the panel split three ways on (dropped from scoring) and any `rule_mismatch`.

## 3. Looper spend steps, in this order

Each is a separate command. Each checks every refusal first (so `--dry` meets them too), reserves its worst case in the ledger,
runs under `caffeinate`, holds one of two job slots and stops at the $30 hard cap. `--dry` shows what it would do and sends nothing.
Costs come from `plan` (worst case at the planning prices, expected at the measured 4B rate); the full table is in
`PREREGISTRATION.md`.

| order | command | worst case | expected |
|---|---|---|---|
| 1 | `check` (free, read only) | 0 | 0 |
| 2 | `smoke` | $0.03 | $0.02 |
| 3 | `probe --model qwen3.5-9b`, `qwen3.8-27b`, `qwen3.6-35b-a3b`, `muse-glimmer-30b` (100 calls each) | $0.06, $0.06, $0.06, $0.12 | $0.02 each |
| 3b | `record-price --model <m> --portal-usd <how far the portal balance fell>` (free) | 0 | 0 |
| 4 | `teacher-label --model qwen3.8-27b`, `qwen3.6-35b-a3b`, `muse-glimmer-30b` | $1.62, $1.62, $3.11 | $0.44 each |
| 5 | `build-arms` (free), then `train --arm <arm> --seed 1` for scorer, teacher, mix, flip10, flip20, text, shuffled | $0.94 each ($0.76 text) | $0.54 each |
| 6 | `sample --arm <arm> --seed 1 --sets dev` | $0.10 each | $0.05 each |
| 7 | choose the candidate on the dev sets, write the reason, then `reveal --candidate <arm> --reason "<why now>"` (free, once) | 0 | 0 |
| 8 | `sample --arm <arm> --seed 1 --sets reveal` | $0.49 each ($0.42 text) | $0.27 each |
| 9 | `baseline-prompted --model qwen3.5-4b`, then `qwen3.5-9b` (both need the reveal; 9B also needs its recorded price) | $0.26, $1.05 | $0.14, $0.29 |

Total worst case $18.39, expected $7.69. At most two jobs at once. A teacher or the 9B baseline is refused until its probe has
run and its portal price is recorded: read the portal's balance before the FIRST probe of that model and after the last, and pass the whole difference to
`record-price`: it is divided by ALL the probe tokens the ledger holds for that model, so a run extended with `--calls 200` needs the balance from
before the first run, not only the second (at least $0.05; the portal rounds to cents). From then on
the ledger charges the measured price plus 25% instead of the 4x guess.

If a step dies, rerun the same command: training resumes from its last saved state and sampling skips finished calls. A died step
stays counted until you read the portal's cumulative spend and run `reconcile --portal-usd <spent>`.

## 4. Claude API step (off by default, hard cap $5)

    rl/reader/run.sh haiku-estimate      # prints the count and the cost, sends nothing
    rl/reader/run.sh haiku-run --go      # needs the reveal; reserves each request's worst case; stops at the cap

1598 requests, about $1.47 expected and $2.56 worst case at the assumed prices ($1 and $5 per million tokens). Check the pricing
page and pass `--price-in` and `--price-out` if they differ. Haiku output is evaluation only.

## 5. Report

    rl/reader/run.sh baselines --sets dev                 # code baselines on the open sets (and again after the reveal)
    rl/reader/run.sh report --predictors scorer-s1,teacher-s1,mix-s1,flip10-s1,flip20-s1,text-s1,shuffled-s1,regex,engine_speech,tfidf,majority \
        --candidate <arm>-s1 --shuffled shuffled-s1 --masked --out report.md

Predictor names are the result folders (`<arm>-s<seed>`, e.g. `scorer-s1`), plus the code baselines. The report applies the kill rule from
`PREREGISTRATION.md` to the arm written down at the reveal, seed 1, and refuses any other candidate for the verdict. It gives no verdict unless the shuffled-label and masked controls were
sampled and scored, and a KEEP without the tau2 check says in its own text that it is not a product pass.

tau2: the reader's tau2 set holds the 18 unanimous DEV conversations. The 17 test-pool conversations are added by
`tau2-test-set --panel-report ... --engine-rows <the engine's own --reveal-test output>` and only after the reader's reveal. The
reader code never runs the engine. `tau2-eval` compares reader plus engine with the engine alone from files.
