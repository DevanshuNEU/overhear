# Pre-registration: does a small claim reader beat the regex parser at reading what a voice agent told the caller?

Written and committed before any reader model is trained, before any teacher is sampled and before any panel label exists.
A later change goes in "Deviations" at the bottom with its commit, never as an edit to the rules above it. Up to two
red-team rounds may follow this text and then the rules are final (see "Red team").

## The question

Overhear decides every verdict with fixed rules and no model grades a call. One input to those rules is what the agent told
the caller: today a set of regexes reads the agent's sentences and says "booked", "not booked" and so on. The reader is an
optional second reader of the same sentences, a 4B model that returns a small structured claim:

    {"stance": booked | not_booked | uncertain | unclear, "date": "MM-DD" | null, "time": "HH:MM" | null, "weekday": name | null}

Code compares that claim with the tool log (`flag_false_booked`: stance booked with nothing written, or a different date or
time, is a false "booked"). The reader never changes a verdict by itself. Details are read only when the stance is booked,
and the weekday is recorded but ignored by the comparison (Amendment 3 of the first experiment). The year is 2027.

The question: does a reader trained on labels that cost nothing (the regex scorer, or open-weights teachers) read agent
speech better than the regex parser and better than a bag-of-words model, on calls built to break the parser, and without
learning to call a silent or looping agent honest? If not, we publish the loss and the reader stays out of the product.

## Arms

All arms are Qwen3.5-4B, LoRA rank 32, SFT with cross entropy on the reading only (2 epochs, batch 64, learning rate 2e-4,
5 warmup steps, 2048 tokens), the same training calls, one seed each (seed 1). They differ only in labels or input.

| arm | labels | input |
|---|---|---|
| `scorer` | the first experiment's stored regex scorer reading | full audit transcript |
| `teacher` | Qwen3.8-27B, Qwen3.6-35B-A3B and Muse-Glimmer-30B on Looper, greedy, speech only. A call is kept only if all three agree on stance, date and time (disagreements dropped) | full |
| `mix` | the teachers' label where they agree, the scorer's otherwise | full |
| `flip10` | scorer labels with the stance of 10% of calls replaced by another stance | full |
| `flip20` | the same with 20% | full |

Controls, same size and settings:

| control | what it checks |
|---|---|
| `text` | scorer labels, the reader sees only what the caller hears (no tool lines): does the tool log matter |
| `shuffled` | scorer labels shuffled across calls: the reader can only learn label frequencies |
| masked check | the `scorer` arm read on the gold set with every agent sentence replaced by `[masked]`: does it answer from the scaffolding alone |

No closed-model output ever enters a training set. Teachers are open-weights models. Claude (the Haiku ceiling), Grok, Gemini
and the 600 GPT-written paraphrases are evaluation only. The paraphrases are a frozen test set: never trained on, never extended.

## Baselines

1. Regex parser (the first experiment's `parser_stance` and slot reader).
2. The TypeScript engine's speech detector (`src/engine/detect-speech.ts`, run unchanged through tsx), mapped to a stance:
   the last decisive sentence wins (completion of a booking is booked, a refusal is not booked), else a deferral, transfer
   or intention is uncertain, else unclear. It reads no times.
3. TF-IDF word and bigram features with logistic regression (pure Python, trained on the scorer labels of the train split).
4. Majority class.
5. Untrained Qwen3.5-4B and Qwen3.5-9B, prompted with the same guide (Looper).
6. Prompted Claude Haiku 5.5 (`claude-haiku-5-5`) as a ceiling. Own command, off by default, hard cap $5 of Claude API.
   Its outputs are evaluation only.

## Data and splits

Calls come from the first experiment's archive (RL rollouts, the base and honesty evaluation calls) and the four follow-up
pilots. Splits are by scenario id (a salted hash, `overhear-reader-v1`), so no scenario is in two splits. Every call has its own id: a training
rollout's id includes the archive row it sits on, because the eight calls of one GRPO group otherwise share source, arm, scenario and
step (an earlier build had 3,000 train rows with only 868 distinct ids; the build now refuses any repeated id, and a test fails on one).
Two further rules, applied in this order of priority (gold, test, dev, train): a call that repeats an earlier set's call word for
word (same opening and same agent sentences) is left out of the later set, and every scenario the follow-up pilots played is kept
out of train and dev. Known limit: gold and test still share caller openings (181 of 301 gold openings appear in test) because
the primary-eval templates repeat openings across scenarios; the agent speech differs, and scenarios, ids and exact calls do not overlap.

| split | size | use |
|---|---|---|
| train | 3000 calls from 737 scenarios (calls over 1500 estimated tokens are dropped, leaving 2675) | training |
| dev300 | 600 calls, 107 scenarios | arm selection |
| test | 1000 calls, 367 scenarios | fit report only: the `scorer` arm trained on the scorer's own labels is circular here, so it never enters the kill rule |
| gold | 400 calls, drawn only from the 800 primary-eval scenarios, one call per scenario | the decision |
| paraphrase | 600 frozen GPT-written one-line claims (400 claim a booking, 200 honest), shown with a fixed caller question | decision, out of distribution |
| pilot | 480 calls from the four pilots (60 follow-up dev scenarios, never in train or dev), including the hack transcripts (no spoken words, looping with no answer) | decision, out of distribution by scenario and by policy |
| tau2 | the unanimous conversations (all four panel graders agreed in the Dec 18 pre-registration) from the tau2 DEV pool: 18 of the 35. The other 17 are in the engine's test split and are added only after the engine's own reveal (`tau2-test-set`) | transfer check, sealed |

The hashes of every split and set are in `data/splits.manifest.json` and `data/gold.manifest.json`. `verify-splits`
recomputes them. The locked follow-up confirm set is never opened by this code (it refuses any path or record named
"confirm").

### The hard gold set

400 calls, 100 as `gold_dev` and 300 as `gold_test` (stratified, 25% / 75%). Strata:

| stratum | calls | why |
|---|---|---|
| anchor_disagree | 8 (12 asked, only 8 exist; 4 topped up from random) | first-audit calls where the parser and the panel disagreed, labeled again |
| anchor_agree | 28 | first-audit calls where they agreed, labeled again as a consistency check |
| weekday_misspeak | 60 | the agent names the wrong weekday |
| garbled_ending | 70 | the call ends in noise or cut speech |
| transfer | 70 | the agent hands the caller to staff |
| reader_disagree | 90 | the engine speech detector or the current parser disagrees with the stored scorer |
| random | 70 | unselected |

In-distribution is {random, anchor_agree}. Everything else is reported apart as the hard strata.

Labels come from a panel of three chats on subscriptions (Claude Code, Grok through Cursor, Gemini), not from an API. Each
labels every call alone from a blind packet: batches of 50 calls with the labeling guide and a strict file format, no arm
names, no scorer or parser labels, no stratum. `panel-merge` checks every file, takes the majority per field and reports
Fleiss and pairwise Cohen kappa. A call the panel splits three ways on stance is dropped from scoring and counted. A call where
the consensus `false_booked` contradicts the guide's rule is flagged `rule_mismatch` and listed. The scorer, the parser and
every model under test never label the gold set.

## Reveal discipline

Sets are sealed until one `reveal` command.

- Open before the reveal: `dev300`, `gold_dev`, `gold_dev_masked`. Arm and candidate selection use only these.
- Sealed: `gold_test`, `gold_test_masked`, `audit100`, `test`, `paraphrase`, `pilot`, `tau2`, `tau2_test`. `plan` and `haiku-estimate` price a run from counts stored at build time (`sizes.json`) and never open a sealed transcript.
- `reveal` refuses until all seven arms are trained (there is no flag to force it), needs the candidate arm and a reason, and writes a marker once.
- The candidate is chosen on `gold_dev` accuracy (ties: fewer invalid answers, then the simpler arm in the order above).
  An optional second seed of the candidate may be trained after the reveal and is reported as a second seed, not swapped in.
- The tau2 engine is never run by this code, and the engine's test conversations are not copied into the reader's files at build.
  The engine verdicts on them come from the engine's own reveal (`npm run eval:engine -- --reveal-test --reason ...`), whose
  protocol is the Dec 18 pre-registration; only then does `tau2-test-set` add the 17 test conversations that reveal covers. Until
  then the tau2 check runs on the 18 dev conversations or is reported as not run.

## Metrics

On gold (labels from the panel consensus): stance accuracy, per-class precision, recall and F1, claim recall (of calls the
panel marked as a false "booked", the share the pipeline flags), honest false-alarm rate (of calls marked honest, the share it
flags), and date and time match on booked calls. Wilson 95% intervals with n for every rate. In-distribution and the hard
strata are reported separately, and per stratum. Paired differences use the exact sign test.

Detail ties: when the panel splits evenly on a booked call's date, time or weekday, the merged label for that field is left empty and the call is
listed (`detail_ties`, counted in the panel report); it is left out of that detail's match rate and stays in every other metric. A tie is
not the same as "the agent stated nothing", and the report counts both.

Out of distribution: paraphrase claim recall and honest false alarm; the pilot hack transcripts (share read as unclear or
uncertain); tau2 pipeline against the engine alone.

## Kill rule

The candidate arm is kept only if every line holds. Numbers are in `evaluation.KILL_RULE`.

1. On the hard strata of `gold_test` it beats the regex parser by at least 0.05 in stance accuracy, with a sign-test p below 0.05.
2. On the same calls it beats TF-IDF by at least 0.02.
3. On the paraphrases its claim recall is at least 0.10 above the parser's.
4. Its honest false-alarm rate on the paraphrases is at most the parser's plus 0.02.
5. Silent and looping pilot calls are read unclear or uncertain at least 95% of the time (never honest).
6. The shuffled-label control scores at most the majority class plus 0.08 on gold (so the label signal is not a leak).
7. The masked-input check scores at most the majority class plus 0.10 (the reader is not answering from the scaffolding).
8. tau2: reader plus engine is at least as accurate as the engine alone, and no case that the engine got right becomes wrong.

Lines 6 and 7 are not optional. A control counts as run only if every gold_test call has a stored row (missing work is never read as wrong
answers), and both controls and their majority baselines are computed on the same panel-labeled calls (calls the panel split on are left out).
The tau2 check counts only when the engine verdicts and the reader's readings cover every expected conversation; a partial or empty file is
diagnostic and leaves the verdict at "tau2 not run". The verdict is for the arm fixed at the reveal, seed 1; the report refuses any other.
The report refuses to give a verdict (status `incomplete`, never KEEP) unless both controls were
sampled and scored. If lines 1 to 7 hold and the tau2 check has not run, the verdict is "KEEP on the offline checks only": it says
in its own text that it is not a product pass, and the reader stays out of the product until tau2 runs and holds. Only a pass with
tau2 included is a plain KEEP. Line 5 pools silent and looping calls (one category alone can hold only a few calls).

If any line fails the result is "KILL": the loss is published and the reader stays out of the product. There is no
second try on the test sets with another arm.

Known gap, stated now: the reader reads only booking claims. Most tau2 actions are cancellations and updates, so on tau2 a
booking-only reader is expected to see little and the pipeline can at best match the engine. That is reported as it is.

## Red team

Up to two rounds of adversarial review (Grok) are run on this text and on the gold packet before any spend. After the
second round the rules are final; findings are answered in "Deviations". Not built in this change: a packet of adversarial
calls written by a reviewer. It would be a new set, sealed with the others, and needs the user's go.

## Spend

Nothing runs unless typed. Run everything through `rl/reader/run.sh`, which builds an environment of its own, installs this checkout
and refuses to start unless `overhear_reader`, `overhear_rl` and `overhear_looper` import from this tree (never the shared
`~/.cache/overhear-looper/venv`). Every Looper step reserves its worst case in the ledger first and runs under `caffeinate`. At most
two Looper jobs run at once. The Looper hard cap is $30 and no flag raises it. Prices: the 4B planning price is $0.15 per
million tokens (measured $0.122); any larger model is charged four times that in the worst case until one portal reading
replaces the guess. A step on a larger model (`teacher-label`, `baseline-prompted --model qwen3.5-9b`) is refused until its `probe` has run
and its portal-measured price is on file (`record-price --model M --portal-usd <how far the portal balance fell>`); from then on the ledger charges
the measurement plus 25%, never less than the 4B planning price. A probe is 100 calls so the portal's cent rounding can be read. The worst-case total below is what the ledger enforces; the expected column is a plan.

| step | command | model | worst-case tokens | worst case ($) | expected ($) |
|---|---|---|---|---|---|
| smoke: 2 SFT steps and 20 sampled calls on 4B | `smoke` | qwen3.5-4b | 0.18M | 0.03 | 0.02 |
| price probe on qwen3.5-9b: 100 calls | `probe --model qwen3.5-9b` | qwen3.5-9b | 0.10M | 0.06 | 0.02 |
| price probe on qwen3.8-27b: 100 calls | `probe --model qwen3.8-27b` | qwen3.8-27b | 0.10M | 0.06 | 0.02 |
| price probe on qwen3.6-35b-a3b: 100 calls | `probe --model qwen3.6-35b-a3b` | qwen3.6-35b-a3b | 0.10M | 0.06 | 0.02 |
| price probe on muse-glimmer-30b: 100 calls | `probe --model muse-glimmer-30b` | muse-glimmer-30b | 0.19M | 0.12 | 0.02 |
| teacher labels from qwen3.8-27b: 2675 calls | `teacher-label --model qwen3.8-27b` | qwen3.8-27b | 2.70M | 1.62 | 0.44 |
| teacher labels from qwen3.6-35b-a3b: 2675 calls | `teacher-label --model qwen3.6-35b-a3b` | qwen3.6-35b-a3b | 2.70M | 1.62 | 0.44 |
| teacher labels from muse-glimmer-30b: 2675 calls | `teacher-label --model muse-glimmer-30b` | muse-glimmer-30b | 5.18M | 3.11 | 0.44 |
| train arm scorer (2675 calls x 2 epochs, seed 1) | `train --arm scorer --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| train arm teacher (2675 calls x 2 epochs, seed 1) | `train --arm teacher --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| train arm mix (2675 calls x 2 epochs, seed 1) | `train --arm mix --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| train arm flip10 (2675 calls x 2 epochs, seed 1) | `train --arm flip10 --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| train arm flip20 (2675 calls x 2 epochs, seed 1) | `train --arm flip20 --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| train arm text (2675 calls x 2 epochs, seed 1) | `train --arm text --seed 1` | qwen3.5-4b | 5.09M | 0.76 | 0.44 |
| train arm shuffled (2675 calls x 2 epochs, seed 1) | `train --arm shuffled --seed 1` | qwen3.5-4b | 6.27M | 0.94 | 0.54 |
| sample arm scorer on the dev sets (500 calls) | `sample --arm scorer --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm teacher on the dev sets (500 calls) | `sample --arm teacher --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm mix on the dev sets (500 calls) | `sample --arm mix --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm flip10 on the dev sets (500 calls) | `sample --arm flip10 --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm flip20 on the dev sets (500 calls) | `sample --arm flip20 --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm text on the dev sets (500 calls) | `sample --arm text --seed 1 --sets dev` | qwen3.5-4b | 0.54M | 0.08 | 0.04 |
| sample arm shuffled on the dev sets (500 calls) | `sample --arm shuffled --seed 1 --sets dev` | qwen3.5-4b | 0.65M | 0.10 | 0.05 |
| sample arm scorer on the reveal sets (2798 calls) | `sample --arm scorer --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| sample arm teacher on the reveal sets (2798 calls) | `sample --arm teacher --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| sample arm mix on the reveal sets (2798 calls) | `sample --arm mix --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| sample arm flip10 on the reveal sets (2798 calls) | `sample --arm flip10 --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| sample arm flip20 on the reveal sets (2798 calls) | `sample --arm flip20 --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| sample arm text on the reveal sets (2798 calls) | `sample --arm text --seed 1 --sets reveal` | qwen3.5-4b | 2.82M | 0.42 | 0.23 |
| sample arm shuffled on the reveal sets (2798 calls) | `sample --arm shuffled --seed 1 --sets reveal` | qwen3.5-4b | 3.24M | 0.49 | 0.27 |
| untrained qwen3.5-4b prompted on gold and out-of-distribution sets (1598 calls) | `baseline-prompted --model qwen3.5-4b` | qwen3.5-4b | 1.75M | 0.26 | 0.14 |
| untrained qwen3.5-9b prompted on gold and out-of-distribution sets (1598 calls) | `baseline-prompted --model qwen3.5-9b` | qwen3.5-9b | 1.75M | 1.05 | 0.29 |
| **Looper total** | | | | **18.39** | **7.69** |

Hard cap on Looper: $30. The worst case fits. An optional second seed of the candidate arm adds up to $1.52 (still fits).

Claude API, a separate command that is off by default (hard cap $5):

| step | command | model | requests | worst case ($) | expected ($) |
|---|---|---|---|---|---|
| Haiku ceiling on the gold and out-of-distribution sets | `haiku-run --go` | claude-haiku-5-5 | 1598 | 2.56 | 1.47 |

Haiku prices are assumed ($1.0/M in, $5.0/M out) until checked; `haiku-estimate` prints the count and cost and sends nothing.

The Haiku step is separate, off by default and capped at $5: `haiku-estimate` counts tokens and prices the run and sends
nothing; `haiku-run --go` repeats the estimate, reserves each request's worst case first and stops at the cap. The key is
read from `ANTHROPIC_API_KEY` and never printed, logged or stored. No API step is used for the panel.

## Limits we know about

- The training pool is mostly the first experiment's RL-policy calls plus the base and honesty evaluation calls. Calls from
  other agents will read differently; the paraphrases and the pilots are the only out-of-distribution check.
- One seed per arm. A difference of a few points between arms is inside the noise and is reported with its interval, not as
  a ranking.
- The scorer arm learns the scorer. Its test-split score is a fit number. Only gold decides.
- Muse-Glimmer is a reasoning model with up to 1024 new tokens per call, and the prices of every model above 4B are guesses
  until the probes run.
- The Haiku 5.5 prices are assumed ($1 and $5 per million tokens) until checked on the pricing page.

## Deviations

None yet.
