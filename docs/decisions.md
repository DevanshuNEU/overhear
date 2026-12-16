# Decisions and trade-offs

Overhear is built out of small decisions, and most of them answer one question: what do you say when you're not sure?

This page lists the big ones: what we chose, and what each choice costs. Every real choice gives something up. If a line here doesn't say what it gave up, that's a bug in this page.

## The one rule

A missed problem costs some value. A false alarm costs trust, and a checker nobody trusts is worthless. So when Overhear can't have both, it gives up recall to protect precision. It would rather let a problem slip past than flag a call that was fine.

Almost every decision below is this rule applied to one more situation.

## Where it started

The first version of Overhear, in September 2026, was an AI model grading calls. It read each transcript and scored it out of 100. Then we looked at what it scored. A call where the agent misheard the doctor's name, the caller had to correct it, and the agent then promised a nurse transfer it never made got a **99**.

The grader wasn't careless. It was reading a transcript, and on paper that call sounds great. A transcript can't tell you whether "you're booked" was true, because the truth is somewhere else: in the tool calls, and in the clinic's schedule. So we stopped asking a model for its opinion of the call and started checking the agent's words against the evidence. The grader was deleted in #97. Its design docs are in [`history/`](history/), kept so the reasoning stays visible.

## The verdict

- **Code decides every verdict. No AI model does.** Overhear reads the agent's words with rules and checks them against the tool calls in the record. The same call always gets the same verdict, and you can read the rule that gave it.
  - The cost: a promise phrased in a way the rules don't know goes unnoticed.
  - A model may one day suggest claims for a person to confirm. It will never mark a call Failed on its own.
- **The engine is pure.** `src/engine/` uses no network, no files, no clock, no randomness and no machine locale. `src/engine/purity.test.ts` reads every engine file and fails the build if one reaches outside. The cost: anything the engine needs, including the time a call is judged at, has to be passed in as data.
- **"Couldn't check" over guessing.** When the record can't decide a rule, that rule reads Couldn't check and the call reads Needs review. It never reads Passed. The cost: more calls for a person to look at.
- **A call that kept its promises but went badly needs review.** A goodbye loop (the agent says goodbye three or more times and never ends the call) or a system error read to the caller with no way forward turns a call that would pass, or read Nothing done, into Needs review. The reason says what the caller went through and asks a person to listen. A broken rule still reads Failed. Robotic dates and times only get their "Call experience" line, so a call with just those stays Passed. The cost: a call that sounds bad in a way the checks don't know still reads Passed.
- **A call where the caller asked and nothing was done never reads Passed.** Rules read the caller's turns for a request to book, cancel or reschedule. A call with no change of that kind (and no transfer to a person) needs review, with a "request not done" reason. A short call where the caller asked and nothing happened reads Needs review, not Nothing done, and a call whose lookups all found no openings says so. A refusal the agent stated doesn't settle it either: the reason says the agent said it couldn't. The cost: a caller who asked and then dropped it without saying so ("No, that's all" after the agent offered nothing) is flagged, and a phrasing the rules don't know is missed.
- **Nothing done is narrow.** It needs a caller who said 10 words or fewer, no tool call and no promise. The cost: a short question the agent handled well can read Nothing done.
- **A caller who hangs up during a transfer announcement isn't a failed transfer.**
  - If the caller hangs up within 8 seconds of the agent finishing (speech is estimated at 2.5 words a second), the transfer check reads Couldn't check.
  - A caller who keeps saying "Hello?" past that point, or waits in silence, is still Failed.
  - The cost: both numbers are estimates, so a slow talker or a long pause can tip a call either way. A record without word timestamps always reads Couldn't check.
- **A booking claimed before any attempt stays Failed, even if the caller hangs up.** The caller left believing something false.
- **An unknown transfer tool means Couldn't check.** If Overhear doesn't know an agent's transfer tool, a transfer claim with no transfer reads Couldn't check, because Overhear can't tell "never attempted" from "attempted through a tool it didn't recognise". A policy file that names every tool the agent has turns on the strict check: with a policy and no transfer tool in it, that claim reads Failed ([`policy.md`](policy.md)).

## The clinic's schedule

A tool that answers "ok" is not the same as an appointment on the calendar. The tool can succeed and write to the wrong place, a later step can remove the booking, or the agent can say "you're booked" after only holding a slot. So for practices on Open Dental, Overhear reads the schedule itself after the call. The details are in [`policy.md`](policy.md#practice-schedule) and the numbered rules in `src/engine/contracts/booked-on-schedule.ts`.

- **Read-only, by construction.** Local mode has no code that writes to Open Dental. It reads one appointment by its number, that appointment's history when it looks missing, and the practice's list of providers. The cost: Overhear can't fix anything it finds. It tells a person who can.
- **Gentle on the practice's server.** One request at a time per customer key, at least 5 seconds apart. Reads happen only while someone has Overhear open or a pull is running. There is no background service. The cost: a check can take a few minutes longer than it would with no limit.
- **Wait, then read twice.** The first read waits a settle time after the call (60 seconds in the example policy), so the booking has time to land. Overhear needs a second read before it says a booking was never made. The cost: no verdict for the first minute or two.
- **Checking is a state, not a verdict.** While a read is due, the call says "Checking the clinic's schedule" and shows no verdict at all. The cost: a list that isn't fully decided yet. We'd rather show that than a guess.
- **Absence is the strongest finding.** A booking missing on two reads, with no history at all, reads Failed. It needs no time zone and no reading of speech, so very little can go wrong in deciding it.
- **A time never fails a booking until the clinic's clock is known.** Open Dental stamps times with the office computer's offset. A different start, or a removal stamped close to the end of the call, reads Failed only when that read's server time carries the offset the policy expects. Otherwise it reads Couldn't check, with the reason that the time zone is in doubt. The cost: a real wrong-time booking on a misconfigured practice goes to review instead of failing.
- **The doctor must be the one the agent named.** When the agent names one doctor, that name fits exactly one provider on the practice's list, and the schedule has someone else, the call reads Failed. A name that fits nobody, or several people, reads Needs review. Overhear names a provider it can't identify as "another provider" and never prints its id.
- **A wiped test database is not a lie.** Open Dental's public test database is reset without notice, and a reset takes the booking's history with it. When a booking made after the call holds a lower appointment number than the missing one, the counter went backwards, so the call reads "The schedule was reset after this call, so Overhear can't tell". This rule exists only on the published test keys. On a real practice, a missing booking with no history reads Failed.
- **Give up honestly.** A read that fails is tried again after 1, 5 and then 15 minutes. After 8 failures in a row, or once the visit's day has passed, the call reads Couldn't check. A failed read never becomes a missing booking.
- **Bookings first.** Moves and cancels aren't checked against the schedule yet, and only calls pulled from Retell get schedule checks. The cost: a cancel that silently failed still goes unseen.

## Platforms

- **Retell, then LiveKit Agents.** Vapi and ElevenLabs come later.
- **LiveKit calls come in as files.** A LiveKit agent saves one session report per call (`ctx.make_session_report().to_dict()`), and Overhear reads those files. The cost: a few lines of code in the agent first.
- **Tool success is never taken from the platform alone.** Retell's `successful` and LiveKit's `is_error` only say whether the tool raised an error. So the order is:
  1. The platform saying the tool failed means it failed.
  2. Otherwise, the success field named in the agent's policy decides, when the payload has it.
  3. Otherwise, the platform saying it worked counts. The exception is a booking or verification result whose body reads like an error (an `error` field, `ok: false`, a status of "failed"). That reads Couldn't check, never Failed or Passed, because a guess must not decide either way.
  4. With no signal at all, it reads Couldn't check.
- **LiveKit end reasons are mapped to the reasons the engine already reads.** A participant disconnect means the caller hung up. A session the agent or code closed means the agent ended the call.

## Evidence and numbers

- **Every eval case so far is constructed, and labelled that way.** The cases are scrubbed calls from our own demo agent, named breakages of them, and reports generated by LiveKit's own library from our scripts. They show the engine does what we meant. They don't show how it does on other teams' calls, and no independent precision number is published until real calls are measured.
- **Constructed and independent numbers are never pooled.** The eval report prints them in separate tables, and a rate with no cases says "no data" rather than 100%.
- **A locked eval case fails CI when its verdict changes.** A kept call (`npm run check:pinned`) fails when any item its owner ticked changes.

## The product

- **Local first.** The Retell key, the Open Dental keys and every call stay on the user's machine. The app listens on 127.0.0.1 only and refuses requests from anywhere else. The cost: about five minutes of setup, and no team sharing yet.
- **"Keep as a test" locks Overhear's verdict on a call.** It doesn't replay the call against the agent yet. Replay is the next step.

## The public demo

- **Real product, sample calls.** The hosted page runs the real engine on sample calls when it loads. Most samples are named edits of one real call, which is why their rows show no start time: they would all share one, and Overhear doesn't invent times.
- **A visitor's own call is private and short-lived.** It's shown only to that visitor, through a signed cookie, and kept in memory for an hour. Overhear writes no call to disk. The demo clinic's backend does log each request the agent makes, with the name and date of birth a caller says, and deletes those rows after 24 hours. There is no live transcript, so the server's key never sits behind a public socket.
- **Spend is capped.**
  - Each visitor gets 3 calls per 10 minutes and 6 a day. The server takes 30 an hour, and each call is capped at 5 minutes.
  - A start Retell rejects gives its slot back.
  - The owner of a hosted copy logs in at `/owner` to skip the public limits during a demo.
- **Hosted copies fail closed.** Public pages open only with `OVERHEAR_PUBLIC_SAMPLES=1`, and a hosted copy with no password answers 503 instead of opening everything.

See [`SECURITY.md`](../SECURITY.md) for what was reviewed and how to report a problem.
