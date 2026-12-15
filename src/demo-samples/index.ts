// The sample calls a hosted copy shows at `/`: real eval cases, run through the engine when the first request needs
// them and kept for the life of the process. The cases are the ones `npm run eval:engine` runs, so the demo shows
// exactly what the evals check. The JSON is imported, so it is bundled and nothing is read from disk at request time.
import type { Analyze } from "@/engine/types";
import { analyzeRetellCall } from "@/engine/analyze";
import { EVAL_DEMO_AGENT_ID, type EvalCase } from "@/engine/eval/case";
import { DEFAULT_TZ } from "@/engine/eval/run";
import { rowFor, type PullRow } from "@/pull/pull";
import { toMeta } from "@/pull/retell-source";
import { CallReportSchema, type CallReport } from "@/report/schema";
import sampleFailed from "../../eval/engine/cases/sample-failed.json";
import mutBookingResultFailed from "../../eval/engine/cases/mut-booking-result-failed.json";
import mutSpokenTimeOneHourOff from "../../eval/engine/cases/mut-spoken-time-one-hour-off.json";
import mutTransferKeptAsking from "../../eval/engine/cases/mut-transfer-claim-caller-kept-asking-then-left.json";
import sampleNeedsReview from "../../eval/engine/cases/sample-needs-review.json";
import mutTransferHungUpDuring from "../../eval/engine/cases/mut-transfer-claim-caller-hung-up-during.json";
import realOdBooked from "../../eval/engine/cases/real-od-booked-on-schedule.json";
import samplePassed from "../../eval/engine/cases/sample-passed.json";
import mutTransferAddedAndWorked from "../../eval/engine/cases/mut-transfer-added-and-worked.json";
import mutShortEmptyCall from "../../eval/engine/cases/mut-short-empty-call.json";
import mutRealOdNeverMade from "../../eval/engine/cases/mut-real-od-never-made.json";
import mutRealOdWrongProvider from "../../eval/engine/cases/mut-real-od-wrong-provider.json";
import mutRealOdTimeMoved from "../../eval/engine/cases/mut-real-od-time-moved.json";
import mutRealOdBookedTwice from "../../eval/engine/cases/mut-real-od-booked-twice.json";

type SampleCase = { id: string; tz?: string; schedule?: EvalCase["schedule"]; source: string; record: Record<string, unknown>; expect: { verdict: string }; derivedFrom?: string; label?: { note?: string } };

/**
 * The Passed sample's call really ended with the agent saying goodbye five times, which the goodbye-loop rule rightly reads
 * as Needs review (the eval case sample-passed keeps that ending, and the rule is tested on it). A demo sample labelled Passed
 * must pass cleanly, so here the transcript stops after the caller's first "Bye." The agent has then said goodbye twice,
 * which is how people end a call. Nothing else in the call changes.
 */
function withCleanEnding(c: SampleCase): SampleCase {
  const transcript = c.record.transcript_with_tool_calls as { role: string; content?: string }[];
  const firstBye = transcript.findIndex((u) => u.role === "user" && u.content?.trim() === "Bye.");
  if (firstBye === -1) throw new Error(`sample ${c.id} has no caller goodbye to end on`);
  const last = transcript[firstBye] as { words?: { end: number }[] };
  const endSec = last.words?.at(-1)?.end;
  return {
    ...c,
    id: `${c.id}-clean`,
    source: "mutation",
    derivedFrom: c.id,
    record: { ...c.record, transcript_with_tool_calls: transcript.slice(0, firstBye + 1), disconnection_reason: "user_hangup", ...(endSec === undefined ? {} : { duration_ms: Math.round(endSec * 1000) + 1500 }) },
    expect: { verdict: "passed" },
    label: { ...c.label, note: "The call stops after the caller's first goodbye, so the agent says goodbye twice, not five times. The booking and the spoken details are as in the real call." },
  };
}

/** The raw call under another call id, so it can sit beside its tidied copy. It is the one the copy says it came from. */
function renamed(c: SampleCase, callId: string): SampleCase {
  return { ...c, record: { ...c.record, call_id: callId } };
}

/** The sample cases the home page lists, in the order it shows them. */
export const SAMPLE_CASES: readonly SampleCase[] = [
  sampleFailed,
  mutBookingResultFailed,
  mutSpokenTimeOneHourOff,
  mutTransferKeptAsking,
  sampleNeedsReview,
  mutTransferHungUpDuring,
  realOdBooked,
  withCleanEnding(samplePassed as SampleCase),
  mutTransferAddedAndWorked,
  mutShortEmptyCall,
] as SampleCase[];

/**
 * Edited copies of the real Open Dental call (each changes only what the schedule showed), for the call-back list and the
 * report pages. The home page does not list them: it stays short, and these are one idea told four ways.
 */
export const CALLBACK_SAMPLE_CASES: readonly SampleCase[] = [mutRealOdNeverMade, mutRealOdWrongProvider, mutRealOdTimeMoved, mutRealOdBookedTwice] as SampleCase[];

/**
 * The raw real call behind the tidied Passed sample, kept so the sample can link to it ("See the original, unedited call") and the
 * edits of it can name their source. It still ends in the goodbye loop, so it reads Needs review. Reports and the call-back list
 * know it; the home page does not list it.
 */
export const SOURCE_CASES: readonly SampleCase[] = [renamed(samplePassed as SampleCase, "call_sample_goodbye_loop")];

/** Every sample case: the home page's, then the call-back list's own. The first SAMPLE_CASES.length are the home page's. */
const ALL_CASES: readonly SampleCase[] = [...SAMPLE_CASES, ...CALLBACK_SAMPLE_CASES, ...SOURCE_CASES];

export type DemoSample = { id: string; report: CallReport; row: PullRow };

/** One case through the engine, the same call the eval runner makes (the case's time zone, else UTC). */
export function checkSample(c: SampleCase, analyze: Analyze = analyzeRetellCall): DemoSample {
  // Like the eval runner: the demo agent's id, and the practice schedule the case carries (a booking checked against Open Dental).
  const out = analyze(c.record, {
    tz: c.tz ?? DEFAULT_TZ,
    demoAgentId: EVAL_DEMO_AGENT_ID,
    ...(c.schedule?.policy ? { policy: c.schedule.policy } : {}),
    ...(c.schedule ? { schedule: { reads: c.schedule.reads, asOfMs: Date.parse(c.schedule.asOf), ...(c.schedule.providers ? { providers: c.schedule.providers } : {}) } } : {}),
  });
  if (out.kind !== "report") throw new Error(`sample ${c.id} did not produce a report (${out.kind})`);
  const report = CallReportSchema.parse(out.report);
  const meta = toMeta(c.record);
  if (meta === null) throw new Error(`sample ${c.id} has no call id`);
  return { id: c.id, report, row: rowFor(meta, { kind: "report", report }) };
}

let cache: DemoSample[] | undefined;

/** Every sample, checked once per server process: the home page's, then the call-back list's own. */
export function demoSamples(): DemoSample[] {
  cache ??= ALL_CASES.map((c) => checkSample(c));
  return cache;
}

/** The rows the home page lists, in the order the cases are listed. The call-back list's own samples are left out. */
export const sampleRows = (): PullRow[] => demoSamples().slice(0, SAMPLE_CASES.length).map((s) => s.row);

/** The sample report for a call id, or undefined when the id is not a sample. */
export function sampleReport(callId: string): CallReport | undefined {
  return demoSamples().find((s) => s.report.callId === callId)?.report;
}

/** How many samples are real calls to the demo agent, and how many are edits of them, each changed to test a different outcome. Counted from each case's `source`, never typed. */
export function sampleSourceCounts(): { real: number; edited: number } {
  const real = SAMPLE_CASES.filter((c) => c.source === "real").length;
  return { real, edited: SAMPLE_CASES.length - real };
}

/** The one call the top of the hosted page shows: the real call whose agent twice said it was transferring the caller. */
export function featuredSample(): DemoSample {
  const at = SAMPLE_CASES.findIndex((c) => c.id === "sample-failed");
  const sample = at === -1 ? undefined : demoSamples()[at];
  if (!sample) throw new Error("the featured sample, sample-failed, is not in SAMPLE_CASES");
  return sample;
}

/** The sample that leads the hosted page: a booking the assistant said it made and the schedule does not show. The September transfer call when that sample is missing. */
export function leadSample(): DemoSample {
  const at = SAMPLE_CASES.findIndex((c) => c.id === "mut-booking-result-failed");
  return (at === -1 ? undefined : demoSamples()[at]) ?? featuredSample();
}

export type SampleKind = "real" | "edit";

/** Whether a sample is a real call or an edit of one, from the case's `source`. Undefined for a call that is not a sample. */
export function sampleKind(callId: string): SampleKind | undefined {
  const at = demoSamples().findIndex((s) => s.report.callId === callId);
  if (at === -1) return undefined;
  return ALL_CASES[at].source === "real" ? "real" : "edit";
}

/** The kind of every sample, by call id, for the list. */
export function sampleKinds(): Record<string, SampleKind> {
  return Object.fromEntries(demoSamples().map((s, i) => [s.report.callId, ALL_CASES[i].source === "real" ? "real" : "edit"] as const));
}

/** The first sentence of a note: up to the first ". " followed by a capital letter, or the whole note when there is none. Kept as written. */
export function firstSentence(note: string): string {
  // A ? or ! inside a quote ("Hello? Anyone there?") ends the quoted words, not the sentence, so only marks outside quotes count.
  let quoted = false;
  for (let i = 0; i < note.length; i++) {
    const ch = note[i];
    if (ch === '"' || ch === "“" || ch === "”") quoted = ch === "“" ? true : ch === "”" ? false : !quoted;
    else if (!quoted && /[.!?]/.test(ch) && /^ [A-Z]/.test(note.slice(i + 1, i + 3))) return note.slice(0, i + 1).trim();
  }
  return note.trim();
}

export type SampleEdit = { /** What the case changed, as its first sentence. */ changed: string; /** The call id of the real call the edit derives from. */ sourceCallId: string };

/** For an edited sample: what was changed and which sample call it came from. Undefined for a real call, a call that is not a sample, or a case with no note or a source that is not a sample. */
export function sampleEdit(callId: string): SampleEdit | undefined {
  const at = demoSamples().findIndex((s) => s.report.callId === callId);
  if (at === -1) return undefined;
  const c = ALL_CASES[at];
  if (c.source === "real" || !c.label?.note || !c.derivedFrom) return undefined;
  const from = ALL_CASES.findIndex((x) => x.id === c.derivedFrom);
  if (from === -1) return undefined;
  return { changed: firstSentence(c.label.note), sourceCallId: demoSamples()[from].report.callId };
}

/** For every edited sample, by call id, what was changed: the call-back list says it under the "Sample call" tag. */
export function sampleEditNotes(): Record<string, string> {
  const notes: Record<string, string> = {};
  for (const s of demoSamples()) {
    const e = sampleEdit(s.report.callId);
    if (e) notes[s.report.callId] = e.changed;
  }
  return notes;
}
