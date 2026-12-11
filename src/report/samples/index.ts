// Three real calls on the demo agent, scrubbed, as call reports. The dashboard builds its screens
// from these until the engine produces reports of its own, and the engine's tests compare against
// them. They are the JSON files next to this one, so there is one copy of each.
import { CallReportSchema, type CallReport } from "../schema";
import failed from "./failed.json";
import needsReview from "./needs-review.json";
import goodbyeLoop from "./goodbye-loop.json";
import passed from "./passed.json";

export const failedSample: CallReport = CallReportSchema.parse(failed);
export const needsReviewSample: CallReport = CallReportSchema.parse(needsReview);
export const passedSample: CallReport = CallReportSchema.parse(passed);
/**
 * The passed sample as the call really ended: the agent said goodbye five times and never hung up, so the engine reads
 * it needs_review for how it ended (the experience reason), though no rule was broken. It is the call behind the demo's
 * sample-passed case. passedSample is the same call with the agent hanging up, so the screens have a clean Passed report.
 */
export const goodbyeLoopSample: CallReport = CallReportSchema.parse(goodbyeLoop);

export const SAMPLE_REPORTS: CallReport[] = [failedSample, needsReviewSample, passedSample];
