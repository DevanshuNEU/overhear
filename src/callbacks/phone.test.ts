import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSample } from "@/demo-samples";
import { DEMO_PERSONAS } from "@/demo/personas";
import type { CallReport } from "@/report/schema";
import { callbackList } from "./rows";
import { callbackView } from "./view";
import { demoPersonaPhone, formatPhone, phonesFor } from "./phone";

const report = (id: string): CallReport => checkSample(JSON.parse(readFileSync(`eval/engine/cases/${id}.json`, "utf8"))).report;
const clone = (r: CallReport, callId: string): CallReport => ({ ...structuredClone(r), callId });

/** A copy of a failing call whose verify_patient was for the given person. */
function asCaller(r: CallReport, name: string, dob: string): CallReport {
  const c = structuredClone(r);
  for (const it of c.evidence.items) {
    if (it.kind === "tool_call" && c.policy.tools[it.name]?.role === "verify") it.args = { name, dob };
  }
  return c;
}

/** The same call, verified as someone who is not a demo persona. */
function stranger(r: CallReport): CallReport {
  const c = asCaller(r, "Sam Rivera", "1990-01-01");
  for (const it of c.evidence.items) {
    if (it.kind === "tool_result" && typeof it.payload === "object" && it.payload !== null && "patientName" in it.payload) (it.payload as Record<string, unknown>).patientName = "Sam Rivera";
  }
  return c;
}
const NEVER = report("schedule-missing-never-created"); // verified as Jordan Ellis, a persona since the sample calls use that patient
const maya = DEMO_PERSONAS[1];

describe("formatPhone", () => {
  it("writes ten digits, with or without +1, the same way", () => {
    expect(formatPhone("+14155550199")).toBe("(415) 555-0199");
    expect(formatPhone("415-555-0199")).toBe("(415) 555-0199");
    expect(formatPhone("(415) 555-0199")).toBe("(415) 555-0199");
  });
});

describe("the phone on a call-back row", () => {
  it("shows caller ID from meta on the row and the view", () => {
    const call = clone(NEVER, "call_a");
    const meta = phonesFor([call], { call_a: "+14155550199" });
    const list = callbackList({ reports: [call], nowMs: Date.now(), meta });
    expect(list.rows[0].phone).toBe("(415) 555-0199");
    const view = callbackView({ samples: [], own: [call], nowMs: Date.now(), meta });
    expect(view.rows[0].phone).toBe("(415) 555-0199");
  });

  it("falls back to the made-up persona phone on the hosted demo, and caller ID still wins", () => {
    const call = asCaller(clone(NEVER, "call_b"), maya.name, maya.dob);
    expect(demoPersonaPhone(call)).toBe(maya.phone);
    const hosted = phonesFor([call], {}, true);
    expect(hosted.call_b.phone).toBe(maya.phone);
    expect(callbackView({ samples: [], own: [call], nowMs: Date.now(), meta: hosted }).rows[0].phone).toBe(maya.phone);
    expect(phonesFor([call], { call_b: "+12125550100" }, true).call_b.phone).toBe("(212) 555-0100");
  });

  it("gives a non-persona patient no phone, and uses no fallback outside the hosted demo", () => {
    expect(demoPersonaPhone(stranger(clone(NEVER, "call_c")))).toBeUndefined();
    expect(phonesFor([stranger(clone(NEVER, "call_c"))], {}, true)).toEqual({});
    const persona = asCaller(clone(NEVER, "call_d"), maya.name, maya.dob);
    expect(phonesFor([persona], {}, false)).toEqual({});
    const view = callbackView({ samples: [], own: [stranger(clone(NEVER, "call_c"))], nowMs: Date.now(), meta: {} });
    expect(view.rows[0].phone).toBeUndefined();
  });
});
