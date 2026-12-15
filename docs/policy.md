# Policy file

A policy tells Overhear what your agent's tools are. Without one, Overhear guesses from tool names and from what the tools sent and returned. A guess can't prove a tool does not exist, so when the agent says it is transferring a caller and the call has no transfer, Overhear reads Couldn't check, never Failed. It can't tell "never attempted" from "attempted through a tool I did not recognise".

With a policy, you promise that it names every tool your agent has. Overhear then trusts that promise. If the agent says it is transferring the caller and your policy has no transfer tool, or the tool was never called, the call reads Failed.

A policy is a JSON file. There is no other format. The file is checked against the same schema Overhear uses inside every report (`PolicySchema` in `src/report/schema.ts`), and the policy that judged a call is saved in that call's report.

## Using it

On the command line, pass the file with `--policy`:

```
npm run check -- reports/ --policy policy.json
```

In the local dashboard, save the file as `policy.json` in the Overhear folder (`~/.overhear/policy.json`, or `$OVERHEAR_HOME/policy.json` when you set that). The dashboard reads it for every call it checks, both pulled Retell calls and opened session reports, and picks up edits on the next call. If the file is not a valid policy, the dashboard ignores it, writes one fixed sentence to its log, and checks calls as if the file were not there. Run the command line check on the same file to see what is wrong with it. The hosted demo never reads a policy file.

The Overhear folder and the file must belong to you, and neither may be writable by anyone else. The file must be a plain file, not a symlink, and under 256 KB.

## An example

This is a complete policy for a clinic agent that can look up open slots, verify a patient, book and cancel appointments, and transfer a caller to a nurse.

```json
{
  "packs": ["healthcare"],
  "timezone": "America/New_York",
  "success": "result.ok",
  "tools": {
    "verify_patient": {
      "role": "verify",
      "success": "result.verified",
      "patientId": "result.patientId"
    },
    "check_availability": {
      "role": "lookup",
      "items": "result.slots",
      "id": "item.id"
    },
    "book_appointment": {
      "role": "change",
      "kind": "book",
      "id": "args.slotId",
      "patientId": "args.patientId"
    },
    "cancel_appointment": {
      "role": "change",
      "kind": "cancel",
      "id": "args.appointmentId",
      "required": []
    },
    "transfer_to_nurse": {
      "role": "transfer"
    }
  },
  "fields": {
    "date": { "path": "item.startsAt", "type": "date", "required": true },
    "time": { "path": "item.startsAt", "type": "time", "required": true },
    "provider": { "path": "item.providerName", "type": "name" }
  }
}
```

## What each field does

`packs` names the groups of checks. Today every call gets the same checks, whatever the file says: that what the agent promised was done, that the details it spoke match what was committed, that a transfer it promised happened, that a notification it claimed was sent, and that the caller was verified before any booking, cancel or reschedule (when the agent has a verify tool). The report records them as `healthcare`, so use that.

`timezone` is an IANA name such as `America/New_York`. It is the zone the agent speaks clinic times in and your tools store them in, and Overhear reads spoken times in it. It can differ from `schedule.practiceTz` below: the example agent speaks Eastern, while the test database it books into formats times at Pacific. Leave it out and Overhear uses the zone of the machine running the check, or the one you pass with `--tz`.

`success` is a path to a true or false value in a tool's result that says whether the tool worked, used for every tool that does not set its own. Leave it out and Overhear uses what the platform reports, unless the result reads like an error, in which case it says it could not check.

`tools` lists every tool the agent has, by its exact name. Each tool has these keys:

- `role` is one of `verify`, `lookup`, `change`, `transfer` or `notify`. It is the only required key. A verify tool proves who the caller is. A lookup tool lists options, such as open slots. A change tool books, cancels, reschedules or updates something. A transfer tool hands the caller to a person or another line. A notify tool texts, pages or messages someone, such as the on-call surgeon. Naming a verify tool is a rule: every booking, cancel and reschedule must come after a verify call that succeeded, in the same call. A change made while the verify call is still running (calls in parallel), after a verify that failed, or for a new patient the verify did not find reads Failed. Name a verify tool only if that is your rule.
- `kind` is for change tools only: `book`, `cancel`, `reschedule` or `update`.
- `success` is a path to a true or false value in this tool's result.
- `id` names which item a change acts on. For a lookup it is a path inside one item, such as `item.id`. For a change it is a path to the argument that holds the same id, such as `args.slotId`. This is how Overhear knows which slot a booking took, and so which date and time were committed.
- `items` is for lookup tools: the path to the list of options in the result.
- `patientId` is where the patient's id sits: in a verify tool's result, and in a change tool's arguments. Overhear uses it for one thing: when both are set and equal, the passed identity-check finding says the check was "for the same patient". It never fails a call, so a missing or different id changes nothing else. It is safe to leave out.
- `required` is a list of field names that must have a value for this tool's change. Leave it out and the fields marked required in `fields` apply. An empty list means none are required, which suits a cancel tool that has no date or time.

`fields` names the details Overhear compares between what the agent said and what the system committed. Each has a `path` and a `type`. The types are `date`, `time`, `datetime`, `name`, `string`, `number`, `money` and `id`. Set `required` to true when a detail with no value should stop Overhear from calling the call checked. The keys `date`, `time` and `provider` are the ones the scheduling checks compare.

Every path starts with a root. `args` is the arguments the agent sent to the tool. `result` is what the tool returned. `item` is one entry of a lookup's list. `call` is the call's own fields. After the root come the names to follow, separated by dots, and a number picks an entry from a list, as in `result.slots.0.id`. A path that starts with anything else makes the call read as an error that names the path.

`request` is optional and reserved for a later check that compares what the caller asked for with what was committed. Leave it out.

## What changes when you give one

The checks that need to know every tool become strict.

- A transfer the agent promised, with no call to a transfer tool, reads Failed. Without a policy it reads Couldn't check.
- A booking the agent announced with no call to a change tool reads Failed. That already holds without a policy, so a policy does not change it, but the tools you name are how Overhear knows which calls count as bookings.
- Name every tool your agent has. A call that uses a tool your policy does not name gets the cautious reading: Overhear still uses your tools and fields, but it stops trusting the policy as complete for that call. A promised transfer then reads Couldn't check, as it would without a policy, and Overhear says it could not check what the unnamed tool did. Add the tool to the policy to have it checked.
- The details of a committed change are read from the paths you gave, so a wrong date, time or provider in what the agent said is found by name.

If a policy is incomplete, a call can read Failed when the agent did nothing wrong. That is the cost of the promise. When a Failed call surprises you, look first for a tool the policy does not name.

## Practice schedule

With the `practice_schedule` pack and a `schedule` block, the local dashboard checks each booking against the clinic's Open Dental schedule, not only against what the agent's tools returned. The pack runs the same checks as `scheduling` and adds `booked_on_schedule`: the booking the agent promised must be on the schedule, active, for the right time. Save the clinic's Open Dental keys first, in the Open Dental section of Settings (`/settings`) in the dashboard. Overhear only reads the schedule. It never writes to it.

`packs` has `practice_schedule` in it. The `healthcare` pack does not include it, so list it too if you want both.

Three optional keys on a tool tell Overhear where to find the booking in the tool's result:

- `recordId` is a path to the Open Dental appointment number (`AptNum`) in the book tool's result, such as `result.appointmentId`. Overhear reads that appointment by number. **The book tool's result must include Open Dental's `AptNum`.** Without it Overhear has nothing to look up, and the booking reads Couldn't check ("the call gave no booking number to look up"), never Failed.
- `recordPatient` is a path to the patient number (`PatNum`) in the result. When it is set, the schedule row must belong to that patient. Leave it out when your tool's result has no `PatNum`: the patient is then not compared.
- `hold` is true for a tool that only holds a slot. A hold is not a booking, so an agent that tells a caller "you're booked" after only a hold reads Failed.

The `schedule` block says how to read the schedule:

- `source` is `opendental`, the only source today.
- `practiceTz` is the practice's IANA time zone, such as `America/Chicago`. It is the clinic's wall clock, which is the zone of the office machine running Open Dental, and it decides the day of the visit. If it differs from `timezone`, set both: `timezone` for what the agent says, `practiceTz` for what the schedule holds.
- `settleMs` is how long to wait after the call ends before the first read, in milliseconds (at least 1000). It gives the booking time to reach the schedule. 60000 is a good start.
- `startFields` lists the policy fields (of type `date`, `time` or `datetime`) that hold the booking's start. Only these are compared with the start on the schedule. Leave it out and the start is not compared.

A booking is read once the settle time has passed, and Overhear waits for a second read before it says a booking was never made. While a call is waiting, the call list and the report say "Checking the clinic's schedule" and show no verdict, and the call-back list counts it under "Couldn't check yet". A read that fails is tried again after 1, 5 and then 15 minutes. After 8 failed reads in a row, or once the visit's day has passed, Overhear stops and the call reads Couldn't check, never Failed.

A time is never enough to fail a booking until the clinic's clock is known. Open Dental stamps times with the offset of the office machine (verified on a real install on 2026-12-15: an Eastern office PC returns -05:00). So a read counts as time-verified only when Open Dental's own `serverDateTime` for that read carries the same offset as `practiceTz` at that moment. Until it does, a difference that rests only on a time (a different start, or a removal stamped close to the call's end) reads Couldn't check, with the reason that the time zone is in doubt. A booking that was never made, found absent by two reads with no history at all, still reads Failed. One exception, only on Open Dental's shared test database (the published test keys): it is reset without notice, and a reset removes old bookings together with their history. There, when a booking entered after the call holds a lower appointment number than the missing one, the counter went back, so the call reads Couldn't check ("The schedule was reset after this call, so Overhear can't tell"), never Failed. The bookings it compares are saved in the report. The rule is decided from a check's first answer and never changes a call that has settled. On any other keys it does not exist, and a booking found absent by two reads with no history reads Failed.

`examples/retell-opendental/policy.json` is a complete policy for a Retell clinic agent that books into Open Dental.

## A worked example

`examples/livekit-clinic/policy.json` is the policy for the LiveKit clinic agent in `examples/livekit-clinic/`. Its README shows the command that uses it.
