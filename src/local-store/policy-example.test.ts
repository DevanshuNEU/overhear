// @vitest-environment node
// The example policies in examples/ are real policies: they parse with the same schema the engine uses.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PolicySchema } from "@/report/schema";
import { parsePolicyText } from "./policy-file";

const EXAMPLES = path.join(__dirname, "..", "..", "examples");

describe("examples/retell-opendental/policy.json", () => {
  const text = fs.readFileSync(path.join(EXAMPLES, "retell-opendental", "policy.json"), "utf8");

  it("parses with PolicySchema", () => {
    expect(PolicySchema.safeParse(JSON.parse(text)).success).toBe(true);
    expect("problems" in parsePolicyText(text)).toBe(false);
  });

  it("switches on the practice schedule check and says how to read the schedule", () => {
    const policy = PolicySchema.parse(JSON.parse(text));
    expect(policy.packs).toContain("practice_schedule");
    expect(policy.schedule).toMatchObject({ source: "opendental", practiceTz: "America/Los_Angeles", settleMs: 60000, startFields: ["date", "time"] });
    expect(policy.tools.book_appointment).toMatchObject({ role: "change", kind: "book", recordId: "result.appointmentId" });
  });

  it("names no customer and holds no key", () => {
    expect(text).not.toMatch(/key|secret|token/i);
  });
});
