// @vitest-environment node
// The mutations of the real Open Dental call: each is a valid, locked mutation case derived from the real case, only its
// schedule evidence differs, the engine gives what the rules say, and the committed files are what the code writes.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CASES_DIR, REPO_ROOT, loadCases } from "../../../scripts/engine-evals/io";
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

  it.each(cases.map((c) => [c.id, c] as const))("%s leaves the call's words alone and changes the schedule", (_id, c) => {
    const mine = { ...c.record, call_id: "" };
    const theirs = { ...parent.record, call_id: "" };
    expect(mine).toEqual(theirs);
    expect(c.schedule).not.toEqual(parent.schedule);
    expect(c.schedule?.providers).toEqual(parent.schedule?.providers);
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
