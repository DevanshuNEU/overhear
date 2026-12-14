import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import { isRowKey } from "./store";
import { callIdOfRowKey } from "./row-key";
import { bookedByCall, parseRowKey, patientRefFor } from "./patient-ref";

const report = (id: string): CallReport => checkSample(JSON.parse(readFileSync(`eval/engine/cases/${id}.json`, "utf8"))).report;
const withoutRecordPatient = (r: CallReport): CallReport => {
  const copy = structuredClone(r);
  for (const tool of Object.values(copy.policy.tools)) delete tool.recordPatient;
  return copy;
};

const MOVED = report("schedule-time-moved-an-hour");
const NEVER = report("schedule-missing-never-created");
const key = (r: CallReport, contract = "booked_on_schedule", i = 0) => `${r.callId}:${contract}:${i}`;

describe("parseRowKey", () => {
  it("reads a key of that call and nothing else", () => {
    expect(parseRowKey("call_a:booked_on_schedule:2", "call_a")).toEqual({ contract: "booked_on_schedule", findingIndex: 2 });
    expect(parseRowKey("call_a:promise_backed:0", "call_a")).toEqual({ contract: "promise_backed", findingIndex: 0 });
    for (const bad of ["call_b:booked_on_schedule:0", "call_a:other:0", "call_a:booked_on_schedule:x", "call_a:booked_on_schedule:", "booked_on_schedule:0", "", "call_a:booked_on_schedule:0:1"]) {
      expect(parseRowKey(bad, "call_a"), bad).toBeNull();
    }
  });
});

describe("row key shape", () => {
  it("is one definition: the store, the parser and the recheck route agree on the widest index", () => {
    expect(parseRowKey("call_a:booked_on_schedule:9999", "call_a")).toEqual({ contract: "booked_on_schedule", findingIndex: 9999 });
    expect(isRowKey("call_a:booked_on_schedule:9999")).toBe(true);
    expect(isRowKey("call_a:booked_on_schedule:0")).toBe(true);
    expect(callIdOfRowKey("call_a:promise_backed:1234")).toBe("call_a");
    for (const bad of ["call_a:booked_on_schedule:10000", "call_a:booked_on_schedule:01", "call_a:booked_on_schedule:00", "call_a:other:1", "a b:booked_on_schedule:1"]) {
      expect(parseRowKey(bad, "call_a"), bad).toBeNull();
      expect(isRowKey(bad), bad).toBe(false);
      expect(callIdOfRowKey(bad), bad).toBeNull();
    }
    expect(parseRowKey("call_a:booked_on_schedule:10000", "call_a")).toBeNull();
  });
});

describe("patientRefFor", () => {
  it("reads the booking tool's recordPatient path, as rule 12 does, when the policy has one", () => {
    expect(Object.values(NEVER.policy.tools).some((t) => t.recordPatient !== undefined)).toBe(true);
    expect(patientRefFor(NEVER, key(NEVER))).toBe("1042");
  });

  it("falls back to the patient on the schedule row the finding points at", () => {
    expect(patientRefFor(withoutRecordPatient(MOVED), key(MOVED))).toBe("1042");
  });

  it("is null when the policy names no patient and the schedule found no row", () => {
    expect(patientRefFor(withoutRecordPatient(NEVER), key(NEVER))).toBeNull();
  });

  it("is null for a key of another call, a finding that is not there, or a contract with no findings", () => {
    expect(patientRefFor(MOVED, "call_other:booked_on_schedule:0")).toBeNull();
    expect(patientRefFor(MOVED, key(MOVED, "booked_on_schedule", 5))).toBeNull();
    expect(patientRefFor(MOVED, key(MOVED, "promise_backed", 9))).toBeNull();
    expect(patientRefFor(MOVED, "garbage")).toBeNull();
  });
});

describe("bookedByCall", () => {
  it("lists the appointments the call made, so none of them is taken for a new visit", () => {
    expect(bookedByCall(MOVED)).toEqual(["9187"]);
    expect(bookedByCall(report("schedule-duplicate-active"))).toEqual(["9187", "9188"]);
  });
});
