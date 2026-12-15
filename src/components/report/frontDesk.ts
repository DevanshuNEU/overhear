// The front desk part of a report: who the call was with, when, what it was about, and the one line that says what to
// do. All of it is built from the stored report by rules, with no model, and none of it names a tool, a rule or an id.
// The words are in src/report/labels.ts. The wording of what the agent said comes from the engine's own reader of
// spoken dates, times and names (spokenValues), so it reads the same way the checks do.
import { refusalsFor } from "@/engine/detect-request";
import { unsettledRequests } from "@/engine/verdict";
import { parseSpokenDateTimes, spokenValues, type MatchContext } from "@/engine/spoken";
import type { CallReport, ContractId, Detection, Finding, Item } from "@/report/schema";
import { PROVIDER_ONLY_OPEN } from "@/engine/wording";
import { ABOUT_KIND, CONTRACT_NOUN, LOOK_AT, TODO } from "@/report/labels";
import { citedClaims } from "./claims";
import { formatStarted, reportZone } from "./format";

type ToolCall = Extract<Item, { kind: "tool_call" }>;
type Kind = keyof typeof ABOUT_KIND;

// ---------- The patient ----------

const NAME_KEYS = ["name", "patient_name", "patientName", "full_name", "fullName"];
const FIRST_KEYS = ["first_name", "firstName"];
const LAST_KEYS = ["last_name", "lastName"];
/** Letters, spaces and the marks a name carries. No digits, no @, no brackets: a number, text with an @ or a placeholder is not shown. */
const NAME_SHAPE = /^\p{L}[\p{L}\p{M}.'’ -]{0,58}$/u;

const text = (v: unknown): string | undefined => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : undefined);

/** A name worth showing, or undefined: a string that looks like a person's name and is not a redaction placeholder. */
function nameFrom(v: unknown): string | undefined {
  const t = text(v);
  return t && NAME_SHAPE.test(t) ? t : undefined;
}

function nameIn(record: unknown): string | undefined {
  if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
  const r = record as Record<string, unknown>;
  for (const k of NAME_KEYS) {
    const n = nameFrom(r[k]);
    if (n) return n;
  }
  const first = FIRST_KEYS.map((k) => text(r[k])).find(Boolean);
  const last = LAST_KEYS.map((k) => text(r[k])).find(Boolean);
  return first && last ? nameFrom(`${first} ${last}`) : undefined;
}

/**
 * The patient's name, as the call gave it: the arguments of the identity check, then its result, then the arguments of
 * the call that changed a booking. Only the tools the policy gives those roles are read. Undefined when none has one.
 */
export function patientName(report: CallReport): string | undefined {
  const { items } = report.evidence;
  const calls = items.filter((it): it is ToolCall => it.kind === "tool_call");
  const roleOf = (c: ToolCall) => report.policy.tools[c.name]?.role;
  const verify = calls.filter((c) => roleOf(c) === "verify");
  const change = calls.filter((c) => roleOf(c) === "change");
  for (const c of verify) {
    const n = nameIn(c.args);
    if (n) return n;
  }
  for (const c of verify) {
    const result = items.find((it) => it.kind === "tool_result" && it.id === c.id);
    const n = result && result.kind === "tool_result" ? nameIn(result.payload) : undefined;
    if (n) return n;
  }
  for (const c of change) {
    const n = nameIn(c.args);
    if (n) return n;
  }
  return undefined;
}

const ID_KEYS = ["patientId", "patient_id"];
const DOB_KEYS = ["dob", "date_of_birth", "dateOfBirth", "birth_date", "birthDate"];

/**
 * The best identity the call gives for its patient: the verified patient id from the identity check's result, else the name and
 * birth date it was sent. Undefined when neither is there, and never a name alone: two patients can share a name.
 */
export function patientIdentity(report: CallReport): string | undefined {
  const { items } = report.evidence;
  const verify = items.filter((it): it is ToolCall => it.kind === "tool_call" && report.policy.tools[it.name]?.role === "verify");
  const field = (record: unknown, keys: string[]): string | undefined => {
    if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
    for (const k of keys) {
      const v = (record as Record<string, unknown>)[k];
      if (typeof v === "string" && v.trim() !== "") return v.trim();
      if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
    }
    return undefined;
  };
  for (const c of verify) {
    const result = items.find((it) => it.kind === "tool_result" && it.id === c.id);
    const id = result && result.kind === "tool_result" ? field(result.payload, ID_KEYS) : undefined;
    if (id) return `id:${id}`;
  }
  for (const c of verify) {
    const name = nameIn(c.args);
    const dob = field(c.args, DOB_KEYS);
    if (name && dob) return `${name.toLowerCase()}|${dob}`;
  }
  return undefined;
}

// ---------- What the call was about ----------

/** The kind of change the caller wanted: their request when the engine read one, else what the agent claimed or tried. */
function aboutKind(report: CallReport): Kind | undefined {
  if (report.request?.kind) return report.request.kind;
  const claimed = report.detections.find((d) => d.kind && d.kind !== "notify" && (d.cls === "completion" || d.cls === "intention"));
  if (claimed?.kind && claimed.kind !== "notify") return claimed.kind;
  const tried = report.evidence.items.find((it): it is ToolCall => it.kind === "tool_call" && report.policy.tools[it.name]?.role === "change");
  return tried ? report.policy.tools[tried.name]?.kind : undefined;
}

export type PatientStrip = { patient?: string; when?: string; about?: string };

/** The small strip under the headline. A field the record does not hold is not there: no placeholder, and no birth date or phone number. */
export function patientStripOf(report: CallReport): PatientStrip {
  const strip: PatientStrip = {};
  const patient = patientName(report);
  if (patient) strip.patient = patient;
  const { callStartMs } = report.evidence;
  const when = callStartMs === null ? null : formatStarted(callStartMs, reportZone(report));
  if (when) strip.when = when;
  const kind = aboutKind(report);
  if (kind) strip.about = ABOUT_KIND[kind];
  return strip;
}

// ---------- What to do ----------

/** The first broken finding of a rule, and the claim the agent made in it. */
function brokenClaim(report: CallReport, contract: ContractId): { finding: Finding; claim?: Detection } | null {
  const result = report.results.find((c) => c.contract === contract);
  const finding = result?.findings.find((f) => f.result === "violated");
  if (!result || !finding) return null;
  return { finding, claim: citedClaims(finding, contract, report.detections)[0] };
}

/**
 * A time as the rest of the report says it, "2:00 p.m.". The engine shows a committed time as "2:00 PM" and the agent may
 * say either, so every time on the front desk line goes through here and the two sides of a comparison read alike.
 */
function spokenStyle(value: string): string {
  return value.replace(/(\d{1,2}(?::\d{2})?)\s?([ap])\.?m\.?(?![\p{L}])/giu, (_, clock: string, half: string) => `${clock} ${half.toLowerCase()}.m.`);
}

/** The date, time and doctor in the words the agent used, such as "Friday, November 6, 2026, at 2:00 p.m. with Dr. Priya Nair". */
export function toldIn(report: CallReport, claim: Detection | undefined): string | null {
  if (!claim) return null;
  const ctx: MatchContext = { callStartMs: report.evidence.callStartMs, tz: report.timezone, policyTz: report.policy.timezone !== undefined, otherNames: [] };
  const whens = spokenValues("datetime", claim.quote, ctx);
  // "today, Friday the 11th, at 4 p.m." is two values: say the one that holds the time, but only when it names the same day as the
  // first. A time on its own ("please call before 5 p.m.") never replaces the promised date.
  const hasTime = (w: string) => /\d\s?[ap]\.?m\b/i.test(w);
  const dateOf = (w: string) => parseSpokenDateTimes(w, report.evidence.callStartMs, report.timezone).find((v) => v.date !== undefined)?.date;
  const firstDate = whens[0] === undefined || hasTime(whens[0]) ? undefined : parseSpokenDateTimes(claim.quote, report.evidence.callStartMs, report.timezone).find((v) => v.date !== undefined)?.date;
  const when = (firstDate !== undefined ? whens.find((w, i) => i > 0 && hasTime(w) && dateOf(w) === firstDate) : undefined) ?? whens[0];
  const who = spokenValues("name", claim.quote, ctx)[0];
  if (!when) return null;
  return spokenStyle(who ? `${when} with ${who}` : when);
}

function brokenLine(report: CallReport, contract: ContractId, name: string | null): string {
  const back = TODO.callBack(name);
  const found = brokenClaim(report, contract);
  switch (contract) {
    case "promise_backed": {
      const told = toldIn(report, found?.claim);
      switch (found?.claim?.kind) {
        case "book":
          return `${back} ${TODO.toldBooked(told)}`;
        case "cancel":
          return `${back} ${TODO.toldCancel}`;
        case "reschedule":
          return `${back} ${TODO.toldReschedule(told)}`;
        case "update":
          return `${back} ${TODO.toldUpdate}`;
        case "notify":
          return `${back} ${TODO.toldNotify}`;
        default:
          return `${back} ${TODO.toldDone}`;
      }
    }
    case "spoken_matches_committed": {
      const differs = found?.finding.fields.find((f) => f.status === "differs" && f.committed !== null && f.values.length > 0);
      return `${back} ${differs ? TODO.toldDiffers(spokenStyle(differs.values[0]), spokenStyle(differs.committed!)) : TODO.toldDiffersPlain}`;
    }
    case "transfer_kept":
      return `${back} ${TODO.transferNotMade}`;
    case "committed_matches_request":
      return `${back} ${TODO.notWhatAsked}`;
    case "verified_before_change":
      return TODO.changedBeforeCheck(name);
    case "booked_on_schedule":
      return TODO.scheduleMismatch(name);
  }
}

/**
 * When the schedule read found the record and the doctor is the open question (every unverified finding for the rule carries
 * schedule_provider_unknown and nothing else), the name the agent gave, whether the practice's list lacks it, and whether the booked
 * start was compared and matched (the engine says so in the finding). Without that the time is open too. Else null.
 */
function doctorOnlyOpen(report: CallReport): { told: string | null; notOnList: boolean; timeConfirmed: boolean } | null {
  const open = report.results.find((c) => c.contract === "booked_on_schedule")?.findings.filter((f) => f.result === "unverified") ?? [];
  if (open.length === 0 || !open.every((f) => f.gaps.length > 0 && f.gaps.every((g) => g === "schedule_provider_unknown"))) return null;
  const detail = report.evidence.gaps.find((g) => g.code === "schedule_provider_unknown")?.detail ?? "";
  const told = /the agent named (.+?), and /i.exec(detail)?.[1] ?? null;
  const timeConfirmed = open.every((f) => f.text.startsWith(PROVIDER_ONLY_OPEN));
  return { told, timeConfirmed, notOnList: /no provider on the practice's list has that name/i.test(detail) };
}

function reviewLine(report: CallReport, name: string | null): string {
  const reason = report.reasons[0];
  if (!reason) return TODO.lookOver;
  switch (reason.kind) {
    case "unverified_result": {
      const doctor = reason.contract === "booked_on_schedule" ? doctorOnlyOpen(report) : null;
      if (doctor) return TODO.doctorOpen(doctor.told, doctor.notOnList, !doctor.timeConfirmed);
      return reason.contract ? TODO.couldntCheck(CONTRACT_NOUN[reason.contract], LOOK_AT[reason.contract](name)) : TODO.couldntCheckPart;
    }
    case "deferral":
      return `${TODO.deferred} ${TODO.followUp(name)}`;
    case "tool_failed":
      return `${TODO.errored} ${TODO.followUp(name)}`;
    case "unanswered_request":
      return `${TODO.unanswered} ${TODO.followUp(name)}`;
    case "request_not_done":
      return `${TODO.callBack(name)} ${askedLine(report)}`;
    case "experience":
      return TODO.heard;
  }
}

/**
 * What the caller asked for and did not get, in the words of the turns the reason rests on: the kind of visit only when the
 * caller said it. Several kinds of request, or none the reader can place, get a plain line.
 */
function askedLine(report: CallReport): string {
  // The same open requests the reason was built from, so one that was done (a cancel beside a booking) is left out.
  const open = unsettledRequests(report.evidence, report.policy);
  if (!open || open.kinds.length !== 1) return TODO.askedMany;
  const kind = open.kinds[0];
  const asked = open.asked.filter((r) => r.kind === kind);
  const refused = refusalsFor(open.asked, report.detections.filter((d) => d.cls === "refusal"), kind).length > 0;
  switch (kind) {
    case "book":
      return TODO.askedBook(asked.find((r) => r.appointment)?.appointment, refused);
    case "cancel":
      return TODO.askedCancel(refused);
    case "reschedule":
      return TODO.askedMove(refused);
  }
}

/**
 * The one line for the front desk, right under the headline. A failed call says who to call back and what they were told;
 * a call that needs review says what could not be checked and the one thing to look at; a call that passed needs nothing.
 * It never offers a time: it only says what the record shows.
 */
export function whatToDoOf(report: CallReport): string {
  const name = patientName(report) ?? null;
  if (report.verdict === "failed") {
    const broken = report.results.find((c) => c.result === "violated");
    return broken ? brokenLine(report, broken.contract, name) : TODO.lookOver;
  }
  if (report.verdict === "needs_review") return reviewLine(report, name);
  return TODO.none;
}
