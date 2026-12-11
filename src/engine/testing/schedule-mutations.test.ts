// @vitest-environment node
// The schedule mutation suite (OVE-115): the 21 schedule cases and the programmatic mutations of the satisfied control.
// Every expectation comes from the rule list in schedule-mutations.ts. A mutation or case the engine does not meet is
// listed in SCHEDULE_KNOWN_FAILURES and must still fail here, so a fix has to take it off the list.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CASES_DIR, REPO_ROOT, loadCases } from "../../../scripts/engine-evals/io";
import { GAP_CODES, SCHEDULE_GAPS, type CallReport, type Finding } from "@/report/schema";
import { EvalCaseSchema, checkCaseSet, formatCase } from "../eval/case";
import { engine } from "../eval/engine";
import { runCase } from "../eval/run";
import { analyzeRecord } from "../analyze";
import { sampleCases } from "./sample-cases";
import {
  SCHEDULE_CASES,
  SCHEDULE_KNOWN_FAILURES,
  SCHEDULE_MUTATIONS,
  STATUS_REASONS,
  build,
  optionsOf,
  recordOf,
  scheduleCase,
  scheduleCases,
  type Expectation,
  type Scenario,
} from "./schedule-mutations";

const cases = scheduleCases();
const failing = new Set(Object.keys(SCHEDULE_KNOWN_FAILURES));

/** The report the engine gives for a scenario, from the real entry point. Throws when there is none. */
function reportOf(s: Scenario, id: string): CallReport {
  const out = analyzeRecord(recordOf(s, `call_${id.replaceAll("-", "_")}`), optionsOf(s));
  if (out.kind !== "report") throw new Error(`${id}: the engine gave ${out.kind}${out.kind === "error" ? `: ${out.message}` : ""}`);
  return out.report;
}

/** What differs between the engine's contract result and the expectation, as lines. Empty when they agree. */
function disagreements(report: CallReport, want: Expectation): string[] {
  const out = report.results.find((r) => r.contract === "booked_on_schedule");
  if (!out) return ["the report has no booked_on_schedule result"];
  const problems: string[] = [];
  if (out.result !== want.result) problems.push(`result: expected ${want.result}, got ${out.result}`);
  const count = want.findings ?? 1;
  if (out.findings.length !== count) problems.push(`findings: expected ${count}, got ${out.findings.length}`);
  const finding: Finding | undefined = out.findings[0];
  if (finding) {
    if (want.gap !== undefined && !finding.gaps.includes(want.gap)) problems.push(`gap: expected ${want.gap}, got [${finding.gaps.join(", ")}]`);
    if (want.gap === undefined && want.result !== "unverified" && finding.gaps.length > 0) problems.push(`gap: expected none, got [${finding.gaps.join(", ")}]`);
    if (want.text && !want.text.test(finding.text)) problems.push(`text: ${finding.text}`);
    if (want.textNot && want.textNot.test(finding.text)) problems.push(`text must not match ${want.textNot}: ${finding.text}`);
  }
  return problems;
}

describe("the 21 schedule cases", () => {
  it("are 21, with unique ids and numbers 1 to 21", () => {
    expect(SCHEDULE_CASES).toHaveLength(21);
    expect(new Set(SCHEDULE_CASES.map((c) => c.id)).size).toBe(21);
    expect(SCHEDULE_CASES.map((c) => c.n).sort((a, b) => a - b)).toEqual(Array.from({ length: 21 }, (_, i) => i + 1));
    for (const c of SCHEDULE_CASES) expect(c.id).toMatch(/^schedule-[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s is a valid case with a schedule block", (_id, c) => {
    expect(EvalCaseSchema.safeParse(c).success).toBe(true);
    expect(c.schedule).toBeDefined();
    expect(c.independent).toBe(false);
    expect(c.platform).toBe("retell");
  });

  it("form a consistent case set with the samples, and give every case a call id of its own", () => {
    expect(checkCaseSet([...sampleCases(), ...cases])).toEqual([]);
    const ids = cases.map((c) => c.record.call_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("use fictional names only: the demo patient and the demo clinic", () => {
    const text = JSON.stringify(cases);
    for (const name of text.match(/\b(?:Jordan Ellis|Morgan Reyes|Casey Nguyen|Taylor Brooks|Sam Whitfield|Riley Chen|Alex Kim|Devon Park|Harper Vance)\b/g) ?? []) expect(name).toBe("Jordan Ellis");
  });

  it("are written the same way twice", () => {
    expect(scheduleCases()).toEqual(cases);
  });

  it.each(SCHEDULE_CASES.filter((d) => !failing.has(d.id)).map((d) => [d.id, d] as const))("%s gets the verdict and result the rules give", (_id, def) => {
    const c = scheduleCase(def);
    const r = runCase(c, engine);
    expect(r.message).toBeNull();
    expect({ verdict: r.actual, contracts: r.contracts.filter((k) => !k.agree).map((k) => `${k.contract}: ${k.actual}`), cites: r.mustCite.filter((m) => !m.ok) }).toEqual({
      verdict: c.expect.verdict,
      contracts: [],
      cites: [],
    });
    expect(disagreements(reportOf(build(def.edits, def.base), def.id), def.expect)).toEqual([]);
  });

  it("carry a provider list only in the four provider cases, so the first 17 are written exactly as before", () => {
    const withList = cases.filter((c) => c.schedule?.providers !== undefined).map((c) => c.id).sort();
    expect(withList).toEqual(["schedule-no-provider-named", "schedule-provider-list-not-read", "schedule-provider-name-ambiguous", "schedule-wrong-provider"]);
    for (const c of cases.filter((x) => !withList.includes(x.id))) expect("providers" in c.schedule!).toBe(false);
  });

  it("cover the provider rule: violated, unverified with the new gap, and no provider named passes", () => {
    const by = (id: string) => cases.find((c) => c.id === id)!.expect;
    expect(by("schedule-wrong-provider")).toMatchObject({ verdict: "failed", contracts: { booked_on_schedule: "violated" } });
    expect(by("schedule-provider-list-not-read")).toMatchObject({ verdict: "needs_review", contracts: { booked_on_schedule: "unverified" } });
    expect(by("schedule-provider-name-ambiguous")).toMatchObject({ verdict: "needs_review", contracts: { booked_on_schedule: "unverified" } });
    expect(by("schedule-no-provider-named")).toMatchObject({ verdict: "passed", contracts: { booked_on_schedule: "passed" } });
  });

  it("lock every case that is not a known failure", () => {
    for (const c of cases) expect(c.locked).toBe(!failing.has(c.id));
  });

  it("reach failed, needs_review and passed", () => {
    expect(new Set(cases.map((c) => c.expect.verdict))).toEqual(new Set(["failed", "needs_review", "passed"]));
  });
});

describe("the mutations", () => {
  it("have unique ids and a note", () => {
    expect(new Set(SCHEDULE_MUTATIONS.map((m) => m.id)).size).toBe(SCHEDULE_MUTATIONS.length);
    for (const m of SCHEDULE_MUTATIONS) {
      expect(m.id).toMatch(/^sm-[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(m.note.length).toBeGreaterThan(20);
    }
  });

  it("list only ids that exist as known failures", () => {
    const ids = new Set([...SCHEDULE_CASES.map((c) => c.id), ...SCHEDULE_MUTATIONS.map((m) => m.id)]);
    for (const id of failing) expect(ids.has(id), `${id} is in SCHEDULE_KNOWN_FAILURES but is not a case or a mutation`).toBe(true);
  });

  it.each(SCHEDULE_MUTATIONS.filter((m) => !failing.has(m.id)).map((m) => [m.id, m] as const))("%s gets the result the rules give", (id, m) => {
    expect(disagreements(reportOf(build(m.edits, m.base), id), m.expect)).toEqual([]);
  });

  it.each([...failing].map((id) => [id] as const))("%s is a known failure: the engine still gets it wrong (remove it from SCHEDULE_KNOWN_FAILURES when fixed)", (id) => {
    const def = SCHEDULE_CASES.find((c) => c.id === id);
    const m = SCHEDULE_MUTATIONS.find((x) => x.id === id);
    const target = def ?? m!;
    expect(disagreements(reportOf(build(target.edits, target.base), id), target.expect).length).toBeGreaterThan(0);
    if (def) expect(scheduleCase(def).locked).toBe(false);
  });

  it("reach every status code a read can meet: 400, 401, 429, 500 and 504", () => {
    expect(new Set(STATUS_REASONS.map((s) => s.status))).toEqual(new Set([400, 401, 429, 500, 504]));
    for (const { status, reason } of STATUS_REASONS) {
      expect(SCHEDULE_MUTATIONS.some((m) => m.edits.length > 0 && m.id.startsWith(`sm-read-failed-${status}-`) && m.id.endsWith(reason.replaceAll("_", "-")))).toBe(true);
    }
  });

  it("name every schedule gap code, and every result a call can get", () => {
    const gaps = new Set(SCHEDULE_MUTATIONS.flatMap((m) => (m.expect.gap ? [m.expect.gap] : [])));
    for (const code of SCHEDULE_GAPS) expect(gaps.has(code) || SCHEDULE_CASES.some((c) => c.expect.gap === code), `no mutation or case expects ${code}`).toBe(true);
    const results = new Set(SCHEDULE_MUTATIONS.map((m) => m.expect.result));
    expect(results).toEqual(new Set(["violated", "passed", "unverified", "not_applicable"]));
  });

  it("produce every schedule gap code in a real report", () => {
    const seen = new Set<string>();
    for (const m of SCHEDULE_MUTATIONS.filter((x) => !failing.has(x.id))) for (const g of reportOf(build(m.edits, m.base), m.id).evidence.gaps) seen.add(g.code);
    for (const code of SCHEDULE_GAPS) expect(seen.has(code), `no mutation makes the engine emit ${code}`).toBe(true);
    expect(GAP_CODES).toEqual(expect.arrayContaining([...SCHEDULE_GAPS]));
  });

  it("do not change the scenario they started from", () => {
    const before = JSON.stringify(build([]));
    for (const m of SCHEDULE_MUTATIONS) build(m.edits, m.base);
    expect(JSON.stringify(build([]))).toBe(before);
  });
});

describe("the committed schedule case files", () => {
  const committed = loadCases();

  it.each(cases.map((c) => [c.id, c] as const))("%s matches its file (run npm run eval:engine -- --write-schedule-cases after changing a case)", (id, c) => {
    expect(committed.find((x) => x.id === id)).toEqual(c);
    expect(fs.readFileSync(path.join(REPO_ROOT, CASES_DIR, `${id}.json`), "utf8")).toBe(formatCase(c));
  });

  it("hold no schedule file the code does not write", () => {
    const files = fs.readdirSync(path.join(REPO_ROOT, CASES_DIR)).filter((f) => f.startsWith("schedule-"));
    expect(files.sort()).toEqual(cases.map((c) => `${c.id}.json`).sort());
  });
});
