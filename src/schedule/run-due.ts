// Runs every read that is due. `overhear watch` and other commands call this; it has no timer of its own.
// For each stored check whose next read is due: read the record by id, and when it is absent read its history too,
// feed the read to the lifecycle, and save. Reads run one after another, through the reader's own request gate.
// One read per check per call: a second sample 30 s later is the next call's job, not a wait in here.
import type { CheckFile, CheckState } from "./check-file";
import { CHECK_STATES } from "./check-file";
import { dueOf, expireRetry, next, resetForNewKeys } from "./lifecycle";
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
export type RunDueOptions = {
  /**
   * The stamp of the Open Dental keys these reads are made with. A check still waiting that holds absent samples read under another
   * stamp is sent back to awaiting_settle with no samples before it is read, and each absent sample is stamped. Leave it out to skip
   * this (a runner with no notion of keys).
   */
  keysStamp?: string | null;
  /** True when the keys are the published test-database keys. Stamped on each check at its first read. */
  testDatabase?: boolean;
  /** Asked before each read: true stops the run at once, so no further read is made. The checks not yet reached are left as they are. */
  shouldStop?: () => boolean | Promise<boolean>;
};

export async function runDue(store: CheckStore, reader: ScheduleReader, now: number | (() => number), options: RunDueOptions = {}): Promise<RunSummary> {
  const clock = typeof now === "function" ? now : () => now;
  const { checks, problems } = await store.list();
  const summary: RunSummary = { counts: emptyCounts(), read: 0, problems, errors: [] };
  const keyed = options.keysStamp !== undefined;
  const stamp = options.keysStamp ?? null;
  let stopped = false;
  for (const file of checks) {
    let current = file;
    if (!stopped && options.shouldStop !== undefined) stopped = await options.shouldStop();
    if (stopped) {
      summary.counts[current.state] += 1;
      continue;
    }
    if (keyed) {
      const reset = resetForNewKeys(file, stamp, clock());
      if (reset !== null) {
        try {
          await store.save(reset);
          current = reset;
        } catch {
          summary.errors.push({ callId: file.callId, forSeq: file.forSeq, message: "The read or the save failed, so this check was left as it was." });
          summary.counts[current.state] += 1;
          continue;
        }
      }
    }
    const expired = expireRetry(current, clock());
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
    const due = dueOf(current);
    if (due !== null && due.atMs <= clock()) {
      // Asked again right before the read: the saves above took time, and a removal or new keys may have come meanwhile.
      if (!stopped && options.shouldStop !== undefined) stopped = await options.shouldStop();
      if (stopped) {
        summary.counts[current.state] += 1;
        continue;
      }
      const before = current;
      try {
        const evidence = await readOnce(current, reader);
        summary.read += 1;
        current = next(current, { type: "read", evidence }, clock()).file;
        // Each conclusive read is marked with the keys that made it. The first one also decides, for good, whether this check belongs
        // to the shared test database: a read that could not be made (a timeout, a 429) says nothing about which database it was.
        if (options.testDatabase !== undefined && evidence.outcome !== "could_not_read") {
          const marks = [...(current.readsTestDb ?? []).filter((m) => m.readAtMs !== evidence.readAtMs), { readAtMs: evidence.readAtMs, testDb: options.testDatabase }].slice(-250);
          current = { ...current, readsTestDb: marks, ...(current.testDb === undefined ? { testDb: options.testDatabase } : {}) };
        }
        // The samples of an absence are stamped with the keys they were read under.
        if (keyed && current.absentSamples.length > 0 && (current.absentKeys ?? null) !== stamp) {
          current = { ...current, absentKeys: stamp ?? undefined };
        }
        await store.save(current);
      } catch {
        // A reader that throws breaks its contract. Say so for this check and carry on with the others.
        summary.errors.push({ callId: file.callId, forSeq: file.forSeq, message: "The read or the save failed, so this check was left as it was." });
        current = before;
      }
    }
    summary.counts[current.state] += 1;
  }
  return summary;
}
