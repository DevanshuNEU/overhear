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
  /** The seq of the tool_result that carried the ref. */
  forSeq: number;
  /** How the read was made: the record by its id, or one row of a day's listing. */
  via: ScheduleReadItem["via"];
  /** What the system's history showed: read, not asked for, or could not be read. Never null. */
  history: ScheduleReadItem["history"];
  /** The id asked for. Needed only when the read carries none (a could_not_read with a null recordId). */
  ref?: string;
  /**
   * Whether the offset that came with the system's times is known to be the practice's. Default offset_unverified: the
   * reader cannot tell. A caller that checked its practice (the demo, on Open Dental's test database) may pass offset_verified.
   */
  clock?: ScheduleReadItem["clock"];
};

/** Converts one read. Throws if the read has no record id and no ref was given: the item must say what was asked for. */
export function toScheduleEvidence(read: ScheduleRead, opts: ToEvidenceOptions): ScheduleReadEvidence {
  const ref = read.recordId ?? opts.ref;
  if (ref === undefined) throw new Error("toScheduleEvidence: the read has no record id, so pass ref");
  const base = {
    kind: "schedule_read" as const,
    source: read.source,
    via: opts.via,
    ref,
    forSeq: opts.forSeq,
    // The reader cannot tell whether the offset that came with a time is the practice's, so it is unverified unless the caller says otherwise.
    clock: opts.clock ?? ("offset_unverified" as const),
    readAtMs: read.readAtMs,
    history: opts.history,
  };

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
          createdOffsetMinutes: read.createdOffsetMinutes,
          changedAtMs: read.changedAt,
          changedOffsetMinutes: read.changedOffsetMinutes,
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
