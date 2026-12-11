// The call experience checks, registered. Adding a check is one line in CHECKS; the runner takes them in
// EXPERIENCE_CHECKS order. Which problems change the verdict: agent_ends_call and error_handled problems put a call
// that would pass (or read nothing_done) in needs_review, with an "experience" reason (verdict.ts); spoken_format
// problems never change the verdict. A violated contract still reads failed. The checks themselves only report.
import type { Evidence, ExperienceCheckId, ExperienceProblem } from "@/report/schema";
import { buildExperience, type ExperienceCheck, type ExperienceContext } from "./common";
import { agentEndsCall } from "./ends-call";
import { errorHandled } from "./error-handled";
import { spokenFormat } from "./spoken-format";

/** The checks built, one per EXPERIENCE_CHECKS id. A check with no entry is left out of ran. */
const CHECKS: Partial<Record<ExperienceCheckId, ExperienceCheck>> = {
  agent_ends_call: agentEndsCall,
  error_handled: errorHandled,
  spoken_format: spokenFormat,
};

/** The report's experience for one call: which checks ran and what they found. */
export function runExperience(ev: Evidence, ctx: ExperienceContext): { ran: ExperienceCheckId[]; problems: ExperienceProblem[] } {
  return buildExperience(CHECKS, ev, ctx);
}
