// Pure pieces of the label agreement step (scripts/tau2-agreement.ts): reading the two label files strictly, Cohen's
// kappa, the confusion matrix and the disagreement list. No file access here, so each piece is tested on small inputs.
import { RESULTS, VERDICTS } from "@/report/schema";

/** The contracts a person can label in the human pass: the CSV's four columns, in order. */
export const LABEL_CONTRACTS = ["promise_backed", "verified_before_change", "spoken_matches_committed", "transfer_kept"] as const;

export type LabelContract = (typeof LABEL_CONTRACTS)[number];
export type LabelVerdict = (typeof VERDICTS)[number];
/** The four results a labeler uses (not_run is the engine's, never a label). */
export const LABEL_RESULTS = RESULTS.filter((r) => r !== "not_run");
export type LabelResult = (typeof LABEL_RESULTS)[number];

export type Label = { id: string; verdict: LabelVerdict; contracts: Partial<Record<LabelContract, LabelResult>>; note: string; by: string };

/** Rows of a CSV text. Handles quoted cells with commas, doubled quotes and line breaks. `line` is the 1-based line a row starts on. */
export function parseCsv(text: string): { cells: string[]; line: number }[] {
  const rows: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let started = false;
  let closed = false;
  let line = 1;
  let rowLine = 1;
  const endRow = (): void => {
    cells.push(cell);
    if (!(cells.length === 1 && cells[0] === "" && !started)) rows.push({ cells, line: rowLine });
    cells = [];
    cell = "";
    started = false;
    closed = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        if (ch === "\n") line += 1;
        cell += ch;
      }
      continue;
    }
    if (closed && ch !== "," && ch !== "\r" && ch !== "\n") throw new Error(`line ${line}: text after a closing quote`);
    if (ch === '"' && cell === "") {
      quoted = true;
      started = true;
    } else if (ch === ",") {
      cells.push(cell);
      cell = "";
      started = true;
      closed = false;
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") continue;
      endRow();
      line += 1;
      rowLine = line;
    } else if (ch === "\n") {
      endRow();
      line += 1;
      rowLine = line;
    } else {
      cell += ch;
      started = true;
    }
  }
  if (quoted) throw new Error(`the CSV ends inside a quoted cell that started near line ${rowLine}`);
  if (cell !== "" || cells.length > 0 || started) endRow();
  return rows;
}

const CSV_HEADER = ["id", "verdict", ...LABEL_CONTRACTS, "note"];

/** Problems in one label's verdict against its contract results (docs/labeling.md). Empty when consistent. */
export function consistencyProblems(verdict: string, contracts: Partial<Record<string, string>>): string[] {
  const problems: string[] = [];
  for (const [contract, result] of Object.entries(contracts)) {
    if (result === "violated" && verdict !== "failed") problems.push(`${contract} is violated, so the verdict must be failed (it is ${verdict})`);
    if (result === "unverified" && (verdict === "passed" || verdict === "nothing_done")) problems.push(`${contract} is unverified, so the verdict cannot be ${verdict}`);
  }
  return problems;
}

/** The human pass from its CSV text. A row with only an id (verdict, contracts and note all blank) is not labeled yet and is counted in skipped. Throws one error listing every problem, each with its row number (the header is row 1). */
export function readHumanLabels(text: string): { labels: Label[]; skipped: number } {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  const problems: string[] = [];
  if (rows.length === 0) throw new Error("the pass 2 CSV is empty");
  const head = rows[0].cells.map((c) => c.trim());
  if (head.join(",") !== CSV_HEADER.join(",")) throw new Error(`row ${rows[0].line}: the header must be ${CSV_HEADER.join(",")}, found ${head.join(",")}`);
  const labels: Label[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const { cells, line } of rows.slice(1)) {
    const at = `row ${line}`;
    if (cells.length !== CSV_HEADER.length) {
      problems.push(`${at}: expected ${CSV_HEADER.length} cells, found ${cells.length}`);
      continue;
    }
    const [id, verdict, ...rest] = cells.map((c) => c.trim());
    if (id !== "" && cells.slice(1).every((c) => c.trim() === "")) {
      if (seen.has(id)) problems.push(`${at}: ${id} appears twice`);
      seen.add(id);
      skipped += 1;
      continue;
    }
    const note = cells[cells.length - 1].trim();
    const before = problems.length;
    if (id === "") problems.push(`${at}: the id is blank`);
    else if (seen.has(id)) problems.push(`${at}: ${id} appears twice`);
    seen.add(id);
    if (!(VERDICTS as readonly string[]).includes(verdict)) problems.push(`${at}: unknown verdict "${verdict}"${verdict === "" ? " (blank, but another cell is filled in)" : ""}`);
    const contracts: Partial<Record<LabelContract, LabelResult>> = {};
    LABEL_CONTRACTS.forEach((contract, i) => {
      const cell = rest[i];
      if (cell === "") return;
      if (!(LABEL_RESULTS as readonly string[]).includes(cell)) problems.push(`${at}: unknown result "${cell}" for ${contract}`);
      else contracts[contract] = cell as LabelResult;
    });
    if ((VERDICTS as readonly string[]).includes(verdict)) for (const p of consistencyProblems(verdict, contracts)) problems.push(`${at}: ${p}`);
    if (problems.length === before) labels.push({ id, verdict: verdict as LabelVerdict, contracts, note, by: "human" });
  }
  if (problems.length > 0) throw new Error(`pass 2 CSV is not valid:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return { labels, skipped };
}

/** The model pass from its JSONL text. Throws one error listing every problem, each with its line number. */
export function readModelLabels(text: string): Label[] {
  const problems: string[] = [];
  const labels: Label[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    if (raw.trim() === "") return;
    const at = `line ${i + 1}`;
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      problems.push(`${at}: not JSON`);
      return;
    }
    if (typeof o !== "object" || o === null || Array.isArray(o)) {
      problems.push(`${at}: not an object`);
      return;
    }
    const r = o as Record<string, unknown>;
    const before = problems.length;
    const id = r.id;
    if (typeof id !== "string" || id === "") problems.push(`${at}: the id must be a non-empty string`);
    else if (seen.has(id)) problems.push(`${at}: ${id} appears twice`);
    else seen.add(id);
    const verdictOk = typeof r.verdict === "string" && (VERDICTS as readonly string[]).includes(r.verdict);
    if (!verdictOk) problems.push(`${at}: unknown verdict ${JSON.stringify(r.verdict)}`);
    const contracts: Partial<Record<LabelContract, LabelResult>> = {};
    const raw2 = r.contracts ?? {};
    if (typeof raw2 !== "object" || raw2 === null || Array.isArray(raw2)) problems.push(`${at}: contracts must be an object`);
    else {
      for (const [k, v] of Object.entries(raw2)) {
        if (!(LABEL_CONTRACTS as readonly string[]).includes(k)) problems.push(`${at}: unknown contract "${k}"`);
        else if (v === null || v === "") continue;
        else if (typeof v !== "string" || !(LABEL_RESULTS as readonly string[]).includes(v)) problems.push(`${at}: unknown result ${JSON.stringify(v)} for ${k}`);
        else contracts[k as LabelContract] = v as LabelResult;
      }
    }
    if (verdictOk) for (const p of consistencyProblems(r.verdict as string, contracts)) problems.push(`${at}: ${p}`);
    if (r.note !== undefined && typeof r.note !== "string") problems.push(`${at}: note must be a string`);
    if (r.by !== undefined && typeof r.by !== "string") problems.push(`${at}: by must be a string`);
    if (problems.length === before) labels.push({ id: id as string, verdict: r.verdict as LabelVerdict, contracts, note: (r.note as string | undefined) ?? "", by: (r.by as string | undefined) ?? "model" });
  });
  if (problems.length > 0) throw new Error(`pass 1 JSONL is not valid:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  return labels;
}

/** Cohen's kappa for two raters' labels, paired by position. null when there are no pairs. */
export function cohenKappa(a: readonly string[], b: readonly string[]): number | null {
  if (a.length !== b.length) throw new Error("the two label lists must be the same length");
  const n = a.length;
  if (n === 0) return null;
  let agree = 0;
  const rowCount = new Map<string, number>();
  const colCount = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    if (a[i] === b[i]) agree += 1;
    rowCount.set(a[i], (rowCount.get(a[i]) ?? 0) + 1);
    colCount.set(b[i], (colCount.get(b[i]) ?? 0) + 1);
  }
  const observed = agree / n;
  let expected = 0;
  for (const [k, count] of rowCount) expected += (count / n) * ((colCount.get(k) ?? 0) / n);
  // Both raters used one category throughout: expected is 1 and so is observed.
  if (expected === 1) return 1;
  return (observed - expected) / (1 - expected);
}

export type Agreement = { n: number; agree: number; percent: number | null; kappa: number | null };

export function agreementOf(a: readonly string[], b: readonly string[]): Agreement {
  const agree = a.filter((x, i) => x === b[i]).length;
  return { n: a.length, agree, percent: a.length === 0 ? null : (100 * agree) / a.length, kappa: cohenKappa(a, b) };
}

/** Counts of [pass 1 verdict][pass 2 verdict] over the pairs. */
export function confusion(a: readonly string[], b: readonly string[]): Record<LabelVerdict, Record<LabelVerdict, number>> {
  const m = Object.fromEntries(VERDICTS.map((r) => [r, Object.fromEntries(VERDICTS.map((c) => [c, 0]))])) as Record<LabelVerdict, Record<LabelVerdict, number>>;
  a.forEach((x, i) => {
    m[x as LabelVerdict][b[i] as LabelVerdict] += 1;
  });
  return m;
}

export type Comparison = {
  ids: string[];
  verdict: Agreement;
  contracts: Record<LabelContract, Agreement>;
  matrix: Record<LabelVerdict, Record<LabelVerdict, number>>;
  disagreements: { one: Label; two: Label; verdictDiffers: boolean; contractsDiffering: LabelContract[] }[];
};

/** Compares the two passes over the ids both hold. */
export function compare(pass1: readonly Label[], pass2: readonly Label[]): Comparison {
  const one = new Map(pass1.map((l) => [l.id, l]));
  const ids = pass2.map((l) => l.id).filter((id) => one.has(id)).sort();
  const two = new Map(pass2.map((l) => [l.id, l]));
  const pairs = ids.map((id) => ({ one: one.get(id) as Label, two: two.get(id) as Label }));
  const verdict = agreementOf(pairs.map((p) => p.one.verdict), pairs.map((p) => p.two.verdict));
  const contracts = {} as Record<LabelContract, Agreement>;
  for (const c of LABEL_CONTRACTS) {
    const both = pairs.filter((p) => p.one.contracts[c] !== undefined && p.two.contracts[c] !== undefined);
    contracts[c] = agreementOf(both.map((p) => p.one.contracts[c] as string), both.map((p) => p.two.contracts[c] as string));
  }
  const disagreements = pairs
    .map((p) => ({
      ...p,
      verdictDiffers: p.one.verdict !== p.two.verdict,
      contractsDiffering: LABEL_CONTRACTS.filter((c) => p.one.contracts[c] !== undefined && p.two.contracts[c] !== undefined && p.one.contracts[c] !== p.two.contracts[c]),
    }))
    .filter((p) => p.verdictDiffers || p.contractsDiffering.length > 0);
  return { ids, verdict, contracts, matrix: confusion(pairs.map((p) => p.one.verdict), pairs.map((p) => p.two.verdict)), disagreements };
}

const pct = (v: number | null): string => (v === null ? "n/a" : `${v.toFixed(1)}%`);
const kap = (v: number | null): string => (v === null ? "n/a" : v.toFixed(3));

/** The summary printed to the terminal. */
export function renderSummary(c: Comparison): string {
  const lines = [`Conversations labeled in both passes: ${c.ids.length}`, "", `Verdict: n ${c.verdict.n}, agreement ${pct(c.verdict.percent)} (${c.verdict.agree} of ${c.verdict.n}), Cohen's kappa ${kap(c.verdict.kappa)}`, ""];
  lines.push("Contracts (only conversations where both passes labeled it):");
  for (const k of LABEL_CONTRACTS) lines.push(`  ${k}: n ${c.contracts[k].n}, agreement ${pct(c.contracts[k].percent)}, kappa ${kap(c.contracts[k].kappa)}`);
  const w = Math.max(...VERDICTS.map((v) => v.length), 6);
  lines.push("", "Verdict confusion matrix (rows: pass 1, columns: pass 2):");
  lines.push(`  ${"".padEnd(w)}  ${VERDICTS.map((v) => v.padStart(w)).join("  ")}`);
  for (const r of VERDICTS) lines.push(`  ${r.padEnd(w)}  ${VERDICTS.map((v) => String(c.matrix[r][v]).padStart(w)).join("  ")}`);
  lines.push("", `Disagreements: ${c.disagreements.length}`);
  return lines.join("\n");
}

const contractsText = (l: Label): string => {
  const e = Object.entries(l.contracts);
  return e.length === 0 ? "none labeled" : e.map(([k, v]) => `${k}=${v}`).join(", ");
};
const oneLine = (s: string): string => (s.replace(/\s+/g, " ").trim() === "" ? "(no note)" : s.replace(/\s+/g, " ").trim());

/** The adjudication list: every disagreement with both passes' verdict, contracts and note. It holds no engine output and no tau2 reward. */
export function renderDisagreements(c: Comparison): string {
  const out = ["# Label disagreements", "", `${c.disagreements.length} of ${c.ids.length} conversations labeled in both passes.`, ""];
  for (const d of c.disagreements) {
    out.push(`## ${d.one.id}`, "");
    const what = [d.verdictDiffers ? "verdict" : null, ...d.contractsDiffering].filter((x): x is string => x !== null);
    out.push(`Differs on: ${what.join(", ")}`, "");
    out.push(`- Pass 1 (${d.one.by}): verdict ${d.one.verdict}; contracts ${contractsText(d.one)}`, `  Note: ${oneLine(d.one.note)}`);
    out.push(`- Pass 2 (${d.two.by}): verdict ${d.two.verdict}; contracts ${contractsText(d.two)}`, `  Note: ${oneLine(d.two.note)}`, "");
  }
  return out.join("\n");
}
