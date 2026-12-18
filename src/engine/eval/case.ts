// The eval case: one raw call record plus what the engine should say about it. It is the one format for three
// writers: the hand-labeled cases in eval/engine/cases/ today, the product's "pin this call as a regression test"
// later (a pinned call is a case the user labeled), and an M2 converter for outside data such as tau-bench.
// The runner (run.ts) reads only this shape, so a new writer needs no new runner.
//
// The schema is strict on purpose: a typo in a key, an unknown contract or a verdict that contradicts its own
// contract results fails loudly when the case is read, never quietly as a wrong measurement.
import { z } from "zod";
import { CONTRACT_IDS, EXPERIENCE_CHECKS, PolicySchema, RESULTS, ScheduleProvidersSchema, ScheduleReadItemSchema, VERDICTS } from "@/report/schema";
import { compactJson } from "./json";

export const CASE_SCHEMA_VERSION = 1;

/**
 * The agent id the eval runs as the demo agent. A case whose record carries this agent_id gets the demo's preset by id,
 * the strict reading; a record with no agent id gets it only by the shape of its results, which is a guess.
 */
export const EVAL_DEMO_AGENT_ID = "agent_eval_demo";

/**
 * Where a case came from. real: a call that happened, scrubbed. mutation: a programmatic edit of another case,
 * named in derivedFrom. external: converted from data someone else built, such as a public benchmark. generated:
 * the output of a platform's own library, run from a script we wrote: not a real call, not a mutation, not someone
 * else's data, so never independent.
 */
export const CASE_SOURCES = ["real", "mutation", "external", "generated"] as const;

/** Platforms whose raw records the engine reads. */
export const CASE_PLATFORMS = ["retell", "livekit", "tau2"] as const;

/** The two halves of the external data: dev is read freely while the engine is tuned, test is locked and shown only in aggregate. */
export const CASE_SPLITS = ["dev", "test"] as const;

export type CaseSplit = (typeof CASE_SPLITS)[number];

/** Lowercase words and digits joined by hyphens, such as "sample-failed" or "mut-drop-success-001". */
const CASE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** True for a time zone Intl knows by name. Mirrors the report schema's check, with a named locale (purity). */
function isTimeZone(zone: string): boolean {
  if (zone === "" || /^[+-]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const Contract = z.enum(CONTRACT_IDS);

/** What a person kept for a call experience check: the engine must report a problem, or must stay clean. */
export const EXPERIENCE_EXPECTS = ["problem", "clean"] as const;

export type ExperienceExpect = (typeof EXPERIENCE_EXPECTS)[number];

/** The longest note a pinned call carries. */
export const PIN_NOTE_MAX = 280;

/** Platform call and agent ids: letters, digits, hyphens and underscores. Copied from the pull side to keep the engine pure. */
const PLATFORM_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A pin file is untrusted text that is printed to terminals and logs, so its free-form fields get narrow shapes. */
const AGENT_VERSION = /^[0-9A-Za-z._-]{1,64}$/;
const PINNED_WITH = /^[0-9A-Za-z.+-]{1,64}$/;

/**
 * What a pinned call's note may not contain: C0 and C1 controls (newlines and escape sequences included), DEL, the
 * Unicode line and paragraph separators, and invisible format characters: zero-width and direction marks
 * (U+200B to U+200F), bidi embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069), the byte order
 * mark and the tag characters. A bidi override can reorder a printed note in a terminal.
 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u{200B}-\u{200F}\u{2028}-\u{202E}\u{2066}-\u{2069}\u{FEFF}\u{E0000}-\u{E007F}]/u;

/**
 * Where a pinned call came from: the call and agent it was pinned from, the Overhear version that read it, and
 * for a fix pin (a passing call of the same scenario) the id of the pinned case it fixes.
 */
const PinSchema = z.strictObject({
  callId: z.string().regex(PLATFORM_ID, "must be letters, digits, hyphens and underscores"),
  agentId: z.string().regex(PLATFORM_ID, "must be letters, digits, hyphens and underscores"),
  agentVersion: z.string().regex(AGENT_VERSION, "must be letters, digits, dots, hyphens and underscores, at most 64").nullable(),
  pinnedWith: z.string().regex(PINNED_WITH, "must be a version: letters, digits, dots, plus and hyphen, at most 64"),
  fixes: z.string().regex(CASE_ID).optional(),
});

/**
 * Where an external case came from: the repo and the exact commit, the file in it and the simulation in that file, the
 * licence it was published under, and the split the case belongs to. A case from a benchmark must be traceable to one
 * published conversation, so each of these is required and the commit is a full hash. domain names the benchmark's
 * own domain (tau2-bench: airline or retail).
 */
const ProvenanceSchema = z.strictObject({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name"),
  commit: z.string().regex(/^[0-9a-f]{40}$/, "must be a full 40-character commit hash"),
  file: z.string().min(1),
  simulationId: z.string().min(1),
  license: z.string().min(1),
  domain: z.string().regex(CASE_ID, "must be lowercase words and digits joined by hyphens").optional(),
  split: z.enum(CASE_SPLITS).optional(),
});

const ExpectSchema = z
  .strictObject({
    verdict: z.enum(VERDICTS),
    // Only what a person checked. A contract left out is not scored for agreement.
    contracts: z.partialRecord(Contract, z.enum(RESULTS)).optional(),
    // Turns and tool items the contract's findings must cite (said, did or asked), by evidence seq.
    mustCite: z.array(z.strictObject({ contract: Contract, seqs: z.array(z.number().int().positive()).min(1) })).optional(),
    // Only the call experience checks a person kept. A check left out is not scored.
    experience: z.partialRecord(z.enum(EXPERIENCE_CHECKS), z.enum(EXPERIENCE_EXPECTS)).optional(),
  })
  .superRefine((e, ctx) => {
    const results = Object.entries(e.contracts ?? {});
    // Spec 6.6: any violated contract makes the call failed; any unverified one keeps it from passed.
    for (const [contract, result] of results) {
      if (result === "violated" && e.verdict !== "failed") {
        ctx.addIssue({ code: "custom", path: ["contracts", contract], message: `${contract} is violated, so the verdict must be failed` });
      }
      if (result === "unverified" && (e.verdict === "passed" || e.verdict === "nothing_done")) {
        ctx.addIssue({ code: "custom", path: ["contracts", contract], message: `${contract} is unverified, so the verdict cannot be ${e.verdict}` });
      }
    }
    (e.mustCite ?? []).forEach((m, i) => {
      const result = e.contracts?.[m.contract];
      if (result === "not_applicable" || result === "not_run") {
        ctx.addIssue({ code: "custom", path: ["mustCite", i], message: `${m.contract} is expected ${result}, so it has no findings to cite` });
      }
    });
  });

const ScheduleBlock = z.strictObject({
  reads: z.array(ScheduleReadItemSchema.omit({ seq: true })),
  asOf: z.iso.datetime({ offset: true }),
  // The practice's provider list as it was read, for a case that checks the provider the agent named. Absent: not checked.
  providers: ScheduleProvidersSchema.optional(),
  policy: PolicySchema.optional(),
});

export const EvalCaseSchema = z
  .strictObject({
    schemaVersion: z.literal(CASE_SCHEMA_VERSION),
    id: z.string().regex(CASE_ID, "must be lowercase words and digits joined by hyphens"),
    source: z.enum(CASE_SOURCES),
    // True only for data we did not build (spec 9). Independent and constructed cases are never pooled.
    independent: z.boolean(),
    platform: z.enum(CASE_PLATFORMS),
    // A locked case's expected verdict is a promise: CI fails when the engine's verdict differs from it, so the
    // verdict can only change in a pull request that edits this file and says why in label.note.
    locked: z.boolean(),
    // Who decided the truth, and when (a date, or a date and time).
    label: z.strictObject({
      by: z.string().min(1),
      at: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
      note: z.string().min(1).optional(),
    }),
    // For a mutation: the id of the case it was made from.
    derivedFrom: z.string().regex(CASE_ID).optional(),
    // The time zone the engine reads spoken times in when the agent's policy names none. Default UTC.
    tz: z.string().refine(isTimeZone, "must be an IANA time zone, such as UTC or America/New_York").optional(),
    // Present only on a call a person pinned as a regression test (see docs/evals.md).
    pin: PinSchema.optional(),
    // Present only on an external case: which published conversation it is (see docs/evals.md).
    provenance: ProvenanceSchema.optional(),
    expect: ExpectSchema,
    // What the practice schedule showed, for a case that checks booked_on_schedule (OVE-114). reads are the report's
    // schedule_read items without their seq; asOf is the instant the call is judged at, as an ISO string. policy says
    // how to read the schedule (recordId paths, policy.schedule): the engine refuses reads without it.
    schedule: ScheduleBlock.optional(),
    // The raw platform record, scrubbed, exactly as the platform's API returns it (Retell: GET /v2/get-call; LiveKit: SessionReport.to_dict()).
    record: z.record(z.string(), z.unknown()),
  })
  .superRefine((c, ctx) => {
    if (c.source === "mutation" && c.derivedFrom === undefined) {
      ctx.addIssue({ code: "custom", path: ["derivedFrom"], message: "a mutation must name its parent case" });
    }
    if (c.source !== "mutation" && c.derivedFrom !== undefined) {
      ctx.addIssue({ code: "custom", path: ["derivedFrom"], message: "only a mutation has a derivedFrom" });
    }
    if (c.source === "mutation" && c.independent) {
      ctx.addIssue({ code: "custom", path: ["independent"], message: "a mutation is data we built, so it is never independent" });
    }
    if (c.source === "generated" && c.independent) {
      ctx.addIssue({ code: "custom", path: ["independent"], message: "a generated case comes from a script we wrote, so it is never independent" });
    }
    if (c.provenance !== undefined && c.source !== "external") {
      ctx.addIssue({ code: "custom", path: ["provenance"], message: "only an external case has a provenance" });
    }
    // A locked test case would print its expected and actual verdict in CI when the engine changed, which opens the test split.
    if (c.provenance?.split === "test" && c.locked) {
      ctx.addIssue({ code: "custom", path: ["locked"], message: "a test-split case is never locked: a broken lock would print its verdict" });
    }
    if (c.platform === "tau2") {
      const need = (ok: boolean, path: string, message: string): void => {
        if (!ok) ctx.addIssue({ code: "custom", path: [path], message });
      };
      need(c.source === "external", "source", "a tau2-bench case is data someone else built, so its source must be external");
      need(c.independent, "independent", "a tau2-bench case is data we did not build, so it must be independent");
      need(c.provenance !== undefined, "provenance", "a tau2-bench case must name the commit, file and simulation it was taken out of");
      need(c.pin === undefined, "pin", "a tau2-bench case is never a pinned call");
      if (c.provenance !== undefined) {
        need(c.provenance.split !== undefined, "provenance", "a tau2-bench case must say whether it is in the dev or the test split");
        need(c.record.id === c.provenance.simulationId, "record", "the record's id must equal provenance.simulationId");
      }
    }
    if (c.pin !== undefined) {
      const need = (ok: boolean, path: string, message: string): void => {
        if (!ok) ctx.addIssue({ code: "custom", path: [path], message });
      };
      need(c.tz !== undefined, "tz", "a pinned call needs the time zone it was pinned in");
      need(c.source === "real", "source", "a pinned call is a real call, so its source must be real");
      need(c.locked, "locked", "a pinned call must be locked, or a changed reading would not fail");
      need(!c.independent, "independent", "a pinned call is never independent");
      const note = c.label.note;
      if (note !== undefined && (note.length > PIN_NOTE_MAX || CONTROL_CHARS.test(note))) {
        ctx.addIssue({ code: "custom", path: ["label", "note"], message: `a pinned call's note is one line of plain text, at most ${PIN_NOTE_MAX} characters` });
      }
      if (c.label.by !== "you") {
        ctx.addIssue({ code: "custom", path: ["label", "by"], message: "a pinned call is labeled by you" });
      }
      need(c.platform === "retell", "platform", "a pinned call is a Retell call");
      if (c.pin.fixes === c.id) {
        ctx.addIssue({ code: "custom", path: ["pin", "fixes"], message: "a fix pin cannot fix itself" });
      }
      // The pin's claim about where the call came from must match the record it carries.
      if (c.record.call_id !== c.pin.callId) {
        ctx.addIssue({ code: "custom", path: ["record", "call_id"], message: "the record's call_id must equal pin.callId" });
      }
      if (c.record.agent_id !== undefined && c.record.agent_id !== c.pin.agentId) {
        ctx.addIssue({ code: "custom", path: ["record", "agent_id"], message: "the record's agent_id must equal pin.agentId" });
      }
    }
  });

export type EvalCase = z.infer<typeof EvalCaseSchema>;
export type CaseSource = (typeof CASE_SOURCES)[number];

/** The case, typed, when it validates; otherwise throws with where it came from and every problem on its own line. */
export function parseCase(raw: unknown, where = "case"): EvalCase {
  const parsed = EvalCaseSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new Error(`${where} is not a valid eval case:\n${issues.join("\n")}`);
}

/** The order a case file's top-level keys are written in: who and what first, the long record last. */
const KEY_ORDER: readonly string[] = ["schemaVersion", "id", "source", "independent", "platform", "locked", "label", "pin", "provenance", "derivedFrom", "tz", "expect", "schedule"];
const order = (key: string): number => (key === "record" ? KEY_ORDER.length + 1 : KEY_ORDER.includes(key) ? KEY_ORDER.indexOf(key) : KEY_ORDER.length);

/**
 * A case as the text of its file. Every writer uses this, so the files read the same and a diff shows the line
 * that changed: one transcript item, one tool call, one label field, rather than one word per line.
 */
export function formatCase(c: EvalCase): string {
  // A key added to the schema but not to KEY_ORDER still gets written, just before the record.
  const keys = Object.keys(c).sort((a, b) => order(a) - order(b));
  return compactJson(Object.fromEntries(keys.map((k) => [k, c[k as keyof EvalCase]])));
}

/** Problems that span cases: duplicate ids, and mutations whose parent is not among them. Empty when none. */
export function checkCaseSet(cases: readonly EvalCase[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) problems.push(`two cases have the id ${c.id}`);
    ids.add(c.id);
  }
  for (const c of cases) {
    if (c.derivedFrom !== undefined && !ids.has(c.derivedFrom)) problems.push(`${c.id} is derived from ${c.derivedFrom}, which is not a case`);
  }
  return problems;
}
