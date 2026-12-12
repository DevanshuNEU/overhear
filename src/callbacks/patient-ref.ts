// Whose booking a call-back row is about, as the clinic's schedule names the patient, so the recheck looks only at that
// patient's visits. Read the way booked_on_schedule rule 12 reads it, and no further:
// 1. the booking tool's `recordPatient` path, when the policy has one and the call has a value there;
// 2. else the patient on the schedule row the finding itself points at (a found schedule_read).
// Anything else, a call with no such value, a finding that cannot be found, is null: the recheck then says it cannot check.
// Pure, and it never throws.
import { toolCalls } from "@/engine/committed";
import { readPath } from "@/engine/paths";
import { readsNeeded } from "@/engine/schedule-refs";
import type { CallReport } from "@/report/schema";

/** A row key is `<callId>:<contract>:<findingIndex>`; the two contracts that make rows. */
export function parseRowKey(key: string, callId: string): { contract: "booked_on_schedule" | "promise_backed"; findingIndex: number } | null {
  const m = /^(.+):(booked_on_schedule|promise_backed):(\d{1,3})$/.exec(key);
  if (!m || m[1] !== callId) return null;
  return { contract: m[2] as "booked_on_schedule" | "promise_backed", findingIndex: Number(m[3]) };
}

const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);

/** The patient the row's booking was made for on the clinic's schedule, or null when it cannot be told. */
export function patientRefFor(report: CallReport, key: string): string | null {
  try {
    const parsed = parseRowKey(key, report.callId);
    if (!parsed) return null;
    const finding = report.results.find((r) => r.contract === parsed.contract)?.findings[parsed.findingIndex];
    if (!finding) return null;
    // Rule 12's own source: the tool call whose result the finding is about.
    for (const use of toolCalls(report.evidence, report.policy, "change")) {
      if (use.resultSeq === null || !finding.did.includes(use.resultSeq)) continue;
      const path = report.policy.tools[use.tool]?.recordPatient;
      if (path === undefined) continue;
      const named = text(readPath(path, { args: use.args, result: use.result }));
      if (named !== null) return named;
    }
    // Else the row the finding points at, when the schedule found one: the latest read of it.
    const reads = finding.did.flatMap((seq) => {
      const it = report.evidence.items.find((i) => i.seq === seq);
      return it?.kind === "schedule_read" && it.outcome === "found" && it.row ? [it] : [];
    });
    reads.sort((a, b) => a.readAtMs - b.readAtMs || a.seq - b.seq);
    return reads.at(-1)?.row?.patientRef ?? null;
  } catch {
    return null;
  }
}

/** The appointment numbers the call itself booked: they are not a new visit. */
export function bookedByCall(report: CallReport): string[] {
  try {
    return [...new Set([...readsNeeded(report.evidence, report.policy).map((n) => n.ref), ...report.evidence.items.flatMap((i) => (i.kind === "schedule_read" && i.row ? [i.row.id] : []))])];
  } catch {
    return [];
  }
}
