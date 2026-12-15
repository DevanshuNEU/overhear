// What the reset rule (booked_on_schedule rule 9a) is shown: the bookings made after a call, on the shared test database. Pure.
// Open Dental counts AptNums up, so a booking made after a call that holds a LOWER number than a missing record means the database
// was reset since, and took the missing record's history with it. This file only collects the candidates; the engine decides.
import type { LaterRecord } from "@/report/schema";
import { boundLaterRecords, readOnTestDb, type CheckFile } from "@/schedule/check-file";
import { isChecking, stoppedAtMs } from "./rejudge";

const DAY = 24 * 60 * 60_000;

/**
 * The bookings of other, later calls that were seen on the schedule, as the engine takes them: id, when it was entered and the clock
 * that stamp came with. Only checks that belong to the shared test database count, and only a row from a read that was itself made on
 * the published test keys (a key switch mid-check can leave a clinic row in the file). A row counts only when it was entered after
 * `own`'s call ended, by its own clock with the same margin the engine's rule 9a uses (a day when the clock is not verified): a
 * record that was already there when `own` ended proves nothing about it. At most MAX_LATER_RECORDS are returned, the lowest ids,
 * since the rule needs one lower than the missing record's.
 */
export function laterRecordsFor(own: CheckFile, all: readonly CheckFile[]): LaterRecord[] {
  const out = new Map<string, LaterRecord>();
  for (const c of all) {
    if (c.callId === own.callId || c.callEndMs <= own.callEndMs || c.testDb !== true) continue;
    const read = [...c.reads].reverse().find((r) => r.outcome === "found" && r.row !== null && r.row.createdAtMs !== null && readOnTestDb(c, r.readAtMs) === true);
    if (read === undefined || read.row === null || read.row.createdAtMs === null) continue;
    if (read.row.createdAtMs <= own.callEndMs + (read.clock === "offset_verified" ? 0 : DAY)) continue;
    if (/^\d{1,15}$/.test(c.ref)) out.set(c.ref, { id: c.ref, createdAtMs: read.row.createdAtMs, clock: read.clock });
  }
  return boundLaterRecords([...out.values()]);
}

/**
 * True while a later call's booking has had no conclusive first answer: it is still being checked and none of its reads has said found or
 * absent (a read that could not be made says nothing, so a 429 or a timeout on its first read does not release the wait). Until then we
 * cannot tell whether it is a test database booking, or what number it holds. Only a check made before `own` stopped can hold it up,
 * so a steady stream of new calls never extends the wait. It ends on its own: reads stop being retried after 8 failures or when the
 * visit day is over.
 */
export function waitingOnLater(own: CheckFile, all: readonly CheckFile[]): boolean {
  const stoppedAt = stoppedAtMs(own) ?? Number.POSITIVE_INFINITY;
  return all.some(
    (c) => c.callId !== own.callId && c.callEndMs > own.callEndMs && c.createdAtMs <= stoppedAt && isChecking(c) && !c.reads.some((r) => r.outcome === "found" || r.outcome === "absent"),
  );
}
