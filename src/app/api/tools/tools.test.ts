import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/retell/verify", () => ({ verifyRetellSignature: (_b: string, s: string | null) => s === "good" }));
const testCtx = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/db/client", () => ({ get db() { return testCtx.db; } }));

import { eq } from "drizzle-orm";
import { createTestDb, type TestDB } from "@/db/testing";
import { providers, appointmentSlots, actionEvents } from "@/db/schema";
import { POST as checkAvailability } from "./check-availability/route";
import { localDate, zonedInstant } from "@/lib/clinic-time";

beforeEach(async () => {
  const { db } = await createTestDb();
  testCtx.db = db;
  const [p] = await db.insert(providers).values({ name: "Dr. Lee", specialty: "Family" }).returning();
  // Relative to now: check_availability never offers a past slot, so a fixed date here turns into a failing test the
  // day it passes. Eleven in the morning Eastern, because it also never offers a slot outside clinic hours, so
  // "seven days from now" at this minute fails whenever the test runs in the evening.
  const [y, m, d] = localDate(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)).split("-").map(Number);
  await db.insert(appointmentSlots).values({ providerId: p.id, startsAt: zonedInstant(y, m, d, 11) });
});

function reqOf(sig: string, body: unknown) {
  return new Request("http://x/api/tools/check-availability", {
    method: "POST", headers: { "x-retell-signature": sig }, body: JSON.stringify(body),
  });
}

describe("tool route", () => {
  it("401s on bad signature", async () => {
    const res = await checkAvailability(reqOf("bad", { name: "check_availability", call: { call_id: "c1" }, args: {} }));
    expect(res.status).toBe(401);
  });
  it("serves a text chat with the same agent, which sends chat in place of call", async () => {
    const res = await checkAvailability(reqOf("good", { name: "check_availability", chat: { chat_id: "chat_1" }, args: {} }));
    expect(res.status).toBe(200);
    expect((await res.json()).slots).toHaveLength(1);
  });
  it("answers 400, not a crash, when neither a call nor a chat id is sent", async () => {
    const res = await checkAvailability(reqOf("good", { name: "check_availability", args: {} }));
    expect(res.status).toBe(400);
  });
  it("returns open slots on valid signature", async () => {
    const res = await checkAvailability(reqOf("good", { name: "check_availability", call: { call_id: "c1" }, args: {} }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.slots).toHaveLength(1);
  });
  it("gives each slot in the caller's own time when the call carries their time zone", async () => {
    const res = await checkAvailability(reqOf("good", { name: "check_availability", call: { call_id: "c_tz", retell_llm_dynamic_variables: { caller_timezone: "America/Los_Angeles" } }, args: {} }));
    const json = await res.json();
    expect(json.slots[0].forCaller).toMatch(/your time$/);
    const plain = await (await checkAvailability(reqOf("good", { name: "check_availability", call: { call_id: "c_none" }, args: {} }))).json();
    expect(plain.slots[0].forCaller).toBeUndefined();
  });
  it("passes the in-flight tool_call_id through to action_events", async () => {
    const body = {
      name: "check_availability", args: {},
      call: {
        call_id: "c_live",
        transcript_with_tool_calls: [
          { role: "agent", content: "Let me look." },
          { role: "tool_call_invocation", tool_call_id: "tc_live", name: "check_availability", arguments: "{}" },
        ],
      },
    };
    const res = await checkAvailability(reqOf("good", body));
    expect(res.status).toBe(200);
    const [row] = await (testCtx.db as TestDB).select().from(actionEvents).where(eq(actionEvents.callId, "c_live"));
    expect(row.toolCallId).toBe("tc_live");
  });

  it("answers a fixed 500 and logs only the tool and the error name when a handler throws", async () => {
    const boom = new Error("Failed query: params: Pat Example,1990-01-01");
    boom.name = "DrizzleQueryError";
    testCtx.db = new Proxy({}, { get() { throw boom; } });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await checkAvailability(reqOf("good", { name: "check_availability", call: { call_id: "c_boom" }, args: { name: "Pat Example", dob: "1990-01-01" } }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(err).toHaveBeenCalledWith("tool route failed", { tool: "check_availability", error: "DrizzleQueryError" });
    const logged = JSON.stringify([...err.mock.calls, ...info.mock.calls, ...warn.mock.calls]);
    expect(logged).not.toContain("Pat Example");
    expect(logged).not.toContain("1990-01-01");
    err.mockRestore(); info.mockRestore(); warn.mockRestore();
  });

  it("logs found: true or false for the tool_call_id", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await checkAvailability(reqOf("good", {
      name: "check_availability", args: {},
      call: {
        call_id: "c_found",
        transcript_with_tool_calls: [
          { role: "tool_call_invocation", tool_call_id: "tc_found", name: "check_availability", arguments: "{}" },
        ],
      },
    }));
    expect(info).toHaveBeenCalledWith("tool_call_id", { tool: "check_availability", found: true });

    info.mockClear();
    await checkAvailability(reqOf("good", { name: "check_availability", call: { call_id: "c_none" }, args: {} }));
    expect(info).toHaveBeenCalledWith("tool_call_id", { tool: "check_availability", found: false });
    info.mockRestore();
  });
});
