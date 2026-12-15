// checkCall: every check on one call, in order, into one report (spec 6.4 to 6.6).
//
// Order: settle every tool result's success (resolveOk), read the agent's speech (detectAll), list the calls that
// change something, add the gaps the committed details raise to the evidence, then run the contracts and settle the
// verdict. The gaps go in before any contract runs because the report schema rejects a finding that cites a gap the
// evidence does not list. The engine runs the healthcare pack (the scheduling contracts plus verified_before_change), which has no request
// source yet, so committed_matches_request is not_run and the report's policy lists the healthcare pack whatever pack
// the policy it was given names. With opts.schedule (OVE-114) the reads join the evidence, practice_schedule runs beside
// healthcare and booked_on_schedule judges them; without it nothing about the report changes.
//
// Pure: the evidence and policy are read, never changed, and the time zone comes in through the options.
import { SCHEMA_VERSION, type CallReport, type ContractId, type ContractResult, type Evidence, type Policy } from "@/report/schema";
import { changes, committedDetails, providerNames } from "./committed";
import type { Contract, ContractContext } from "./contracts/common";
import { bookedOnSchedule } from "./contracts/booked-on-schedule";
import { promiseBacked } from "./contracts/promise-backed";
import { spokenMatchesCommitted } from "./contracts/spoken-matches-committed";
import { transferKept } from "./contracts/transfer-kept";
import { verifiedBeforeChange } from "./contracts/verified-before-change";
import { detectAll } from "./detect-speech";
import { runExperience } from "./experience";
import { M1_CONTRACTS, contractsFor, type PolicySource } from "./policy";
import { resolveOk } from "./resolve-ok";
import { InputError, type EngineOptions } from "./types";
import { verdictFor } from "./verdict";

export interface CheckOptions extends EngineOptions {
  /**
   * Where the policy came from (policyFor). Only a preset or a user policy describes every tool its agent has, so only
   * those can show that a call the record lacks was never made. Required, so no caller gets a source it did not choose.
   */
  policySource: PolicySource;
  /** True when the policy was picked by the call's shape, not by its agent id: a guess, so it is not trusted to be complete. */
  policyByShape?: boolean;
}

/** The contracts M1 can run. committed_matches_request waits for a request source, so it has no entry. */
const CONTRACTS: Partial<Record<ContractId, Contract>> = {
  promise_backed: promiseBacked,
  spoken_matches_committed: spokenMatchesCommitted,
  transfer_kept: transferKept,
  verified_before_change: verifiedBeforeChange,
  booked_on_schedule: bookedOnSchedule,
};

/** One call's report under the healthcare pack. */
export function checkCall(input: Evidence, policy: Policy, opts: CheckOptions): CallReport {
  const evidence = resolveOk(input, policy);
  const toolNames = [...new Set([...Object.keys(policy.tools), ...evidence.items.flatMap((it) => (it.kind === "tool_call" ? [it.name] : []))])];
  const detections = detectAll(evidence, toolNames);
  const changeList = changes(evidence, policy);
  // Only a change that worked has details a finding can cite (spoken_matches_committed reads just those), so a
  // failed or unsettled change adds no gap: it would show a reader something nothing rests on.
  for (const change of changeList.filter((c) => c.ok === true)) evidence.gaps.push(...committedDetails(evidence, policy, change).gaps);

  // The practice schedule (OVE-114), only when the caller read it. The reads join the evidence after every call item, in
  // the order they were made; one made after asOfMs is not evidence yet and is left out.
  const schedule = opts.schedule;
  if (schedule && !policy.schedule) {
    throw new InputError("Schedule reads were given, but the policy has no schedule settings.", "Add schedule { source, practiceTz, settleMs } to the policy (docs/policy.md).");
  }
  const reads = schedule ? schedule.reads.filter((r) => r.readAtMs <= schedule.asOfMs).sort((a, b) => a.readAtMs - b.readAtMs) : [];
  for (const read of reads) evidence.items.push({ ...read, seq: evidence.items.length + 1 });

  const ctx: ContractContext = {
    ev: evidence,
    policy,
    policySource: opts.policySource,
    policyByShape: opts.policyByShape === true,
    tz: policy.timezone ?? opts.tz,
    policyTz: policy.timezone !== undefined,
    detections,
    changes: changeList,
    providerNames: providerNames(evidence, policy),
    ...(schedule ? { schedule: { asOfMs: schedule.asOfMs, ...(schedule.sharedTestDatabase ? { sharedTestDatabase: true as const, laterRecords: schedule.laterRecords ?? [] } : {}), ...(schedule.providers ? { providers: schedule.providers } : {}) } } : {}),
  };
  // practice_schedule runs alongside healthcare, so verified_before_change keeps running.
  const contracts = schedule ? contractsFor(["healthcare", "practice_schedule"]) : M1_CONTRACTS;
  const results = contracts.map((id): ContractResult => {
    const contract = CONTRACTS[id];
    return contract ? contract(ctx) : { contract: id, result: "not_run", findings: [] };
  });

  const experience = runExperience(evidence, { detections, tz: ctx.tz });

  return {
    schemaVersion: SCHEMA_VERSION,
    callId: evidence.callId,
    platform: evidence.platform,
    ...verdictFor(results, detections, evidence, policy, experience.problems),
    experience,
    results,
    // Present exactly when the evidence holds a schedule read (the report schema's rule).
    ...(reads.length > 0 && policy.schedule
      ? { schedule: { asOfMs: schedule!.asOfMs, source: policy.schedule.source, ...(schedule!.sharedTestDatabase ? { sharedTestDatabase: true as const, laterRecords: structuredClone(schedule!.laterRecords ?? []) } : {}), ...(schedule!.providers ? { providers: structuredClone(schedule!.providers) } : {}) } }
      : {}),
    detections,
    llmUsed: false,
    request: null,
    requestSource: null,
    timezone: ctx.tz,
    policy: { ...structuredClone(policy), packs: schedule ? ["healthcare", "practice_schedule"] : ["healthcare"] },
    evidence,
  };
}
