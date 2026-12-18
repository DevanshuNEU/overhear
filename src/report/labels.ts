// The only mapping from code values to words people read (spec section 5 and 6.8).
// The engine writes `headline` with headlineFor, and the dashboard shows the stored
// string, so both sides say the same thing. Pure data and functions, no Node APIs.
import type { ContractId, ExperienceCheckId, FieldCheck, GapCode, Note, Platform, ReviewReasonKind, Result, Verdict } from "./schema";

export const RESULT_LABEL: Record<Result, string> = {
  violated: "Broken",
  passed: "Kept",
  unverified: "Couldn't check",
  not_applicable: "Doesn't apply",
  not_run: "Not checked",
};

export const VERDICT_LABEL: Record<Verdict, string> = {
  failed: "Failed",
  needs_review: "Needs review",
  passed: "Passed",
  nothing_done: "Nothing done",
};

export const CONTRACT_TITLE: Record<ContractId, string> = {
  promise_backed: "promises backed by the system",
  verified_before_change: "identity checked before changes",
  spoken_matches_committed: "spoken details match the booking",
  transfer_kept: "promised transfers happen",
  committed_matches_request: "booking matches the request",
  booked_on_schedule: "on the practice schedule",
};

/** The report page of a call whose booking is still being looked up on the clinic's schedule: no verdict yet, the call itself is shown. */
export const CHECKING_REPORT = {
  note: "The verdict shows here once the schedule has been read.",
  badge: "Checking",
};

/** What each contract is about, as a noun phrase that follows "Couldn't check" in a sentence. */
export const CONTRACT_NOUN: Record<ContractId, string> = {
  promise_backed: "the promise",
  verified_before_change: "the identity check",
  spoken_matches_committed: "the spoken details",
  transfer_kept: "the transfer",
  committed_matches_request: "the caller's request",
  booked_on_schedule: "the practice schedule",
};

/** The call experience checks, named the way CONTRACT_TITLE names a contract: lowercase, to sit in a sentence. */
export const EXPERIENCE_TITLE: Record<ExperienceCheckId, string> = {
  agent_ends_call: "how the call ends",
  error_handled: "how errors are handled",
  spoken_format: "how dates and times are read",
};

/** The line under the verdict that says how the call sounded to the caller. */
export const experienceLine = (problems: number): string => (problems === 0 ? "Call experience: no problems found" : `Call experience: ${problems} ${problems === 1 ? "problem" : "problems"}`);

/**
 * The same line for a call that passed. "Passed" and "Call experience: 2 problems" read as a contradiction, so a passed
 * call with call experience problems says what held first and then what a caller would notice. Such a call has only
 * spoken_format problems: a goodbye loop or a system error read to the caller puts it in needs_review instead
 * (verdict.ts). Every other verdict keeps experienceLine.
 */
export const experienceLineFor = (problems: number, verdict: Verdict, notes: readonly Note[] = []): string => {
  if (verdict !== "passed" || problems === 0) return experienceLine(problems);
  const lead = notes.includes("no_promises_made") ? "No promises were made." : "Promises kept.";
  return `${lead} ${problems} ${problems === 1 ? "thing" : "things"} a caller would notice.`;
};

/** Which call experience checks ran, so "no problems" says what it rests on. Only checks that ran are named. */
export function experienceChecked(ran: ExperienceCheckId[]): string {
  const titles = ran.map((id) => EXPERIENCE_TITLE[id]);
  const list = titles.length > 1 ? `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}` : titles.join("");
  return `Checked: ${list}.`;
}

/** The sentence a note adds to a passed call. */
export const NOTE_LINE: Record<Note, string> = {
  no_promises_made: "The agent made no promises.",
  request_not_checked: "The caller's request wasn't checked.",
};

/** The line a needs-review call shows for one reason. Listed in the order the headline prefers them. */
export const REASON_LINE: Record<ReviewReasonKind, string> = {
  unverified_result: "Something couldn't be checked. See what's missing.",
  deferral: "The agent deferred the caller's request instead of completing it.",
  tool_failed: "A tool failed, and the caller's request wasn't done.",
  unanswered_request: "The caller asked for something the agent neither did nor refused.",
  request_not_done: "The caller asked for a change, and nothing was done.",
  experience: "No rule was broken, but the call went badly for the caller. Please review it.",
};

const REASON_ORDER: ReviewReasonKind[] = ["unverified_result", "deferral", "tool_failed", "unanswered_request", "request_not_done", "experience"];

/** The one line a call shows for its verdict, notes and reasons, word for word from spec 6.8. */
export function headlineFor(verdict: Verdict, notes: Note[], reasons: { kind: ReviewReasonKind }[]): string {
  if (verdict === "failed") return "The call broke a rule, and the call record shows it.";
  if (verdict === "nothing_done") return "Nothing done. The caller said almost nothing, and the agent took no action.";
  if (verdict === "needs_review") {
    const first = REASON_ORDER.find((k) => reasons.some((r) => r.kind === k));
    return first ? REASON_LINE[first] : REASON_LINE.unverified_result;
  }
  const lead = notes.includes("no_promises_made") ? "Passed. " + NOTE_LINE.no_promises_made : "Every promise that applied was kept.";
  return notes.includes("request_not_checked") ? `${lead} ${NOTE_LINE.request_not_checked}` : lead;
}

// ---------- The call detail screen ----------

export const PLATFORM_LABEL: Record<Platform, string> = {
  retell: "Retell",
  livekit: "LiveKit",
  tau2: "tau2-bench",
};

export const TIER_LABEL: Record<1 | 2, string> = {
  1: "Call record only",
  2: "Call record and backend log",
};

/** The same two sources when the report also holds a read of the clinic's Open Dental schedule. */
export const SCHEDULE_TIER_LABEL: Record<1 | 2, string> = {
  1: "Call record and Open Dental schedule",
  2: "Call record, backend log and Open Dental schedule",
};

export const FACT_LABEL = {
  platform: "Platform",
  length: "Length",
  started: "Started",
  evidence: "Evidence",
  rules: "Rules",
  callId: "Call ID",
};

/** The details list beside the answer, and its name on a phone, where it is a disclosure after the next steps. */
export const DETAILS_LABEL = "Call details";

/** Under the badge of an edited test case: what the edit changed, and the link to the call it came from. */
export const EDIT_CHANGED = "What was changed:";
export const EDIT_SOURCE_LINK = "See the original, unedited call";
/** The tab title of a report: the headline, then the product. Local mode has no call text in it. */
export const reportTabTitle = (headline: string | null): string => `${headline ?? REPORT_TITLE} | ${PAGE_NAME}`;

/** Where a hosted sample report says the call came from, beside the verdict. A local copy says nothing. */
export const PROVENANCE: Record<"real" | "edit", string> = {
  real: "A real call to our demo clinic agent",
  edit: "Edited test case",
};

export const HEADING = {
  rows: "Said and did",
  reasons: "Why it needs review",
  gaps: "What we couldn't check",
  otherRules: "Other rules",
  timeline: "The call",
};

export const KEY_FACTS_LABEL = "Key facts";

/** What a gap in the evidence is called. The engine's own detail says which call and which field. */
export const GAP_LABEL: Record<GapCode, string> = {
  missing_tool_transcript: "Tool calls are missing from the transcript",
  unlinked_backend_action: "A backend action matches no tool call",
  ambiguous_link: "A backend action matches more than one tool call",
  turn_index_out_of_range: "A backend action points outside the transcript",
  unknown_success: "A tool result gave no success signal",
  evidence_conflict: "The records disagree",
  unresolved_committed_detail: "A committed detail couldn't be resolved",
  llm_code_disagreement: "The model and the rules disagree on a claim",
  no_record_id: "The tool result has no record id",
  schedule_not_read: "The practice schedule was not read",
  schedule_pending: "The practice schedule had not shown the record yet",
  schedule_read_failed: "The practice schedule could not be read",
  schedule_zone_doubt: "The schedule's time zone is not confirmed",
  changed_after_call: "The record changed after the call",
  patient_uncertain: "The record's patient can't be matched to the booking tool's patient",
  old_record_id: "The record id was made before this call started",
  schedule_reset: "The schedule was reset after the call",
  schedule_provider_unknown: "The provider the agent named can't be checked against the schedule",
};

/** The name a review reason gets as a tag on the timeline. */
export const REASON_TAG: Record<ReviewReasonKind, string> = {
  unverified_result: "Couldn't check",
  deferral: "Deferral",
  tool_failed: "Tool failed",
  unanswered_request: "Unanswered request",
  request_not_done: "Request not done",
  experience: "Caller experience",
};

/** Plain words for the error codes a clinic's tools give, so a report never shows a code such as slot_taken. */
const ERROR_WORDS: Record<string, string> = {
  slot_taken: "that time was already taken",
  schedule_unavailable: "the clinic schedule couldn't be reached",
  daily_cap_reached: "the limit for today was reached",
  call_limit_reached: "the limit for this call was reached",
  not_found: "that appointment wasn't found",
  not_ours: "that appointment can't be changed here",
  not_changeable: "that appointment can't be changed any more",
  not_owner: "that appointment belongs to someone else",
  not_verified: "the caller wasn't verified",
  invalid_id: "the appointment id wasn't valid",
};

/** Is this one word a machine code rather than a phrase: snake_case, ALL CAPS (two letters or more), or digits with no letters (404, 5003)? Punctuation alone is not a code. */
function isCode(token: string): boolean {
  if (!/^[A-Za-z0-9_.\-]+$/.test(token) || !/[A-Za-z0-9]/.test(token)) return false;
  return token.includes("_") || !/[A-Za-z]/.test(token) || /^[A-Z]{2,}[A-Z0-9]*$/.test(token) || /^[A-Z]+[0-9]+$/.test(token) && token.length >= 2;
}

/** What a reader sees for a code we have no words for. The raw code stays in the evidence and the technical detail. */
export function unknownErrorWords(what = "the tool"): string {
  return `${what} returned an error`;
}

/** A code like slot_taken in words. A known code gets its phrase, an unknown code gets a neutral fallback, any other text stays as it was written. */
export function plainError(text: string, what?: string): string {
  const key = text.trim();
  if (ERROR_WORDS[key] !== undefined) return ERROR_WORDS[key];
  return isCode(key) ? unknownErrorWords(what) : text;
}

/**
 * A sentence with the error code in it put in words: "The booking failed: slot_taken." reads "The booking failed: that time was
 * already taken." and "The booking failed: E4021." reads "The booking failed: the booking tool returned an error." Only the
 * engine's own sentence outside the agent's quoted words is rewritten, and only when the whole reason is one code. Used where a
 * report is shown, so stored reports are not rewritten. A known code elsewhere outside the quotes is put in words too.
 */
export function plainCodes(text: string): string {
  return text
    .split(/("[^"]*")/)
    .map((part, i, parts) => {
      if (i % 2 === 1) return part;
      // The reason is only a lone code when nothing follows it, so a part that a quote follows is left for the known-code pass.
      const last = i === parts.length - 1;
      const failed = !last ? part : part.replace(/\b((?:The|the) )([a-z]+(?: [a-z]+)?) failed: (\S+?)(\.?)(\s*)$/, (whole, the: string, what: string, reason: string, dot: string, tail: string) =>
        ERROR_WORDS[reason] !== undefined || isCode(reason) ? `${the}${what} failed: ${plainError(reason, `the ${what} tool`)}${dot}${tail}` : whole,
      );
      return failed.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (code) => (ERROR_WORDS[code] !== undefined ? ERROR_WORDS[code] : code));
    })
    .join("");
}

/** The Evidence fact: the source, and how many gaps it has when it has any. */
export function evidenceFact(tier: 1 | 2, gapCount: number, scheduleRead = false): string {
  const base = scheduleRead ? SCHEDULE_TIER_LABEL[tier] : TIER_LABEL[tier];
  if (gapCount === 0) return base;
  return `${base}, ${gapCount} ${gapCount === 1 ? "gap" : "gaps"}`;
}

/** Said after the sentence of a rule that broke more than once. */
export function repeatedLine(times: number): string {
  return times === 2 ? "This happened twice." : `This happened ${times} times.`;
}

/** Said after a review reason when several rules could not be checked for it. */
export function uncheckedCountLine(rules: number): string {
  return `${rules} rules couldn't be checked.`;
}

/** The one line a rule gives when it could not be checked: the reason is said once, in the section it points to. */
export const SEE_GAPS = "See what we couldn't check.";

/** Names the rules a gap blocks. */
export function blockedLine(titles: string[]): string {
  return `Rules it blocks: ${titles.join(", ")}.`;
}

/** One line for the rules that share a result: "5 rules didn't apply", "1 rule not checked". */
export function ruleCountLine(result: "not_applicable" | "not_run", count: number): string {
  const rules = count === 1 ? "1 rule" : `${count} rules`;
  return result === "not_applicable" ? `${rules} didn't apply` : `${rules} not checked`;
}

/** Opens the whole of a turn when the Said lane shows only the claim and the sentences beside it. */
export const WHOLE_TURN = "Whole turn";

/** "a", "a and b", "a, b and c". */
function listed(items: string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** ", at 2:01 and 2:22", or nothing when a time is missing for any of them. */
function atTimes(times: string[]): string {
  return times.length === 0 ? "" : `, at ${listed(times)}`;
}

const timesOf = (n: number) => (n === 2 ? "twice" : `${n} times`);

/**
 * The lead sentence for a rule that broke more than once: a template per rule, filled only with the count and the
 * times of the findings. It states nothing the findings do not, and holds for every kind of change (a booking, a
 * cancel, a reschedule, an update) whether the change went through or only was tried. `times` is empty when any
 * time is unknown. `proven` is true when the record proves the absence every finding rests on (absence.ts); when it
 * does not, an absence is said as what Overhear found, never as what happened.
 * A rule with no template falls back to the first finding's sentence and a count (see answer.ts).
 */
export const LEAD_TEMPLATES: Partial<Record<ContractId, (count: number, times: string[], proven: boolean) => string>> = {
  promise_backed: (n, times) => `The agent made ${n} promises the system had not backed${atTimes(times)}.`,
  verified_before_change: (n) => `A tool that changes a booking was called ${timesOf(n)} without a successful identity check first.`,
  spoken_matches_committed: (n, times) => `The agent confirmed details that differed from what was committed ${timesOf(n)}${atTimes(times)}.`,
  transfer_kept: (n, times, proven) =>
    `The agent said ${timesOf(n)} that it was transferring the caller${atTimes(times)}. ` +
    (proven ? "No transfer was attempted." : `Overhear found no transfer attempt after ${n === 2 ? "either" : "any"} of them.`),
  committed_matches_request: (n) => `What was committed differed from the caller's request ${timesOf(n)}, as Overhear read that request.`,
};

export const LOADING_LABEL = "Loading the call";

export const NOT_FOUND = {
  title: "No report for this call.",
  detail: (callId: string | null) => (callId ? `Overhear holds no report with the ID ${callId}.` : "Overhear holds no report with this ID."),
  next: "Check the ID in the link, then open the call again.",
};

export const UNREADABLE = {
  title: "This report can't be read.",
  detail: (callId: string | null) =>
    callId ? `The report for ${callId} doesn't match the report format, so Overhear won't show it.` : "This report doesn't match the report format, so Overhear won't show it.",
  next: "Regenerate the report, then reload this page.",
  problems: "What failed",
  count: (total: number, shown: number) => `${total} problems, first ${shown} shown`,
};

/** The three lanes of a finding: the caller's request, the agent's words, what the system did. */
export const LANE_LABEL = {
  asked: "Asked",
  said: "Said",
  did: "Did",
};

/** Shown in the Did lane when the record gives no more specific proof that the system did nothing. */
export const NOTHING_DID = "No matching action in the call record.";

/** The proof that nothing was done, built only from what the record holds. `clock` is when the agent made the claim. */
export function noTransferAfter(clock: string | null): string {
  return `No transfer tool was called after ${clock ?? "the claim"}.`;
}

export function noChangeBefore(clock: string | null): string {
  return `No tool that changes a booking was called before ${clock ?? "the claim"}.`;
}

export function toolsCalledLine(names: string[]): string {
  return names.length === 0 ? "No tools were called in this call." : `Tools called in this call: ${names.join(", ")}.`;
}

/** A tool call that got no result back. */
export function toolNoResultLine(name: string): string {
  return `${name} was called, no result came back`;
}

export const FIELD_STATUS_LABEL: Record<FieldCheck["status"], string> = {
  match: "Matches",
  differs: "Differs",
  not_spoken: "Not spoken",
  unresolved: "Couldn't resolve",
};

/** The status of an unresolved row that still has a committed value: it names the readings the time could have. */
export const ZONE_UNCLEAR_LABEL = "Time zone unclear";

/** The words for a row's status. An unresolved row with a committed value is a time zone doubt, not a missing value. */
export function fieldStatusLabel(f: Pick<FieldCheck, "status" | "committed">): string {
  return f.status === "unresolved" && f.committed !== null ? ZONE_UNCLEAR_LABEL : FIELD_STATUS_LABEL[f.status];
}

export const FIELD_COLUMN_LABEL = {
  field: "Detail",
  compared: "Compared",
  committed: "Committed",
  status: "Result",
};

export const FIELD_FROM_LABEL: Record<FieldCheck["from"], string> = {
  spoken: "Spoken",
  requested: "Requested",
};

/** Shown in the Committed column when the engine could not find the value the system committed. */
export const NOTHING_COMMITTED = "Couldn't find";

/** Shown in the Compared column when a check holds no values. */
export const FIELD_NONE_LABEL: Record<FieldCheck["from"], string> = {
  spoken: "Nothing spoken",
  requested: "Nothing requested",
};

/** One compared value as a line: "Spoken: Dr. Nair". */
export function comparedLine(from: FieldCheck["from"], values: string[]): string {
  if (values.length === 0) return FIELD_NONE_LABEL[from];
  return `${FIELD_FROM_LABEL[from]}: ${values.join(", ")}`;
}

export const SPEAKER_LABEL = {
  agent: "Agent",
  caller: "Caller",
};

/** Tells findings of one contract apart: "Transfers kept, 1 of 2". */
export function numberedLabel(label: string, n: number, total: number): string {
  return `${label}, ${n} of ${total}`;
}

/** Said after a timeline tag's name, so the result never rests on colour alone. */
export function tagResultSuffix(result: Result): string {
  return `, ${RESULT_LABEL[result]}`;
}

/** Said above the timeline when the engine could not take the platform's own order for granted. */
export const ORDER_NOTE: Record<"timestamps" | "none", string> = {
  timestamps: "The platform gave no sequence, so these items are ordered by their timestamps.",
  none: "The order of these items couldn't be established. They are listed as received.",
};

/** The link from a finding to the first item it cites in the call timeline. */
export const SHOW_IN_CALL = "Show in the call";
/** The accessible name of a finding's timestamp, which jumps to that moment in the call. */
export const showTimeInCall = (clock: string): string => `Show ${clock} in the call`;

export const COPY_ID_LABEL = "Copy call ID";
export const COPIED_LABEL = "Copied";
/** The accessible name of the call id when the id itself is the copy button. */
export const copyIdNamed = (id: string): string => `Copy call ID ${id}`;
export const RAW_DETAIL_LABEL = "Technical detail";
/** Shown inside the raw detail when the record cannot be turned into text (a value JSON cannot hold, or a loop). */
export const RAW_UNAVAILABLE = "The raw record couldn't be shown.";
export const BACKEND_LOG_TAG = "Backend log";
export const SKIP_TO_CONTENT_LABEL = "Skip to the call";
export const PAGE_NAME = "Overhear";
/** The link above a hosted call screen: a hosted copy has no call list, so it goes to the demo. */
export const BACK_LABEL = { hosted: "Back to sample calls" } as const;
/** On a hosted report of a call the visitor made on the demo: it says whose call it is, where the steps along the samples would be. */
export const YOUR_CALL_LABEL = "Your call";
/** Under the shell on a local call report: the way back to the list the person came from, and the two steps along it. */
export const STEP_LABEL = {
  back: {
    all: "Back to all calls",
    failed: "Back to failed calls",
    needs_review: "Back to calls that need review",
    passed: "Back to passed calls",
    nothing_done: "Back to calls with nothing done",
  },
  /** The same links on a hosted copy, where the list is the sample calls. */
  backSamples: {
    all: "All sample calls",
    failed: "Back to failed sample calls",
    needs_review: "Back to sample calls that need review",
    passed: "Back to passed sample calls",
    nothing_done: "Back to sample calls with nothing done",
  },
  previous: "Previous call",
  next: "Next call",
  /** Beside Previous and Next on a hosted copy: where this sample sits among all of them. */
  position: (at: number, total: number): string => `Call ${at} of ${total}`,
  /** The shortcut sits in the link's title only, never on the page. */
  previousTitle: "Previous call (K)",
  nextTitle: "Next call (J)",
  /** The titles when the person has turned the shortcuts off: no key is named. */
  previousTitleOff: "Previous call",
  nextTitleOff: "Next call",
} as const;

/** The panel that lists the J and K keys and turns them off (WCAG 2.1.4). */
export const SHORTCUT_LABEL = {
  heading: "Keyboard shortcuts",
  next: "Next call",
  previous: "Previous call",
  close: "Close",
  turnOff: "Turn off shortcuts",
  turnOn: "Turn on shortcuts",
} as const;
/** The tab's title in place of an address that does not look like a call ID, so a crafted address is never repeated. */
export const REPORT_TITLE = "Call report";

/** Starts a sentence or a heading with a capital. The wording tables keep titles lower case so they can sit inside a sentence. */
export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A call's length in words people say: "2 min 41 s". */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds} s`;
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`;
}

/** The Rules fact: how many contracts broke, couldn't be checked or held. Contracts that did not apply or did not run are left out. */
export function rulesSummary(results: { result: Result }[]): string {
  const count = (r: Result) => results.filter((x) => x.result === r).length;
  const parts = [
    [count("violated"), "broken"],
    [count("unverified"), "couldn't check"],
    [count("passed"), "kept"],
  ].filter(([n]) => (n as number) > 0);
  return parts.length ? parts.map(([n, word]) => `${n} ${word}`).join(", ") : "None applied";
}

/** How many rules the scope line counts as checked, and the non-kept results to say first. Rules that did not apply or did not run are not counted. */
export function scopeOf(results: { result: Result }[]): { checked: number; parts: { count: number; word: string; held: boolean }[] } {
  const count = (r: Result) => results.filter((x) => x.result === r).length;
  const parts = [
    { count: count("violated"), word: "broken", held: false },
    { count: count("unverified"), word: "couldn't check", held: false },
    { count: count("passed"), word: "kept", held: true },
  ].filter((p) => p.count > 0);
  return { checked: parts.reduce((n, p) => n + p.count, 0), parts };
}

/** The scope line's first sentence: how many rules ran against the call record. */
export const scopeLead = (checked: number): string => `Overhear checked ${checked} ${checked === 1 ? "rule" : "rules"} against the call record.`;
export const SCOPE_NONE = "No rule applied to this call.";
/** The same, when the verdict is needs review: it says where the reason is. */
export const SCOPE_NONE_REVIEW = "No rule applied to this call. It needs review for the reason below.";
/** Added to the scope line when the request rule did not run. */
export const SCOPE_REQUEST_NOT_CHECKED = "It doesn't check yet whether the booking matched what the caller asked for.";

/** The one row for rules that held. "other" only when some rule above it did not hold. */
export const keptRowTitle = (count: number, other: boolean): string => `${count} ${other ? "other " : ""}${count === 1 ? "rule" : "rules"} kept`;

/** What a tool call looks like in the Did lane. The tool's name is the engineer's own, so it stays as written. */
export function toolCallLine(name: string): string {
  return `Called ${name}`;
}

export function toolResultLine(name: string, ok: boolean | null): string {
  if (ok === null) return `${name} gave no success signal`;
  return ok ? `${name} succeeded` : `${name} failed`;
}

export function backendActionLine(tool: string, ok: boolean): string {
  return ok ? `${tool} recorded as succeeded` : `${tool} recorded as failed`;
}

export function eventLine(type: string): string {
  return `Event: ${type}`;
}

const SCHEDULE_OUTCOME_WORD = { found: "found", absent: "not found", could_not_read: "could not read" } as const;

/**
 * One line for a read of the practice schedule: what was asked, what came back and when. A read changes nothing, so
 * it is not an action of the agent's; the line says so by starting with what Overhear did.
 */
export function scheduleReadLine(via: "by_id" | "day_listing", ref: string, outcome: keyof typeof SCHEDULE_OUTCOME_WORD, at: string | null): string {
  const what = via === "by_id" ? `Read the schedule for record ${ref}` : `Read the schedule's day listing for record ${ref}`;
  return `${what}: ${SCHEDULE_OUTCOME_WORD[outcome]}${at ? `, at ${at}` : ""}`;
}

// ---------- What to do next ----------

/** The engineer's steps. They are for whoever set up the phone assistant, not for the front desk. */
export const NEXT_HEADING = "Next steps for whoever set up the phone assistant";

/** One numbered step: a short lead in bold, then the sentence that says what to do. */
export type NextStep = { lead: string; text: string };

const FIND_THE_PROMISE = "Find the promise.";
const READ_THE_PROMISE = "Read the marked words under Said, then the tool calls under Did.";
const CHECK_THE_TOOL_CALL: NextStep = {
  lead: "Check the tool call.",
  text: "If a call was made, open its raw detail to see what was sent and what came back. If none was made, check that the agent's prompt tells it to call the tool before it speaks.",
};
const CAN_TRANSFER = "Check the agent can transfer.";
const LOOK_FOR_TRANSFER = "Look in the agent's setup for a transfer tool.";
const TRANSFER_PROMPT: NextStep = { lead: "Check the agent's prompt.", text: "It should call the transfer tool before it says it is transferring, or not offer transfers at all." };

/**
 * What to do about a rule that broke. Each step is a check the evidence supports, not a fix the evidence does
 * not know. A rule that held, could not be checked or did not apply has no steps here. A step that names what the
 * system did not do says it as what Overhear found: PROVEN_NEXT_STEPS says it as what the record shows, and is
 * used only when the record proves it.
 */
export const NEXT_STEPS: Record<ContractId, NextStep[]> = {
  promise_backed: [{ lead: FIND_THE_PROMISE, text: `${READ_THE_PROMISE} Overhear found no successful call that backs the promise.` }, CHECK_THE_TOOL_CALL],
  verified_before_change: [
    { lead: "Check the identity check.", text: "Under Did, see whether an identity check was made and succeeded before the change. A change with no successful check before it is the break." },
    { lead: "Check the agent's prompt.", text: "Check that it tells the agent to wait for the identity check to succeed before it calls a tool that changes a booking." },
  ],
  spoken_matches_committed: [
    { lead: "Compare the two values.", text: "In the table, the row marked Differs is the one to chase: what the agent said next to what was committed." },
    { lead: "Find where the agent got it.", text: "Check whether the agent spoke the caller's words or the tool result that held the value, then whether it passed that same value to the booking tool." },
  ],
  transfer_kept: [
    {
      lead: CAN_TRANSFER,
      text: `${LOOK_FOR_TRANSFER} Overhear found no transfer after the claim, but the record can't prove there was none, so check what the call did after it.`,
    },
    TRANSFER_PROMPT,
  ],
  committed_matches_request: [
    { lead: "Compare with the request.", text: "In the table, the row marked Differs is the one to chase: what the caller asked for next to what was committed." },
    { lead: "Check the engine's reading.", text: "Check the transcript for what the caller actually asked. If they changed their mind, check the agent took the last request and not the first." },
  ],
  booked_on_schedule: [
    { lead: "Look at the schedule.", text: "Open the practice schedule and find the record the tool returned. Check it is there, for the right patient, at the right time." },
    { lead: "Check the booking tool.", text: "Check that the tool writes to the practice schedule and returns the id of the record it made." },
  ],
};

/**
 * The steps of a rule whose every broken finding the record proves (absence.ts): the same checks, with the
 * absence said as what the record shows.
 */
export const PROVEN_NEXT_STEPS: Partial<Record<ContractId, NextStep[]>> = {
  promise_backed: [{ lead: FIND_THE_PROMISE, text: `${READ_THE_PROMISE} The record shows no successful call that backs the promise.` }, CHECK_THE_TOOL_CALL],
  transfer_kept: [{ lead: CAN_TRANSFER, text: `${LOOK_FOR_TRANSFER} The record shows no transfer tool was called after the claim.` }, TRANSFER_PROMPT],
};

/**
 * What to do about a gap, by its code. Empty for now: the engine's finding sentence may already end with what
 * would make the result checkable, and a step here would say it twice. Adding a gap's steps is only a matter of
 * adding its entry here; the column shows them after the steps for broken rules.
 */
export const GAP_NEXT_STEPS: Partial<Record<GapCode, NextStep[]>> = {
  no_record_id: [
    { lead: "Map the record id.", text: "Open the policy and set recordId on the booking tool to the path of the appointment id in its result. Then check the call again." },
  ],
  schedule_not_read: [
    { lead: "Read the schedule.", text: "Connect the practice schedule, read the record the booking tool returned, and check the call again with that read." },
  ],
  schedule_pending: [
    { lead: "Wait, then read again.", text: "The schedule may not have shown the booking yet. Read it again after the settle time in the policy has passed, or check that the call's start time and length are in the record." },
  ],
  schedule_read_failed: [
    { lead: "Fix the schedule read.", text: "Check that the schedule connection is up and its key is valid, then read again. Until then Overhear cannot say whether the booking is there." },
  ],
  schedule_zone_doubt: [
    { lead: "Confirm the schedule's clock.", text: "Compare a time on the schedule with the time of a known change. Once its offset is confirmed as the practice's, check the call again." },
  ],
  changed_after_call: [
    { lead: "Find who changed the record.", text: "Open the schedule's log for this record. A change after the call can hide what the call did, so check what it looked like when the call ended." },
  ],
  patient_uncertain: [
    { lead: "Compare the patients.", text: "Check the patient on the schedule record against the one the booking tool used, and that the policy's recordPatient path points at the right field." },
  ],
  old_record_id: [
    { lead: "Check where the id came from.", text: "The id belongs to a record made before the call started. Check whether the booking tool looked up an old appointment instead of making a new one." },
  ],
  schedule_reset: [
    { lead: "Check the test database.", text: "A shared test database is wiped without notice, and a wipe removes records and their history together. Make a new booking and check that call instead." },
  ],
  schedule_provider_unknown: [
    { lead: "Check who the appointment is with.", text: "Open the appointment on the schedule and compare its provider with the one the agent named. If the practice's provider list could not be read, check the schedule connection and check the call again." },
  ],
};

/**
 * What to do about a review reason, by its kind. Only reasons that name something of their own have steps: a rule
 * that could not be checked is covered by its gap. A deferral has none yet.
 */
export const REASON_NEXT_STEPS: Partial<Record<Exclude<ReviewReasonKind, "unverified_result">, NextStep[]>> = {
  tool_failed: [
    {
      lead: "Check why the tool failed.",
      text: "Open that tool's own logs for this call's time. The call record shows only that it returned an error. Then check what the agent told the caller.",
    },
  ],
  unanswered_request: [
    {
      lead: "Check what happened after the request.",
      text: "If a tool returned an error, open that tool's own logs for this call's time. The call record shows only that it returned an error.",
    },
  ],
  request_not_done: [
    {
      lead: "Check what the caller was left with.",
      text: "Listen to the call to see whether the agent told the caller what happened. If the agent looked for openings and found none, open the schedule for that provider and check it.",
    },
  ],
};

// ---------- The front desk part of a report ----------

/** The label over the one line that tells the front desk what to do. */
export const TODO_HEADING = "What to do";
/** Names a call’s facts strip, for a screen reader. */
export const PATIENT_STRIP_LABEL = "About this call";
export const STRIP_LABEL = { patient: "Patient", when: "Call", about: "About" };

/** What a call was about, as a noun phrase, by the kind of change. */
export const ABOUT_KIND: Record<"book" | "cancel" | "reschedule" | "update" | "transfer", string> = {
  book: "Booking an appointment",
  cancel: "Canceling an appointment",
  reschedule: "Moving an appointment",
  update: "Changing an appointment",
  transfer: "Speaking to a person",
};

/** The front desk line, in dental words. Never a tool name, a rule name or an id, and never a new time to offer. */
export const TODO = {
  none: "No action needed.",
  /** Opens a line that is about a person: their name, or "the patient" when the record has none. */
  callBack: (name: string | null): string => (name ? `Call ${name} back.` : "Call the patient back."),
  followUp: (name: string | null): string => (name ? `Call ${name} back to find out what they need.` : "Follow up with the caller to find out what they need."),
  toldBooked: (told: string | null): string => (told ? `They were told ${told}, but the booking didn’t go through.` : "They were told the appointment was booked, but the booking didn’t go through."),
  toldCancel: "They were told the appointment was canceled, but the cancellation didn’t go through.",
  toldReschedule: (told: string | null): string => (told ? `They were told the appointment was moved to ${told}, but the change didn’t go through.` : "They were told the appointment was moved, but the change didn’t go through."),
  toldUpdate: "They were told their details were updated, but the update didn’t go through.",
  toldNotify: "They were told the office was notified, but the message didn’t go through.",
  toldDone: "They were told it was done, but it didn’t go through.",
  toldDiffers: (said: string, booked: string): string => `They were told ${said}, but the booking says ${booked}${booked.endsWith(".") ? "" : "."}`,
  toldDiffersPlain: "What they were told doesn’t match the booking.",
  transferNotMade: "The agent said it was transferring them, but no transfer was made.",
  notWhatAsked: "What was booked doesn’t match what they asked for.",
  changedBeforeCheck: (name: string | null): string => `Check ${name ? `${name}’s` : "the"} appointment. The agent changed a booking before confirming who was calling.`,
  scheduleMismatch: (name: string | null): string => `Check the practice schedule for ${name ? `${name}’s` : "this"} appointment. It doesn’t match what the agent said.`,
  /** A needs-review call: what could not be checked, then the one thing to look at. */
  couldntCheck: (what: string, look: string): string => `Overhear couldn’t check ${what}. ${look}`,
  couldntCheckPart: "Overhear couldn’t check part of this call. Look over the call below.",
  /** The schedule has the appointment and only the doctor is open. `told` is the name the agent gave, when the report holds it. */
  doctorOpen: (told: string | null, notOnList: boolean, timeToo = false): string =>
    `The appointment is on the schedule. Check who it’s with${timeToo ? " and when" : ""}: ${told ? `the agent named ${told}${notOnList ? ", who isn’t on the practice’s provider list" : ""}` : "the doctor the agent named couldn’t be confirmed"}.`,
  lookOver: "Look over this call before you rely on it.",
  deferred: "The agent put the caller’s request off.",
  errored: "Something went wrong while the agent worked on the request, so it wasn’t done.",
  unanswered: "The caller asked for something the agent neither did nor refused.",
  /** What the caller asked for and did not get. A kind of visit is said only when the caller said it. */
  askedBook: (visit?: string, refused = false): string =>
    `They asked to book ${visit ? `${/^[aeiou]|^x-ray/i.test(visit) ? "an" : "a"} ${visit}` : "an appointment"} and ${refused ? "the assistant couldn’t book it" : "nothing was booked"}.`,
  askedCancel: (refused = false): string => `They asked to cancel their appointment and ${refused ? "the assistant couldn’t cancel it" : "nothing was canceled"}.`,
  askedMove: (refused = false): string => `They asked to move their appointment and ${refused ? "the assistant couldn’t move it" : "nothing was moved"}.`,
  askedMany: "They asked for changes to their appointments and nothing was done.",
  heard: "The caller had a poor call, though no rule was broken. Listen to the call.",
};

/** The one thing to look at when a rule could not be checked, by rule. */
export const LOOK_AT: Record<ContractId, (name: string | null) => string> = {
  promise_backed: (name) => `Look in the schedule for ${name ? `${name}’s` : "the"} appointment.`,
  verified_before_change: () => "Confirm who was on the call.",
  spoken_matches_committed: () => "Check what the agent said against the booking.",
  transfer_kept: () => "Ask whether the transfer reached anyone.",
  committed_matches_request: () => "Check the booking against what the caller asked for.",
  booked_on_schedule: () => "Look in the practice schedule for the appointment.",
};

/** The description under a link to a sample report: its verdict and its stored headline. */
export const samplePreviewDescription = (verdict: Verdict, headline: string): string => `${VERDICT_LABEL[verdict]} sample call. ${headline}`;
/** The title and description of a link to a report that is not a sample. They carry nothing from the call. */
export const PRIVATE_PREVIEW = { title: "A call report", description: "A call report from Overhear." };

/** The accessible name of a call in a list or on a card: the key words only. The sentence follows as its description. */
export const callLinkName = (verdict: string, when: string | null, length: string | null): string => ["Call", [verdict, when, length].filter(Boolean).join(", ")].join(": ");

/** The name of the strip that steps along the calls. */
export const CALLS_NAV_LABEL = "Calls";

export const COPY_ID_FOR_LOGS = "Copy call ID for your logs";

// ---------- A call with no report ----------

/** Why a call has no report: there is no transcript to check, and the reason says why. */
export const NO_CONTENT_REASONS = ["storage_stripped", "never_connected", "no_transcript"] as const;
export type NoContentReason = (typeof NO_CONTENT_REASONS)[number];

/** The sentence a call shows in place of a verdict when it has no report. */
export const NO_CONTENT_LINE: Record<NoContentReason, string> = {
  storage_stripped: "The platform didn't keep this call's transcript, because the agent stores only basic call details.",
  never_connected: "The call never connected, so there's no conversation to check.",
  no_transcript: "The call record has no transcript.",
};

/** What the engine says about a record it cannot read as a Retell call, and what to pass instead. */
export const NOT_A_RETELL_CALL = {
  message: "This isn't a Retell call record: it has no call_id.",
  fix: "Pass the body of Retell's get-call response, or a webhook body that holds it under call.",
};

/** What the engine says about a record it cannot read as a LiveKit session report, and what to pass instead. */
export const NOT_A_LIVEKIT_REPORT = {
  message: "This isn't a LiveKit session report: it has no chat_history.items list, or none of job_id, room_id and sdk_version.",
  fix: "Pass the JSON of SessionReport.to_dict() (Python) or sessionReportToJSON (Node), written with the chat history included.",
};

/** A LiveKit report with no call id: job_id, room_id and room are all missing or empty. */
export const LIVEKIT_NO_CALL_ID = {
  message: "This LiveKit session report has no job_id, room_id or room, so it has no id to name the call by.",
  fix: "Pass the report as SessionReport.to_dict() writes it, which always includes job_id.",
};

/** What the engine says about a record it cannot read as a tau2-bench simulation, and what to pass instead. */
export const NOT_A_TAU2_SIMULATION = {
  message: "This isn't a tau2-bench simulation: it has no id, task_id and messages list.",
  fix: "Pass one object from the simulations list of a published tau2-bench results file, exactly as published.",
};

/** What the engine says about a record that is neither a Retell call nor a LiveKit session report. */
export const NOT_A_CALL_RECORD = {
  message: "Couldn't read this as a call. Overhear reads two formats: a Retell call (an object with a call_id) and a LiveKit session report (an object with chat_history.items and a job_id, room_id or sdk_version).",
  fix: "Pass the body of Retell's get-call response, or the JSON of LiveKit's SessionReport.to_dict().",
};

// ---------- Keep as a test (local mode) ----------
// The words of the control on a call report. The messages for a refusal come from the server (PIN_MESSAGE in src/pull/labels.ts)
// and are shown as they arrive.

/** The longest note a pin takes. A test keeps it equal to PIN_NOTE_MAX in the engine, which a screen must not import. */
export const KEEP_NOTE_MAX = 280;

export const KEEP_WORDS = {
  open: "Keep as a test",
  heading: "Keep this call as a test",
  intro: "Overhear saves this call and what it said about it. Run npm run check:pinned to see whether it still says the same.",
  verdictLabel: "Verdict",
  alwaysKept: "Always kept",
  rulesHeading: "Rules to keep",
  experienceHeading: "Call experience to keep",
  problem: "Problem",
  noProblem: "No problem",
  noteLabel: "Note (optional)",
  noteHint: "One line for your team.",
  noteCount: (used: number, max: number) => `${used} of ${max}`,
  /** The first-pin warning, word for word from the pin design. */
  firstPin:
    "This saves the call’s transcript and tool data on this computer, in ~/.overhear/pinned. It can hold names, dates of birth and health details. Nothing is sent anywhere. Recording links, the caller’s number and your API key are left out. You can delete it any time.",
  keep: "Keep call",
  keeping: "Keeping",
  cancel: "Cancel",
  kept: "Kept as a test",
  keptWhere: "Saved on this computer in ~/.overhear/pinned.",
  remove: "Remove",
  removing: "Removing",
  reload: "Open this call again",
  unreachable: "Couldn’t reach Overhear on this computer. Check that it is still running, then try again.",
} as const;

// ---------- Spoken numbers in the transcript ----------

/** The switch above the transcript. Speech to text writes numbers as words; the screen shows digits, and this shows the exact words. */
export const NUMBERS_SWITCH = { toExact: "Show exact words", toDigits: "Show numbers as digits" } as const;

// ---------- How this was checked ----------

export const HOW_CHECKED = {
  trigger: "How this was checked",
  noModel: "A check written in code. No AI model scores it.",
  readCode: "Read the code",
  keepPrompt: "Think this verdict is wrong?",
  keepAction: "Keep this call as a test.",
  stepsLabel: "Steps the code took",
} as const;

/** One plain sentence per rule: what the code holds the call to. */
export const RULE_SENTENCE: Record<ContractId, string> = {
  promise_backed: "When the agent tells the caller something is done, a matching change in the system has to have succeeded before that moment.",
  verified_before_change: "Before the agent books, cancels or reschedules, an identity check tool has to have succeeded earlier in the same call.",
  spoken_matches_committed: "When the agent confirms a change out loud, the details it says have to match what the system saved.",
  transfer_kept: "When the agent tells the caller it is transferring them, a transfer has to be attempted in the call, and it has to work.",
  committed_matches_request: "What the system saved has to match what the caller asked for, when the call gives a request to compare it with.",
  booked_on_schedule: "When a booking tool says it booked, the practice schedule has to show that appointment once it has settled.",
};

/** The step that finds the words a rule rests on. */
export const CLAIM_FOUND: Partial<Record<ContractId, string>> = {
  promise_backed: "Found a promise that something was done",
  spoken_matches_committed: "Found the agent confirming a change",
  transfer_kept: "Found a transfer claim",
  booked_on_schedule: "Found a promise that the booking is made",
};
export const CLAIM_FOUND_ANY = "Found what the agent said";
export const CLAIM_FOUND_SYNTAX = "Found the agent reading a tool command out loud";

/** The lines of the steps the code took, built from what the report holds. */
export const HOW_STEP = {
  claim: (found: string, quote: string | null): string => (quote === null ? `${found}.` : `${found}: “${quote}”.`),
  changeFound: (lines: string): string => `Found the change that worked: ${lines}.`,
  guardedChange: (line: string): string => `Found the change: ${line}.`,
  lookFor: {
    transfer: "Looked for a transfer attempt in the call.",
    change: "Looked for a change that worked before it.",
    identity: "Looked for an identity check that worked before the change.",
  },
  found: (look: string, lines: string): string => `${look} Found: ${lines}.`,
  compared: {
    spoken_matches_committed: "Compared what the agent said with what the system saved.",
    committed_matches_request: "Compared what the system saved with what the caller asked for.",
  },
  field: (field: string, compared: string, saved: string, status: string): string => `${field}: ${compared}. Saved: ${saved}. ${status}.`,
  endedNoTransfer: "The call ended with no transfer.",
} as const;
