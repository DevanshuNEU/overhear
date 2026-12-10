// Which records to look up on the practice schedule: one per booking (or hold) tool result that worked and carries a
// record id. The CLI, the demo and the lifecycle all call readsNeeded, read each ref from the schedule, and hand the
// reads back to the engine, so the rule for "what to read" lives in one place. Pure: evidence and policy in, a list out.
import type { Evidence, Policy } from "@/report/schema";
import { toolCalls, type ToolUse } from "./committed";
import { readPath } from "./paths";
import { toolPolicy, type ToolPolicy } from "./policy";
import { resolveOk } from "./resolve-ok";

/** One lookup to make: the tool result that carried the id (a schedule read's forSeq) and the id itself. */
export interface ReadNeeded {
  forSeq: number;
  ref: string;
}

/** The report's Token shape for an id: letters, digits and _ . : -, at most 64. Anything else could not be stored. */
const TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** True for a tool the policy marks as one that books a slot or holds one. */
export function isBookOrHold(tool: ToolPolicy | undefined): boolean {
  return tool !== undefined && (tool.kind === "book" || tool.hold === true);
}

/**
 * The id a tool call's result gave, read at the tool's recordId path. A string that is a valid token, or a whole
 * number (Open Dental's AptNum), becomes the id as a string. Anything else (nothing, an empty string, a list, an
 * object, a fraction, a placeholder with spaces) is no id, so null.
 */
export function recordRef(policy: Policy, use: Pick<ToolUse, "tool" | "args" | "result">): string | null {
  const path = toolPolicy(policy, use.tool)?.recordId;
  if (path === undefined) return null;
  const value = readPath(path, { args: use.args, result: use.result });
  const ref = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof ref === "string" && TOKEN.test(ref) ? ref : null;
}

/**
 * The records to read: for each booking or hold tool call whose result came back and worked, the result's seq and the
 * id at the tool's recordId path, in the order the calls were made. A tool with no recordId path, a result with no
 * value there, and a call that failed or has no settled success are left out: there is nothing to look up, and
 * the contract says so on its own. Success is settled the way the engine settles it (resolveOk), so a raw adapted
 * record can be passed. Throws InputError for a malformed policy path.
 */
export function readsNeeded(evidence: Evidence, policy: Policy): ReadNeeded[] {
  const settled = resolveOk(evidence, policy);
  return toolCalls(settled, policy, "change").flatMap((use): ReadNeeded[] => {
    if (!isBookOrHold(toolPolicy(policy, use.tool)) || use.ok !== true || use.resultSeq === null) return [];
    const ref = recordRef(policy, use);
    return ref === null ? [] : [{ forSeq: use.resultSeq, ref }];
  });
}
