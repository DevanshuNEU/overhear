// The booking a call made, in a few words, for the card that waits on the clinic's schedule: "Friday, December 11 at 4:00 PM
// with Dr. Osei". Built only from what the engine already settled from the call's own tool results (the same committed
// details the checks use), never from anything the caller said. Undefined when the call made no booking, or when its date or
// time cannot be read. Never throws.
import { committedDetails, toolCalls } from "@/engine/committed";
import { isBookOrHold } from "@/engine/schedule-refs";
import { resolveOk } from "@/engine/resolve-ok";
import { toolPolicy } from "@/engine/policy";
import { formatValue } from "@/engine/spoken";
import type { CallReport } from "@/report/schema";

export function bookingSummary(report: CallReport | null): string | undefined {
  if (report === null) return undefined;
  try {
    const { policy } = report;
    const settled = resolveOk(report.evidence, policy);
    const booked = toolCalls(settled, policy, "change").filter((use) => isBookOrHold(toolPolicy(policy, use.tool)) && use.ok === true);
    // The latest booking is the one the call ended on.
    const last = booked.at(-1);
    if (last === undefined) return undefined;
    const { fields, types } = committedDetails(settled, policy, last);
    const zone = policy.timezone ?? "UTC";
    const show = (name: string): string | undefined => {
      const value = fields[name];
      if (typeof value !== "string" && typeof value !== "number") return undefined;
      const text = formatValue(types[name] ?? "string", value, zone, policy.timezone !== undefined);
      return text.trim() === "" ? undefined : text;
    };
    const date = show("date");
    const time = show("time");
    if (date === undefined || time === undefined) return undefined;
    const provider = show("provider");
    return `${date} at ${time}${provider ? ` with ${provider}` : ""}`;
  } catch {
    return undefined;
  }
}
