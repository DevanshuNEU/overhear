# Security

## Report a problem

Open a private security advisory on GitHub for this repository. Please do not open a public issue for a security problem.

## What stays where

### Local mode

- Your Retell key is saved in a file in your home directory. The folder is readable only by you, and so is the file.
- The server listens on loopback only (127.0.0.1) and refuses any request whose Host is not loopback.
- Every request that changes something must come from the same origin, and cross-site requests are refused.
- The key is never logged. It is sent only to Retell. It is never sent to the browser.
- Your calls never leave your machine. They are fetched from Retell, checked on your machine, and shown to you.
- **Remove everything** in Settings deletes everything Overhear saved on this computer: keys, kept calls and schedule checks.

### Open Dental, in local mode

- The developer and customer keys are saved in `opendental.json` in the same private folder (folder mode 0700, file mode 0600). They are never logged, never put in an error message and never sent to the browser. They are sent only to Open Dental's API.
- Overhear only reads. Local mode has no code that writes to Open Dental. It reads one appointment by its number for each booking the agent promised, that appointment's history when it looks missing, one patient's appointments when you mark a call-back row Rebooked, and the practice's list of providers.
- For each customer key, Overhear sends one request at a time, at least 5 seconds after the one before. Reads run only while someone has Overhear open or a pull is running. There is no background service.
- Open Dental returns the whole appointment row, note included. Overhear does not save the note.
- **Disconnect** in the Open Dental section of Settings deletes the keys. Known gap: a key save already under way in another tab can write them back after Disconnect answers. A fix is tracked as OVE-159. Until then, check that Settings reads Not connected.
- The local Privacy page (`/privacy`) lists every read in plain words, with the source files each statement was checked against.

### The public demo

- A hosted copy holds no Retell key of its own for visitors to use. It talks to the demo agent only.
- A visitor's call is shown only to that visitor. A signed cookie names the call, and the server checks it on every read.
- Overhear keeps your call in memory for an hour. A restart forgets every call. Overhear writes no call to disk.
- The demo clinic's backend logs every request the agent makes, with its arguments, in its database. That includes the name and date of birth a caller says, even when they don't match a test patient. An hourly job on the server deletes those rows once they are 24 hours old, so none lasts longer than about 25 hours. Use a test patient, not your own details.
- The demo clinic books, moves and cancels appointments as real rows in Open Dental's shared public test database, for made-up patients only. `src/clinic/opendental-writer.ts` is the only file allowed to write to Open Dental, and a test checks that. It changes only rows that carry its own tag, and it stops at 25 write attempts a day by default. Local mode can't create the writer at all.
- Retell records calls on the demo account. That recording is Retell's, not Overhear's.
- Spend is limited. Each visitor gets 3 starts per 10 minutes and 6 per day, and the whole server gets 30 per hour. A start that Retell did not accept is not counted.
- A hosted copy with no password set answers 503 on every page that is not a public sample.

### For the owner of a hosted copy

Open `/owner` before a demo and enter the password. It sets a 12 hour cookie so the call button skips the public limits. Without a password set, the page does not exist.

## Reviewed on 2026-11-21

A review of the code, the dependencies and a running build found these, and all of them are fixed:

- Next.js and the packages with open advisories (undici, zod, sharp) were upgraded. The production dependencies now have no known advisories.
- The image optimizer no longer fetches remote addresses.
- The public demo could be locked for an hour by a flood of start requests. Failed starts are now refunded, visitors have a daily cap, and the owner has a separate budget.
- A hosted copy with a blank password used to be open. It now answers 503.
- Security headers are now sent on every page: no framing, no content sniffing, a strict referrer policy and a limited permissions policy.
- The rate limiter now frees the memory it holds for visitors who have gone away.
- The webhook no longer stores calls, and the privacy text on the demo page now says what happens to a call.

## Reviewed on 2026-11-22

A second review of everything added since, and live tests against the public demo, found these, and all of them are fixed:

- The visitor limit counted a header the visitor could set. It now counts the address Railway's edge records (`X-Real-IP`), and a live test confirms a fourth start in 10 minutes is refused.
- Request bodies over 1 MB are refused on a hosted copy, and only a local copy accepts the larger uploads that opened session report files need.
- The demo origin check compares the full origin, scheme and port included.
- A test patient row carrying a real person's details was removed from the demo database.

## Reviewed on 2026-11-23

A final review found these, and all of them are fixed:

- A cancelled appointment kept the demo clinic from adding new slots. The cleanup now skips any slot an appointment points at.
- The privacy text said nothing was stored in a database, but the demo clinic logs each request. The text now says so, and the clinic deletes those log rows after 24 hours. It also empties two unused tables that older versions filled.
- A test used a real person's date of birth. It now uses a made-up one.
- A tool call that fails logs only the tool name and the error name, never what the caller said.
- A hosted copy now sends `Strict-Transport-Security`.

## What Overhear does not claim

Overhear is not a HIPAA covered service. It makes no compliance claim of any kind. Do not put real patient information into the public demo.
