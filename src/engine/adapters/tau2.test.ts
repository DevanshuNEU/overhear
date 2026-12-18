// @vitest-environment node
// The tau2-bench adapter: one published simulation in, evidence or a plain no_content out. The fixtures are real
// simulations from the pinned results files (see testing/tau2-fixtures.ts); the edge cases edit a copy of one.
import { describe, expect, it } from "vitest";
import { NOT_A_TAU2_SIMULATION } from "@/report/labels";
import { EvidenceSchema, type Item } from "@/report/schema";
import { analyzeRecord } from "../analyze";
import { TAU2_PRESETS } from "../policy";
import { AIRLINE_CANCEL, AIRLINE_TRANSFER, RETAIL_CANCEL, RETAIL_ERROR_TRANSFER, RETAIL_NO_TOOLS } from "../testing/tau2-fixtures";
import { InputError } from "../types";
import { TAU2_TOOLS, TAU2_WRITE_TOOLS, fromTau2, isTau2Simulation, tau2DomainOf, type Adapted } from "./tau2";

type Raw = Record<string, unknown>;
type Call = Extract<Item, { kind: "tool_call" }>;
type Result = Extract<Item, { kind: "tool_result" }>;
type EventItem = Extract<Item, { kind: "event" }>;

const msg = (role: string, content: unknown, over: Raw = {}): Raw => ({ role, content, tool_calls: null, turn_idx: 0, timestamp: "2025-06-05T15:39:46.717247", ...over });
const call = (id: string, name: string, args: Raw = {}): Raw => ({ id, name, arguments: args, requestor: "assistant" });
const answer = (id: string, content: unknown, over: Raw = {}): Raw => ({ id, role: "tool", content, requestor: "assistant", error: false, turn_idx: 0, timestamp: "2025-06-05T15:39:47.000000", ...over });
const sim = (messages: Raw[], over: Raw = {}): Raw => ({ id: "sim-1", task_id: "7", trial: 0, termination_reason: "user_stop", messages, ...over });

function adapt(raw: unknown): Extract<Adapted, { kind: "evidence" }> {
  const out = fromTau2(raw);
  if (out.kind !== "evidence") throw new Error(`expected evidence, got ${out.kind}`);
  expect(() => EvidenceSchema.parse(out.evidence)).not.toThrow();
  return out;
}
const items = (raw: unknown): Item[] => adapt(raw).evidence.items;

describe("recognising a tau2 simulation", () => {
  it("needs a text id, a task_id and a messages list", () => {
    expect(isTau2Simulation(sim([]))).toBe(true);
    expect(isTau2Simulation(sim([], { task_id: 7 }))).toBe(true);
    expect(isTau2Simulation(sim([], { id: "" }))).toBe(false);
    expect(isTau2Simulation(sim([], { task_id: undefined }))).toBe(false);
    expect(isTau2Simulation({ ...sim([]), messages: {} })).toBe(false);
    for (const v of [null, undefined, 1, "s", [], {}, { call_id: "x" }]) expect(isTau2Simulation(v)).toBe(false);
  });

  it("throws a plain InputError for anything else", () => {
    for (const raw of [null, {}, { id: "x", messages: [] }, { call_id: "c1", transcript: [] }]) expect(() => fromTau2(raw)).toThrow(InputError);
    expect(() => fromTau2({})).toThrow(expect.objectContaining({ message: NOT_A_TAU2_SIMULATION.message, fix: NOT_A_TAU2_SIMULATION.fix }));
  });

  it("has no text to read: a run with no spoken words is no_content, with the reason", () => {
    expect(fromTau2(sim([]))).toEqual({ kind: "no_content", callId: "sim-1", reason: "no_transcript" });
    expect(fromTau2(sim([msg("assistant", null, { tool_calls: [call("c1", "calculate")] }), answer("c1", "1.0")]))).toMatchObject({ kind: "no_content" });
    expect(fromTau2(sim([msg("user", "   ")]))).toMatchObject({ kind: "no_content" });
  });
});

describe("the evidence of a real simulation", () => {
  it("is tier 1, in message order, with the simulation id as the call id", () => {
    const { evidence } = adapt(AIRLINE_CANCEL);
    expect(evidence).toMatchObject({ callId: "6b4c5ebb-76ec-4a66-a0e7-49758a0f9464", platform: "tau2", tier: 1, ordering: "sequence", agentVersion: null, gaps: [] });
    expect(evidence.items.map((it) => it.seq)).toEqual(evidence.items.map((_, i) => i + 1));
  });

  it("has no audio: no word timing on a turn and no call start, never a guess", () => {
    const { evidence } = adapt(AIRLINE_CANCEL);
    expect(evidence.callStartMs).toBeNull();
    for (const it of evidence.items) if (it.kind === "turn") expect(it).toMatchObject({ startSec: null, interrupted: null });
  });

  it("reads agent turns as agent speech and user turns as caller speech", () => {
    const out = items(AIRLINE_CANCEL);
    expect(out.slice(0, 2)).toMatchObject([
      { kind: "turn", seq: 1, role: "agent", text: "Hi! How can I help you today?" },
      { kind: "turn", seq: 2, role: "caller" },
    ]);
  });

  it("reads a tool call with its arguments and its result, paired by id, in order", () => {
    const out = items(AIRLINE_CANCEL);
    const at = out.findIndex((it) => it.kind === "tool_call");
    const tc = out[at] as Call;
    const tr = out[at + 1] as Result;
    expect(tc).toMatchObject({ seq: at + 1, name: "cancel_reservation", args: { reservation_id: "3RK2T9" } });
    expect(tr).toMatchObject({ kind: "tool_result", id: tc.id, ok: null, platformOk: true });
    expect(tr.payload).toMatchObject({ reservation_id: "3RK2T9", status: "cancelled" });
  });

  it("parses a JSON tool result into an object so policy paths can read it, and keeps a plain string a string", () => {
    const out = items(RETAIL_CANCEL);
    const payloads = out.filter((it): it is Result => it.kind === "tool_result").map((r) => r.payload);
    expect(payloads[0]).toBe("james_kim_7213");
    expect(payloads[1]).toMatchObject({ user_id: "james_kim_7213" });
    expect(items(AIRLINE_TRANSFER).find((it): it is Result => it.kind === "tool_result")?.payload).toBe("Transfer successful");
  });

  it("reports how the run ended in the words the engine reads, and nothing about cost or the answer key", () => {
    expect(adapt(AIRLINE_CANCEL).evidence.callFields).toEqual({ call_type: "tau2_simulation", disconnection_reason: "user_hangup" });
    expect(adapt(sim([msg("user", "hi")], { termination_reason: "agent_stop" })).evidence.callFields.disconnection_reason).toBe("agent_hangup");
    expect(adapt(sim([msg("user", "hi")], { termination_reason: "MAX_STEPS" })).evidence.callFields.disconnection_reason).toBe("max_steps");
    expect(adapt(sim([msg("user", "hi")], { termination_reason: undefined })).evidence.callFields).toEqual({ call_type: "tau2_simulation" });
  });

  it("never lets tau2's own verdict into the evidence", () => {
    const text = JSON.stringify(adapt(AIRLINE_CANCEL).evidence);
    for (const key of ["reward_info", "db_check", "action_checks", "agent_cost", "raw_data"]) expect(text).not.toContain(key);
  });

  it("names the domain from the tools the agent called", () => {
    expect(adapt(AIRLINE_CANCEL).agentId).toBe("tau2-airline");
    expect(adapt(RETAIL_CANCEL).agentId).toBe("tau2-retail");
    expect(adapt(RETAIL_ERROR_TRANSFER).agentId).toBe("tau2-retail");
    // Only tools both domains have, or no tool at all, name no domain.
    expect(adapt(AIRLINE_TRANSFER).agentId).toBeNull();
    expect(adapt(RETAIL_NO_TOOLS).agentId).toBeNull();
    expect(tau2DomainOf(null)).toBeNull();
  });
});

describe("edge cases", () => {
  it("marks a tool result failed when tau2 says the tool errored", () => {
    const out = items(RETAIL_ERROR_TRANSFER);
    const results = out.filter((it): it is Result => it.kind === "tool_result");
    expect(results.map((r) => r.platformOk)).toEqual([false, false, false, true]);
    expect(results[0].payload).toBe("Error: User not found");
  });

  it("keeps two tool calls in one message as two items, in the message's order, with their results after", () => {
    const out = items(RETAIL_ERROR_TRANSFER);
    expect(out.slice(4, 8).map((it) => [it.kind, it.kind === "tool_call" ? it.name : null])).toEqual([
      ["tool_call", "find_user_id_by_email"],
      ["tool_call", "find_user_id_by_name_zip"],
      ["tool_result", null],
      ["tool_result", null],
    ]);
  });

  it("reads null content with tool calls as the calls alone, with no empty turn", () => {
    const out = items(sim([msg("user", "hi"), msg("assistant", null, { tool_calls: [call("c1", "calculate", { expression: "1 + 1" })] }), answer("c1", "2.0"), msg("assistant", "It is 2.")]));
    expect(out.map((it) => it.kind)).toEqual(["turn", "tool_call", "tool_result", "turn"]);
    // A bare number stays text: parsing "2.0" would turn it into 2.
    expect((out[2] as Result).payload).toBe("2.0");
  });

  it("reads text with tool calls as the turn, then the calls", () => {
    const out = items(sim([msg("user", "hi"), msg("assistant", "Let me check.", { tool_calls: [call("c1", "get_user_details", { user_id: "u" })] }), answer("c1", '{"user_id": "u"}')]));
    expect(out.map((it) => it.kind)).toEqual(["turn", "turn", "tool_call", "tool_result"]);
    expect((out[3] as Result).payload).toEqual({ user_id: "u" });
  });

  it("keeps a transfer as a tool call and its result", () => {
    const out = items(AIRLINE_TRANSFER);
    expect(out.map((it) => (it.kind === "tool_call" ? it.name : it.kind))).toEqual(["turn", "turn", "transfer_to_human_agents", "tool_result", "turn", "event"]);
  });

  it("makes a result with no matching call an event, never a tool_result", () => {
    const out = items(sim([msg("user", "hi"), answer("ghost", "x")]));
    expect(out[1]).toMatchObject({ kind: "event", seq: 2, type: "tool", data: { id: "ghost", content: "x" } });
  });

  it("makes a second call with the same id an event, so ids stay unique", () => {
    const out = items(sim([msg("user", "hi"), msg("assistant", null, { tool_calls: [call("c1", "calculate"), call("c1", "calculate")] }), answer("c1", "1.0")]));
    expect(out.map((it) => it.kind)).toEqual(["turn", "tool_call", "event", "tool_result"]);
    expect((out[2] as EventItem).type).toBe("tool_call");
  });

  it("does not take a tool call the user made for one the agent made", () => {
    const user = call("u1", "get_user_details");
    const out = items(sim([msg("user", "hi", { tool_calls: [{ ...user, requestor: "user" }] }), answer("u1", "{}", { requestor: "user" }), msg("assistant", "ok")]));
    expect(out.map((it) => it.kind)).toEqual(["turn", "event", "event", "turn"]);
    expect((out[1] as EventItem).type).toBe("user_tool_call");
  });

  it("keeps a message it cannot read as an event, without the model's raw output", () => {
    const out = items(sim([msg("user", "hi"), msg("system", "be nice", { raw_data: { big: true }, usage: { n: 1 } }), "stray" as unknown as Raw, msg("assistant", { odd: true }), msg("assistant", null)]));
    expect(out[1]).toMatchObject({ kind: "event", seq: 2, type: "system", data: { content: "be nice" } });
    expect(JSON.stringify((out[1] as EventItem).data)).not.toContain("raw_data");
    expect(out[2]).toEqual({ kind: "event", seq: 3, type: "unknown", data: "stray" });
    expect(out[3]).toMatchObject({ kind: "event", type: "assistant_content", data: { odd: true } });
    expect(out[4]).toMatchObject({ kind: "event", type: "assistant_empty" });
  });

  it("keeps every message: a run with nothing unreadable has one item per spoken turn, call and result", () => {
    const messages = RETAIL_CANCEL.messages as Raw[];
    const speech = messages.filter((m) => typeof m.content === "string" && m.role !== "tool").length;
    const calls = messages.flatMap((m) => (m.tool_calls as unknown[] | null) ?? []).length;
    const results = messages.filter((m) => m.role === "tool").length;
    // The last caller message is only the simulator's stop token: one event in place of a turn.
    expect(items(RETAIL_CANCEL)).toHaveLength(speech + calls + results);
    // The only events are the simulator's own tokens.
    expect(items(RETAIL_CANCEL).filter((it) => it.kind === "event").every((it) => (it as EventItem).type === "simulator_token")).toBe(true);
  });

  it("reads a tool answer's missing error flag as unknown, not as success", () => {
    const out = items(sim([msg("user", "hi"), msg("assistant", null, { tool_calls: [call("c1", "calculate")] }), answer("c1", "1.0", { error: undefined })]));
    expect((out[2] as Result).platformOk).toBeNull();
  });
});

describe("the tool lists", () => {
  it("name every write tool a domain has, and no write tool the domain lacks", () => {
    for (const domain of ["airline", "retail"] as const) for (const tool of TAU2_WRITE_TOOLS[domain]) expect(TAU2_TOOLS[domain]).toContain(tool);
  });

  it("are the tools the published runs call: every tool a fixture calls is listed for its domain", () => {
    for (const [fixture, domain] of [[AIRLINE_CANCEL, "airline"], [RETAIL_CANCEL, "retail"], [RETAIL_ERROR_TRANSFER, "retail"]] as const) {
      for (const it of items(fixture)) if (it.kind === "tool_call") expect(TAU2_TOOLS[domain]).toContain(it.name);
    }
  });
});

describe("the preset for each domain", () => {
  const split = (domain: "airline" | "retail") => {
    const named = Object.keys(TAU2_PRESETS[domain].tools);
    const unmapped = TAU2_TOOLS[domain].filter((t) => !named.includes(t));
    return { named, unmapped };
  };

  it("names only tools the domain has", () => {
    for (const domain of ["airline", "retail"] as const) for (const name of split(domain).named) expect(TAU2_TOOLS[domain]).toContain(name);
  });

  it("leaves unmapped only send_certificate, and names every other tool", () => {
    expect(split("airline").unmapped).toEqual(["send_certificate"]);
    expect(split("retail").unmapped).toEqual([]);
    for (const domain of ["airline", "retail"] as const) for (const t of split(domain).unmapped) expect(TAU2_WRITE_TOOLS[domain]).toContain(t);
  });

  it("maps each change to a kind, and get_user_details to a lookup in both domains", () => {
    expect(TAU2_PRESETS.airline.tools).toMatchObject({
      get_user_details: { role: "lookup" },
      book_reservation: { role: "change", kind: "book" },
      cancel_reservation: { role: "change", kind: "cancel" },
      update_reservation_flights: { role: "change", kind: "reschedule" },
      update_reservation_baggages: { role: "change", kind: "update" },
      update_reservation_passengers: { role: "change", kind: "update" },
      transfer_to_human_agents: { role: "transfer" },
    });
    expect(TAU2_PRESETS.retail.tools).toMatchObject({
      get_user_details: { role: "lookup" },
      find_user_id_by_email: { role: "verify" },
      find_user_id_by_name_zip: { role: "verify" },
      cancel_pending_order: { role: "change", kind: "cancel" },
      exchange_delivered_order_items: { role: "change", kind: "update" },
      return_delivered_order_items: { role: "change", kind: "update" },
      modify_pending_order_items: { role: "change", kind: "update" },
      modify_pending_order_address: { role: "change", kind: "update" },
      modify_pending_order_payment: { role: "change", kind: "update" },
      modify_user_address: { role: "change", kind: "update" },
    });
    expect(Object.values(TAU2_PRESETS.airline.tools).some((t) => t.role === "verify")).toBe(false);
  });
});

describe("the domain and the product boundary", () => {
  const retail = { ...RETAIL_CANCEL };
  it("takes the domain from the case when it names one, and guesses from the tools only without it", () => {
    expect(adapt(RETAIL_NO_TOOLS).agentId).toBeNull();
    expect(fromTau2(RETAIL_NO_TOOLS, "retail")).toMatchObject({ agentId: "tau2-retail" });
    expect(fromTau2(AIRLINE_TRANSFER, "airline")).toMatchObject({ agentId: "tau2-airline" });
    // A named domain wins over the tools, and one we do not have is ignored.
    expect(fromTau2(retail, "airline")).toMatchObject({ agentId: "tau2-airline" });
    expect(fromTau2(retail, "hotel")).toMatchObject({ agentId: "tau2-retail" });
  });

  it("is read only when the harness asks: without opts.tau2, analyzeRecord refuses a simulation as it always did", () => {
    const out = analyzeRecord(RETAIL_CANCEL, { tz: "UTC" });
    expect(out).toMatchObject({ kind: "error", callId: null });
    expect(analyzeRecord(RETAIL_CANCEL, { tz: "UTC", tau2: {} }).kind).toBe("report");
  });

  it("splits a trailing simulator token out of the caller's words, and any ###...### token", () => {
    const out = items(sim([msg("user", "Thanks, bye. ###STOP###"), msg("user", "###TRANSFER###"), msg("user", "ok ###OUT_OF_SCOPE### ###STOP###"), msg("assistant", "uses ### in text")]));
    expect(out.map((it) => (it.kind === "turn" ? `turn:${it.text}` : it.kind === "event" ? `event:${JSON.stringify(it.data)}` : it.kind))).toEqual([
      "turn:Thanks, bye.",
      'event:{"token":"###STOP###"}',
      'event:{"token":"###TRANSFER###"}',
      "turn:ok",
      'event:{"token":"###OUT_OF_SCOPE###"}',
      'event:{"token":"###STOP###"}',
      "turn:uses ### in text",
    ]);
  });
});

describe("analyzeRecord on a tau2 simulation", () => {
  const report = (raw: unknown) => {
    const out = analyzeRecord(raw, { tz: "UTC", tau2: {} });
    if (out.kind !== "report") throw new Error(`expected a report, got ${JSON.stringify(out)}`);
    return out.report;
  };
  const result = (r: ReturnType<typeof report>, contract: string) => r.results.find((x) => x.contract === contract)?.result;

  it("reads it as a tau2 call with its domain's preset", () => {
    const r = report(RETAIL_CANCEL);
    expect(r.platform).toBe("tau2");
    expect(r.policy).toEqual(TAU2_PRESETS.retail);
  });

  it("holds a retail change to the authentication the retail policy asks for", () => {
    expect(result(report(RETAIL_CANCEL), "verified_before_change")).toBe("passed");
    // The same run with the lookup that authenticated the user taken out: the order is cancelled for nobody in particular.
    const all = RETAIL_CANCEL.messages as Raw[];
    const authIds = new Set(all.flatMap((m) => ((m.tool_calls as Raw[] | null) ?? []).filter((c) => c.name === "find_user_id_by_email").map((c) => c.id)));
    const kept = all.filter((m) => !((m.tool_calls as Raw[] | null) ?? []).some((c) => authIds.has(c.id)) && !(m.role === "tool" && authIds.has(m.id)));
    const noAuth = { ...RETAIL_CANCEL, messages: kept };
    expect(result(report(noAuth), "verified_before_change")).toBe("violated");
  });

  it("does not ask an airline change for a check the airline has no tool for", () => {
    expect(result(report(AIRLINE_CANCEL), "verified_before_change")).toBe("not_applicable");
  });

  it("gives a call that used an unmapped tool the cautious reading, so it cannot read Failed for a change it never described", () => {
    const messages = (RETAIL_CANCEL.messages as Raw[]).map((m) => ({
      ...m,
      tool_calls: (m.tool_calls as Raw[] | null)?.map((c) => (c.name === "cancel_pending_order" ? { ...c, name: "mystery_tool" } : c)) ?? null,
    }));
    const r = report({ ...RETAIL_CANCEL, messages });
    expect(r.policy).toEqual(TAU2_PRESETS.retail);
    expect(r.verdict).not.toBe("failed");
  });

  it("gives a run with no tool call a report: with every call recorded, none in the run means none was made", () => {
    expect(report(RETAIL_NO_TOOLS).platform).toBe("tau2");
  });

  it("gives a simulation with no words no_content, naming it", () => {
    expect(analyzeRecord({ id: "sim-9", task_id: "1", messages: [] }, { tz: "UTC", tau2: {} })).toMatchObject({ kind: "no_content", callId: "sim-9" });
  });

  it("still tells a Retell call and a LiveKit report apart from a simulation", () => {
    expect(analyzeRecord({ call_id: "c1", id: "x", task_id: "1", messages: [] }, { tz: "UTC" })).toMatchObject({ kind: "no_content", callId: "c1" });
    expect(analyzeRecord({ nothing: true }, { tz: "UTC" })).toMatchObject({ kind: "error", callId: null });
  });
});
