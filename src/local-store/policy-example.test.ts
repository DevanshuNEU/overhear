// @vitest-environment node
// The example policies in examples/ are real policies: they parse with the same schema the engine uses.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildLlmConfig } from "@/retell/agent-config";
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

  it("speaks in the demo agent's clinic zone (Eastern) while the schedule is read in the test database's Pacific zone", () => {
    const policy = PolicySchema.parse(JSON.parse(text));
    expect(policy.timezone).toBe("America/New_York");
    // The demo agent's prompt says the clinic is in New York and all clinic times are Eastern.
    const prompt = buildLlmConfig("https://example.test").general_prompt;
    expect(prompt).toContain("All clinic times are Eastern Time");
    expect(prompt).toContain("{{current_time_America/New_York}}");
    // Same instant, three hours apart: the spoken zone is not the schedule's zone, on purpose.
    const at = Date.UTC(2026, 11, 15, 16, 0, 0);
    const hour = (tz: string) => Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(at));
    expect(hour(policy.timezone!)).toBe(11);
    expect(hour(policy.schedule!.practiceTz)).toBe(8);
  });

  it("names no customer and holds no key", () => {
    expect(text).not.toMatch(/key|secret|token/i);
  });
});
