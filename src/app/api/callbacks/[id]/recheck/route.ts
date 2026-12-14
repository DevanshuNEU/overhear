// POST the schedule recheck for a row of the call-back list that the front desk marked Rebooked, on a copy on the clinic's own
// computer. Body: { rebookedAtMs }. The call is the one in the row id, and its report comes from the pull store. The look
// uses the saved Open Dental keys and is the same one the hosted copy makes (src/callbacks/recheck-run.ts).
// Answers { status: "found", startLocal } | { status: "missing" } | { status: "read_failed" } | { status: "cant_check" } |
// { status: "not_connected" } (no usable keys are saved), and nothing else: no patient data beyond the row's own visit.
// Local only: a hosted copy answers 404. Guards, in order: loopback, Host and Origin, the row id, a small JSON body, a believable time.
import { keptLocalRecheck, localRecheckState, pulledReport, recheckLocal } from "@/callbacks/local-recheck";
import { plausibleRebookedAt, type RecheckResult } from "@/callbacks/recheck-run";
import { callIdOfRowKey } from "@/callbacks/row-key";
import { readCapped } from "@/lib/read-capped";
import { assertLocalRequest, FRAME_HEADERS } from "@/pull/local";
import { OpenDentalKeysError, readOpenDentalKeys, type OpenDentalKeys } from "@/schedule/opendental/keys";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store", ...FRAME_HEADERS };
const MAX_BODY = 512;

const MESSAGE = {
  bad_id: "That is not a row of the list.",
  bad_body: "That is not a request Overhear can read.",
  unsupported: "Send the request as JSON.",
  too_large: "That request is too large.",
} as const;
const STATUS = { bad_id: 400, bad_body: 400, unsupported: 415, too_large: 413 } as const;

function fail(code: keyof typeof MESSAGE): Response {
  return Response.json({ error: code, message: MESSAGE[code] }, { status: STATUS[code], headers: NO_STORE });
}

const answer = (result: RecheckResult | { status: "not_connected" }): Response => Response.json({ ...result }, { headers: NO_STORE });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  const { id } = await params;
  const callId = callIdOfRowKey(id);
  if (callId === null) return fail("bad_id");

  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return fail("unsupported");
  let rebookedAtMs: unknown;
  try {
    const text = await readCapped(request, MAX_BODY);
    if (text === null) return fail("too_large");
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("bad_body");
    ({ rebookedAtMs } = body as Record<string, unknown>);
  } catch {
    return fail("bad_body");
  }
  if (!plausibleRebookedAt(rebookedAtMs, Date.now())) return fail("bad_body");

  // A call this copy does not hold cannot be looked up, with or without keys.
  if (!pulledReport(callId)) return answer({ status: "cant_check" });
  // A fresh kept answer needs no keys. Disconnect clears these, so none outlives the keys it was read with.
  const kept = keptLocalRecheck(callId, id);
  if (kept) return answer(kept);
  // Held before the keys are read: if Disconnect or new keys reset the cache meanwhile, this look writes into the discarded one.
  const cache = localRecheckState();
  let keys: OpenDentalKeys;
  try {
    keys = await readOpenDentalKeys();
  } catch (err) {
    return answer(err instanceof OpenDentalKeysError ? { status: "not_connected" } : { status: "read_failed" });
  }
  return answer(await recheckLocal(callId, id, keys, Date.now, cache));
}
