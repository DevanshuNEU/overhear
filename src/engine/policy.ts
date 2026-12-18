// The policy (spec 6.5): which tool does what, where success and committed details live, and which contracts run.
//
// Every call gets one. The demo agent gets its preset, presets/northwind-clinic.json, chosen by its Retell agent id. Any other agent gets a policy
// inferred from its tool names and the shapes of its tool calls and results. Inference uses the scheduling pack and
// leaves the time zone unset, so the caller's zone applies (6.5). The preset names Eastern Time for calls from the switch on and UTC before it (NORTHWIND_EASTERN_FROM).
import { CONTRACT_IDS, PolicySchema, type ContractId, type Evidence, type Policy } from "@/report/schema";
import { tau2DomainOfAgent, type Tau2Domain } from "./adapters/tau2";
import northwind from "./presets/northwind-clinic.json";
import tau2Airline from "./presets/tau2-airline.json";
import tau2Retail from "./presets/tau2-retail.json";

/** Where a call's policy came from: the demo's preset, the team's own file, or a guess from tool names. */
export type PolicySource = "preset" | "user" | "inferred";

export type Pack = Policy["packs"][number];
export type ToolPolicy = Policy["tools"][string];
type FieldPolicy = Policy["fields"][string];
type Rec = Record<string, unknown>;

const SCHEDULING: readonly ContractId[] = ["promise_backed", "spoken_matches_committed", "transfer_kept", "committed_matches_request"];

/** The contracts each pack runs. healthcare includes scheduling and adds verified_before_change. */
export const PACKS: Record<Pack, readonly ContractId[]> = {
  scheduling: SCHEDULING,
  healthcare: [...SCHEDULING, "verified_before_change"],
  practice_schedule: [...SCHEDULING, "booked_on_schedule"],
};

/** The contracts a set of packs runs, once each, in spec order. */
export function contractsFor(packs: readonly Pack[]): ContractId[] {
  const wanted = new Set(packs.flatMap((p) => PACKS[p]));
  return CONTRACT_IDS.filter((c) => wanted.has(c));
}

/** The contracts the engine runs: the healthcare pack, which is the scheduling pack and the identity check. */
export const M1_CONTRACTS: readonly ContractId[] = contractsFor(["healthcare"]);

const NORTHWIND: Policy = PolicySchema.parse(northwind);

/**
 * The preset for each tau2-bench domain (an external benchmark, never a customer's agent). A tool a domain has that
 * the preset does not name is unmapped on purpose: it has no change kind the engine checks (docs/evals.md, "Independent
 * data: tau2-bench"). tau2Presets.test.ts holds the split between named and unmapped tools in place.
 */
export const TAU2_PRESETS: Record<Tau2Domain, Policy> = { airline: PolicySchema.parse(tau2Airline), retail: PolicySchema.parse(tau2Retail) };

/**
 * The instant the demo clinic moved from UTC to Eastern Time (9 pm on Nov 22 in New York, 2 am UTC on Nov 23, a safe
 * margin after the new prompt and slots go live). Calls the demo agent started before it spoke UTC times and are read in UTC, so every
 * earlier sample, mutation and locked case reads as it always did. The preset file stays UTC for those calls.
 */
export const NORTHWIND_EASTERN_FROM = Date.parse("2026-11-23T01:00:00Z");

/**
 * The instant the demo clinic's bookings began to land on Open Dental's schedule and the engine began to read it back
 * (OVE-116). Calls the demo agent started on or after it get book_appointment's record id and the schedule policy, which
 * also switches the practice_schedule pack on. Earlier calls keep the older preset, so every recorded case, the engine
 * report and the baseline read as they always did. A day ahead of the work, past every recorded case.
 */
export const NORTHWIND_OD_FROM = Date.parse("2026-12-11T00:00:00Z");

/**
 * The Northwind preset for a call that started at callStartMs: Eastern from the switch on, UTC before it or with no start
 * time. From NORTHWIND_OD_FROM on it also reads the practice schedule.
 *
 * recordPatient is left unset on purpose. The writer's book result is { ok, appointmentId } and carries no patient
 * number, and the patient id the agent holds is our own uuid, not the PatNum the schedule row names. A path to either
 * would compare two different ids and always differ, so the patient is not checked yet.
 *
 * startFields are the policy's date and time fields. The book tool's arguments carry no start, so the committed start is
 * the slot the agent was shown (item.startsAt), read in the practice's zone and held against the schedule row.
 */
function northwindFor(callStartMs: number | null): Policy {
  const policy = structuredClone(NORTHWIND);
  if (callStartMs !== null && callStartMs >= NORTHWIND_EASTERN_FROM) policy.timezone = "America/New_York";
  if (callStartMs !== null && callStartMs >= NORTHWIND_OD_FROM) {
    policy.packs = ["practice_schedule"];
    policy.tools.book_appointment.recordId = "result.appointmentId";
    policy.schedule = { source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 60_000, startFields: ["date", "time"] };
  }
  return policy;
}

/** A tool's entry in the policy, by exact name; undefined when the policy does not name it. */
export function toolPolicy(policy: Policy, name: string): ToolPolicy | undefined {
  return Object.hasOwn(policy.tools, name) ? policy.tools[name] : undefined;
}

/**
 * Who the call's agent is, as far as the caller knows. The evidence does not carry it: the adapter reads agentId from
 * the record, and the caller (never the engine) says which agent is the demo's.
 */
export type AgentRef = {
  /** The Retell agent id the record carries; null or missing when it carries none. */
  agentId?: string | null;
  /** The demo agent's id, when the caller has one. Empty counts as none. */
  demoAgentId?: string;
};

/**
 * The policy for one call, and where it came from. The preset is the only policy that can mark an unkept transfer
 * promise Failed, so it goes only to the demo agent.
 *
 * A call that carries an agent id is decided by the id: the preset when it equals demoAgentId, an inferred policy
 * otherwise (including when no demoAgentId is set), whatever its results look like. A call with no agent id, such as
 * the scrubbed samples, falls back to the shape rule: it must look like the demo agent by more than its tool names,
 * which are common (see isDemoShaped).
 */
export function policyFor(ev: Evidence, agent: AgentRef = {}): { policy: Policy; source: PolicySource; byShape?: true } {
  const { agentId, demoAgentId } = agent;
  // A tau2-bench simulation gets its domain's preset, picked by the domain the adapter named (the case's own, else guessed from the tools it called). A call that used a
  // tool the preset does not name gets the cautious reading, as a user policy does in analyze.ts: the preset's tools
  // and fields, with inferred trust, so an unmapped change cannot turn into a Failed for a call it never described.
  const domain = ev.platform === "tau2" ? tau2DomainOfAgent(agentId) : null;
  if (domain !== null) {
    const policy = structuredClone(TAU2_PRESETS[domain]);
    const complete = ev.items.every((it) => it.kind !== "tool_call" || toolPolicy(policy, it.name) !== undefined);
    return { policy, source: complete ? "preset" : "inferred" };
  }
  const isDemo = agentId ? demoAgentId !== undefined && demoAgentId !== "" && agentId === demoAgentId : isDemoShaped(ev);
  // A preset picked by the call's shape (no agent id) is a guess about whose agent this is, and says so with byShape.
  if (isDemo) return { policy: northwindFor(ev.callStartMs), source: "preset", ...(agentId ? {} : { byShape: true as const }) };
  return { policy: inferPolicy(ev), source: "inferred" };
}

/**
 * The shape rule, for a call with no agent id. The preset applies only when the call has at least one tool call,
 * every tool it calls is in the preset, every lookup result that did not fail has the demo's shape (result.slots,
 * each with a startsAt), and at least one result shows the demo: such a lookup result, or another preset tool's
 * result in the demo's shape, never a tool name alone.
 *
 * A lookup result the platform says failed is neutral: it says nothing about whose agent this is, so it neither
 * counts for the demo nor against it. The call still needs one positive sign, and a sign is what a result says,
 * never a tool's name (names are too common): a lookup answered in the demo's slot shape, or another preset tool's
 * result in the shape the demo gives it. A call whose only evidence is a failed lookup, or a call with no result in
 * the demo's shape, stays inferred.
 */
function isDemoShaped(ev: Evidence): boolean {
  const calls = ev.items.flatMap((it) => (it.kind === "tool_call" ? [it] : []));
  if (calls.length === 0 || !calls.every((c) => toolPolicy(NORTHWIND, c.name))) return false;
  const nameOf = new Map(calls.map((c) => [c.id, c.name]));
  const answered = ev.items.flatMap((it) => (it.kind === "tool_result" && it.platformOk !== false ? [{ tool: nameOf.get(it.id), payload: it.payload }] : []));
  const lookups = answered.filter((r) => r.tool !== undefined && toolPolicy(NORTHWIND, r.tool)?.role === "lookup");
  if (!lookups.every((r) => hasDemoSlots(r.payload))) return false;
  return lookups.length > 0 || answered.some((r) => r.tool !== undefined && hasDemoResult(r.tool, r.payload));
}

/** What the demo's other tools answer: verify_patient { verified, patientId } and each change { ok }. */
function hasDemoResult(tool: string, payload: unknown): boolean {
  if (!isRec(payload)) return false;
  const role = toolPolicy(NORTHWIND, tool)?.role;
  if (role === "verify") return typeof payload.verified === "boolean" && (payload.verified !== true || typeof payload.patientId === "string");
  if (role === "change") return typeof payload.ok === "boolean";
  return false;
}

/** The demo's availability answer: { slots: [{ startsAt: "..." }, ...] }. */
function hasDemoSlots(payload: unknown): boolean {
  return isRec(payload) && Array.isArray(payload.slots) && payload.slots.every((s) => isRec(s) && typeof s.startsAt === "string");
}

// ---------- Roles from tool names ----------

/**
 * Role rules, in order; the first rule that matches wins (old plan Task 5). A rule matches when the name has one of
 * its words, or when the name ends in a booking noun and the word right before that noun, or right before one filler
 * word that sits before the noun, is one of its noun verbs ("make_booking", "delete_appointment", "make_a_booking",
 * "set_up_appointment"). Anything else between verb and noun ("add_note_to_booking", "set_reminder_for_appointment")
 * or after the noun ("add_booking_note") is a side tool and gets no role from this path. The noun verbs mean nothing
 * as a change without the noun. A name that acts on a side noun (a callback, a reminder, a note, a preference, a
 * follow-up) is never a change, whatever verb it uses: "book_callback" does not book anything.
 */
type RoleRule = { words: string[]; withNoun?: string[]; role: Pick<ToolPolicy, "role" | "kind"> };

const BOOKING_NOUNS = new Set(["booking", "bookings", "appointment", "appointments", "reservation", "reservations"]);

/** The one word allowed between a noun verb and its booking noun: "make_a_booking", "set_up_appointment". */
const FILLERS = new Set(["a", "an", "the", "new", "my", "up"]);

/**
 * What a side tool acts on. A name with one of these never reads as a change; it may still read as a lookup.
 *
 * Known case: a tool that does both, such as create_booking_with_notes, book_appointment_with_reminder or
 * cancel_appointment_and_callback, has a side noun, so it reads as a side tool and the engine says it could not check
 * it. That is the safe direction: a booking left unchecked is needs_review, never a false Failed. The rule is not
 * widened to catch these.
 */
const SIDE_NOUNS = new Set(["callback", "callbacks", "reminder", "reminders", "note", "notes", "preference", "preferences", "follow", "followup", "followups"]);

/** What a follow-up can be of and still be a booking: "book_follow_up_appointment", "create_follow_up_visit". */
const FOLLOW_UP_BOOKABLE = new Set([...BOOKING_NOUNS, "visit", "visits", "slot", "slots"]);

/**
 * Whether the name acts on a side noun, counting "call_back" as "callback". "follow" and "followup" are side words
 * only when the next word (past one "up" after "follow") is not something bookable: a follow-up call is a side tool,
 * a follow-up appointment is a booking.
 */
function hasSideNoun(list: string[]): boolean {
  return list.some((w, i) => {
    if (w === "call" && list[i + 1] === "back") return true;
    if (!SIDE_NOUNS.has(w)) return false;
    const next = w === "follow" && list[i + 1] === "up" ? i + 2 : i + 1;
    return !(w.startsWith("follow") && FOLLOW_UP_BOOKABLE.has(list[next]));
  });
}

const ROLE_RULES: RoleRule[] = [
  { words: ["verify", "authenticate", "identify"], role: { role: "verify" } },
  { words: ["transfer"], role: { role: "transfer" } },
  { words: ["cancel"], withNoun: ["delete", "remove"], role: { role: "change", kind: "cancel" } },
  { words: ["reschedule", "move"], withNoun: ["change"], role: { role: "change", kind: "reschedule" } },
  // Known case: "confirm" can only confirm a booking that already exists. A good booking followed by a confirm that
  // fails with "already confirmed" reads as a failed booking. Accepted so confirm_appointment-style tools are checked.
  { words: ["book", "schedule", "create", "reserve"], withNoun:["make", "submit", "confirm", "set", "add"], role: { role: "change", kind: "book" } },
  { words: ["update", "modify", "change", "exchange", "return"], role: { role: "change", kind: "update" } },
  { words: ["check", "get", "find", "list", "search", "lookup", "availability"], role: { role: "lookup" } },
];

/**
 * A tool sends a notification when the first word of its name is a send verb and no word says it does something else
 * ("page_through_results", "alert_level", "text_to_speech", "message_count"). The first word, because "validate_email" and
 * "parse_text" act on an email or a text rather than send one. Only an inferred policy reads this: a name is a guess.
 */
const SEND_VERBS = new Set(["send", "text", "texting", "sms", "page", "paging", "notify", "notifying", "message", "messaging", "alert", "alerting", "email", "emailing"]);
const NOT_SENDING = new Set([
  "results", "size", "level", "through", "validate", "parse", "delete", "history", "search", "speech", "list", "get", "read", "check",
  "next", "threshold", "count", "status", "opt", "acknowledged", "acknowledge", "log", "translate", "normalize", "save", "fetch", "set",
]);

/** The words of a tool name in order: split at underscores, dashes, spaces and camelCase humps, lower-cased. */
function nameWords(name: string): string[] {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The role a tool name suggests, or null for none. Rules match whole words, not substrings, so "get_bookings" is a
 * lookup rather than a booking and "remove_item" is not a reschedule.
 */
export function roleFor(name: string): Pick<ToolPolicy, "role" | "kind"> | null {
  const list = nameWords(name);
  const words = new Set(list);
  // The verb of a "verb + booking noun" name is the word right before the noun, which is the last word, or the word
  // before one filler word that sits before the noun.
  const nounLast = list.length >= 2 && BOOKING_NOUNS.has(list[list.length - 1]);
  const verb = !nounLast ? undefined : FILLERS.has(list[list.length - 2]) && list.length >= 3 ? list[list.length - 3] : list[list.length - 2];
  const side = hasSideNoun(list);
  const rule = ROLE_RULES.find(
    (r) => !(side && r.role.role === "change") && !(r.role.role === "verify" && list.some((w) => BOOKING_NOUNS.has(w))) && (r.words.some((w) => words.has(w)) || (verb !== undefined && (r.withNoun ?? []).includes(verb))),
  );
  if (rule) return { ...rule.role };
  if (SEND_VERBS.has(list[0]) && !list.some((w) => NOT_SENDING.has(w))) return { role: "notify" };
  return null;
}

// ---------- Inference ----------

/** One tool call with the payloads of its results. */
type Use = { name: string; args: Rec; payloads: unknown[] };

/**
 * A policy for an agent we know nothing about, from its tool names and what its tools sent and returned (6.5).
 * Tools whose names match no role are left out. A lookup's items are the first list of objects in its result,
 * matched by id, slotId or slot_id; a change's id is the argument whose value equals one of those ids. Date, time
 * and provider fields come from the items, or from a change's arguments when no lookup listed any. Inferred date and
 * time fields are required. A boolean ok or success in results becomes the success path.
 */
export function inferPolicy(ev: Evidence): Policy {
  const uses = toolUses(ev);
  const names = [...new Set(uses.map((u) => u.name))].filter((n) => roleFor(n) !== null);
  const usesOf = (name: string) => uses.filter((u) => u.name === name);

  const lookups = new Map<string, ItemList>();
  for (const name of names) {
    if (roleFor(name)?.role !== "lookup") continue;
    const found = usesOf(name)
      .flatMap((u) => u.payloads)
      .map((p) => itemList(p))
      .find((l) => l !== null);
    if (found) lookups.set(name, found);
  }
  const itemIds = new Set([...lookups.values()].flatMap((l) => l.ids));

  const successKeys = new Map<string, string>();
  for (const name of names) {
    const key = successKey(usesOf(name).flatMap((u) => u.payloads));
    if (key) successKeys.set(name, key);
  }
  const oneKey = new Set(successKeys.values()).size === 1 ? [...successKeys.values()][0] : undefined;

  const tools = Object.fromEntries(
    names.map((name): [string, ToolPolicy] => {
      const tp: ToolPolicy = { ...roleFor(name)! };
      const list = lookups.get(name);
      if (list) {
        tp.items = list.path;
        if (list.idKey) tp.id = `item.${list.idKey}`;
      }
      if (tp.role === "change") {
        const idArg = usesOf(name)
          .flatMap((u) => Object.entries(u.args))
          .find(([k, v]) => isKey(k) && (typeof v === "string" || typeof v === "number") && itemIds.has(String(v).toLowerCase()));
        if (idArg) tp.id = `args.${idArg[0]}`;
      }
      const key = successKeys.get(name);
      if (key && !oneKey) tp.success = `result.${key}`;
      return [name, tp];
    }),
  );

  const fromItems = [...lookups.values()].map((l) => fieldsFrom(l.items[0], "item")).find((f) => Object.keys(f).length > 0);
  const changeUses = uses.filter((u) => names.includes(u.name) && roleFor(u.name)?.role === "change");
  const fromArgs = changeUses.map((u) => fieldsFrom(u.args, "args")).find((f) => Object.keys(f).length > 0);
  // What the lookup items lack is read from the change's own arguments, then from its own result (a booking that
  // answers with the date and time it made). A field read from a result is never required: a cancel has none.
  const fromResult = changeUses
    .flatMap((u) => u.payloads)
    .filter(isRec)
    .map((p) => fieldsFrom(p, "result"))
    .find((f) => Object.keys(f).length > 0);
  // The items win, then the arguments, then the result; a field in none of them is left out.
  const fields: Record<string, FieldPolicy> = {};
  for (const name of ["date", "time", "provider"]) {
    const found = fromItems?.[name] ?? fromArgs?.[name] ?? fromResult?.[name];
    if (found) fields[name] = found;
  }

  const policy: Policy = { packs: ["scheduling"], tools, fields };
  if (oneKey) policy.success = `result.${oneKey}`;
  return policy;
}

/** Every tool call in order, with the payloads of the results that answer it. */
function toolUses(ev: Evidence): Use[] {
  const uses = new Map<string, Use>();
  for (const it of ev.items) {
    if (it.kind === "tool_call" && !uses.has(it.id)) uses.set(it.id, { name: it.name, args: it.args, payloads: [] });
    if (it.kind === "tool_result") uses.get(it.id)?.payloads.push(it.payload);
  }
  return [...uses.values()];
}

type ItemList = { path: string; items: Rec[]; idKey: string | null; ids: string[] };

const ID_KEYS = ["id", "slotId", "slot_id"];

/** The first list of objects in a result, depth first in key order, a few levels down at most. */
function itemList(payload: unknown): ItemList | null {
  const found = firstListOfObjects(payload, "result", 0);
  if (!found) return null;
  const idKey = ID_KEYS.find((k) => isIdValue(found.items[0][k])) ?? null;
  const ids = idKey ? found.items.flatMap((item) => (isIdValue(item[idKey]) ? [String(item[idKey]).toLowerCase()] : [])) : [];
  return { ...found, idKey, ids };
}

function firstListOfObjects(value: unknown, path: string, depth: number): { path: string; items: Rec[] } | null {
  if (Array.isArray(value)) return value.length > 0 && value.every(isRec) ? { path, items: value } : null;
  if (!isRec(value) || depth >= 3) return null;
  for (const [key, child] of Object.entries(value)) {
    if (!isKey(key)) continue;
    const found = firstListOfObjects(child, `${path}.${key}`, depth + 1);
    if (found) return found;
  }
  return null;
}

/** The success key results carry as a boolean: ok first, then success. */
function successKey(payloads: unknown[]): string | null {
  for (const key of ["ok", "success"]) {
    if (payloads.some((p) => isRec(p) && typeof p[key] === "boolean")) return key;
  }
  return null;
}

const DATE_TIME_KEYS = ["date", "time", "start", "start_at", "start_time", "startsAt", "starts_at", "appointment_time", "slot_time", "datetime"];
const PROVIDER_KEYS = ["provider", "providerName", "provider_name", "doctor", "doctor_name", "practitioner"];

/** Date, time and provider fields read from one object's keys, judged by the shape of each value. */
function fieldsFrom(rec: Rec, root: "item" | "args" | "result"): Record<string, FieldPolicy> {
  const required = root === "result" ? {} : { required: true };
  let date: FieldPolicy | undefined;
  let time: FieldPolicy | undefined;
  let provider: FieldPolicy | undefined;
  for (const key of DATE_TIME_KEYS) {
    if (!Object.hasOwn(rec, key)) continue;
    const shape = timeShape(rec[key]);
    const path = `${root}.${key}`;
    if ((shape === "datetime" || shape === "date") && !date) date = { path, type: "date", ...required };
    if ((shape === "datetime" || shape === "time") && !time) time = { path, type: "time", ...required };
  }
  const providerKey = PROVIDER_KEYS.find((k) => Object.hasOwn(rec, k) && typeof rec[k] === "string" && (rec[k] as string).trim() !== "");
  if (providerKey) provider = { path: `${root}.${providerKey}`, type: "name" };
  return Object.fromEntries(Object.entries({ date, time, provider }).filter((e): e is [string, FieldPolicy] => e[1] !== undefined));
}

/** Whether a value reads as a date and time ("2026-11-06T14:00:00Z"), a date ("2026-11-06") or a time ("2:00 p.m."). */
function timeShape(v: unknown): "datetime" | "date" | "time" | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}/.test(s)) return "datetime";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return "date";
  if (/^\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?\s?m\.?)?$/i.test(s) || /^\d{1,2}\s*[ap]\.?\s?m\.?$/i.test(s)) return "time";
  return null;
}

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isIdValue = (v: unknown): v is string | number => (typeof v === "string" && v !== "") || (typeof v === "number" && Number.isFinite(v));
/** A key a policy path can name: not empty, no dot. */
const isKey = (k: string) => k !== "" && !k.includes(".");
