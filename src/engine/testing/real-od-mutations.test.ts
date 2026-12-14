// @vitest-environment node
// The mutations of the real Open Dental call: each is a valid, locked mutation case derived from the real case, only its
// schedule evidence differs, the engine gives what the rules say, and the committed files are what the code writes.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CASES_DIR, REPO_ROOT, loadCases } from "../../../scripts/engine-evals/io";
import { DEMO_PERSONAS } from "../../demo/personas";
import { EvalCaseSchema, checkCaseSet, formatCase } from "../eval/case";
import { engine } from "../eval/engine";
import { runCase } from "../eval/run";
import { REAL_OD_MUTATIONS, REAL_OD_PARENT, realOdMutationCases } from "./real-od-mutations";

const cases = realOdMutationCases();
const committed = loadCases();
const parent = committed.find((c) => c.id === REAL_OD_PARENT)!;

describe("the real-call mutations as cases", () => {
  it("are the four edits of the schedule evidence", () => {
    expect(REAL_OD_MUTATIONS.map((m) => m.id)).toEqual(["mut-real-od-never-made", "mut-real-od-wrong-provider", "mut-real-od-time-moved", "mut-real-od-booked-twice"]);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s is a valid, locked, constructed mutation of the real call", (_id, c) => {
    expect(EvalCaseSchema.safeParse(c).success).toBe(true);
    expect(c).toMatchObject({ source: "mutation", independent: false, locked: true, derivedFrom: REAL_OD_PARENT });
    expect(c.expect).toMatchObject({ verdict: "failed", contracts: { booked_on_schedule: "violated" } });
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s keeps the call's turns and tool calls, as another made-up patient, and changes the schedule", (_id, c) => {
    const shape = (r: Record<string, unknown>) => (r.transcript_with_tool_calls as Record<string, unknown>[]).map((u) => [u.role, u.name ?? null, u.tool_call_id ?? null]);
    expect(shape(c.record)).toEqual(shape(parent.record));
    const text = JSON.stringify(c.record);
    expect(text).not.toMatch(/Maya|Shah|1992|14th/);
    const persona = DEMO_PERSONAS.find((p) => text.includes(p.name))!;
    expect(persona.name).not.toBe("Devanshu Chicholikar");
    expect(text).toContain(`\\"dob\\":\\"${persona.dob}\\"`);
    expect(c.schedule).not.toEqual(parent.schedule);
    expect(c.schedule?.providers).toEqual(parent.schedule?.providers);
  });

  it("make each case a different persona and say so in the label", () => {
    const names = cases.map((c) => DEMO_PERSONAS.find((p) => JSON.stringify(c.record).includes(p.name))!.name);
    expect(names).toEqual(["Emily Carter", "Diego Hernandez", "Kofi Mensah", "Zara Okafor"]);
    for (const c of cases) expect(c.label.note).toContain("another made-up patient");
  });

  it("form a consistent case set with the real call", () => {
    expect(checkCaseSet([parent, ...cases])).toEqual([]);
  });

  it("are written the same way twice", () => {
    expect(realOdMutationCases()).toEqual(cases);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s: the engine says what the rules say", (_id, c) => {
    const result = runCase(c, engine);
    expect(result.pass, JSON.stringify(result)).toBe(true);
  });
});

describe("the committed real-call mutation files", () => {
  it.each(cases.map((c) => [c.id, c] as const))("%s matches its file (run npm run eval:engine -- --write-mutation-cases after changing a mutation)", (id, c) => {
    expect(committed.find((x) => x.id === id)).toEqual(c);
    expect(fs.readFileSync(path.join(REPO_ROOT, CASES_DIR, `${id}.json`), "utf8")).toBe(formatCase(c));
  });
});
