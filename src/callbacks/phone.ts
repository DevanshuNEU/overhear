// The phone shown on a call-back row. Caller ID first; else, on the hosted demo, the made-up number of the demo persona the
// caller verified as (looked up by name and birth date from DEMO_PERSONAS, never from any other source).
import { personaPhone } from "@/demo/personas";
import type { CallReport } from "@/report/schema";
import type { CallMeta } from "./rows";

/** "(415) 555-0142" from ten or eleven digits (a leading US 1 is dropped). Anything else is shown as it came, trimmed. */
export function formatPhone(raw: string): string {
  const d = raw.replace(/\D/g, "");
  const ten = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : raw.trim();
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The persona phone for the patient a successful verify call found in this report, or undefined. */
export function demoPersonaPhone(report: CallReport): string | undefined {
  const { items } = report.evidence;
  // The latest successful verify wins: a caller who said the first file wasn't them is verified again under the right one.
  let found: string | undefined;
  for (const c of items) {
    if (c.kind !== "tool_call" || report.policy.tools[c.name]?.role !== "verify") continue;
    const res = items.find((it) => it.kind === "tool_result" && it.id === c.id);
    if (!res || res.kind !== "tool_result" || res.ok === false) continue;
    const args = (c.args ?? {}) as Record<string, unknown>;
    const payload = (res.payload ?? {}) as Record<string, unknown>;
    if (payload.verified === false) continue;
    const phone = personaPhone(str(payload.patientName) ?? str(args.name), str(args.dob));
    if (phone) found = phone;
  }
  return found;
}

/** Per call id phone for the list: caller ID wins; the persona fallback applies only when `demoFallback` is set. */
export function phonesFor(reports: readonly CallReport[], callerIds: Readonly<Record<string, string>> = {}, demoFallback = false): Record<string, CallMeta> {
  const out: Record<string, CallMeta> = {};
  for (const r of reports) {
    const raw = callerIds[r.callId] ?? (demoFallback ? demoPersonaPhone(r) : undefined);
    if (raw) out[r.callId] = { phone: formatPhone(raw) };
  }
  return out;
}
