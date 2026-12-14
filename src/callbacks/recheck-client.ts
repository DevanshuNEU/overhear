// The browser's side of the schedule recheck: one POST to the recheck route of the copy the page runs in (the hosted copy's
// src/demo-call/recheck.ts, or the local /api/callbacks/[id]/recheck), and what comes back in the words a row shows. Browser side. A failed request, a refusal and an answer that cannot be read are all
// read_failed: never "not found", and never a visit.
import { visitSentence } from "./recheck";

export type RecheckAnswer = { status: "found"; visit: string } | { status: "missing" } | { status: "read_failed" } | { status: "cant_check" } | { status: "not_connected" };

/** `mode` is the desk's storage mode: "local" on a copy on the clinic's computer, otherwise (or when absent) the hosted copy. */
export type RecheckFn = (target: { callId: string; key: string; mode?: "local" | "session" }, rebookedAtMs: number, signal: AbortSignal) => Promise<RecheckAnswer>;

const FAILED: RecheckAnswer = { status: "read_failed" };

/** The default: ask the server, which reads the clinic's schedule. */
export const recheckOverHttp: RecheckFn = async ({ callId, key, mode }, rebookedAtMs, signal) => {
  try {
    const local = mode === "local";
    const res = await fetch(local ? `/api/callbacks/${encodeURIComponent(key)}/recheck` : `/api/demo-calls/${encodeURIComponent(callId)}/recheck`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(local ? { rebookedAtMs } : { key, rebookedAtMs }),
      cache: "no-store",
      signal,
    });
    if (!res.ok) return FAILED;
    const body = (await res.json()) as Record<string, unknown>;
    if (body.status === "missing" || body.status === "cant_check" || body.status === "not_connected") return { status: body.status };
    if (body.status !== "found" || typeof body.startLocal !== "string") return FAILED;
    const when = visitSentence(body.startLocal);
    if (when === null) return FAILED;
    const provider = typeof body.provider === "string" && body.provider.length > 0 ? body.provider : null;
    return { status: "found", visit: provider ? `${when} with ${provider}` : when };
  } catch {
    return FAILED;
  }
};
