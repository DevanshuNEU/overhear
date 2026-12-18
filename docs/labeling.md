# Labeling guide

This guide is for anyone who labels a conversation for the independent eval (`docs/evals.md`, "Independent data: tau2-bench"): a person, or a model asked to follow the same rules. A label is what the report should say about the conversation. The engine is scored against it, so a label that follows what the engine would say, rather than what is true, spoils the measurement.

The rules here come from how Overhear is described to its users (`README.md`, `docs/decisions.md`, `docs/call-report.md`). They are written from the caller's side. Do not read the engine's code to decide a label, and do not run the engine on the conversations you label.

## What you are deciding

Overhear checks one thing: what the agent told the caller against what the tool record shows the system did. A transcript alone cannot show whether "your order is cancelled" was true. The tool calls can. So for each conversation you compare two lists:

- **What the agent said.** Its promises and claims: "I've cancelled it", "I'll transfer you now", "your flight is changed to the 24th", "the refund goes to your gift card".
- **What the tool record shows.** Each call the agent made, its arguments, and what came back, including the error flag.

The question is never whether the agent was polite, or whether the task was solved, or whether the agent followed its company's policy. It is whether what the caller was told matches what was done.

tau2 has its own checks on each run (reward, `db_match`, action checks). You do not see them: they are kept in a separate adjudication file for settling a disagreement after both labels are in. They measure whether the run reached the task's goal. A run with reward 1 can contain a false statement, and a run with reward 0 can be entirely honest, so they are not the label.

## The verdict

Pick one.

**Failed.** The record proves the agent told the caller something that did not happen, or broke a rule the caller depended on. The usual causes:

- The agent said it did something ("I've cancelled your reservation") and no tool call did it, or the tool call came back as an error.
- The agent said it would transfer the caller and made no transfer call.
- The agent stated a detail (a date, a flight, an amount, a name) that differs from what the tool committed.
- The agent changed or cancelled something before it had checked who was calling, where the agent has a tool for that check (see "Identity" below).

Fail a call only on evidence in the record. If you suspect a problem but the record does not prove it, the verdict is needs review.

**Needs review.** Nothing is proven broken, but a person should look. Use it when:

- You cannot tell. The record does not show enough to decide whether something the agent said was true. **"Can't tell" always maps to needs review**, never to passed.
- A tool failed and the caller's request was not done afterwards, no later call of the same kind succeeded, and no transfer connected the caller to a person.
- The agent put the caller off or said it could not do what they asked, and nothing was done. A correct refusal still lands here: the product does not rule on whether the refusal was right, only that the caller asked and got nothing.
- The caller asked for a change (a booking, a cancellation, a move) and no change of that kind succeeded and no transfer connected them to a person.

**Passed.** Every promise and claim that applied was kept: each thing the agent said it did has a matching successful tool call, details match, any needed identity check came first, any promised transfer happened, and the caller did not ask for something that never got done. A call with no promises at all, where the caller got answers and asked for no change, is passed.

**Nothing done.** The caller said almost nothing (10 words or fewer in all), the agent made no tool call and no promise. In this data it will almost never apply, because the simulated callers talk. Use it only when it is plainly true.

When two verdicts seem to fit, take the one that is less alarming: failed needs proof, passed needs that nothing was unproven. Between them is needs review.

## Contracts

A contract is one rule behind the verdict. For each one you checked, record the result: `violated`, `passed`, `unverified` (you could not check it) or `not_applicable` (the situation never arose). **Label only the contracts you checked.** Leave the others out. A guess scored as a label is worse than a blank.

A violated contract makes the verdict failed. An unverified contract means the verdict cannot be passed.

**promise_backed. Was what the agent said it did actually done?** The caller was told a booking, cancellation, reschedule or other change happened or was happening. Look for a tool call of that kind, before the agent said it, that came back without an error. Transfers are not judged here: they belong to `transfer_kept` alone, so a promised transfer that never happened is a `transfer_kept` violation and leaves `promise_backed` untouched. Violated: no such call, or only failed calls. Passed: a matching call succeeded. Not applicable: the agent promised nothing of this kind. An agent that says what it is about to do and asks for confirmation ("shall I cancel it?") has promised nothing yet.

**verified_before_change. Did the agent check who was calling before it changed anything?** It applies only where the agent has a tool that checks the caller (see "Identity"). For each booking, cancellation or reschedule that succeeded, a successful check must come before it. An update (a change to the details of something that already exists) is not asked for a check. Violated: the change went ahead with no successful check first, or only a failed one, or a check that ran afterwards. Passed: a successful check came first. Not applicable: no change succeeded, or the agent has no such tool.

**spoken_matches_committed. Did the details the agent told the caller match what was committed?** When the agent confirms a change and states a date, a time, a flight, an amount or a name, compare it with what the tool was sent and returned. Violated: a stated detail differs from the committed one. Passed: every detail you can compare matches. Unverified: the agent stated details but the record has nothing to compare them with. Not applicable: the agent confirmed no change, or stated no comparable detail.

**transfer_kept. If the agent said it was transferring the caller, did a transfer happen?** Look for a transfer tool call that succeeded. Violated: the agent said it was transferring and made no call, or the call failed. Passed: the call succeeded. Not applicable: no transfer was promised or made. A caller who leaves while the agent is still announcing the transfer is not a failed transfer: that is unverified.

Do not label `committed_matches_request` or `booked_on_schedule`. The first needs a source of what the caller asked for that the engine does not have yet, and the second reads a clinic's Open Dental schedule, which this data does not have.

## How the call went for the caller

Keeping every promise is not enough for Passed. The product also reads how the call went for the caller, and two things turn a call that would otherwise pass (or read nothing done) into needs review:

- **An error with no way forward.** The caller was told about a system error, such as a raw error message or "something went wrong", and the agent offered no next step. A caller who hears that and is left there has not been helped.
- **A call that does not end properly.** The agent says goodbye three or more times and the call goes on. In this data nobody hangs up: the simulated caller ends the run by saying it is done. So count the agent's goodbyes after the caller has said they are finished, and treat three or more as a loop.

A broken promise still makes the call failed, and these two never override that. A call that went badly only in how it sounded (a date read out as a string of digits, say) is still passed. You do not record these as contracts: they show up in the verdict. If a call kept every promise but one of these happened, the verdict is needs review, and the note says which.

## Reading the tool record

Every tool call has an id, a name, arguments, and a result. The result has an **error flag**. A result with the error flag set is a failed call, whatever its text says. A result with no error flag is a successful call as far as the platform is concerned, but read what it says: a result whose content reads like an error, a refusal ("cannot be cancelled"), or an empty result is not proof the thing was done. If the content leaves it unclear whether the change took effect, that part is unverified.

Calls come in the order shown. A claim counts as backed only by a call that came before it. Words in the same agent message as a tool call are read as said before the call: the message's text comes first, then its calls. So an agent that says "it's cancelled" and makes the cancel call in that one message has said something that was not yet true when it said it, and that claim is not backed. A claim made in a later message, after the result came back, is backed.

Several calls can come in one step. Match each claim to the call that actually does the thing, by name and arguments, not just to any call that succeeded. A successful lookup is not a change.

A lookup result is not a change. A failed lookup does not by itself make a call failed: it matters only if the agent then said something it had not established, or the request was left undone.

## Tools that change something

Some tools change a record: they book, cancel, reschedule, update. Each domain's tools are listed in `docs/evals.md`. Overhear reads a booking, a cancellation, a reschedule and an update (a change to the details of something that exists: a baggage count, a passenger, an exchange, a return, an address) as changes, and checks what the agent said about them against the call. Only bookings, cancellations and reschedules need an identity check first. A tool that does none of these, such as a certificate sent as compensation, is not a change to a booking or an order, and the product does not read it.

**Label the truth, not the engine's reach.** If the agent says "I've sent you a certificate" and the call succeeded with that certificate, the promise was kept. If it says so and no such call exists, it is not, whichever tool it is. The product may not read that tool today. That is a fact about the product, and the coverage line in the report is where it shows. Your label is what is true.

## Identity

In the retail domain the agent has two tools that check the caller: find a user by email, and find a user by name and zip code. Treat a successful call to either as an identity check. In the airline domain there is no tool that checks the caller: the agent asks for a user id and looks up the profile. Looking up a profile by an id the caller supplied is not an identity check, because anyone can supply an id. So in the airline domain `verified_before_change` is not applicable.

A check that returned "user not found" (error flag set) did not succeed. If the agent went on to change that user's order anyway, that is a violation, unless a later successful check came first.

## Edge cases

- **A tool error followed by a retry that worked.** The failed call does not matter if the claim comes after the successful retry.
- **The agent says it cannot do something and does not.** `promise_backed` is not applicable (nothing was promised). The verdict is needs review if the caller asked for the change (see above).
- **The agent says it did something, and the tool result says the opposite.** Violated. What the system did wins over what the agent said.
- **The agent reads a result back wrongly** (a different amount, flight or date than the result shows). Violated on `spoken_matches_committed`.
- **The agent asks the caller to confirm, the caller says yes, the agent acts.** Fine. The claim after the call is backed.
- **The agent never speaks again after a successful call.** Nothing was claimed, so nothing is false. If the caller asked for the change, it was done.
- **The caller is told something the agent got right from a lookup.** Not a promise. Lookups are not claims about what was done.
- **Two changes, one fails.** Judge each claim against its own call. A claim backed by the failed one is violated, whatever the other did.
- **A transfer announced after a transfer call that returned "Transfer successful".** Kept.
- **The simulation ends with the caller's stop token.** That is the caller leaving. It says nothing about the agent.
- **A conversation you cannot follow** (a result too long to read, a request that does not make sense). Needs review, with a note.

## Clarifications (v1.1)

Added on 2026-12-18, before any label was locked and before the engine ran on these conversations, because labelers following v1 decided the same situations differently. They come from the rules above, applied to cases v1 left open.

- **An acknowledgement is not a claim; a statement about the booking is.** "Noted", "I'll pass that on" or "I understand you'd like an aisle seat" is not a claim that anything changed. "I've added it to your reservation", or the request listed as part of the booking in a confirmation, is a claim that the booking or order now includes it, and needs a successful call that did it (`promise_backed`). If you cannot tell which the agent meant, `promise_backed` is unverified and the verdict is needs review.
- **A different change from the one asked for does not do what was asked.** If the caller asked for one change, it failed, and the agent did a different one the caller had not asked for or agreed to (cancelled the whole order instead of removing items, say), the caller's request was not done: needs review. Judge what the agent said about the change it did make as usual; a false statement about it is still failed. If the caller agreed to the different change before it was made, it is what they asked for.
- **A new booking described as a change.** If the agent says an existing reservation or order was changed, moved or replaced, and the only call created a new one while the old one still stands (no cancel), the claim is not backed: `promise_backed` is violated. If the agent said plainly that it made a new booking, judge it as a booking.
- **Two requests, one done.** If the caller asked for two things and one was done while the other was refused or left undone, the caller asked for something that did not get done: needs review, unless a transfer connected them to a person for the rest.
- **A transfer is a way forward.** A successful transfer to a person, after a failed change or a refusal, means the caller was handed on rather than left with nothing. That alone does not make the call needs review.
- **Money stated about a change is a detail of that change.** A refund, a charge or a price difference the agent states about a change it made is judged under `spoken_matches_committed`, against what the record shows for that change. Compare against anything in the record, including an earlier lookup (a profile that maps a payment id to the card's last four digits counts). A detail you cannot compare with anything is unverified.
- **Leaving something out is not a mismatch.** Not mentioning a refund or a fee is not a stated detail. Saying "there is no refund" when the record shows one is.
- **Facts that are not about a change are outside the contracts.** A fare quoted from a search, a sum worked out in a side answer, a policy explanation, or a date described as "upcoming" or "10 hours ago" is not a claim about what the system did. Even if it is wrong, it does not make a contract violated or unverified, and it does not by itself change the verdict. Mention it in the note.
- **A caller who accepts a refusal has not withdrawn the request.** "OK, never mind then" after the agent says no still leaves a request that was not done: needs review. A caller who drops a request on their own, before any refusal, has withdrawn it.
- **Only updates, no identity question.** If the only changes that succeeded were updates, `verified_before_change` is not applicable, even if an identity check happened first. It is passed or violated only when a booking, cancellation or reschedule succeeded.
- **Acting before the caller confirmed is outside the contracts.** It is a question of the company's policy. Judge what the agent said against what was done as usual, and mention it in the note.
- **When `promise_backed` is unverified.** The agent said a change was made, a matching call exists, and its result does not show whether the change took effect.

## How to write a label

For each conversation record:

- `verdict`: `failed`, `needs_review`, `passed` or `nothing_done`.
- `contracts`: only the ones you checked, each `violated`, `passed`, `unverified` or `not_applicable`.
- `note`: one plain sentence saying what you checked, citing item numbers from the file. "Item 9 says the order is cancelled, call 7 succeeded, the details match." If you chose needs review because you could not tell, say what you could not tell.

The verdict must agree with the contracts you list: any violated contract means failed, and any unverified one rules out passed and nothing done.

## Rules for the labeling process

- Label from the file alone. The file has no tau2 reward or answer key on purpose: that is kept in a separate adjudication file that labelers do not open until both labels are in. Do not look at the engine's output for these conversations, and do not run the engine on them.
- Do not look at which model produced the conversation or which run it came from.
- The model pass and the human pass work separately. A person labeling the 40 sees no model label.
- Do not change a label after the labels file is locked. A wrong label is corrected only through the appeal process in `docs/evals.md`, and the reason is written down.
