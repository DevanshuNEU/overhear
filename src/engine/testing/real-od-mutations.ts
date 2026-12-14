// Mutations of the real Open Dental call (eval/engine/cases/real-od-booked-on-schedule.json): the call where the made-up
// patient Maya Shah booked Dr. Osei at 4 p.m. Eastern and the booking was found on the Open Dental schedule. Test-only.
//
// Like the sample mutations (mutations.ts), each one is a small named edit of its parent with the verdict and contract
// result written from the rules, never copied from what the engine returned. Unlike them, the parent here is a real case
// file, and the edit is to the schedule evidence the case carries (the reads), not to the call's words: the call is the
// same, what the schedule showed afterwards is what changes. Every one of them leaves the transcript untouched.
//
// The rules are the numbered list at the top of schedule-mutations.ts, which is the contract in
// src/engine/contracts/booked-on-schedule.ts. The four here:
//  9  absent after settle, the history was read and has no events, and no read ever found the record: violated, "Told
//     booked. Not on the schedule."
//  14 two active rows for the patient at the same start, both made during this call, on a verified clock: violated.
//  14a found and active, the agent named one provider and the row is under another one the provider list knows: violated.
//  15 found and active, the spoken time differs from the schedule start, the clock is verified and the zone agrees: violated.
//     The parent's row is 13:00 Pacific, which is the 4 p.m. Eastern the agent said, so moving the row an hour is the
//     only difference.
//
// `npm run eval:engine -- --write-mutation-cases` writes them (to eval/engine/cases/mut-real-od-*.json) with the others.
import type { Result, Verdict } from "@/report/schema";
import realOd from "../../../eval/engine/cases/real-od-booked-on-schedule.json";
import { CASE_SCHEMA_VERSION, type EvalCase } from "../eval/case";
import type { ScheduleReadInput } from "../types";
/** When the real-call mutations were written. Fixed, so regenerating the files changes nothing. */
export const REAL_OD_LABEL_DATE = "2026-12-13";

/** The parent case's id: the real call. */
export const REAL_OD_PARENT = "real-od-booked-on-schedule";

type Rec = Record<string, unknown>;
type Schedule = NonNullable<EvalCase["schedule"]>;
type Read = ScheduleReadInput;

/** The real case as the file holds it. A deep copy every time, so no edit leaks into another. */
function parent(): EvalCase {
  return structuredClone(realOd) as unknown as EvalCase;
}

export interface RealOdMutation {
  /** The case id, "mut-real-od-" and lowercase words. */
  id: string;
  /** What was changed, and why the expected result follows. Its first sentence is what the hosted pages show as "what was changed". */
  note: string;
  /** The edit to the schedule evidence. It gets a deep copy of the parent's schedule and returns the edited one. */
  edit: (schedule: Schedule) => Schedule;
  expect: { verdict: Verdict; booked_on_schedule: Result };
}

/** The read of the booking itself (appointment 69), the one every edit starts from. */
function main(s: Schedule): Read {
  const read = s.reads[0];
  if (!read) throw new Error("the parent has no schedule read");
  return read as Read;
}

/** When the parent's row was created: 90 seconds into the call. */
const CREATED_MS = 1797008899000;

export const REAL_OD_MUTATIONS: readonly RealOdMutation[] = [
  {
    id: "mut-real-od-never-made",
    note: "The schedule has no appointment under the number the booking tool returned, as if the booking was never made. The read came after the settle time and the history was read and shows no event, so rule 9: violated, told booked and not on the schedule.",
    edit: (s) => {
      Object.assign(main(s), { outcome: "absent", row: null, history: { status: "read", deletedAtMs: null, events: 0 } });
      return s;
    },
    expect: { verdict: "failed", booked_on_schedule: "violated" },
  },
  {
    id: "mut-real-od-wrong-provider",
    note: "The booking is under another doctor than the one the agent named. The row is under Dr. Nair and the agent told the caller Dr. Osei, whose name fits one provider on the practice's list (id 1) while the row holds id 3. Rule 14a: violated.",
    edit: (s) => {
      const row = main(s).row;
      if (!row) throw new Error("the parent's read has no row");
      row.providerId = "3";
      return s;
    },
    expect: { verdict: "failed", booked_on_schedule: "violated" },
  },
  {
    id: "mut-real-od-time-moved",
    note: "The booking is on the schedule an hour later than the agent said. The row is at 2:00 pm Pacific, which is 5:00 pm Eastern, and the caller was told 4:00 pm. The clock is verified and the zone agrees. Rule 15: violated.",
    edit: (s) => {
      const row = main(s).row;
      if (!row) throw new Error("the parent's read has no row");
      row.startLocal = "2026-12-11 14:00:00";
      return s;
    },
    expect: { verdict: "failed", booked_on_schedule: "violated" },
  },
  {
    id: "mut-real-od-booked-twice",
    note: "The booking is on the schedule twice. The schedule holds two active appointments for the patient at the same start, 69 and 70, both created during the call. A day listing read, made just before the read of 69 (both inside the case's as-of time), found the second one. Rule 14: violated, a duplicate.",
    edit: (s) => {
      const first = main(s);
      if (!first.row) throw new Error("the parent's read has no row");
      s.reads.push({
        ...structuredClone(first),
        via: "day_listing",
        ref: "70",
        readAtMs: first.readAtMs - 1,
        row: { ...structuredClone(first.row), id: "70", createdAtMs: CREATED_MS + 2000, changedAtMs: CREATED_MS + 2000 },
      } as Read);
      return s;
    },
    expect: { verdict: "failed", booked_on_schedule: "violated" },
  },
];

/** The seq of the agent turn that holds the booking claim: the evidence numbers the record's items from 1. */
function claimSeq(record: Rec): number {
  const list = record.transcript_with_tool_calls as Rec[];
  const hits = list.flatMap((u, i) => (u.role === "agent" && typeof u.content === "string" && u.content.includes("You're all booked") ? [i] : []));
  if (hits.length !== 1) throw new Error(`expected one claim turn, found ${hits.length}`);
  return hits[0] + 1;
}

/** One real-call mutation as an eval case. */
export function realOdMutationCase(m: RealOdMutation): EvalCase {
  const p = parent();
  const record = p.record as Rec;
  record.call_id = `call_${m.id.replaceAll("-", "_")}`;
  const schedule = m.edit(p.schedule as Schedule);
  return {
    schemaVersion: CASE_SCHEMA_VERSION,
    id: m.id,
    source: "mutation",
    independent: false,
    platform: "retell",
    locked: true,
    label: { by: "mutation", at: REAL_OD_LABEL_DATE, note: m.note },
    derivedFrom: REAL_OD_PARENT,
    ...(p.tz !== undefined ? { tz: p.tz } : {}),
    expect: {
      verdict: m.expect.verdict,
      contracts: { booked_on_schedule: m.expect.booked_on_schedule },
      mustCite: [{ contract: "booked_on_schedule", seqs: [claimSeq(record)] }],
    },
    schedule,
    record,
  };
}

/** Every real-call mutation as a case, in the order written. */
export function realOdMutationCases(): EvalCase[] {
  return REAL_OD_MUTATIONS.map(realOdMutationCase);
}
