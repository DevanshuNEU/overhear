// The shape of one local check: one booking the agent promised, followed until it is settled. This is the file kept in
// `<overhearHome>/checks/<callId>-<forSeq>.json` (store.ts) and the value lifecycle.ts moves from state to state.
// It holds ids and times only. It never holds transcript text or a patient name: a read is stored as its report item,
// and that item leaves out the row's note.
import { z } from "zod";
import { LaterRecordSchema, ScheduleProvidersSchema, ScheduleReadItemSchema } from "@/report/schema";

/** The most later bookings a check freezes for the reset rule. The rule needs one id lower than the missing record's, so the lowest are kept. */
export const MAX_LATER_RECORDS = 200;

/** The `records` bounded to MAX_LATER_RECORDS, the lowest ids first. Ids are whole numbers (LaterRecordSchema), and the order is by number. */
export function boundLaterRecords<T extends { id: string }>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => Number(a.id) - Number(b.id)).slice(0, MAX_LATER_RECORDS);
}

export const CHECK_STATES = [
  "awaiting_settle", // no read yet: waiting for the call's end plus the settle time
  "on_schedule", // the booking is on the schedule, holding a slot
  "ghost", // told booked, and the schedule never had it (absent, no history, twice)
  "pending", // absent once with no history: waiting for the second sample
  "read_failed", // a read could not be made: retrying with backoff. Never means absent
  "changed_after_call", // the record changed or was removed after the call, or no longer holds a slot: a person must look
  "gone_after_call", // it was on the schedule at first, and the morning read found it gone
  "closed_fixed", // a ghost or gone booking is now on the schedule again
] as const;
export type CheckState = (typeof CHECK_STATES)[number];

/** Which read this is: the first after settling, the second sample of an absence, the morning read, or a recheck. */
export const READ_KINDS = ["first", "confirm", "morning", "recheck"] as const;
export type ReadKind = (typeof READ_KINDS)[number];

/**
 * Whether one read was made on the published test keys: true or false when known, undefined when it is not. A file with no
 * per-read marks (made before they existed) answers with the check's own testDb.
 */
export function readOnTestDb(check: { testDb?: boolean; readsTestDb?: { readAtMs: number; testDb: boolean }[] }, readAtMs: number): boolean | undefined {
  if (check.readsTestDb === undefined) return check.testDb;
  return check.readsTestDb.find((m) => m.readAtMs === readAtMs)?.testDb;
}

/** A read as the report stores it, without seq (the engine gives that when a report is made). */
export const ReadEvidenceSchema = ScheduleReadItemSchema.omit({ seq: true });
export type ReadEvidence = z.infer<typeof ReadEvidenceSchema>;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
/** A call id that is safe as part of a file name. */
export const CALL_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

const StateSchema = z.enum(CHECK_STATES);

export const CheckFileSchema = z.strictObject({
  version: z.literal(1),
  callId: z.string().regex(CALL_ID).refine((s) => !s.includes(".."), "no .."),
  forSeq: z.number().int().positive(),
  /** The record id asked for, such as an AptNum. */
  ref: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  practiceTz: z.string().min(1).max(64),
  callEndMs: z.number(),
  settleMs: z.number().int().min(0),
  /** The practice-local day of the promised start, "yyyy-MM-dd", or null when it was not known. */
  visitDate: z.string().regex(YMD).nullable(),
  createdAtMs: z.number(),
  state: StateSchema,
  /** Every read, oldest first, as its report item. Capped: see MAX_READS in lifecycle.ts. */
  reads: z.array(ReadEvidenceSchema).max(250),
  lastReadAtMs: z.number().nullable(),
  /** The readAtMs of each settled absent read whose history showed no events. Two, 30 s apart, make a ghost. */
  absentSamples: z.array(z.number()).max(10),
  /**
   * The stamp of the Open Dental keys (a short stamp of the keys file, never a key) the absent samples were read under. Samples read
   * under other keys may come from another database, so they are not added to those of this pair. Absent in a file made before it
   * existed, which is treated as an unknown pair.
   */
  absentKeys: z.string().max(128).optional(),
  /**
   * Decided at the check's first conclusive read (found or absent; a read that could not be made decides nothing) and never changed:
   * true when the keys were Open Dental's published test-database keys (the shared database that is reset without notice). Only such
   * a check takes part in reset detection. Absent in an older file: no detection.
   */
  testDb: z.boolean().optional(),
  /**
   * Which keys each conclusive read was made under: true for the published test keys. A key switch mid-check means later reads may
   * come from another database, so a row counts as test database evidence only when the read it came from is marked true here.
   * Absent in a file made before it existed: the check's own testDb stands for every read.
   */
  readsTestDb: z.array(z.strictObject({ readAtMs: z.number(), testDb: z.boolean() })).max(250).optional(),
  /** When the call began, as the report held it. Needs to tell a record the call looked up (made before it) from one made after it. */
  callStartMs: z.number().optional(),
  /**
   * The bookings made after this check's call that the tick saw at the moment this check stopped being checked, frozen then: a booking
   * that shows up later never changes a settled call. Set only on a testDb check. Absent: nothing was frozen, so the rule has nothing.
   */
  resetAtSettle: z.strictObject({ records: z.array(LaterRecordSchema).max(MAX_LATER_RECORDS) }).optional(),
  /** When the morning read is due (06:00 practice time on visitDate), or null when there is none or it is done. */
  morningAtMs: z.number().nullable(),
  /** A ghost or gone booking is rechecked until this instant. */
  recheckUntilMs: z.number().nullable(),
  /** Set while reads are failing: how many in a row, when to try again, which read is retried, and the state to resume. */
  retry: z
    .strictObject({
      attempts: z.number().int().positive(),
      nextAtMs: z.number(),
      kind: z.enum(READ_KINDS),
      resume: StateSchema,
    })
    .nullable(),
  /** How many reads failed in all. */
  failures: z.number().int().nonnegative(),
  /** The appointment's start, wall time "yyyy-MM-dd HH:mm:ss", as last seen. Null until a read finds it. */
  startLocal: z.string().nullable(),
  /** Each time a later read found the appointment at another start. The state does not change for it. */
  moves: z.array(z.strictObject({ atMs: z.number(), from: z.string().nullable(), to: z.string().nullable() })).max(50),
  /** Every change of state. */
  history: z
    .array(z.strictObject({ atMs: z.number(), from: StateSchema.nullable(), to: StateSchema, why: z.string().max(80) }))
    .max(200),
  /**
   * The practice's provider list as the local copy held it when this booking stopped being checked (settled, or gave up), so the
   * verdict of the call never depends on a list read later. Absent in a file made before it existed, or when no list had been read.
   */
  providersAtSettle: ScheduleProvidersSchema.optional(),
  /**
   * True on a check made once the copy above existed. Such a check stopped without a copy only because the copy was lost (a save
   * failed, or no list had been read), so its call must not be judged as if the doctor were never compared. Absent in an older
   * file, which stopped before the copy existed and is judged without it.
   */
  providersTracked: z.literal(true).optional(),
});
export type CheckFile = z.infer<typeof CheckFileSchema>;

/** The next read a check needs: when, and which. */
export type Due = { atMs: number; kind: ReadKind };
