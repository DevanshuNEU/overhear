// Runs every read that is due. `overhear watch` and other commands call this; it has no timer of its own.
// For each stored check whose next read is due: read the record by id, and when it is absent read its history too,
// feed the read to the lifecycle, and save. Reads run one after another, through the reader's own request gate.
// One read per check per call: a second sample 30 s later is the next call's job, not a wait in here.
import type { CheckFile, CheckState } from "./check-file";
import { CHECK_STATES } from "./check-file";
import { dueOf, expireRetry, next } from "./lifecycle";
import type { ScheduleReader } from "./reader";
import { serverClockFor } from "./read-helpers";
import type { CheckProblem, CheckStore } from "./store";
import { toScheduleEvidence } from "./to-evidence";
import type { HistoryRead } from "./types";

export type RunSummary = {
  /** Checks by state, after this run. */
  counts: Record<CheckState, number>;
  /** How many reads were made. */
  read: number;
  /** Files in the store that could not be used. They are reported, never dropped. */
  problems: CheckProblem[];
  /** Checks that could not be run or saved, by call id and seq. A fixed sentence each. */
  errors: { callId: string; forSeq: number; message: string }[];
};

const emptyCounts = (): Record<CheckState, number> => Object.fromEntries(CHECK_STATES.map((s) => [s, 0])) as Record<CheckState, number>;

function historyOf(h: HistoryRead): Extract<ReturnType<typeof toScheduleEvidence>["history"], { status: string }> {
  return h.status === "read" ? { status: "read", events: h.events, deletedAtMs: h.deletedAtMs } : { status: "could_not_read", reason: h.reason };
}

async function readOnce(file: CheckFile, reader: ScheduleReader): Promise<ReturnType<typeof toScheduleEvidence>> {
  const read = await reader.readById(file.ref);
  let history: ReturnType<typeof toScheduleEvidence>["history"] = { status: "not_read" };
  if (read.outcome === "absent" && reader.readHistory) history = historyOf(await reader.readHistory(file.ref));
  return toScheduleEvidence(read, { forSeq: file.forSeq, via: "by_id", history, ref: file.ref, clock: serverClockFor(read, file.practiceTz) });
}

/**
 * Performs the reads that are due, applies the lifecycle and saves each check. `now` is a time or a clock: a clock is read
 * again for each check, so a deadline set late in a long batch counts from the moment it was set, not from the batch's start.
 * A check whose retry is waiting past the end of its visit day is closed first, without a read.
 */
export async function runDue(store: CheckStore, reader: ScheduleReader, now: number | (() => number)): Promise<RunSummary> {
  const clock = typeof now === "function" ? now : () => now;
  const { checks, problems } = await store.list();
  const summary: RunSummary = { counts: emptyCounts(), read: 0, problems, errors: [] };
  for (const file of checks) {
    let current = file;
    const expired = expireRetry(file, clock());
    if (expired !== null) {
      try {
        await store.save(expired);
        current = expired;
      } catch {
        summary.errors.push({ callId: file.callId, forSeq: file.forSeq, message: "The read or the save failed, so this check was left as it was." });
      }
      summary.counts[current.state] += 1;
      continue;
    }
    const due = dueOf(file);
    if (due !== null && due.atMs <= clock()) {
      try {
        const evidence = await readOnce(file, reader);
        summary.read += 1;
        current = next(file, { type: "read", evidence }, clock()).file;
        await store.save(current);
      } catch {
        // A reader that throws breaks its contract. Say so for this check and carry on with the others.
        summary.errors.push({ callId: file.callId, forSeq: file.forSeq, message: "The read or the save failed, so this check was left as it was." });
        current = file;
      }
    }
    summary.counts[current.state] += 1;
  }
  return summary;
}
