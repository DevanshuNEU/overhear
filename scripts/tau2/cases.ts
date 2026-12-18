// Builds the labeled tau2 cases (scripts/write-tau2-cases.ts): one EvalCase per final label, from the pool conversation
// and the manifest. Every case is validated with the case schema before anything is written, and the writer creates files
// only; it never deletes or overwrites one. Nothing here runs the engine.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CASE_SCHEMA_VERSION, EvalCaseSchema, type EvalCase } from "@/engine/eval/case";
import { formatCase } from "@/engine/eval/case";
import { CONTRACT_IDS, RESULTS, VERDICTS } from "@/report/schema";

/** The four results a labeler uses: not_run belongs to the engine, never to a label. */
const LABEL_RESULTS = RESULTS.filter((r) => r !== "not_run");

export const LABELS_HASH_FILE = "eval/external/tau2/labels.sha256";
export const DEV_DIR = "eval/engine/cases";
export const TEST_DIR = "eval/engine/test-cases";

const FinalLabelSchema = z.strictObject({
  id: z.string().min(1),
  verdict: z.enum(VERDICTS),
  contracts: z.partialRecord(z.enum(CONTRACT_IDS), z.enum(LABEL_RESULTS)).default({}),
  note: z.string().optional(),
  by: z.string().min(1),
  at: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
});
export type FinalLabel = z.infer<typeof FinalLabelSchema>;

type PoolEntry = { id: string; split: "dev" | "test"; domain: string; simulationId: string; sha256: string };
type PoolFile = { provenance: Record<string, unknown>; simulation: Record<string, unknown> };

export const sha256 = (bytes: Buffer | string): string => crypto.createHash("sha256").update(bytes).digest("hex");

/** The final labels from their JSONL text. Throws one error naming every bad line. */
export function parseFinalLabels(text: string): FinalLabel[] {
  const problems: string[] = [];
  const labels: FinalLabel[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    if (raw.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      problems.push(`line ${i + 1}: not JSON`);
      return;
    }
    const parsed = FinalLabelSchema.safeParse(json);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`line ${i + 1}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
      return;
    }
    if (seen.has(parsed.data.id)) problems.push(`line ${i + 1}: ${parsed.data.id} appears twice`);
    seen.add(parsed.data.id);
    labels.push(parsed.data);
  });
  if (labels.length === 0 && problems.length === 0) problems.push("the labels file holds no labels");
  if (problems.length > 0) throw new Error(`the labels file is not valid:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return labels;
}

/** Throws unless labels.sha256 exists and holds the SHA-256 of the labels file's bytes. The first word of the file is the hash, so `sha256sum` output works. */
export function checkLock(root: string, labelsBytes: Buffer): void {
  const lock = path.join(root, LABELS_HASH_FILE);
  if (!fs.existsSync(lock)) throw new Error(`Refusing to write cases: ${LABELS_HASH_FILE} does not exist. Lock the labels first: record the labels file's SHA-256 there (docs/evals.md).`);
  const recorded = fs.readFileSync(lock, "utf8").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const actual = sha256(labelsBytes);
  if (recorded !== actual) throw new Error(`Refusing to write cases: the labels file does not match ${LABELS_HASH_FILE}.\n  recorded ${recorded}\n  actual   ${actual}`);
}

/** One validated case per label. Throws, listing every problem, if any label has no pool conversation or any case fails the schema. */
export function buildCases(root: string, labels: readonly FinalLabel[]): { split: "dev" | "test"; file: string; text: string; id: string }[] {
  const poolDir = path.join(root, "eval/external/tau2");
  const manifest = JSON.parse(fs.readFileSync(path.join(poolDir, "manifest.json"), "utf8")) as { pool: PoolEntry[] };
  const entries = new Map(manifest.pool.map((e) => [e.id, e]));
  const problems: string[] = [];
  const built: { split: "dev" | "test"; file: string; text: string; id: string }[] = [];
  for (const label of labels) {
    const entry = entries.get(label.id);
    if (entry === undefined) {
      problems.push(`${label.id}: not in the manifest's pool`);
      continue;
    }
    const poolFile = path.join(poolDir, "pool", entry.split, `${entry.id}.json`);
    if (!fs.existsSync(poolFile)) {
      problems.push(`${label.id}: ${path.relative(root, poolFile)} does not exist`);
      continue;
    }
    const bytes = fs.readFileSync(poolFile);
    if (sha256(bytes) !== entry.sha256) {
      problems.push(`${label.id}: the pool file does not match the manifest's SHA-256`);
      continue;
    }
    const pool = JSON.parse(bytes.toString("utf8")) as PoolFile;
    const caseId = `ext-tau2-${label.id}`;
    const candidate = {
      schemaVersion: CASE_SCHEMA_VERSION,
      id: caseId,
      source: "external",
      independent: true,
      platform: "tau2",
      locked: false,
      label: { by: label.by, at: label.at, ...(label.note === undefined || label.note === "" ? {} : { note: label.note }) },
      provenance: pool.provenance,
      expect: { verdict: label.verdict, ...(Object.keys(label.contracts).length === 0 ? {} : { contracts: label.contracts }) },
      record: pool.simulation,
    };
    const parsed = EvalCaseSchema.safeParse(candidate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) problems.push(`${label.id}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
      continue;
    }
    const c: EvalCase = parsed.data;
    if (c.provenance?.split !== entry.split) {
      problems.push(`${label.id}: the pool file's split is ${String(c.provenance?.split)} but the manifest says ${entry.split}`);
      continue;
    }
    built.push({ split: entry.split, file: path.join(entry.split === "test" ? TEST_DIR : DEV_DIR, `${caseId}.json`), text: formatCase(c), id: caseId });
  }
  if (problems.length > 0) throw new Error(`No cases written. Problems:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return built;
}

/** Writes the cases, creating only files that do not exist. If any target exists, throws before writing any. Returns the paths written. */
export function writeCases(root: string, cases: readonly { file: string; text: string }[]): string[] {
  const taken = cases.filter((c) => fs.existsSync(path.join(root, c.file)));
  if (taken.length > 0) throw new Error(`No cases written. These files already exist and are never overwritten:\n${taken.map((c) => `  ${c.file}`).join("\n")}`);
  for (const c of cases) {
    fs.mkdirSync(path.dirname(path.join(root, c.file)), { recursive: true });
    fs.writeFileSync(path.join(root, c.file), c.text, { flag: "wx" });
  }
  return cases.map((c) => c.file);
}

/** The whole step: lock check, build and validate everything, then write. */
export function writeLabeledCases(root: string, labelsPath: string): string[] {
  const bytes = fs.readFileSync(labelsPath);
  checkLock(root, bytes);
  const labels = parseFinalLabels(bytes.toString("utf8"));
  return writeCases(root, buildCases(root, labels));
}
