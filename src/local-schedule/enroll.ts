// Enrols schedule checks for the calls a local pull holds. For each checked report whose policy has a `schedule` block, every
// booking the call made (readsNeeded) becomes one check file in the private folder (src/schedule/store.ts), waiting for the
// call to settle. A file holds ids and times only: the AptNum, the practice zone, the call's end, the visit's day and later
// the reads (which hold ids and times, never a name or a note). Never a name, a note, a phone number or any call text.
// Idempotent: a booking that already has a file is left exactly as it is. Nothing here throws.
import { committedDetails, toolCalls } from "@/engine/committed";
import { resolveOk } from "@/engine/resolve-ok";
import { toLocal } from "@/engine/spoken";
import type { CallReport } from "@/report/schema";
import type { CheckFile } from "@/schedule/check-file";
import { newCheck, visitDateOf } from "@/schedule/lifecycle";
import { checkPlan } from "@/schedule/read-helpers";
import { fileNameFor, type CheckStore } from "@/schedule/store";

export type EnrollResult = { enrolled: number; existing: number; skipped: number };

/** The practice-local day of a booking's promised start, from the policy's startFields. Null when none can be read. */
function visitDateFor(report: CallReport, forSeq: number): string | null {
  const config = report.policy.schedule;
  if (config === undefined) return null;
  try {
    const use = toolCalls(resolveOk(report.evidence, report.policy), report.policy, "change").find((u) => u.resultSeq === forSeq);
    if (use === undefined) return null;
    const details = committedDetails(report.evidence, report.policy, use);
    for (const field of config.startFields ?? []) {
      const value = details.fields[field];
      const type = details.types[field];
      if (typeof value !== "string" || (type !== "date" && type !== "datetime")) continue;
      const v = value.trim();
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(v)) {
        const day = visitDateOf(Date.parse(v.replace(" ", "T")), config.practiceTz);
        if (day !== null) return day;
        continue;
      }
      const date = toLocal(v, config.practiceTz, true).date;
      if (date !== undefined) return date;
    }
  } catch {
    // A policy path that cannot be read leaves the visit day unknown: the check still runs, without a morning read.
  }
  return null;
}

/**
 * Makes a check file for every booking in these reports that has none yet. Never throws.
 * `settled`: calls already judged with every check stopped. A booking of such a call that has no file (it was lost) is not enrolled
 * again: a new check is due at once and would read today's schedule as the call's first answer. The call keeps its last verdict.
 * `unfiled`: filled with the ids of the calls this run tried to file and could not (a save that threw, or a file that cannot be read).
 * A call that was merely not in `reports` is never in it.
 */
export async function enrollChecks(store: CheckStore, reports: CallReport[], nowMs: number, options: { settled?: ReadonlySet<string>; unfiled?: Set<string> } = {}): Promise<EnrollResult> {
  const result: EnrollResult = { enrolled: 0, existing: 0, skipped: 0 };
  let known: Set<string>;
  let unreadable = new Set<string>();
  try {
    const listing = await store.list();
    // A file that cannot be read is named in problems: its booking is left alone, never overwritten.
    unreadable = new Set(listing.problems.map((p) => p.file));
    known = new Set([...listing.checks.map((c) => fileNameFor(c.callId, c.forSeq)), ...unreadable]);
  } catch {
    return result;
  }
  for (const report of reports) {
    const config = report.policy.schedule;
    if (config === undefined) continue;
    try {
      const { needed, end } = checkPlan(report.evidence, report.policy);
      for (const { forSeq, ref } of needed) {
        const name = fileNameFor(report.callId, forSeq);
        if (known.has(name)) {
          if (unreadable.has(name)) options.unfiled?.add(report.callId);
          result.existing += 1;
          continue;
        }
        if (options.settled?.has(report.callId) === true) {
          result.skipped += 1;
          continue;
        }
        // Without the call's end the settle time is unknown, so there is nothing to wait for.
        if (end === null) {
          result.skipped += 1;
          continue;
        }
        // providersTracked: this check is meant to be judged with the doctor list taken when it stops (see rejudge.ts providersForCall).
        const file: CheckFile = { ...newCheck({ callId: report.callId, forSeq, ref, practiceTz: config.practiceTz, callEndMs: end, settleMs: config.settleMs, visitDate: visitDateFor(report, forSeq), nowMs }), providersTracked: true, ...(report.evidence.callStartMs !== null ? { callStartMs: report.evidence.callStartMs } : {}) };
        try {
          await store.save(file);
        } catch (err) {
          options.unfiled?.add(report.callId);
          throw err;
        }
        known.add(name);
        result.enrolled += 1;
      }
    } catch {
      result.skipped += 1;
    }
  }
  return result;
}
