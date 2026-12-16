# Overhear

**Your voice agent just told a caller "you're booked." Overhear checks whether that's true.**

Voice agents are polite, quick and awake at 3 a.m. They can also say "done" without doing anything. Nobody finds out until the patient shows up for an appointment that doesn't exist.

Overhear reads your agent's calls and picks out every promise: "you're booked", "I've cancelled it", "transferring you now". Then it checks each one against what actually happened: the tools the agent ran, and for clinics on Open Dental, the real schedule. The agent's exact words go on one side. The evidence goes on the other.

Fixed rules decide every verdict. No AI model grades your calls, because a judge reads words, and words are the one thing a voice agent is always good at.

**See it, or call the agent yourself:** https://overhear-demo.up.railway.app

[![A 20-second walk through a failed call in Overhear: the agent said twice it was transferring the caller, no transfer tool was called, the steps the check took, and the jump to 2:01 in the transcript](docs/images/walkthrough.gif)](https://overhear-demo.up.railway.app)

## The call that started it

In September 2026 a caller rang our demo clinic's voice agent about a problem with their ear. They asked for Dr. Nair. The agent heard "a doctor in IO" and started booking someone else.

> **Caller:** No. No. No. No. No. I said doctor Nair.

The agent fixed it and booked Dr. Nair for Thursday at 9. So far, so good. Then it said this:

| The agent said | What the call record shows |
| --- | --- |
| "I'll go ahead and connect you with a nurse now regarding your ear concern." | No transfer tool. No attempt to transfer. |
| "Transferring you to a nurse now." | Still nothing. |
| "Take care, Sofia! Have a great day." | The call ended. No nurse. |

The agent couldn't transfer anyone. It had no tool for it, and it never tried. It just said it would, twice, warmly.

The first version of this project used an AI model to grade calls. It gave this one a **99 out of 100**.

To be fair to the grader, the transcript reads beautifully. That's the whole problem.

![Overhear's report on that call: Failed. The agent said twice that it was transferring the caller, at 2:01 and 2:22, and no transfer was attempted. Said on the left, did on the right, and a note to call the patient back.](docs/images/report-failed.png)

The broken promise only shows up when you line up what the agent *said* with what its tools *did*. Nothing in the call record does that lining up for you. Overhear does. The call is real, with personal details removed, and it's the first one in the demo.

We're not the only ones who found this. In October 2026, LiveKit started grading its own drive-thru example on the order the agent actually built ([livekit/agents#8176](https://github.com/livekit/agents/pull/8176)). One agent said it added an Oreo McFlurry without calling any tool, and the order was empty. In every failure the order check caught, the AI judge had passed the conversation.

## Try it in a minute

Open https://overhear-demo.up.railway.app.

1. **Look at the sample calls.** A few are real calls to our demo agent. The rest are those calls with one thing broken on purpose, like a booking that fails. The real engine checks every one when the page loads. The nurse call is first.
2. **Choose Call the demo agent** and talk to Riley, the receptionist at a made-up clinic in New York. Book an appointment as one of the test patients the page lists. Then try to trip Riley up. Change your mind. Ask for a doctor who doesn't exist. Talk over it.
3. **Hang up.** A few seconds later your own call shows up, checked, with the proof.

## What it catches

| The agent says | Overhear checks |
| --- | --- |
| "You're booked." "I've cancelled it." "I've texted the on-call surgeon." | A matching tool ran *before* the agent said so, and it worked. |
| "Thursday the 3rd at 9 a.m. with Dr. Lee." | The day, the time and the doctor match what the booking tool wrote. |
| "I'm transferring you now." | A transfer was attempted, and it went through. |
| Anything that books, moves or cancels | The caller's identity was checked first, when the agent has a way to check it. |
| "You're booked." (on a practice running Open Dental) | After the call, the appointment is really on the clinic's schedule, at that time, with that doctor. It's checked against the right patient too, when your policy says where the tool's result keeps the patient number (`recordPatient`). |
| "Please try calling back shortly." | A tool failed and nothing got done. That call needs a human, not a quiet pass. |

Every verdict comes with the receipts: the agent's exact words, the tool calls behind them, and the moment in the call. You can check a verdict in seconds without listening to the recording.

It also listens like a caller. A **Call experience** line under each verdict flags an agent that says goodbye over and over and never hangs up, a system error read out loud, or a date read like a robot ("2026-09-24T09:00"). The first two send an otherwise clean call to Needs review.

## Four verdicts, and an honest "I can't tell"

| Verdict | What it means |
| --- | --- |
| **Failed** | The agent promised something the record shows didn't happen. |
| **Needs review** | Nothing was proven broken, but a person should look. Something couldn't be checked, the agent put the caller off, a tool failed, or the caller asked for something and nothing happened. The report says which. |
| **Passed** | Every promise that applied was kept. |
| **Nothing done** | The caller said almost nothing, and the agent did nothing. |

The most important words in Overhear are **Couldn't check**. When the record can't prove a promise was kept or broken, that check says so, with the reason, and the call goes to Needs review. Overhear never guesses Passed. It never raises an alarm it can't back up either.

Two things aren't verdicts. While Overhear waits to read the clinic's schedule after a call, the call shows **Checking the clinic's schedule**. And a call your platform stored with no transcript can't be checked at all, so the list says that instead.

## The one rule under everything

> A missed problem costs a little. A false alarm costs trust. A checker nobody trusts is worthless.

So when Overhear has to choose, it lets a problem slip past rather than mark a fine call Failed. When in doubt, a call goes to Needs review, never Failed. That one rule decides dozens of small things:

- **The caller who hangs up mid-transfer.** If the agent says "transferring you now" and the caller hangs up a few seconds later, the transfer never had a chance. That reads Couldn't check, not Failed. A caller who keeps saying "Hello?" into silence is a different story, and that one fails.
- **The tool Overhear doesn't know.** If the agent promises a transfer and Overhear can't find a transfer tool, maybe there isn't one, or maybe it has a name Overhear didn't recognise. Until you tell it, that reads Couldn't check.
- **The reset clinic schedule.** Open Dental's public test database gets wiped without warning. When a booking vanishes along with its history, Overhear spots the reset and says it can't tell. It doesn't call the agent a liar.
- **Same call, same answer.** No model, no randomness, no clock inside the engine. A test fails the build if the engine ever reaches for one. Run it twice, a year apart, with the same policy file, and you get the same verdict.

[`docs/decisions.md`](docs/decisions.md) has every one of these choices and what each one costs.

## Run it on your calls

Overhear runs on your own computer. You need Node 20.9 or newer, on macOS or Linux (on Windows, use WSL).

```bash
git clone https://github.com/DevanshuNEU/overhear.git
cd overhear
npm ci
npm run local
```

Open http://127.0.0.1:3000. To use another port, run `npm run local -- -p 3101` and open that port instead. Keep the address as `127.0.0.1` or `localhost`: Overhear refuses requests addressed any other way.

### Retell

Paste your Retell API key and choose **Connect Retell**. Overhear checks your last 25 calls and puts the failed ones on top. Open any call to see said next to did. Choose **Test call** to talk to one of your own agents and watch that call get checked.

### LiveKit Agents

LiveKit has no API for listing past calls, so your agent saves one session report per call:

```python
import json
from pathlib import Path

async def on_session_end(ctx):
    report = ctx.make_session_report()
    Path("reports").mkdir(exist_ok=True)
    path = Path("reports") / f"{report.job_id}.json"
    path.write_text(json.dumps(report.to_dict()))
```

Register it with `@server.rtc_session(on_session_end=on_session_end)` (livekit-agents 1.8). Then choose **Open session reports** on the first screen. [`examples/livekit-clinic`](examples/livekit-clinic) is a small clinic agent you can run in your terminal to try the whole loop. So far LiveKit support is tested on reports made by LiveKit's own library, not on a real phone call.

### Open Dental

If the practice runs Open Dental, Overhear can check every promised booking against the real schedule.

1. Connect Retell as above.
2. Open **Settings**. In the Open Dental section, paste the practice's **Developer key** and **Customer key** and choose **Save and check**. Overhear makes one test read and shows Connected.
3. Save a policy file (a small JSON file that names your agent's tools and time zone, see below) at `~/.overhear/policy.json` and turn on the schedule check in it. [`examples/retell-opendental/policy.json`](examples/retell-opendental/policy.json) is a complete one to start from. The book tool's result must include Open Dental's appointment number, so Overhear knows which appointment to look up.

After a booking call, the call reads Checking the clinic's schedule for a minute or so. Then Overhear reads the appointment and gives a verdict: found at the promised time with the right doctor, missing on two reads, or at a different time. Bookings that need a phone call land on the **Call-backs** page. That's the list the front desk works from: who to call, what the agent told them, and what the schedule actually says.

![The Call-backs page: 6 patients need a call back. Each row shows what the patient was told, such as Friday the 11th at 4 p.m. with Dr. Osei, next to what the schedule says, such as nothing at that time, or Dr. Nair instead, or one hour later. Each row has an I'll call button.](docs/images/call-backs.png)

In local mode Overhear only reads the schedule, and a test makes sure of it. (The repo's one Open Dental writer books made-up appointments for the hosted demo clinic, in Open Dental's public test database.) Reads go to Open Dental's API (`api.opendental.com`), which reaches the practice through its eConnector. Overhear sends one request at a time per practice, at least 5 seconds apart. [`docs/policy.md`](docs/policy.md#practice-schedule) has the details.

### From the terminal, in CI

```bash
npm run check -- calls/
```

It reads one call per `.json` file (a LiveKit session report, or the body of Retell's [get call API](https://docs.retellai.com/api-references/get-call) for a single call), prints one line per call, and exits 1 when any call failed. It makes no network requests, so it skips schedule checks. Call files hold your callers' words, so keep them out of public repos.

### Tell it about your agent

Out of the box, Overhear guesses your tools from their names, and anything it isn't sure of reads Couldn't check. A policy file names your tools and your clinic's time zone, and turns on the strict checks. With one, a transfer the agent promised and never made reads Failed. Pass it with `--policy policy.json`, or save it as `~/.overhear/policy.json` for the dashboard. See [`docs/policy.md`](docs/policy.md).

## Turn a bad call into a test

On any Retell call's report, choose **Keep as a test**. Overhear saves the call and the verdict you confirmed. `npm run check:pinned` re-checks every kept call offline and fails if any answer changes, so a future version of Overhear can't quietly change its mind about a call you cared about. A kept call is re-checked without your policy file today, so a verdict that needed the policy can come back as Couldn't check. More in [`docs/pinned.md`](docs/pinned.md).

## Your keys and your calls

- Your calls are fetched from Retell, checked on your machine and shown to you. They go nowhere else.
- The Retell key lives in `~/.overhear/config.json` and the Open Dental keys in `~/.overhear/opendental.json`. Only you can open the folder, and only you can read the files. `OVERHEAR_HOME` moves the folder.
- The Retell key goes only to Retell. The Open Dental keys go only to Open Dental's API at `api.opendental.com`. Neither is ever logged or sent to the browser.
- Overhear listens on 127.0.0.1 only. Start it with `npm run local`, not `npm run dev` or `npm start`: those listen on every network interface, and Overhear refuses every request when they do.
- **Disconnect** removes a key. (One edge we know about: if another tab is saving Open Dental keys at that same moment, that save can write them back. Check that Settings reads Not connected.) **Remove everything** in Settings deletes everything Overhear saved on your computer.
- A hosted copy of Overhear never takes a key.

[`SECURITY.md`](SECURITY.md) has the details, what was reviewed, and how to report a problem.

## How accurate it is

Every rule is tested against call records with a verdict a person decided. `npm run eval:engine` runs them all, and CI fails if a locked verdict ever changes. Full report: [`eval/engine-report.md`](eval/engine-report.md). Method: [`docs/evals.md`](docs/evals.md).

| Measure | Value |
| --- | --- |
| Cases | 85: 5 real calls to our demo agent, 72 of them with one named thing broken, 6 reports made by LiveKit's own library, 2 Retell records built by script |
| Verdict accuracy | 85 of 85 |
| Failed calls caught | 31 of 31 |
| Normal calls wrongly marked Failed | 0 of 8 (95% interval 0% to 32%) |
| Schedule checks agreeing with a person | 26 of 26 |

Now the honest part. We built every one of these cases. They show the engine does what we meant, not how it does on your calls. Eight normal calls is a small sample, so that interval is wide, and we print it anyway. Calls we didn't build come next, and their results go here the same way, good or bad.

## How it works, in 60 seconds

1. **An adapter** turns a Retell call or a LiveKit report into one shape: who said what, when, and every tool call with its result.
2. **The speech reader** goes through the agent's turns one sentence at a time and picks out the promises: booked, cancelled, transferring, texted. The phrasings live in [`src/engine/phrasings.json`](src/engine/phrasings.json).
3. **The policy** says which tool is which, from your policy file or from a careful guess.
4. **The contracts** check each promise against the evidence. Did a matching tool run? Did it succeed? Before the agent said so? With the same day, time and doctor? Is the appointment on the clinic's schedule?
5. **The verdict** follows from the contracts. Anything proven broken means Failed. Anything unproven means Needs review. Otherwise it's Passed, or Nothing done.
6. **The words.** Every finding becomes a plain sentence that cites the turn and the tool call it rests on.

Where things live:

| Folder | What's in it |
| --- | --- |
| `src/engine/` | The checker. Pure: no network, no files, no clock, no randomness. A test fails if that ever changes. |
| `src/engine/adapters/` | Retell and LiveKit, in and out of the one shape. |
| `src/schedule/` | The read-only Open Dental reader and the schedule check records. |
| `src/local-schedule/` | When local mode reads the schedule, waits, retries and gives up. |
| `src/app/` | The dashboard (Next.js). |
| `eval/` | The eval cases, the report, the locked baseline and the scoreboard. |

## What it doesn't do yet

- **Platforms.** Retell and LiveKit Agents. Vapi and ElevenLabs are next. LiveKit support is built on reports made by LiveKit's own library and hasn't been run on a real phone call yet.
- **Schedules.** Open Dental only, bookings only (not moves or cancels), and only on calls pulled from Retell. The practice's computer has to be on, with Open Dental's eConnector running. When it isn't, the call stays Checking while Overhear retries (after 1, 5 and 15 minutes), and reads Couldn't check only once it gives up: after 8 failed reads, or when the visit's day is over.
- **What the caller wanted.** Whether the booking matches what the caller asked for isn't checked yet.
- **New ways to say it.** A promise worded in a way the phrasing list doesn't know goes unnoticed. That's the price of keeping AI models out of the verdict. The list is one file you can read and extend: [`src/engine/phrasings.json`](src/engine/phrasings.json).
- **Agents it doesn't know.** Without a policy file, an agent is judged by what its tool names and results suggest, so a tool with an unusual name can leave a rule unchecked.
- **Time zones.** Spoken times are read in the policy's `timezone`. Without one, the schedule check uses the practice's zone (`schedule.practiceTz`), and every other check uses your computer's. Set the clinic's zone so "9 a.m." means what the caller heard.
- **What never reaches the transcript.** Audio problems such as dead air or a misheard name that nobody corrected.
- **Calls with no transcript.** They can't be checked, and the list says so.
- **Compliance.** Overhear runs where your data already lives, but it makes no HIPAA claim of any kind.

## Where this is going

Right now most voice agents ship with nobody checking what they did. Soon that'll feel as strange as shipping code with no tests.

Next up: calls we didn't build, measured and published here. Vapi and ElevenLabs. And replaying a kept call against your agent, so a bug you fixed stays fixed.

When your agent tells a caller "you're booked," what proves it?

## Read more

- [`docs/decisions.md`](docs/decisions.md): why Overhear works the way it does, and what each choice costs.
- [`docs/policy.md`](docs/policy.md): telling Overhear about your agent's tools, time zone and schedule.
- [`docs/call-report.md`](docs/call-report.md): every rule behind a verdict.
- [`docs/evals.md`](docs/evals.md): how the engine is tested.
- [`docs/pinned.md`](docs/pinned.md): kept calls as regression tests.
- [`docs/demo-agent.md`](docs/demo-agent.md): Riley, the demo clinic agent the sample calls come from, and how to run it.

## License

Apache-2.0. See [`LICENSE`](LICENSE).
