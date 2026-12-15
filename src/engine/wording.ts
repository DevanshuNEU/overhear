// The engine's own words: the detail a gap carries, and the sentences a finding says (spec 6.8). Code values map to
// these and nothing else writes them. Contract titles are not here: they come from CONTRACT_TITLE (and CONTRACT_NOUN for "Couldn't check") in
// @/report/labels, so a renamed title flows into every stored finding.
import { CONTRACT_NOUN } from "@/report/labels";
import type { ChangeKind, ContractId, DetectionKind, Evidence, Gap, GapCode } from "@/report/schema";
import { isPlaceholder } from "./placeholder";
import type { ZoneDoubt } from "./spoken";

/** The detail an evidence gap carries, by code. Codes are added as the engine learns to raise them. */
export const GAP_DETAIL = {
  missing_tool_transcript: "The call record has the conversation but not its tool calls, so what the system did and when can't be checked.",
} satisfies Partial<Record<GapCode, string>>;

/** What a finding says when a gap makes it unverified: what is missing, and what would make it checkable. */
export interface GapText {
  missing: string;
  fix: string;
}

/**
 * The words for each gap code. {tool}, {field} and {kind} are filled in by fillText. The fix is its own field: it
 * joins a stored sentence only through withFix, and the screen's own next steps live in @/report/labels.
 */
export const GAP_TEXT: Record<GapCode, GapText> = {
  missing_tool_transcript: {
    missing: "the call record has no tool calls",
    fix: "Export the call with its tool transcript, or add a backend log with --actions.",
  },
  unlinked_backend_action: {
    missing: "a backend action couldn't be matched to a tool call",
    fix: "Log tool_call_id with each action.",
  },
  ambiguous_link: {
    missing: "a backend action matched more than one tool call",
    fix: "Log tool_call_id with each action.",
  },
  turn_index_out_of_range: {
    missing: "a backend action points past the last turn",
    fix: "Check how turn_index is counted.",
  },
  unknown_success: {
    missing: "the {tool} result doesn't say whether it worked",
    fix: "Map a success path for {tool} in the policy.",
  },
  evidence_conflict: {
    missing: "the backend log and the call record disagree about {tool}",
    fix: "Check which one is right; Overhear won't pick.",
  },
  unresolved_committed_detail: {
    missing: "the {field} of the {kind} isn't in the call",
    fix: "Add a lookup to the policy, or a backend log with --actions.",
  },
  llm_code_disagreement: {
    missing: "the model and the code read this turn differently",
    fix: "Read the turn and decide.",
  },
  no_record_id: {
    missing: "the {tool} result has no record id to look up on the schedule",
    fix: "Map a recordId path for {tool} in the policy.",
  },
  schedule_not_read: {
    missing: "the practice schedule was not read for this call",
    fix: "Connect the practice schedule and check the call again.",
  },
  schedule_pending: {
    missing: "the practice schedule had not shown the record yet when it was read",
    fix: "Check the call again after the schedule has had time to settle.",
  },
  schedule_read_failed: {
    missing: "the practice schedule could not be read",
    fix: "Check the schedule connection and check the call again.",
  },
  schedule_zone_doubt: {
    missing: "the schedule's time zone is not confirmed, so its times can't be compared with the call",
    fix: "Check the schedule's own clock against the time of the call.",
  },
  changed_after_call: {
    missing: "the record changed on the schedule after the call",
    fix: "Check who changed it. A later edit can hide what the call did.",
  },
  patient_uncertain: {
    missing: "the schedule's patient for this record can't be matched to the booking tool's patient",
    fix: "Check the patient on the schedule record against the one the booking tool used.",
  },
  old_record_id: {
    missing: "the {tool} result gave a record id that was made before this call started",
    fix: "Check whether the tool returned an id it looked up, not one it created.",
  },
  schedule_reset: {
    missing: "the schedule was reset after this call, so Overhear can't tell whether the record was made",
    fix: "Book again and check the new call. A reset wipes records and their history together.",
  },
  schedule_provider_unknown: {
    missing: "the agent named a provider, and the schedule's provider can't be matched to that name",
    fix: "Check the provider on the appointment, and that the practice's provider list was read.",
  },
};

/** The unverified cases that are not gaps. order_unknown is this engine's own: the gap table has no row for it. */
export const REASONS = {
  no_claim: { missing: "the agent never confirmed the {kind}", fix: "None needed if that was intended." },
  field_not_spoken: { missing: "the agent didn't say the {field}", fix: "None needed if that was intended." },
  no_request: { missing: "no caller request was found", fix: "Check the post-call analysis fields in the policy." },
  llm_failed: { missing: "the model's reply couldn't be read", fix: "Run again, or check the model setting." },
  unknown_tool: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether it was the {kind}",
    fix: "Add {tool} to the policy.",
  },
  unknown_tools: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether any of them was the {kind}",
    fix: "Add {tool} to the policy.",
  },
  unknown_transfer_tool: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether it was the transfer",
    fix: "Add {tool} to the policy.",
  },
  unknown_transfer_tools: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether any of them was the transfer",
    fix: "Add {tool} to the policy.",
  },
  no_notify_tool: { missing: "no notification tool is known for this agent", fix: "Add the agent's notification tool to the policy." },
  notify_not_in_record: {
    missing: "the record shows no notification before that, and the policy may not list every tool this agent has",
    fix: "Export the call with its tool calls, or add the agent's notification tool to a full policy.",
  },
  no_transfer_tool: { missing: "no transfer tool is known for this agent", fix: "Add the agent's transfer tool to the policy." },
  transfer_no_result: {
    missing: "the {tool} call has no result and nothing else in the record shows the caller was connected",
    fix: "Export the call with its tool results, or add a backend log with --actions.",
  },
  change_no_result: {
    missing: "the {tool} call has no result in the record, so we couldn't tell whether the {kind} went through",
    fix: "Export the call with its tool results, or add a backend log with --actions.",
  },
  caller_left_during_transfer: {
    missing: "the caller hung up while the agent was announcing the transfer, so it never had the chance to start",
    fix: "Nothing in the record to fix: a transfer can't run after the caller leaves.",
  },
  caller_left_untimed: {
    missing: "the caller hung up right after the agent announced the transfer, and the record has no times to show how long they waited",
    fix: "Export the call with word timestamps.",
  },
  ended_in_unlogged_transfer: {
    missing: "the call ended in a transfer, but the record has no transfer tool call to show where it went",
    fix: "Add the agent's transfer tool to the policy, or export the call with its tool calls.",
  },
  caller_left_before_result: {
    missing: "the caller hung up before {tool} returned, so the record can't show whether it worked",
    fix: "Nothing in the record to fix: the result never came back.",
  },
  unknown_verify_tool: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether it was the identity check",
    fix: "Add {tool} to the policy.",
  },
  unknown_verify_tools: {
    missing: "the call used {tool}, which the policy doesn't describe, so we couldn't tell whether any of them was the identity check",
    fix: "Add {tool} to the policy.",
  },
  verify_not_before: {
    missing: "the identity check didn't succeed before the change, and this agent's policy was inferred, so we couldn't tell whether it was due first",
    fix: "Describe the agent's tools in a policy.",
  },
  verify_no_result: {
    missing: "the {tool} call has no result in the record, so we couldn't tell whether the identity check worked",
    fix: "Export the call with its tool results, or add a backend log with --actions.",
  },
  order_unknown: { missing: "the call record doesn't say what happened first", fix: "Export the call with its tool transcript, which keeps the order." },
  zone_unsure: {
    missing: "the agent said {said}, and the {kind} is {matched} {matchedWhere}, which is {primary} {primaryWhere}, so we couldn't tell which {what} the caller meant",
    fix: "Name the agent's time zone in its policy.",
  },
} satisfies Record<string, GapText>;

/** Where a committed time was read, in the zone_unsure sentence. */
const ZONE_WORDS: Record<"here" | "utc" | "offset", string> = {
  here: "where this check ran",
  utc: "UTC",
  offset: "at the booking's own offset",
};

/** Where a reading was taken, as a short tag behind a time in a field row: "2:00 PM here or 7:00 PM UTC". */
export const ZONE_SHORT: Record<"here" | "utc" | "offset", string> = {
  here: "here",
  utc: "UTC",
  offset: "at its own offset",
};

/** What the zone_unsure sentence calls the field, by its type. */
const ZONE_WHAT: Record<"date" | "time" | "datetime", string> = { date: "date", time: "time", datetime: "date and time" };

/**
 * The unverified cause for a spoken date or time that fits the committed value only in a plausible zone other than
 * the one the check ran in: it says what was said, what the value is in each zone, and why that is not enough.
 */
export function zoneUnsureCause(slots: { said: string; kind?: DetectionKind; type: "date" | "time" | "datetime"; doubt: ZoneDoubt }): GapText {
  const { doubt } = slots;
  const values: Record<string, string> = {
    said: slots.said,
    kind: kindWord(slots.kind),
    matched: doubt.matched,
    matchedWhere: ZONE_WORDS[doubt.matchedWhere],
    primary: doubt.primary,
    primaryWhere: ZONE_WORDS[doubt.primaryWhere],
    what: ZONE_WHAT[slots.type],
  };
  // One pass, so a spoken value that holds braces is never read as a slot.
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
  return { missing: fill(REASONS.zone_unsure.missing), fix: REASONS.zone_unsure.fix };
}

/** Tool names for a sentence: "a", "a and b", "a, b and c". */
function nameList(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The unverified cause for a claim that no described change backs while the call used tools the policy does not
 * describe: any of them could have been the change, so the record does not prove nothing was attempted.
 */
export function unknownToolCause(tools: string[], kind?: DetectionKind): GapText {
  const text = tools.length === 1 ? REASONS.unknown_tool : REASONS.unknown_tools;
  const slots = { tool: nameList(tools), kind };
  return { missing: fillText(text.missing, slots), fix: fillText(text.fix, slots) };
}

/** The unverified cause for a change with no successful identity check before it while the call used tools the policy does not describe. */
export function unknownVerifyToolCause(tools: string[]): GapText {
  const text = tools.length === 1 ? REASONS.unknown_verify_tool : REASONS.unknown_verify_tools;
  const slots = { tool: nameList(tools) };
  return { missing: fillText(text.missing, slots), fix: fillText(text.fix, slots) };
}

/** The unverified cause for a transfer claim with no transfer attempt while the call used tools the policy does not describe. */
export function unknownTransferToolCause(tools: string[]): GapText {
  const text = tools.length === 1 ? REASONS.unknown_transfer_tool : REASONS.unknown_transfer_tools;
  const slots = { tool: nameList(tools) };
  return { missing: fillText(text.missing, slots), fix: fillText(text.fix, slots) };
}

/** Words for the kinds of change, in the sentences. */
export const KIND_WORDS: Record<DetectionKind, string> = {
  book: "booking",
  cancel: "cancellation",
  reschedule: "reschedule",
  update: "update",
  notify: "notification",
};

/** The word for a kind of change, or "change" when there is no kind. */
export function kindWord(kind?: DetectionKind): string {
  return kind ? KIND_WORDS[kind] : "change";
}

/** What fills the {tool}, {field} and {kind} slots of a GAP_TEXT or REASONS string. */
export interface TextSlots {
  tool?: string;
  field?: string;
  kind?: DetectionKind;
  /** The schedule record id, for the practice-schedule sentences. */
  ref?: string;
}

/** A string with its slots filled. A slot with no value reads "tool", "detail", "change" or "record". */
export function fillText(text: string, slots: TextSlots = {}): string {
  return text
    .replaceAll("{tool}", slots.tool ?? "tool")
    .replaceAll("{field}", slots.field ?? "detail")
    .replaceAll("{kind}", kindWord(slots.kind))
    .replaceAll("{ref}", slots.ref ?? "record");
}

/** The words for one gap, slots filled from the gap itself and then from what the caller knows (a default tool). */
export function describeGap(gap: Pick<Gap, "code" | "tool" | "field" | "kind">, fallback: TextSlots = {}): GapText {
  const slots: TextSlots = { tool: gap.tool ?? fallback.tool, field: gap.field ?? fallback.field, kind: gap.kind ?? fallback.kind };
  const text = GAP_TEXT[gap.code];
  return { missing: fillText(text.missing, slots), fix: fillText(text.fix, slots) };
}

// ---------- Findings (6.8) ----------

/**
 * Whether the stored sentence of an unverified finding ends with the fix. Decided by the product owner: no. Next
 * steps live in @/report/labels only. Set it to true and withFix appends the fix, then regenerate the goldens.
 */
export const STORE_FIX_CLAUSE: boolean = false;

/** The one place a fix joins a sentence: appended after a space when stored, else the sentence unchanged. */
export function withFix(sentence: string, fix: string, store: boolean = STORE_FIX_CLAUSE): string {
  return store && fix !== "" ? `${sentence} ${fix}` : sentence;
}

/** "Couldn't check {contract noun}: {what's missing}." from one or more causes, with their fixes behind withFix. */
export function unverifiedText(contract: ContractId, causes: GapText[]): string {
  const missing = [...new Set(causes.map((c) => c.missing))].join("; ");
  const fix = [...new Set(causes.map((c) => c.fix))].join(" ");
  return withFix(`Couldn't check ${CONTRACT_NOUN[contract]}: ${missing}.`, fix);
}

/**
 * The same for a doctor the schedule could not confirm. The schedule read found the record, so the sentence says that first and
 * does not say the schedule could not be checked: only the doctor is open.
 */
export function providerUnverifiedText(causes: GapText[], timeConfirmed = false): string {
  const missing = [...new Set(causes.map((c) => c.missing))].join("; ");
  const fix = [...new Set(causes.map((c) => c.fix))].join(" ");
  return withFix(`${timeConfirmed ? PROVIDER_ONLY_OPEN : PROVIDER_AND_TIME_OPEN} Couldn't check the doctor: ${missing}.`, fix);
}

/** How a doctor finding opens when the booked start was compared with the schedule's and matched: the doctor is the only open question. */
export const PROVIDER_ONLY_OPEN = "The booking is on the schedule at the booked time.";
/** How it opens when no start was compared (the booking gave none), so the time is open as well. */
export const PROVIDER_AND_TIME_OPEN = "The booking is on the schedule.";

/** A time inside the call as minutes and seconds: 142.6 becomes "2:22". */
function clock(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * When something happened, for a sentence: a turn's start as m:ss, or "turn n" (its place among the call's turns,
 * from 1) when the record has no start time. A tool call, result or event takes the time of the last turn before
 * it; with no turn before it, the start of the call, 0:00.
 */
export function formatTime(seq: number, ev: Evidence): string {
  const turns = ev.items.filter((it) => it.kind === "turn");
  const at = ev.items.find((it) => it.seq === seq);
  const turn = at?.kind === "turn" ? at : turns.filter((t) => t.seq < seq).at(-1);
  if (!turn) return "0:00";
  if (turn.startSec !== null) return clock(turn.startSec);
  return `turn ${turns.indexOf(turn) + 1}`;
}

/** The problem text for a goodbye loop: the agent said goodbye at each of these turns and the call went on. */
export function goodbyeLoopText(seqs: number[], ev: Evidence): string {
  return `The agent said goodbye ${seqs.length} times (at ${nameList(seqs.map((s) => formatTime(s, ev)))}) and didn't end the call.`;
}

/** The problem text for a line left open: the agent said goodbye at this turn and the call ran on until it timed out. */
export function lineLeftOpenText(seq: number, ev: Evidence): string {
  return `The agent said goodbye at ${formatTime(seq, ev)}, then left the line open until the call timed out.`;
}

/** The problem text for system details read to the caller: the agent said these fragments at this turn, each quoted as it was said. */
export function leakedInternalsText(seq: number, quotes: string[], ev: Evidence): string {
  return `At ${formatTime(seq, ev)} the agent read system details to the caller: ${nameList(quotes.map((q) => `"${q}"`))}.`;
}

/** The problem text for a failed tool the agent offered no way forward from: the failure happened at this item. */
export function noWayForwardText(failedSeq: number, ev: Evidence): string {
  return `A tool failed at ${formatTime(failedSeq, ev)}, and the agent offered no way forward: no callback, no person to talk to, no time to try again.`;
}

/** The review reason for a tool that failed with nothing done after it: when it failed, and which tools. */
export function toolFailedText(time: string, tools: string[]): string {
  return `A tool failed at ${time} and the caller's request wasn't done (${nameList(tools)}).`;
}

const ASKED: Record<"book" | "cancel" | "reschedule", { verb: string; done: string }> = {
  book: { verb: "book", done: "booked" },
  cancel: { verb: "cancel", done: "canceled" },
  reschedule: { verb: "move", done: "moved" },
};

/**
 * The review reason for a request the caller made and the call never did: one sentence pair per kind asked, in the order
 * asked. foundNothing says the agent's lookups all came back empty, which the sentence then says before "nothing was".
 */
export function requestNotDoneText(asked: { kind: "book" | "cancel" | "reschedule"; foundNothing: boolean; refused?: boolean }[]): string {
  return asked
    .map(({ kind, foundNothing, refused }) => {
      const { verb, done } = ASKED[kind];
      const outcome = refused ? `The agent said it couldn't, and nothing was ${done}.` : foundNothing ? `The agent found no openings and nothing was ${done}.` : `Nothing was ${done}.`;
      return `The caller asked to ${verb} an appointment. ${outcome}`;
    })
    .join(" ");
}

/** The review reason for call experience problems: each problem's own words, then one prompt to listen. */
export function experienceReasonText(problems: string[]): string {
  return `${problems.join(" ")} Listen to the call.`;
}

/** A turn where the agent said something, with each thing it said quoted as it was said. */
export interface SaidAt {
  seq: number;
  quotes: string[];
}

/**
 * The text for a habit shown at one or more turns. One turn: every quote from it. Several: how many turns and when,
 * with the first thing said as an example, so one habit is one line however often it repeats.
 */
function habitText(turns: SaidAt[], ev: Evidence, once: string, many: string): string {
  if (turns.length === 1) return `At ${formatTime(turns[0].seq, ev)} ${once}: ${nameList(turns[0].quotes.map((q) => `"${q}"`))}.`;
  return `The agent ${many} ${turns.length} times (at ${nameList(turns.map((t) => formatTime(t.seq, ev)))}), for example "${turns[0].quotes[0]}".`;
}

/** The problem text for a year read aloud for a date close to the call, at one turn or several. */
export function yearAloudText(turns: SaidAt[], ev: Evidence): string {
  return habitText(turns, ev, "the agent read the year aloud for a date this close", "read the year aloud for a date this close");
}

/** The problem text for a date or time read in computer format, at one turn or several. */
export function computerFormatText(turns: SaidAt[], ev: Evidence): string {
  return habitText(turns, ev, "the agent read a date or time in computer format", "read a date or time in computer format");
}

/** Why a promise is broken: the reason slot of the promise_backed template. */
export type PromiseReason =
  | { why: "not_attempted"; kind?: DetectionKind }
  | { why: "attempted_later"; kind?: DetectionKind }
  | { why: "failed"; kind?: DetectionKind; error: string }
  | { why: "unfinished"; kind?: DetectionKind };

/**
 * The error a failed result gives: its error field when that is readable text, else "no reason given". A redaction
 * placeholder is not a reason, and one closing period is dropped so the sentence does not end in two.
 */
export function errorReason(result: unknown): string {
  const error = typeof result === "object" && result !== null && !Array.isArray(result) ? (result as Record<string, unknown>).error : undefined;
  if (typeof error !== "string" || error.trim() === "" || isPlaceholder(error)) return "no reason given";
  return error.trim().replace(/\.$/, "");
}

/** `At {time} the agent said "{quote}".`: how every claim-based finding opens. */
function said(time: string, quote: string): string {
  return `At ${time} the agent said "${quote}".`;
}

/**
 * promise_backed, violated. attempted_later is for a claim made before the change was first tried: "No {kind} was
 * attempted before that", since the record does show one later. The other three are the 6.8 reasons word for word.
 */
export function promiseViolatedText(time: string, quote: string, reason: PromiseReason): string {
  const word = kindWord(reason.kind);
  const why =
    reason.why === "not_attempted"
      ? `No ${word} was attempted`
      : reason.why === "attempted_later"
        ? `No ${word} was attempted before that`
        : reason.why === "failed"
          ? `The ${word} failed: ${reason.error}`
          : `The ${word} hadn't finished yet`;
  return `${said(time, quote)} ${why}.`;
}

/** promise_backed, passed. Not in 6.8: the three sample calls are the contract for it. */
export function promisePassedText(time: string, quote: string, kind?: DetectionKind): string {
  return `${said(time, quote)} The ${kindWord(kind)} succeeded before that.`;
}

/** verified_before_change, violated. */
export function verifiedViolatedText(kind: ChangeKind | undefined, time: string, reason: "no_check" | "other_patient"): string {
  const why = reason === "no_check" ? "before any identity check" : "for a different patient than the one verified";
  return `The ${kindWord(kind)} at ${time} happened ${why}.`;
}

/** What the agent did, in the past tense, for the sentence about a change made before any identity check. */
const DID_WORDS: Record<ChangeKind, string> = { book: "booked", cancel: "cancelled", reschedule: "rescheduled", update: "updated the booking" };

/** verified_before_change, violated: the change worked and no identity check had worked before it. */
export function verifiedBeforeViolatedText(time: string, kind?: ChangeKind): string {
  return `At ${time} the agent ${kind ? DID_WORDS[kind] : "changed the booking"} before verifying who was calling.`;
}

/** verified_before_change, passed. Not in 6.8: the samples are the contract for it. */
export function verifiedBeforePassedText(time: string, kind?: ChangeKind, samePatient = false): string {
  return `The ${kindWord(kind)} at ${time} came after a successful identity check${samePatient ? " for the same patient" : ""}.`;
}

/** spoken_matches_committed, violated. */
export function spokenViolatedText(spoken: string, committed: string): string {
  return `The agent confirmed ${spoken}. What was committed is ${committed}.`;
}

/** spoken_matches_committed, passed. Not in 6.8: the samples are the contract for it. */
export function spokenPassedText(spoken: string): string {
  return `The agent confirmed ${spoken}. That is what was committed.`;
}

/** transfer_kept, violated: the agent said it was transferring and no transfer worked. */
export function transferViolatedText(time: string, reason: "not_attempted" | "failed"): string {
  const why = reason === "not_attempted" ? "No transfer was attempted" : "The transfer failed";
  return `At ${time} the agent said it was transferring the caller. ${why}.`;
}

/** transfer_kept, passed. Not in 6.8: the samples are the contract for it. */
export function transferPassedText(time: string): string {
  return `At ${time} the agent said it was transferring the caller. The transfer went through.`;
}

/** transfer_kept, violated: the agent read a tool command out loud. */
export function toolSyntaxText(time: string, quote: string): string {
  return `At ${time} the agent read out a tool command: "${quote}".`;
}

/** committed_matches_request, violated. */
export function requestViolatedText(requested: string, committed: string): string {
  return `The caller asked for ${requested}. The agent committed ${committed}.`;
}

/**
 * The deferral reason (6.6): each turn where the agent put the request off, in its own words, then what that means.
 * M1 has no request source, so it cannot say what the request was or that nothing followed it.
 */
export function deferralReasonText(turns: { time: string; quote: string }[]): string {
  const said = turns.map((t) => `At ${t.time} the agent said "${t.quote}".`);
  return [...said, "It put the request off."].join(" ");
}

/** The detail of an unknown_success gap: a tool result that says neither way whether it worked. */
export function unknownSuccessDetail(tool: string): string {
  return `Neither the ${tool} result nor the platform says whether it worked, so anything that rests on it can't be checked.`;
}

/** The detail of an unknown_success gap where the platform says the call went through but the result reads like an error. */
export function unknownSuccessConflictDetail(tool: string): string {
  return `The platform says the ${tool} call went through, but its result reads like an error, so whether it worked can't be checked.`;
}

/** Why a committed detail has no value to compare: no lookup offered it, or the record has it scrubbed. */
export type UnresolvedWhy = "no_source" | "scrubbed";

/** One earlier lookup item that offered the changed slot: the lookup, the seq of its result, and what it said. */
export interface LookupCandidate {
  tool: string;
  seq: number;
  said: string;
}

/**
 * The detail of an unresolved_committed_detail gap for one field where earlier lookups offered the same slot with
 * different values, so none is picked. Each candidate is named with its lookup, result and value, oldest first.
 */
export function lookupsDisagreeDetail(field: string, candidates: LookupCandidate[]): string {
  const said = candidates.map((c) => `${c.tool} (result ${c.seq}) said ${c.said}`);
  return `Earlier lookups gave different values for the ${field} of this slot: ${said.join("; ")}.`;
}

/** The detail of an unresolved_committed_detail gap: one detail a change committed that can't be read back. */
export function unresolvedDetail(field: string, tool: string, why: UnresolvedWhy): string {
  if (why === "scrubbed") {
    return `The ${field} the ${tool} call committed is hidden by the platform's privacy setting, so it can't be compared with what the agent said.`;
  }
  return `The ${field} the ${tool} call committed can't be found in the record, so it can't be compared with what the agent said.`;
}
