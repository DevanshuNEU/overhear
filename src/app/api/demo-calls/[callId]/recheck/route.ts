// POST the schedule recheck for a row of the visitor's own demo call that the front desk marked Rebooked. Body: { key, rebookedAtMs }.
// Answers { status: "found", startLocal, provider? }, { status: "missing" }, { status: "read_failed" } or { status: "cant_check" }, and
// nothing else (see src/demo-call/recheck.ts). Guards, in order: hosted only, same origin, a Retell call id, the call id is in this
// browser's signed cookie, a small JSON body naming a row of that call and a believable time, then a per-address and a per-row throttle.
import { demoCallIds, failed, json, refuseLocal, sameOrigin } from "@/demo-call/http";
import { parseRowKey } from "@/callbacks/patient-ref";
import { allowRecheck, plausibleRebookedAt, recheckRebooking } from "@/demo-call/recheck";
import { clientIp } from "@/lib/web-call-limit";
import { RETELL_ID } from "@/pull/retell-source";

export const dynamic = "force-dynamic";

const MAX_BODY = 512;

/** The body as text, or null when it is longer than `max` bytes. Says no at the content-length, and never reads past `max` bytes. */
async function readCapped(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(req: Request, { params }: { params: Promise<{ callId: string }> }): Promise<Response> {
  const local = refuseLocal();
  if (local) return local;
  if (!sameOrigin(req)) return failed("forbidden");
  const { callId } = await params;
  if (!RETELL_ID.test(callId) || !demoCallIds(req).includes(callId)) return failed("not_found");

  let key: unknown;
  let rebookedAtMs: unknown;
  try {
    const text = await readCapped(req, MAX_BODY);
    if (text === null || text.length === 0) return failed("bad_request");
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return failed("bad_request");
    ({ key, rebookedAtMs } = body as Record<string, unknown>);
  } catch {
    return failed("bad_request");
  }
  if (typeof key !== "string" || !parseRowKey(key, callId) || !plausibleRebookedAt(rebookedAtMs, Date.now())) return failed("bad_request");

  const slot = allowRecheck(clientIp(req));
  if (!slot.allowed) return failed("rate_limited", { retryAfter: slot.retryAfter }, { "retry-after": String(slot.retryAfter) });
  return json({ ...(await recheckRebooking(callId, key, rebookedAtMs)) });
}
