// @vitest-environment node
// readsNeeded: which records to look up on the practice schedule. One per successful booking or hold result that
// carries a record id at the tool's recordId path, and nothing else.
import { describe, expect, it } from "vitest";
import { PolicySchema, type Policy } from "@/report/schema";
import { InputError } from "./types";
import { readsNeeded, recordRef, isBookOrHold } from "./schedule-refs";
import { ev, type ItemSpec } from "./testing/build";

const policy = (tools: Policy["tools"] = {}): Policy =>
  PolicySchema.parse({
    packs: ["healthcare"],
    tools: {
      book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "result.appointmentId" },
      hold_slot: { role: "change", kind: "book", hold: true, success: "result.ok", recordId: "result.holdId" },
      cancel_appointment: { role: "change", kind: "cancel", success: "result.ok", recordId: "result.appointmentId" },
      check_availability: { role: "lookup", items: "result.slots", id: "item.id" },
      ...tools,
    },
    fields: {},
    schedule: { source: "opendental", practiceTz: "America/New_York", settleMs: 120_000 },
  });

const call = (id: string, name: string, args: Record<string, unknown> = {}): ItemSpec => ({ kind: "tool_call", id, name, args });
const result = (id: string, payload: unknown, platformOk: boolean | null = true): ItemSpec => ({ kind: "tool_result", id, ok: null, platformOk, payload });

describe("readsNeeded", () => {
  it("returns the result seq and the id of a successful booking", () => {
    const e = ev([call("a", "book_appointment"), result("a", { ok: true, appointmentId: "5001" })]);
    expect(readsNeeded(e, policy())).toEqual([{ forSeq: 2, ref: "5001" }]);
  });

  it("returns a hold too, and turns a numeric id into text", () => {
    const e = ev([call("a", "hold_slot"), result("a", { ok: true, holdId: 77 })]);
    expect(readsNeeded(e, policy())).toEqual([{ forSeq: 2, ref: "77" }]);
  });

  it("returns every booking in the order the calls were made", () => {
    const e = ev([
      call("a", "book_appointment"),
      call("b", "hold_slot"),
      result("b", { ok: true, holdId: "H1" }),
      result("a", { ok: true, appointmentId: "5001" }),
      call("c", "book_appointment"),
      result("c", { ok: true, appointmentId: "5002" }),
    ]);
    expect(readsNeeded(e, policy())).toEqual([
      { forSeq: 4, ref: "5001" },
      { forSeq: 3, ref: "H1" },
      { forSeq: 6, ref: "5002" },
    ]);
  });

  it("leaves out a booking that failed, one with no result and one whose success is unknown", () => {
    const e = ev([
      call("a", "book_appointment"),
      result("a", { ok: false, appointmentId: "5001" }),
      call("b", "book_appointment"),
      call("c", "book_appointment"),
      result("c", { appointmentId: "5003" }, null),
    ]);
    expect(readsNeeded(e, policy())).toEqual([]);
  });

  it("leaves out a result with no value at recordId, and a value that is not an id", () => {
    const bad = [undefined, null, "", "   ", "a b", { id: 1 }, [1], 1.5, true, "x".repeat(65)];
    for (const value of bad) {
      const e = ev([call("a", "book_appointment"), result("a", { ok: true, appointmentId: value })]);
      expect(readsNeeded(e, policy()), JSON.stringify(value)).toEqual([]);
    }
  });

  it("leaves out a tool that is not a booking or a hold, whatever it returns", () => {
    const e = ev([call("a", "cancel_appointment"), result("a", { ok: true, appointmentId: "5001" }), call("b", "check_availability"), result("b", { slots: [] })]);
    expect(readsNeeded(e, policy())).toEqual([]);
  });

  it("leaves out a booking tool with no recordId path, and a tool the policy does not name", () => {
    const p = policy({ book_appointment: { role: "change", kind: "book", success: "result.ok" } });
    const e = ev([call("a", "book_appointment"), result("a", { ok: true, appointmentId: "5001" }), call("b", "mystery"), result("b", { ok: true, appointmentId: "6" })]);
    expect(readsNeeded(e, p)).toEqual([]);
  });

  it("reads the id from the call's args when the path says so", () => {
    const p = policy({ book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "args.slotId" } });
    const e = ev([call("a", "book_appointment", { slotId: "S9" }), result("a", { ok: true })]);
    expect(readsNeeded(e, p)).toEqual([{ forSeq: 2, ref: "S9" }]);
  });

  it("settles success the engine's way, so a raw record works: the platform's flag alone is enough", () => {
    const p = policy({ book_appointment: { role: "change", kind: "book", recordId: "result.appointmentId" } });
    const e = ev([call("a", "book_appointment"), result("a", { appointmentId: "5001" }, true)]);
    expect(readsNeeded(e, p)).toEqual([{ forSeq: 2, ref: "5001" }]);
  });

  it("changes nothing in its input", () => {
    const e = ev([call("a", "book_appointment"), result("a", { ok: true, appointmentId: "5001" })]);
    const before = structuredClone(e);
    readsNeeded(e, policy());
    expect(e).toEqual(before);
  });

  it("throws for a malformed recordId path: that is a policy mistake", () => {
    const p = policy({ book_appointment: { role: "change", kind: "book", success: "result.ok", recordId: "appointmentId" } });
    const e = ev([call("a", "book_appointment"), result("a", { ok: true, appointmentId: "5001" })]);
    expect(() => readsNeeded(e, p)).toThrow(InputError);
  });
});

describe("recordRef and isBookOrHold", () => {
  it("accepts a token and a whole number only", () => {
    const use = (value: unknown) => ({ tool: "book_appointment", args: {}, result: { appointmentId: value } });
    expect(recordRef(policy(), use("A-1.b_2:3"))).toBe("A-1.b_2:3");
    expect(recordRef(policy(), use(5001))).toBe("5001");
    expect(recordRef(policy(), use(2 ** 60))).toBeNull();
  });

  it("is a booking tool when the kind is book or hold is true", () => {
    expect(isBookOrHold({ role: "change", kind: "book" })).toBe(true);
    expect(isBookOrHold({ role: "change", hold: true })).toBe(true);
    expect(isBookOrHold({ role: "change", kind: "cancel" })).toBe(false);
    expect(isBookOrHold({ role: "change", hold: false })).toBe(false);
    expect(isBookOrHold(undefined)).toBe(false);
  });
});
