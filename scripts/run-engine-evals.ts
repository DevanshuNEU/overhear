// npm run eval:engine: runs every case in eval/engine/cases/ through the engine and writes
// eval/engine-report.json and eval/engine-report.md. Both are committed; a test fails when they are stale.
//
// --write-sample-cases first rewrites the three sample cases from src/report/samples (testing/sample-cases.ts).
// --write-mutation-cases rewrites the mutation cases from the three samples (testing/mutations.ts) and from the real Open
// Dental call (testing/real-od-mutations.ts). Run it after the samples or the mutations change; it writes the samples first when both flags are given.
//
// --write-schedule-cases rewrites the schedule cases (testing/schedule-mutations.ts, OVE-115).
//
// --reveal-test runs the engine on the locked test split and shows its aggregate numbers. It refuses to run unless the
// labels file's SHA-256 is recorded (eval/external/tau2/labels.sha256), needs --reason "<why>", and appends one line to
// eval/test-reveals.log. Without it the engine is never run on a test case (docs/evals.md, "Revealing the test split").
//
// It exits 0 when cases fail: the report says so, and CI gates on the tests (locks, freshness), not on this.
import fs from "node:fs";
import path from "node:path";
import { engine, engineLabel } from "@/engine/eval/engine";
import { mutationCases } from "@/engine/testing/mutations";
import { realOdMutationCases } from "@/engine/testing/real-od-mutations";
import { sampleCases } from "@/engine/testing/sample-cases";
import { scheduleCases } from "@/engine/testing/schedule-mutations";
import { CASES_DIR, REPORT_JSON, REPORT_MD, REPO_ROOT, checkReveal, freshReport, logReveal, writeCase } from "./engine-evals/io";

const argValue = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

try {
  if (process.argv.includes("--write-sample-cases")) {
    for (const c of sampleCases()) writeCase(c);
    console.log("wrote the sample cases");
  }
  if (process.argv.includes("--write-mutation-cases")) {
    // Only mut- files go, so a renamed or removed mutation leaves no stale case behind.
    const dir = path.join(REPO_ROOT, CASES_DIR);
    for (const f of fs.readdirSync(dir)) if (f.startsWith("mut-")) fs.rmSync(path.join(dir, f));
    for (const c of [...mutationCases(), ...realOdMutationCases()]) writeCase(c);
    console.log("wrote the mutation cases");
  }
  if (process.argv.includes("--write-schedule-cases")) {
    const dir = path.join(REPO_ROOT, CASES_DIR);
    for (const f of fs.readdirSync(dir)) if (f.startsWith("schedule-")) fs.rmSync(path.join(dir, f));
    for (const c of scheduleCases()) writeCase(c);
    console.log("wrote the schedule cases");
  }
  const reveal = process.argv.includes("--reveal-test");
  if (reveal) checkReveal(REPO_ROOT, argValue("--reason"));
  const { report, json, md } = freshReport(engine, engineLabel(engine), REPO_ROOT, reveal);
  if (reveal) logReveal(REPO_ROOT, report.inputs.fingerprint, argValue("--reason") as string);
  fs.writeFileSync(path.join(REPO_ROOT, REPORT_JSON), json);
  fs.writeFileSync(path.join(REPO_ROOT, REPORT_MD), md);
  const passing = report.cases.filter((c) => c.pass).length;
  console.log(`engine eval: ${passing} of ${report.cases.length} cases passing. Engine: ${report.engine}.`);
  console.log(`wrote ${REPORT_JSON} and ${REPORT_MD}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
