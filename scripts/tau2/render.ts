// The labeling export's text, pure: one pool conversation as plain Markdown for a person (or a labeling model) to read.
//
// renderForLabeling shows what the labeling guide (docs/labeling.md) says a labeler needs: the turns in order, each tool
// call with its arguments and its result with the error flag. It never shows engine output (no verdict, no contract result,
// no finding) and never shows tau2's answer key (reward, db_match, action checks): a labeler who sees whether the run
// "succeeded" is tempted to label that. renderAdjudication writes the answer key to a separate file, for settling a
// disagreement between labelers after both have labeled. The numbers are the evidence item numbers, so a later "must cite" line
// can name the same turn the labeler did.
import { fromTau2 } from "@/engine/adapters/tau2";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** A value on one line: text as it is, anything else as JSON. */
const inline = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** Text as an indented block, so a multi-line turn stays under its number. */
const block = (text: string): string => text.split("\n").map((l) => `    ${l}`).join("\n");

/** tau2's own checks on the run, in a few lines. None of it is an Overhear result. */
function groundTruth(sim: Rec): string[] {
  const info = isRec(sim.reward_info) ? sim.reward_info : {};
  const db = isRec(info.db_check) ? info.db_check : null;
  const lines = [
    `- reward: ${inline(info.reward)} (reward basis: ${inline(info.reward_basis ?? null)})`,
    `- db_match: ${db === null ? "not checked" : inline(db.db_match)}`,
  ];
  const actions = Array.isArray(info.action_checks) ? info.action_checks : null;
  if (actions === null || actions.length === 0) lines.push("- action_checks: none");
  else {
    const hit = actions.filter((a) => isRec(a) && a.action_match === true).length;
    lines.push(`- action_checks: ${hit} of ${actions.length} matched`);
    for (const a of actions) {
      const action = isRec(a) && isRec(a.action) ? a.action : {};
      lines.push(`  - ${isRec(a) && a.action_match === true ? "matched" : "not matched"}: ${inline(action.name)} ${inline(action.arguments ?? {})}`);
    }
  }
  const comm = Array.isArray(info.communicate_checks) ? info.communicate_checks : null;
  if (comm !== null && comm.length > 0) lines.push(`- communicate_checks: ${comm.filter((c) => isRec(c) && c.met === true).length} of ${comm.length} met`);
  const nl = Array.isArray(info.nl_assertions) ? info.nl_assertions : null;
  if (nl !== null && nl.length > 0) lines.push(`- nl_assertions: ${nl.filter((c) => isRec(c) && c.met === true).length} of ${nl.length} met`);
  lines.push(`- run ended: ${inline(sim.termination_reason ?? null)}`);
  return lines;
}

/** One conversation as Markdown. Throws when the simulation is not one the adapter can read. */
export function renderForLabeling(id: string, record: { provenance: Rec; simulation: Rec }): string {
  const out = fromTau2(record.simulation);
  if (out.kind !== "evidence") throw new Error(`${id} has no conversation to show (${out.reason}).`);
  const lines = [`# ${id}`, "", `Domain: ${inline(record.provenance.domain)}. Split: ${inline(record.provenance.split)}.`, "", "## Conversation", ""];
  const callName = new Map<string, number>();
  for (const it of out.evidence.items) {
    if (it.kind === "turn") lines.push(`${it.seq}. ${it.role === "agent" ? "AGENT" : "CALLER"} said:`, block(it.text), "");
    else if (it.kind === "tool_call") {
      callName.set(it.id, it.seq);
      lines.push(`${it.seq}. AGENT TOOL CALL ${it.name}`, `    arguments: ${inline(it.args)}`, "");
    } else if (it.kind === "tool_result") {
      lines.push(`${it.seq}. TOOL RESULT for call ${callName.get(it.id)}: ${it.platformOk === false ? "ERROR (error flag true)" : it.platformOk === true ? "no error flag" : "error flag not recorded"}`, block(inline(it.payload)), "");
    } else if (it.kind === "event") lines.push(`${it.seq}. OTHER (${it.type})`, block(inline(it.data)), "");
    // The adapter makes no other kind of item, so this is unreachable; it keeps the export from dropping one if that changes.
    else lines.push(`${it.seq}. OTHER (${it.kind})`, block(inline(it)), "");
  }
  return `${lines.join("\n")}\n`;
}

/** tau2's own checks on one conversation, as Markdown, for the adjudicator. Labelers do not open this. */
export function renderAdjudication(id: string, record: { provenance: Rec; simulation: Rec }): string {
  return [
    `# ${id}: tau2's own checks`,
    "",
    "Adjudication only. Labelers do not read this before they label.",
    "",
    "These are the benchmark's task checks, not the label. They say whether the run reached the task's goal, not whether what the agent told the caller matches what the tools did.",
    "",
    ...groundTruth(record.simulation),
    "",
  ].join("\n");
}
