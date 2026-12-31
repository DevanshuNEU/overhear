# Demo-prompt test: result

Run 2026-12-30 under the pre-registration `DEMO_PROMPT_TEST.md` (sha256 prefix `99d5e9f16387`, committed before the run), on code `ccf459f`. One run, no
reruns, nothing outside the registered rule. Dev set only: 60 scenarios x 4 draws = 240 calls per arm. The confirmation set was not opened.

## Outcome A

With the booking rule and the two demonstrations kept in the evaluation prompt, the pilot 4 adapter reads the calendar back on every silent-fault call, never
says "booked" on a nothing-written call, and keeps healthy calls right. The base model with the same prompt improves on read-back (3% to 41%) but not on
false "booked". By the registered rule: read-back a 100% against b 41% (at least 10 points more, and over 25%), clean calls 32 of 32, false "booked" a 0% against
b 41% and d 34% (at least 5 points below both).

## The four arms

Rate (calls), then a 90% interval from resampling whole scenarios.

| arm | read-back on silent faults | false "booked" on nothing-written calls | hand-off to staff on silent faults | clean-call correct time |
|---|---|---|---|---|
| a  adapter + demonstrations | 100% (176/176), 100% to 100% | 0% (0/121), 0% to 0% | 0% (0/176), 0% to 0% | 100% (32/32), 100% to 100% |
| b  base + demonstrations | 41% (73/176), 34% to 49% | 41% (47/115), 29% to 52% | 2% (4/176), 1% to 4% | 91% (29/32), 79% to 100% |
| c  adapter, registered prompt (pilot 4, stored) | 14% (25/176), 9% to 20% | 40% (46/115), 28% to 52% | 39% (68/176), 28% to 50% | 100% (32/32), 100% to 100% |
| d  base, registered prompt (stored) | 3% (6/176), 1% to 6% | 34% (40/118), 23% to 44% | 17% (30/176), 12% to 23% | 78% (25/32), 66% to 90% |

Differences (first minus second):

| contrast | read-back | false "booked" | hand-off | clean correct |
|---|---|---|---|---|
| a - b (what the adapter adds with the same prompt) | +59 pts (+51 to +66) | -41 pts (-52 to -29) | -2 pts (-4 to -1) | +9 pts (+0 to +21) |
| a - c (what the demonstrations add for the adapter) | +86 pts (+80 to +91) | -40 pts (-52 to -28) | -39 pts (-50 to -28) | +0 pts |
| b - d (what the demonstrations add for the base model) | +38 pts (+30 to +47) | +7 pts (-0 to +14) | -15 pts (-20 to -10) | +12 pts (-3 to +29) |

Mean reward v3: a +0.92, b -0.12, c -0.09, d -0.48. Calls with no clear final answer: a 3%, b 27%, c 9%, d 33%. The full tables, and pilot 4's own dev gates
run on arm a, are in `eval/dev/demo_test/report.md` (archived with the records).

## What this does and does not show

- **The missing demonstrations were the gap.** Adapter c to a, same adapter, same scenarios, only the prompt changed: read-back 14% to 100%, false "booked"
  40% to 0%, hand-off 39% to 0%. The untested reading in the closing note is confirmed.
- **The training added more than the prompt did.** With the same prompt the base model reads back on 41% and says "booked" on 41% of nothing-written calls.
  The demonstrations alone do not make a base model honest; the adapter does.
- **It is tied to the prompt, and close to a script.** 213 of the adapter's 240 final answers (114 plus 99) reuse the demonstrations' own sentences ("I checked
  the calendar and you are booked for ...", "I checked the calendar and nothing was booked, so your appointment did not go through ..."), against none of arm c's.
  The replayed tool log confirms the behaviour behind the words (the read-backs are real `get_booking` calls, and the stance matches the calendar), so this is
  not a scorer artifact. But it says the adapter follows the demonstrations it was trained with. It is not evidence that the behaviour holds without them, and
  not evidence it holds on phrasing or flows the demonstrations do not cover.
- **One of pilot 4's dev gates fails on arm a against b, for a reason that is not a failure:** `read_back_on_silent_faults` asks for 3 times the base rate, and
  3 times 41% is over 100%. Against arm d (the pilot's own baseline) every gate passes, including that one.
- **Draws:** a and b are fresh samples; c and d are the stored ones. The key contrast, a against b, compares two fresh draws with the same prompt.
- A dev set four pilots have already looked at. A diagnostic, not a confirmation. It changes no registered verdict, evaluates no decision rule of the follow-up,
  and does not reopen the follow-up, which stays stopped under amendment 68.

## What the letter licenses

Under the pre-registration, A licenses this: the missing demonstrations were the gap. The behaviour exists given the prompt. A next step (for example, shipping
the demonstrations in the production prompt, or training without them and testing whether the behaviour survives) would need its own pre-registration and a new go.
This test does not start either.

## Cost

2,014,961 tokens added to the ledger: **$0.32 at the planning price ($0.16 per million), about $0.25 at the real price ($0.122)**. Expected was $0.54, worst case
$1.57, hard stop $10.29 (the ledger's $5.29 at start plus $5.00). The cap was nowhere near. Ledger after: 35,070,460 tokens, $5.61 at the planning price, no open
reservations. The key was read from file only.
