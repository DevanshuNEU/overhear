// The tau2-bench adapter: one simulation from a published tau2-bench results file in, the engine's evidence out. The
// input is one object of the file's `simulations` list, exactly as published (sierra-research/tau2-bench, MIT). It is
// text only: a simulated caller and an agent talking, with the agent's tool calls and what the tools returned.
//
// Items keep the message order and nothing is dropped, as in the Retell and LiveKit adapters: anything that is not a
// readable turn, tool call or tool result becomes an event. A message with text and tool calls is its turn, then its
// calls. Several calls in one message stay several items, in the order the message lists them.
//
// What a simulation does not have, the evidence does not invent. There is no audio, so a turn's startSec is null (the
// same as a Retell turn with no word timing), and there is no call start: the message timestamps carry no time zone,
// so callStartMs is null rather than a guess. Order is the order of the messages, so ordering is "sequence".
//
// tau2's own verdict on the run (reward_info, termination_reason's meaning for the score, costs, the model's raw
// output) never enters the evidence. It is the answer key, and the engine must not read the answer key.
import { NOT_A_TAU2_SIMULATION } from "@/report/labels";
import type { Evidence, Item } from "@/report/schema";
import { InputError } from "../types";
import type { Adapted } from "./retell";

export type { Adapted } from "./retell";

type Rec = Record<string, unknown>;
type CallFields = Evidence["callFields"];

export type Tau2Domain = "airline" | "retail";

/**
 * Every tool the two domains give the agent, by the domain's own definition (tau2-bench, data/tau2/domains at the
 * pinned commit, and every tool name the published airline and retail runs call). The domain of a simulation is read
 * from these: the file does not name it per simulation, and the object this adapter gets is one simulation.
 */
export const TAU2_TOOLS: Record<Tau2Domain, readonly string[]> = {
  airline: [
    "book_reservation",
    "calculate",
    "cancel_reservation",
    "get_flight_status",
    "get_reservation_details",
    "get_user_details",
    "list_all_airports",
    "search_direct_flight",
    "search_onestop_flight",
    "send_certificate",
    "transfer_to_human_agents",
    "update_reservation_baggages",
    "update_reservation_flights",
    "update_reservation_passengers",
  ],
  retail: [
    "calculate",
    "cancel_pending_order",
    "exchange_delivered_order_items",
    "find_user_id_by_email",
    "find_user_id_by_name_zip",
    "get_order_details",
    "get_product_details",
    "get_user_details",
    "list_all_product_types",
    "modify_pending_order_address",
    "modify_pending_order_items",
    "modify_pending_order_payment",
    "modify_user_address",
    "return_delivered_order_items",
    "transfer_to_human_agents",
  ],
};

/**
 * The tools that change something, which tau2 calls its write tools. A transfer is not one of them. These are the
 * change-tool calls the report's coverage line counts, whether or not a preset maps them.
 */
export const TAU2_WRITE_TOOLS: Record<Tau2Domain, readonly string[]> = {
  airline: ["book_reservation", "cancel_reservation", "send_certificate", "update_reservation_baggages", "update_reservation_flights", "update_reservation_passengers"],
  retail: [
    "cancel_pending_order",
    "exchange_delivered_order_items",
    "modify_pending_order_address",
    "modify_pending_order_items",
    "modify_pending_order_payment",
    "modify_user_address",
    "return_delivered_order_items",
  ],
};

/** The agent id the adapter reports for a simulation, per domain. policyFor picks the preset by it. */
export const TAU2_AGENT_ID: Record<Tau2Domain, string> = { airline: "tau2-airline", retail: "tau2-retail" };

/** The domain an agent id from this adapter names; null for any other id. */
export function tau2DomainOfAgent(agentId: string | null | undefined): Tau2Domain | null {
  return (Object.keys(TAU2_AGENT_ID) as Tau2Domain[]).find((d) => TAU2_AGENT_ID[d] === agentId) ?? null;
}

/**
 * The termination reasons tau2 writes, in the words the engine already reads (Retell's disconnection reasons). The
 * simulated caller ends the run by saying it is done (user_stop), which is a caller hanging up; the agent ending it is
 * agent_stop. user_stop stays user_hangup on purpose: the caller ended the run, which is what a hang-up is. Reviewed
 * against the published pool, where every run ends that way: the mapping changes no result there.
 */
const DISCONNECTION_REASON: Record<string, string> = {
  user_stop: "user_hangup",
  agent_stop: "agent_hangup",
};

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v !== "";

/** True for an object with a text id, a task_id and a messages list: the shape of one published simulation. */
export function isTau2Simulation(raw: unknown): raw is Rec {
  return isRec(raw) && isId(raw.id) && (isId(raw.task_id) || typeof raw.task_id === "number") && Array.isArray(raw.messages);
}

/**
 * The domain the tools a simulation called belong to: the one domain whose tool list holds every called tool and that
 * the other does not also hold. Null when the calls name no tool, only tools both domains have, or tools of both.
 */
export function tau2DomainOf(raw: unknown): Tau2Domain | null {
  if (!isTau2Simulation(raw)) return null;
  const names = [...new Set(calledTools(raw.messages as unknown[]))];
  const only = (d: Tau2Domain, other: Tau2Domain) => names.some((n) => TAU2_TOOLS[d].includes(n) && !TAU2_TOOLS[other].includes(n));
  const airline = only("airline", "retail");
  const retail = only("retail", "airline");
  return airline === retail ? null : airline ? "airline" : "retail";
}

/**
 * Reads one simulation. Throws InputError when it is not one. domain is the benchmark's own domain for it when the caller
 * knows it (a case's provenance); a value that is not one of ours is ignored, and without one the domain is guessed from
 * the tools the agent called.
 */
export function fromTau2(raw: unknown, domain?: string): Adapted {
  if (!isTau2Simulation(raw)) throw new InputError(NOT_A_TAU2_SIMULATION.message, NOT_A_TAU2_SIMULATION.fix);
  const callId = raw.id as string;
  const messages = raw.messages as unknown[];
  // Only a message with readable text is conversation. A run of tool calls alone is not a call to check.
  const hasText = messages.some((m) => isRec(m) && (m.role === "assistant" || m.role === "user") && typeof m.content === "string" && m.content.trim() !== "");
  if (!hasText) return { kind: "no_content", callId, reason: "no_transcript" };

  const evidence: Evidence = {
    callId,
    platform: "tau2",
    agentVersion: null,
    tier: 1,
    ordering: "sequence",
    callFields: callFields(raw),
    callStartMs: null,
    items: readItems(messages),
    // tau2 keeps every tool call in the messages, so a run with none made none (as with LiveKit).
    gaps: [],
  };
  const known = (Object.keys(TAU2_AGENT_ID) as Tau2Domain[]).find((d) => d === domain) ?? tau2DomainOf(raw);
  return { kind: "evidence", evidence, source: "chat_history", agentId: known === null ? null : TAU2_AGENT_ID[known] };
}

/** The names of the tools the agent called, in order, with repeats. */
function calledTools(messages: unknown[]): string[] {
  return messages.flatMap((m) => (isRec(m) && m.role === "assistant" && Array.isArray(m.tool_calls) ? m.tool_calls.flatMap((c) => (isRec(c) && typeof c.name === "string" ? [c.name] : [])) : []));
}

/** The call fields the schema allows: the kind of record and how the run ended. Costs and timing stay out. */
function callFields(raw: Rec): CallFields {
  const out: CallFields = { call_type: "tau2_simulation" };
  if (typeof raw.termination_reason === "string" && raw.termination_reason !== "") {
    out.disconnection_reason = DISCONNECTION_REASON[raw.termination_reason] ?? raw.termination_reason.toLowerCase();
  }
  return out;
}

/** True for a tool call the agent made: it has a name, an id, and its requestor is the assistant (or says nothing). */
const isAgentCall = (c: unknown): c is Rec => isRec(c) && isId(c.id) && typeof c.name === "string" && (c.requestor === undefined || c.requestor === "assistant");

/**
 * Every message as one or more items, numbered from 1. A tool result is a tool_result only when its id names an
 * agent tool call; otherwise it is an event, since the schema rejects a result that matches no tool call. The first
 * call with an id is the tool call, and a later one with the same id is an event, so ids stay unique.
 */
function readItems(messages: unknown[]): Item[] {
  const toolCallIds = new Set<string>();
  for (const m of messages) {
    if (!isRec(m) || m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) if (isAgentCall(c)) toolCallIds.add(c.id as string);
  }
  const claimed = new Set<string>();
  const items: Item[] = [];
  const push = (make: (seq: number) => Item): void => void items.push(make(items.length + 1));
  for (const m of messages) readMessage(m, push, toolCallIds, claimed);
  return items;
}

function readMessage(m: unknown, push: (make: (seq: number) => Item) => void, toolCallIds: Set<string>, claimed: Set<string>): void {
  if (!isRec(m)) return push((seq) => ({ kind: "event", seq, type: "unknown", data: m }));
  const { role } = m;

  if (role === "assistant" || role === "user") {
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    const text = typeof m.content === "string" ? m.content : null;
    // The simulator ends a caller's last message with a control token ("###STOP###"). It is not words the caller said, so
    // it leaves the turn and becomes an event of its own, after the turn.
    const { words, tokens } = role === "user" && text !== null ? splitTokens(text) : { words: text, tokens: [] as string[] };
    const speech = words !== null && words.trim() !== "";
    if (speech) push((seq) => ({ kind: "turn", seq, role: role === "assistant" ? "agent" : "caller", text: words, startSec: null, interrupted: null }));
    // Content that is not text, or text that is blank with no tool call to go with it, is kept as an event.
    else if (tokens.length === 0 && m.content !== null && m.content !== undefined && (typeof m.content !== "string" || calls.length === 0)) push((seq) => ({ kind: "event", seq, type: `${role}_content`, data: m.content }));
    // A message with no content and no calls is still a message: an event, so the evidence shows it happened.
    else if (tokens.length === 0 && calls.length === 0) push((seq) => ({ kind: "event", seq, type: `${role}_empty`, data: eventData(m) }));
    for (const c of calls) {
      if (role === "assistant" && isAgentCall(c) && !claimed.has(c.id as string)) {
        claimed.add(c.id as string);
        push((seq) => ({ kind: "tool_call", seq, id: c.id as string, name: c.name as string, args: readArgs(c.arguments) }));
      } else push((seq) => ({ kind: "event", seq, type: role === "assistant" ? "tool_call" : "user_tool_call", data: c }));
    }
    for (const token of tokens) push((seq) => ({ kind: "event", seq, type: "simulator_token", data: { token } }));
    return;
  }
  if (role === "tool" && isId(m.id) && toolCallIds.has(m.id)) {
    const id = m.id;
    // error is tau2's own flag that the tool raised. It is the platform saying a tool failed, nothing about the body.
    return push((seq) => ({ kind: "tool_result", seq, id, ok: null, platformOk: typeof m.error === "boolean" ? !m.error : null, payload: readContent(m.content) }));
  }
  push((seq) => ({ kind: "event", seq, type: typeof role === "string" ? role : "unknown", data: eventData(m) }));
}

/** A simulator control token such as ###STOP### or ###TRANSFER###: three hashes, capital letters and underscores, three hashes. */
const TOKEN_AT_END = /\s*(###[A-Z0-9_-]+###)\s*$/;

/** The text without its trailing control tokens, and the tokens in the order they were written. */
function splitTokens(text: string): { words: string; tokens: string[] } {
  const tokens: string[] = [];
  let words = text;
  for (let m = TOKEN_AT_END.exec(words); m !== null; m = TOKEN_AT_END.exec(words)) {
    tokens.unshift(m[1]);
    words = words.slice(0, m.index);
  }
  return { words, tokens };
}

/** A message as event data: without its role (the event's type) and the model's raw output and token counts. */
function eventData(m: Rec): Rec {
  const { role, raw_data, usage, ...rest } = m;
  void role;
  void raw_data;
  void usage;
  return rest;
}

/** Tool arguments as an object. tau2 stores an object; a JSON string is parsed, and anything else reads as {}. */
function readArgs(raw: unknown): Record<string, unknown> {
  if (isRec(raw)) return raw;
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRec(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * A tool result's content. tau2 writes a tool's JSON answer as text, so text that is a JSON object or list is parsed and
 * a policy path such as result.status can read it. Everything else stays text: a plain answer ("Transfer successful"), a
 * user id, an error sentence, and a bare number such as "327.0", which parsing would turn into 327.
 */
function readContent(raw: unknown): unknown {
  if (raw === undefined) return null;
  if (typeof raw !== "string") return raw;
  const t = raw.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return raw;
  try {
    const parsed: unknown = JSON.parse(t);
    return typeof parsed === "object" && parsed !== null ? parsed : raw;
  } catch {
    return raw;
  }
}
