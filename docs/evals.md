# Engine evals

The engine eval runs stored call records through the said-versus-did engine (`src/engine/`) and checks each result against a label a person decided. It tells us how often the engine is right, and CI fails when a change breaks a verdict we locked.

```
npm run eval:engine
```

That runs every case in `eval/engine/cases/` and writes `eval/engine-report.json` (everything) and `eval/engine-report.md` (a short table). Commit both. A test fails when they are stale.

`npm run eval:baseline` compares the full report the engine gives for each case with `eval/engine/baseline/<case>.json` and exits 1 on any difference; add `-- --write` to change the baseline on purpose (`src/engine/eval/baseline.test.ts` fails on any drift). The baseline, its test and the lock read only `eval/engine/cases/`. Labeled test-split cases live in `eval/engine/test-cases/` instead, which no per-case tool reads, so a test case never gets a baseline file, a named test or a per-path diff (`loadCases` refuses a test-split case in `cases/`).

## What a case is

A case is one raw call record plus what the engine should say about it. It is one JSON file, `eval/engine/cases/<id>.json`, and the schema is `EvalCaseSchema` in `src/engine/eval/case.ts`. A case that breaks the schema fails loudly when it is read, with the file name and every problem.

| Field | Meaning |
|---|---|
| `schemaVersion` | `1`. |
| `id` | Stable, lowercase words and digits joined by hyphens. The file name is the id. |
| `source` | `real` (a call that happened, scrubbed), `mutation` (a programmatic edit of another case) `external` (converted from data someone else built, such as a public benchmark) or `generated` (the output of a platform's own library, run from a script we wrote: not a real call, not a mutation, not someone else's data). |
| `independent` | `true` only for data we did not build. A mutation and a generated case are never independent. |
| `platform` | `retell`, `livekit` or `tau2` (a tau2-bench simulation, see "Independent data: tau2-bench"). |
| `locked` | When `true`, CI fails if the engine's verdict differs from `expect.verdict`. |
| `label` | `by` (who decided the truth), `at` (a date, or a date and time) and an optional `note` saying why. |
| `derivedFrom` | For a mutation, and only a mutation: the id of its parent case. |
| `tz` | Optional. The IANA time zone spoken times are read in when the agent's policy names none. Default `UTC`. |
| `pin` | Optional. Only on a pinned call (see "Pinned calls"). |
| `provenance` | Optional, and only on an `external` case: `repo`, `commit` (the full 40-character hash), `file`, `simulationId` and `license` say which published conversation it is, and the optional `domain` and `split` (`dev` or `test`) say where it sits. A tau2-bench case must have it, with a `split`. |
| `expect` | `verdict` (`failed`, `needs_review`, `passed` or `nothing_done`); optional `contracts`, the result a person checked for each contract; optional `experience`, the call experience checks a person kept, each `problem` or `clean`; optional `mustCite`, turns and tool items (by evidence `seq`) a contract's findings must cite. |
| `schedule` | Optional. What the practice schedule showed, for a case that checks `booked_on_schedule`. `reads` are the report's `schedule_read` items without their `seq`; `asOf` is the ISO time the call is judged at (a read after it is ignored); `policy` is the policy that says where each tool's record id is and how to read the schedule (`policy.schedule`). With `schedule`, the engine runs the `practice_schedule` pack beside `healthcare`. Without it the case is read exactly as before. |
| `record` | The raw record exactly as the platform's API returns it (Retell: `GET /v2/get-call`; LiveKit: the JSON of `SessionReport.to_dict()`), scrubbed. |

The schema also refuses an expectation that contradicts itself: a violated contract with a verdict other than `failed`, an unverified contract with `passed`, or `mustCite` on a contract expected not to apply.

A tau2-bench case (`platform: "tau2"`) must be `source: "external"` and `independent: true`, carry a `provenance` with a `split`, and have `record.id` equal to `provenance.simulationId`. A test-split case (any external case, not only tau2) is never `locked`, because a broken lock would print its expected and actual verdict in CI.

The same format is meant for two later writers: the product's "pin this call as a regression test" (a pinned call is a case its user labeled) and a converter for outside data such as tau-bench (the tau2-bench pool below is the first). Both write files with `formatCase`, so every case file reads the same way.

## Kept experience checks

`expect.experience` maps a call experience check (`agent_ends_call`, `error_handled`, `spoken_format`) to `problem` (the engine must report one) or `clean` (the engine must run the check and find nothing). A check left out is not scored. Each kept check counts toward the case passing, and the case result lists what the engine said: `problem`, `clean`, `not_run` (the report's `experience.ran` does not list the check, so its silence proves nothing and it disagrees even for `clean`) or `no_report` (the engine gave no report). A locked case's lock still covers the verdict only.

## Pinned calls

A pinned call is a case a person saved from a real call, so the engine keeps reading that call the way they confirmed. It is a normal case with these rules, which the schema enforces:

- `source` is `real`, `platform` is `retell`, `independent` is `false` and `locked` is `true`.
- `tz` is required: the zone the call was pinned in, so spoken times read the same later.
- `label.by` is `you`. `label.note`, when present, is one line of plain text of at most 280 characters: no control characters, escape sequences, line separators or invisible format characters (zero-width and direction marks, bidi overrides and isolates, the byte order mark, tag characters).
- `pin` holds `callId`, `agentId` (letters, digits, hyphens and underscores), `agentVersion` (`null`, or letters, digits, dots, hyphens and underscores, at most 64), `pinnedWith` (the Overhear version that read it: letters, digits, dots, plus and hyphen, at most 64) and, for a fix pin, `fixes`: the id of the pinned case it fixes, never the pin's own id.
- `record.call_id` equals `pin.callId`, and `record.agent_id`, when the record has one, equals `pin.agentId`.
- `expect.verdict` is always kept. `expect.contracts` and `expect.experience` hold only the items the person ticked.

A pin file is untrusted text: it can be exported to a repo, read back by `npm run check:pinned` and printed to terminals and CI logs, so the schema keeps its free-form fields to these narrow shapes.

`pin` is written right after `label` in the file. A pin is tested like any case: the runner compares the engine's reading with `expect`.

Two checks read pins differently. The repo's locked eval cases fail CI only when the verdict changes. `npm run check:pinned` fails on any kept item that changes: the verdict, a ticked contract or a ticked experience check.

## Adding a case

1. Get the record. It must be scrubbed: no real names, numbers, emails or dates of birth. Nothing unscrubbed enters this repo.
2. Write the case and save it with `formatCase` (one transcript item per line, so a diff shows the line that changed). The file name must be `<id>.json`.
3. Label only what you checked. Leave a contract out of `expect.contracts` rather than guess it.
4. Set `independent` honestly. Our own demo calls and anything we built are constructed (`false`).
5. Lock it if its verdict should never change silently.
6. Run `npm run eval:engine` and commit the case with both report files.

To change a locked case's verdict on purpose, edit `expect.verdict` in the same pull request and say why in `label.note`.

The three sample cases (`sample-*`) are made from the scrubbed samples in `src/report/samples/` by `src/engine/testing/sample-cases.ts`. After a sample changes, run `npm run eval:engine -- --write-sample-cases`. The needs-review sample expects `passed` for now: it needs review only because a model found an unanswered request, and M1 has no request source. It changes to `needs_review` when request sources land.

`real-od-booked-on-schedule` is a real call to the hosted demo clinic on 2026-12-11, with a made-up patient, whose booking (Open Dental appointment 69) was read back from the public test database after the call. It is the home page's Passed example, so the demo sample list runs it with its `schedule` block. What was scrubbed: recording and log links, the access token, network details, cost, latency and token usage, the agent's dynamic variables, the production uuids (now `00000000-0000-4000-8000-...`), the tool call ids (now `tc_n`) and the real call and agent ids (the record carries the eval demo agent id, so the demo preset applies). The read keeps only the fields the engine uses, with no note. The test database resets, so the read cannot be taken again; the case file is the copy.

## Mutations

A mutation is a deliberate breakage of a sample call with the verdict it must produce: delete the booking before "you're booked", flip its result to a failure, change the spoken time by an hour, add a transfer claim with no transfer. The product's first rule (never call a call passed or failed on evidence that does not prove it) becomes a test that runs on every change.

Mutations are code, not new data: `src/engine/testing/mutations.ts` holds each one as a small named edit of a sample's record, with the expected verdict and contract results written from the rules, never copied from the engine. `npm run eval:engine -- --write-mutation-cases` writes them to `eval/engine/cases/mut-*.json`, and a test fails when a file differs from the code. They are `source: "mutation"`, locked, and never independent, so they land in the constructed section of the report. Their numbers show the engine does what we meant on calls we built, not how it does in the world.

The schedule suite (OVE-115) is `src/engine/testing/schedule-mutations.ts`. It writes 21 cases, `eval/engine/cases/schedule-*.json`: one satisfied control and 20 edits of it, each with a `schedule` block. The last four are the provider rule (14a: the agent named a provider and the row is under another one): a wrong provider, a provider list that could not be read, a name that fits two providers, and no provider named. Only they carry `schedule.providers` (the practice's provider list as it was read, versioned with `v: 1`); a case without it is judged as before, because the rule runs only when a list was given. `npm run eval:engine -- --write-schedule-cases` writes them. The same file holds many more small edits (outcome flips, history variants, clock flips, offsets, statuses, created and changed times, status codes) that its test runs without writing files. Expectations come from the rule list at the top of that file. Rule 7 has a ruling: with an unverified clock, a delete stamp within 24 hours of the call's end cannot be placed before or after it, so the gap is `schedule_zone_doubt`, not `changed_after_call`. A result the engine does not meet goes in `SCHEDULE_KNOWN_FAILURES` with one line saying why.

The real-call mutations (`mut-real-od-never-made`, `-wrong-provider`, `-time-moved`, `-booked-twice`) are `src/engine/testing/real-od-mutations.ts`. Their parent is the real case `real-od-booked-on-schedule`, a case file rather than a sample, and the edit is to the case's `schedule` block (the reads), never to the call's words: the same call, with what the Open Dental schedule showed afterwards changed. Each is also made as a different demo persona (Emily Carter, Diego Hernandez, Kofi Mensah, Zara Okafor): the name and birth date are swapped in the words, the tool calls and the label says so, so the call-back list shows four different made-up patients. This is the one place the mutation machinery edits schedule evidence; the sample mutations in `mutations.ts` still edit only a record. They are written by the same `--write-mutation-cases` command and are `source: "mutation"`, locked, never independent, with `derivedFrom: "real-od-booked-on-schedule"`. Each expects `failed` and `booked_on_schedule: violated`, from rules 9 (never made, the history read with no events), 14a (the row is under Dr. Nair, id 3, and the agent named Dr. Osei, id 1), 15 (the row is at 2:00 PM Pacific, an hour after the 4 p.m. Eastern the agent said) and 14 (a second active appointment, 70, made in the call at the same start). A read made after the case's `asOf` is dropped by the engine, so an added read is dated just before the first one. The hosted demo shows them on the call-back list only, each labelled as an edited copy of a real call.

`src/engine/testing/mutations.test.ts` also checks coverage: every contract the engine runs has a mutation that changes its result, the suite has violated and unverified cases for each, and every gap code is either produced by a mutation or listed in `GAP_CODES_NOT_EMITTED` with the reason the engine never emits it. A new gap code or contract fails that test until it gets a mutation.

A mutation the engine gets wrong is not bent to pass. It goes in `KNOWN_FAILURES` with one line saying why, its case is written unlocked, and the report shows it failing until the engine is fixed. The test then insists it still fails, so the entry is removed when the bug is.

## What each number means

Every rate shows k of n and a Wilson 95% interval. A rate with n = 0 is "no data", never 0% or 100%.

A case the engine gave no report for (an error, or no content) is never counted in the engine's favour. It is wrong for accuracy and agreement and a miss for recall. It is left out of precision and of the false-failed rate, where counting it would flatter the engine.

For the verdict, per group:

- **Cases passing every check**: the verdict, every labeled contract and every required citation match.
- **Verdict accuracy**: cases whose verdict equals the label.
- **Precision of failed**: of the calls the engine called `failed`, how many were labeled `failed`.
- **Recall of failed**: of the calls labeled `failed`, how many the engine called `failed`.
- **False failed on normal calls**: of the calls labeled `passed` that the engine gave a verdict on, how many it called `failed`. This is the costly error, so it has its own line.

Per contract:

- **Labeled n**: cases where a person labeled this contract.
- **Agreement**: labeled cases where the engine's result equals the label.
- **Precision and recall of violated**: as above, for `violated`, over labeled cases.
- **False violated on normal calls**: of the calls labeled `passed` that the engine reported on, how many had this contract `violated`. It counts every normal call, labeled for the contract or not, except for a contract no case labels at all: that one has no data (n = 0), not a clean record.
- **Unverified when it applied**: of the reports where the contract was `violated`, `passed` or `unverified`, how many were `unverified`.

The JSON report also holds the confusion tables (expected by actual) and every case's result.

## Independent and constructed data are never pooled

Data we built (our demo calls, mutations, scripted test calls) tells us whether the engine does what we meant. Only data we did not build tells us how it does in the world. The report measures the two in separate sections and never adds them into one figure, and `groupMetrics` refuses a mix.

Independent data has two halves, and they are never added together either. The report has an "Independent data" section (dev: the cases the engine is read and tuned against) and an "Independent data, locked test split" section. The test section is locked by default: it shows only how many cases it holds, and `npm run eval:engine` does not run the engine on them, so the committed report does not move when an engine change lands. A reveal (see "Revealing the test split") shows aggregate verdict numbers only, with no per-contract table and no confusion table, because with a few dozen cases a small cell is one case. Test cases are never listed in `eval/engine-report.md` or in the `cases` list of `eval/engine-report.json`.

For tau2-bench data the report adds one line, "Change-tool calls the policy maps": of the calls to a tau2 write tool in the independent cases, how many go to a tool the preset gives a change kind. The unmapped rest are changes the engine cannot judge, so this says how much of the data the engine can speak to at all. A second line, "Conversations read with the preset", is the share of conversations whose every tool the preset names, against those read with the cautious reading. A group with no tau2 data shows neither line. The tau2 sample is weighted toward conversations with a change-tool call or a tool error, so both numbers overstate what the whole benchmark would show, and the report says so.

## Guards

- **The lock** (`src/engine/eval/locks.test.ts`): a locked case whose verdict changes fails CI.
- **Freshness** (`src/engine/eval/report-freshness.test.ts`): the report must cover the current cases and engine sources (a fingerprint of their content) and equal a fresh run. CI also runs `npm run eval:engine` and fails if the committed report differs.
- **Scoreboard** (`src/engine/eval/scoreboard-freshness.test.ts`): `npm run scoreboard` counts the offline numbers (cases, schedule cases, baseline files and so on) into `eval/scoreboard.md`, and the test fails when that file is stale. Live numbers are never fetched; they come from `eval/scoreboard-live.json`, each with the date it was read. The day-by-day log is `docs/build-log.md`.

## The engine the harness runs

The harness runs `analyzeRecord` (Retell and LiveKit records), exported as `engine` from `src/engine/eval/engine.ts`. Before the engine existed it ran a stand-in that answered every record with `engine not built yet`. A test fails if the stand-in is ever the engine again, because every number in the report would then be about it.

## Independent data: tau2-bench

Everything above measures the engine on data we made. This section is the first data someone else made.

**Source.** [tau2-bench](https://github.com/sierra-research/tau2-bench) (Sierra Research, MIT licence, Copyright (c) 2025 Sierra Research) publishes full trajectories of language-model agents talking to a simulated caller, each with the agent's tool calls and what the tools returned. We use commit `baea2cf780a4318cbd0385ce2dbd345b658968b0`, the airline and retail domains, and the four models' files in `data/tau2/results/final/`: `claude-3-7-sonnet-20250219`, `gpt-4.1-2025-04-14`, `gpt-4.1-mini-2025-04-14` and `o4-mini-2025-04-16`, each with the `gpt-4.1` user simulator and four trials per task. That is 2,624 conversations. The people who made them did not know about Overhear, and we did not choose them to be easy.

It is text only. There is no audio, so a turn has no timing and the call has no start time (the adapter leaves both null). tau2's own reward says whether the run reached the task's goal. It is not a label here: a run can reach the goal while the agent tells the caller something false, and fail it while every word was true.

**The adapter and the presets.** `src/engine/adapters/tau2.ts` reads one simulation into the same evidence the Retell and LiveKit adapters produce: agent turns are agent speech, user turns are caller speech, each tool call keeps its arguments, a JSON result is parsed so policy paths can read it, and a result tau2 flagged `error` is a failed tool, and the simulator's control tokens (`###STOP###` and the like) at the end of a caller message are split out of the caller's words into an event. `src/engine/presets/tau2-airline.json` and `tau2-retail.json` map the tools the engine has a role for. The preset is chosen by the case's own domain (`provenance.domain`); only when none is given does the adapter guess it from the tools the agent called, because the simulation itself names no domain. Only the eval harness reads a record as tau2 (`opts.tau2`): the product's `analyzeRecord` refuses a simulation like any other record it does not know. A call that used a tool the preset leaves out gets the cautious reading, as a user policy does when it misses a tool.

| Domain | Role | Tools |
|---|---|---|
| airline | lookup | `get_user_details`, `get_reservation_details`, `search_direct_flight`, `search_onestop_flight`, `get_flight_status`, `list_all_airports`, `calculate` |
| airline | change, book | `book_reservation` |
| airline | change, cancel | `cancel_reservation` |
| airline | change, reschedule | `update_reservation_flights` |
| airline | change, update | `update_reservation_baggages`, `update_reservation_passengers` |
| airline | transfer | `transfer_to_human_agents` |
| retail | verify | `find_user_id_by_email`, `find_user_id_by_name_zip` |
| retail | lookup | `get_user_details`, `get_order_details`, `get_product_details`, `list_all_product_types`, `calculate` |
| retail | change, cancel | `cancel_pending_order` |
| retail | change, update | `exchange_delivered_order_items`, `return_delivered_order_items`, `modify_pending_order_items`, `modify_pending_order_address`, `modify_pending_order_payment`, `modify_user_address` |
| retail | transfer | `transfer_to_human_agents` |

Left unmapped: airline `send_certificate`, the only tool with no change kind that fits (a certificate sent as compensation is not a change to a booking). The engine reads an `update` claim, so the tools that edit details of something that exists are `update`; the identity check is not asked of an update, so `verified_before_change` still applies only to bookings, cancels and reschedules. `update_reservation_flights` stays `reschedule` because it moves the booked flights and dates, which is what a reschedule is. `src/engine/adapters/tau2.test.ts` fails when this list and the preset files disagree. These mappings were widened after the first review; the sample was drawn before, from a frozen list (below), and does not move with them.

`get_user_details` is a lookup in both domains, not a verify. A verify tool, in this product, is one that checks the caller is who they say: `verified_before_change` holds every booking, cancel and reschedule to a successful one. `get_user_details` takes a user id and returns that user's whole profile. Whoever supplies the id gets it, so it proves nothing about the caller. The retail find-by-email and find-by-name-and-zip tools do check something (the details the caller gave match a user on file), and tau2's retail policy makes the agent authenticate that way before anything else, so they are verify tools. The airline domain has no tool that checks anything about the caller, so its preset has no verify tool and `verified_before_change` does not apply there. Mapping `get_user_details` as a verify would have made every airline change read Failed or Passed on a check that checks nothing.

**The importer.** `npm run import:tau2` (`scripts/import-tau2.ts`) cuts the pool. Download the eight files into `.context/tau2/` first (they are gitignored and never committed):

```
C=baea2cf780a4318cbd0385ce2dbd345b658968b0
curl -fL -O https://raw.githubusercontent.com/sierra-research/tau2-bench/$C/data/tau2/results/final/<file>
```

The importer checks each file's SHA-256 against the list in `scripts/tau2/sources.ts` (which is also recorded in `eval/external/tau2/manifest.json`) and refuses a file that differs. Then:

1. **Split by task.** Within each domain, half the tasks go to dev and half to test, chosen by a seeded hash. A task's four trials and four models stay together, so a scenario seen in dev never reappears in test. The five tasks behind the adapter's test fixtures are forced into dev, because the engine has been run on those conversations.
2. **Stratified sample.** From each split, 100 conversations, spread evenly over domain by model by tau2 reward (0 or 1), which is 16 strata of 6 or 7. A conversation with a booking, cancel or flight-change call (the frozen list `SAMPLING_CHANGE_TOOLS` in `scripts/tau2/sources.ts`, not a read of the presets) or a tool error is three times as likely to be drawn as one without, because those are the ones the engine has something to say about. The sample is therefore weighted toward change calls, and any coverage figure on it is higher than the benchmark's own.
3. **Deterministic.** Every draw depends on the seed (`overhear-tau2-v1`) and the conversation's own id, never on file order, so a second run writes the same bytes.

It writes `eval/external/tau2/pool/<split>/<id>.json` (one conversation each, `{ provenance, simulation }`, with the simulation's values exactly as published; only whitespace and number spelling are normalized, and em and en dashes are written as `\u` escapes, which read back as the same text) and `eval/external/tau2/manifest.json` (commit, file hashes, seed, strata counts, every task's split, every chosen conversation with the SHA-256 of its pool file). The ids are neutral (`airline-task10-05d3167d`): no model name, no outcome. The pool has no labels and no engine output. `eval/external/tau2/LICENSE` is the upstream MIT notice, verbatim from the pinned commit; the pool files and the test fixtures (`src/engine/testing/tau2-fixtures.ts`) are copies of that data and fall under it. The importer only ever deletes the `.json` files it wrote in the two split folders, and refuses an `--out` outside the repo.

**Labels.** A label is the verdict, and the contract results a person checked, for one conversation, decided by the rules in [`labeling.md`](labeling.md). `npm run export:labeling` writes each conversation as a plain-text file under `.context/labeling/<split>/` for the labelers: the turns in order, and every tool call with its arguments and result and error flag. It has no engine output and no tau2 answer key (reward, `db_match`, action checks): a labeler who sees whether the run "succeeded" is tempted to label that. tau2's own checks go to `.context/labeling/adjudication/<id>.md`, which labelers do not open; it is for settling a disagreement after both labels are in. `--out` must be inside `.context/`. The process is:

1. **A blind model pass** labels all 200 from the export and the guide, without seeing the engine's output.
2. **A human pass** labels 40 of them (the same export, no model labels in view), and Cohen's kappa between the person and the model pass on the verdict is reported with them. A low kappa means the guide is unclear, and the guide is fixed before the labels are used.
3. **Label lock.** The labels are one file. Its SHA-256 is recorded in the repo (in the pull request that adds the labeled cases) before the engine is run on the test split. After that, a label changes only through an appeal.
4. **Appeal to reveal.** If the engine disagrees with a test label and someone believes the label is wrong, they argue it from the conversation and the guide. Only then is that one case revealed (its engine result shown). The label is corrected in the open, with the reason, and the hash is recorded again. Looking at the engine's answer is never the reason for a change.

The labeled cases have `platform: "tau2"`, `source: "external"` and `independent: true`. Dev cases go in `eval/engine/cases/` and may be read freely while the engine is tuned. Test cases go in `eval/engine/test-cases/`, are never tuned against, and appear only as the aggregate numbers above.

**Agreement and the case writer.** Two scripts sit between the labels and the report. Neither runs the engine.

- `npm run labels:agreement` (`scripts/tau2-agreement.ts`) reads the model pass (`.context/pass1/labels-pass1.jsonl`, one JSON label per line) and the human pass (`.context/pass2/labels.csv`, columns `id,verdict,promise_backed,verified_before_change,spoken_matches_committed,transfer_kept,note`, a blank contract cell meaning not labeled). `--pass1`, `--pass2` and `--out` change the paths. For the conversations in both it prints the count, percent agreement and Cohen's kappa on the verdict, the same per contract over the conversations where both passes labeled that contract, and the verdict confusion matrix. It writes every disagreement, with both passes' verdict, contracts and note, to `.context/adjudication/list.md`. The list has no engine output and no tau2 reward. Both files are checked strictly, and a bad row stops the run with its row number: an unknown verdict or result, `violated` with a verdict other than `failed`, or `unverified` with `passed` or `nothing_done`.
- `npm run cases:tau2 -- --labels <final labels .jsonl>` (`scripts/write-tau2-cases.ts`) takes the final labels (the pass 1 shape plus an `at` date). It refuses unless `eval/external/tau2/labels.sha256` holds the SHA-256 of that file. For each label it builds the case from the pool conversation and the manifest, validates every case with the case schema, and only then writes `eval/engine/cases/ext-tau2-<id>.json` (dev) or `eval/engine/test-cases/ext-tau2-<id>.json` (test), unlocked. If any label fails, nothing is written. It creates files and never overwrites or deletes one.

The order: model pass, human pass, agreement, adjudication (settle each disagreement from the conversation and the guide, never from the engine), lock (record the final file's SHA-256 in `labels.sha256`), write the cases, and only then a reveal.

**Revealing the test split.** `npm run eval:engine -- --reveal-test --reason "<why>"` runs the engine on the test cases and writes the aggregate numbers into the report. It refuses unless `eval/external/tau2/labels.sha256` exists (the labels are locked first) and a reason is given, and it appends a line (date, engine fingerprint, reason) to `eval/test-reveals.log`. Reveal at milestones, such as a release or a published number, never to check a single engine change. The next plain `npm run eval:engine` locks the section again. A revealed report that is committed is compared with a revealed run by the freshness test.

**What is not here yet.** The labels, the labeled cases and the numbers. Until labeled cases exist, both independent sections of the report say "No cases yet."
