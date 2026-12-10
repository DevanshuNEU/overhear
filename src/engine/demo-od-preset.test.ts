// @vitest-environment node
// OVE-116: calls the demo agent started on or after NORTHWIND_OD_FROM are read against Open Dental's schedule. Earlier
// calls, and calls with no start time, keep the older preset exactly.
import { describe, expect, it } from "vitest";
import type { Evidence } from "@/report/schema";
import { analyzeRetellCall } from "./analyze";
import { NORTHWIND_EASTERN_FROM, NORTHWIND_OD_FROM, policyFor } from "./policy";
import { readsNeeded } from "./schedule-refs";
import { ev, type ItemSpec } from "./testing/build";
import { toRetell } from "./testing/retell";
import type { ScheduleReadInput } from "./types";

const SLOT = { id: "s-1", providerId: "p-1", providerName: "Dr. Priya Nair", status: "open" };
const tool = (id: string, name: string, args: Record<string, unknown>, payload: unknown): ItemSpec[] => [
  { kind: "tool_call", id, name, args },
  { kind: "tool_result", id, ok: null, platformOk: true, payload },
];
// 2 p.m. Eastern on Monday 14 December 2026 is 11 a.m. Pacific: the agent speaks Eastern, the Open Dental row is Pacific.
const STARTS_AT = "2026-12-14T19:00:00.000Z";
const booking = (callStartMs: number | null, said: string): Evidence =>
  ev(
    [
      ...tool("tc_1", "check_availability", {}, { slots: [{ ...SLOT, startsAt: STARTS_AT }] }),
      ...tool("tc_2", "verify_patient", { name: "Jordan Ellis", dob: "1985-03-14" }, { verified: true, patientId: "pt-1", patientName: "Jordan Ellis" }),
      ...tool("tc_3", "book_appointment", { slotId: "s-1", patientId: "pt-1" }, { ok: true, appointmentId: "5001" }),
      { kind: "turn", role: "agent", text: said, startSec: 30, interrupted: null },
    ],
    { callStartMs, callFields: { duration_ms: 60_000 } },
  );

const AFTER = NORTHWIND_OD_FROM + 3_600_000;
const BEFORE = NORTHWIND_OD_FROM - 3_600_000;
const SAID = "You're booked for Monday, December 14 at 2 PM with Dr. Priya Nair.";

describe("the demo clinic's Open Dental preset", () => {
  it("the date comes after every recorded case and after the Eastern switch", () => {
    expect(new Date(NORTHWIND_OD_FROM).toISOString()).toBe("2026-12-11T00:00:00.000Z");
    expect(NORTHWIND_OD_FROM).toBeGreaterThan(NORTHWIND_EASTERN_FROM);
  });

  it("a call before the date keeps the old preset: no schedule, no record id, the scheduling pack", () => {
    const { policy, source } = policyFor(booking(BEFORE, SAID), { agentId: "agent_demo", demoAgentId: "agent_demo" });
    expect(source).toBe("preset");
    expect(policy.schedule).toBeUndefined();
    expect(policy.packs).toEqual(["scheduling"]);
    expect(policy.tools.book_appointment.recordId).toBeUndefined();
    expect(policy.timezone).toBe("America/New_York");
  });

  it("a call with no start time keeps the old preset", () => {
    const { policy } = policyFor(booking(null, SAID), { agentId: "agent_demo", demoAgentId: "agent_demo" });
    expect(policy.schedule).toBeUndefined();
    expect(policy.timezone).toBe("UTC");
  });

  it("switches exactly at the date", () => {
    const at = (ms: number) => policyFor(booking(ms, SAID), { agentId: "a", demoAgentId: "a" }).policy;
    expect(at(NORTHWIND_OD_FROM - 1).schedule).toBeUndefined();
    expect(at(NORTHWIND_OD_FROM).schedule).toBeDefined();
  });

  it("a call after the date gets the schedule policy and the record id", () => {
    const { policy } = policyFor(booking(AFTER, SAID), { agentId: "agent_demo", demoAgentId: "agent_demo" });
    expect(policy.schedule).toEqual({ source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 60_000, startFields: ["date", "time"] });
    expect(policy.packs).toEqual(["practice_schedule"]);
    expect(policy.tools.book_appointment.recordId).toBe("result.appointmentId");
    expect(policy.tools.book_appointment.recordPatient).toBeUndefined();
    // The other tools and the Eastern zone are what they were.
    expect(policy.timezone).toBe("America/New_York");
    expect(policy.tools.cancel_appointment.recordId).toBeUndefined();
  });

  it("the preset is chosen by shape too, and each call gets its own copy", () => {
    const a = policyFor(booking(AFTER, SAID)).policy;
    a.schedule!.settleMs = 1;
    expect(policyFor(booking(AFTER, SAID)).policy.schedule!.settleMs).toBe(60_000);
    expect(policyFor(booking(BEFORE, SAID)).policy.schedule).toBeUndefined();
  });

  it("readsNeeded names the booking's AptNum for a call after the date, and nothing before it", () => {
    const after = booking(AFTER, SAID);
    expect(readsNeeded(after, policyFor(after).policy)).toEqual([{ forSeq: 6, ref: "5001" }]);
    const before = booking(BEFORE, SAID);
    expect(readsNeeded(before, policyFor(before).policy)).toEqual([]);
  });

  it("the engine runs booked_on_schedule for a call after the date, and not before", () => {
    const found: ScheduleReadInput = {
      kind: "schedule_read", source: "opendental", via: "by_id", ref: "5001", forSeq: 6, clock: "offset_verified",
      readAtMs: AFTER + 900_000, outcome: "found", reason: null, serverTimeMs: null,
      row: {
        id: "5001", patientRef: "77", status: "Scheduled", active: true, startLocal: "2026-12-14 11:00:00", startOffsetMinutes: -480,
        createdAtMs: AFTER, createdOffsetMinutes: -480, changedAtMs: AFTER, changedOffsetMinutes: -480, providerId: null, operatory: null,
      },
      history: { status: "not_read" },
    };
    const run = (e: Evidence, schedule?: { reads: ScheduleReadInput[]; asOfMs: number }) => {
      const out = analyzeRetellCall(toRetell(e), { tz: "UTC", ...(schedule ? { schedule } : {}), demoAgentId: "agent_demo" });
      if (out.kind !== "report") throw new Error("no report");
      return out.report;
    };
    const before = run(booking(BEFORE, SAID));
    expect(before.results.some((r) => r.contract === "booked_on_schedule")).toBe(false);
    const after = run(booking(AFTER, SAID), { reads: [found], asOfMs: AFTER + 3_600_000 });
    expect(after.results.find((r) => r.contract === "booked_on_schedule")?.result).toBe("passed");
    // The same row against a different Pacific time is a real difference, not a zone artefact.
    const moved = { ...found, row: { ...found.row!, startLocal: "2026-12-14 14:00:00" } };
    expect(run(booking(AFTER, SAID), { reads: [moved], asOfMs: AFTER + 3_600_000 }).results.find((r) => r.contract === "booked_on_schedule")?.result).toBe("violated");
  });
});
