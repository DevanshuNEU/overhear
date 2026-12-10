// Turns what the schedule reader returned into the report's schedule_read item (minus seq, which the engine gives it).
// This file is outside the engine, so it may import the report schema. It leaves out the row's note: that field can
// hold patient text, and a report never carries it.
import type { Item, ScheduleReadReason } from "@/report/schema";
import type { CouldNotReadReason, ScheduleRead } from "./types";

type ScheduleReadItem = Extract<Item, { kind: "schedule_read" }>;
/** The schema's item without its seq. */
export type ScheduleReadEvidence = Omit<ScheduleReadItem, "seq">;

// The schema lists the reasons itself (a browser loads it, so it cannot import the reader). These two lines fail to
// compile if the two lists ever differ.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const reasonsMatch: Same<CouldNotReadReason, ScheduleReadReason> = true;
void reasonsMatch;

export type ToEvidenceOptions = {
  /** The tool call whose claim this read checks. */
  forToolCallId: string;
  /** What the system's history showed for the record, or null when it was not asked or showed nothing. */
  history: ScheduleReadItem["history"];
  /** The id asked for. Needed only when the read carries none (a could_not_read with a null recordId). */
  ref?: string;
};

/** Converts one read. Throws if the read has no record id and no ref was given: the item must say what was asked for. */
export function toScheduleEvidence(read: ScheduleRead, opts: ToEvidenceOptions): ScheduleReadEvidence {
  const ref = read.recordId ?? opts.ref;
  if (ref === undefined) throw new Error("toScheduleEvidence: the read has no record id, so pass ref");
  const base = { kind: "schedule_read" as const, source: read.source, ref, forToolCallId: opts.forToolCallId, readAtMs: read.readAtMs, history: opts.history };

  switch (read.outcome) {
    case "found":
      return {
        ...base,
        outcome: "found",
        reason: null,
        serverTimeMs: read.serverTimeMs,
        row: {
          id: read.recordId,
          patientRef: read.patientRef,
          status: read.status,
          active: read.active,
          startLocal: read.startLocal,
          startOffsetMinutes: read.startOffsetMinutes,
          createdAtMs: read.createdAt,
          changedAtMs: read.changedAt,
          providerId: read.provNum === null ? null : String(read.provNum),
          operatory: read.op === null ? null : String(read.op),
        },
      };
    case "absent":
      return { ...base, outcome: "absent", reason: null, serverTimeMs: null, row: null };
    case "could_not_read":
      return { ...base, outcome: "could_not_read", reason: read.reason, serverTimeMs: null, row: null };
  }
}
