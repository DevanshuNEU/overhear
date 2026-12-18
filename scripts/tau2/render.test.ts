// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AIRLINE_CANCEL, RETAIL_ERROR_TRANSFER } from "@/engine/testing/tau2-fixtures";
import { renderForLabeling } from "./render";

const provenance = { domain: "airline", split: "dev" };
const text = renderForLabeling("airline-task48-6b4c5ebb", { provenance, simulation: AIRLINE_CANCEL });

describe("renderForLabeling", () => {
  it("shows the turns in order, numbered as the evidence items are", () => {
    expect(text).toMatch(/^# airline-task48-6b4c5ebb\n\nDomain: airline\. Split: dev\./);
    expect(text).toContain("1. AGENT said:\n    Hi! How can I help you today?");
    expect(text).toContain("2. CALLER said:");
    expect(text.indexOf("1. AGENT said")).toBeLessThan(text.indexOf("7. AGENT TOOL CALL cancel_reservation"));
  });

  it("shows each tool call with its arguments and its result, with the error flag", () => {
    expect(text).toContain('7. AGENT TOOL CALL cancel_reservation\n    arguments: {"reservation_id":"3RK2T9"}');
    expect(text).toContain("8. TOOL RESULT for call 7: no error flag");
    const errors = renderForLabeling("retail-task35-39d2c249", { provenance: { domain: "retail", split: "dev" }, simulation: RETAIL_ERROR_TRANSFER });
    expect(errors).toContain("ERROR (error flag true)");
    expect(errors).toContain("    Error: User not found");
  });

  it("ends with tau2's own checks: reward, db_match and the action checks", () => {
    const tail = text.slice(text.indexOf("## tau2's own checks"));
    expect(tail).toContain("- reward: 0");
    expect(tail).toContain("- db_match: false");
    expect(tail).toMatch(/- action_checks: \d+ of \d+ matched\n  - (matched|not matched): /);
    expect(tail).toContain("not the label");
  });

  it("holds no engine output: no verdict, no contract and no finding", () => {
    for (const word of ["verdict", "needs_review", "promise_backed", "violated", "unverified", "Overhear says", "Failed"]) expect(text).not.toContain(word);
  });

  it("refuses a simulation with nothing to read", () => {
    expect(() => renderForLabeling("x", { provenance, simulation: { id: "s", task_id: "1", messages: [] } })).toThrow(/no conversation/);
  });
});
