// The Open Dental keys, for local mode: POST checks a pasted developer key and customer key against Open Dental with one
// read-only GET and stores them on this computer only when that works, DELETE removes them, GET says whether keys are
// stored and when they last passed a check. No answer ever holds a key, any part of one, or anything Open Dental said.
// Local mode only: on a hosted copy every method answers 404 (src/proxy.ts says so too). The keys come only from the JSON
// body. Local code reads them only through src/schedule/opendental/keys.ts, never from OD_* variables, and imports nothing
// from src/clinic (the hosted demo's writer).
import { resetLocalRechecks } from "@/callbacks/local-recheck";
import { serializeKeyWrite } from "@/local-store/key-writes";
import { isRemoving, mayWrite, removalEpoch } from "@/local-store/removal-epoch";
import { RateLimiter } from "@/lib/rate-limit";
import { assertLocalRequest, FRAME_HEADERS } from "@/pull/local";
import { logSafe, safeError } from "@/pull/redact";
import { checkOpenDentalKeys } from "@/schedule/opendental/check-keys";
import { SCHEDULE_KEYS_MESSAGE, type ScheduleKeysResult } from "@/schedule/opendental/key-words";
import { forgetGatesFor } from "@/schedule/opendental/client";
import { forgetProviders } from "@/schedule/providers-store";
import { isOpenDentalKeyShaped, OpenDentalKeysError, readOpenDentalKeys, readOpenDentalKeysStatus, forgetOpenDentalKeys, writeOpenDentalKeys } from "@/schedule/opendental/keys";

export const dynamic = "force-dynamic";

// Two keys of at most 256 characters each, in JSON.
const MAX_BODY = 2048;
// Each save is a request to the customer's office server. A person pastes a few times at most.
const POST_RULE = { limit: 10, windowMs: 60_000 };
const limiter = new RateLimiter();

const NO_STORE = { "cache-control": "no-store", ...FRAME_HEADERS };
const TOO_LARGE = "That is too long to be Open Dental keys.";

function json(body: Record<string, unknown>, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function failed(result: Exclude<ScheduleKeysResult, "saved">, status: number, headers: Record<string, string> = {}): Response {
  return json({ stored: false, error: result, message: SCHEDULE_KEYS_MESSAGE[result] }, status, headers);
}

function plain(text: string, status: number): Response {
  return new Response(text, { status, headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" } });
}

function logFailure(event: string, err: unknown) {
  const safe = safeError(err);
  logSafe(event, { name: safe.name, code: err instanceof OpenDentalKeysError ? err.code : safe.code });
}

export async function GET(request: Request): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  try {
    const status = await readOpenDentalKeysStatus();
    return json({ stored: status.stored, checkedAtMs: status.checkedAtMs });
  } catch (err) {
    logFailure("schedule_keys.read_failed", err);
    return failed("file_unreadable", 500);
  }
}

/** The body as text, read with a byte count: past MAX_BODY the stream is cancelled, so a chunked body cannot get around the cap. */
async function readCapped(request: Request): Promise<string | "too_large" | "failed"> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      chunks.push(value);
    }
  } catch {
    return "failed";
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

type Pasted = { developerKey: string; customerKey: string } | { refused: Response };

/** The two keys from the JSON body, trimmed and shape-checked. No refusal quotes the body. */
async function pastedKeys(request: Request): Promise<Pasted> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) return { refused: plain("Send the keys as JSON.", 415) };
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return { refused: plain(TOO_LARGE, 413) };
  const read = await readCapped(request);
  if (read === "too_large") return { refused: plain(TOO_LARGE, 413) };
  if (read === "failed") return { refused: failed("bad_request", 400) };
  const text = read;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // The parser's message quotes the body, which holds the keys. Never log or return it.
    return { refused: failed("bad_request", 400) };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { refused: failed("bad_request", 400) };
  const { developerKey, customerKey } = body as { developerKey?: unknown; customerKey?: unknown };
  if (typeof developerKey !== "string" || typeof customerKey !== "string") return { refused: failed("bad_request", 400) };
  const keys = { developerKey: developerKey.trim(), customerKey: customerKey.trim() };
  if (!isOpenDentalKeyShaped(keys.developerKey) || !isOpenDentalKeyShaped(keys.customerKey)) return { refused: failed("bad_request", 400) };
  return keys;
}

export async function POST(request: Request): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  // The removal number this save began under: past a "Remove everything" it writes nothing (src/local-store/removal-epoch.ts).
  const epoch = removalEpoch();
  if (isRemoving()) return failed("removing", 409);
  try {
    const rl = limiter.check([{ key: "schedule-keys:post", rule: POST_RULE }]);
    if (!rl.allowed) return failed("rate_limited", 429, { "retry-after": String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))) });

    const pasted = await pastedKeys(request);
    if ("refused" in pasted) return pasted.refused;

    const check = await checkOpenDentalKeys(pasted);
    logSafe("schedule_keys.checked", { result: check });
    if (check === "refused") return failed("refused", 422);
    if (check === "unreachable") return failed("unreachable", 502);
    if (check === "unknown") return failed("unknown", 503);

    const checkedAtMs = Date.now();
    try {
      const wrote = await serializeKeyWrite(async () => {
        if (!mayWrite(epoch)) return false;
        await writeOpenDentalKeys(pasted, process.env, { checkedAtMs });
        return true;
      });
      if (!wrote) return failed("removing", 409);
    } catch (err) {
      logFailure("schedule_keys.store_failed", err);
      return failed("store_failed", 500);
    }
    // Answers kept under the old keys are not this pair's.
    resetLocalRechecks();
    return json({ stored: true, checkedAtMs, message: SCHEDULE_KEYS_MESSAGE.saved });
  } catch (err) {
    logFailure("schedule_keys.failed", err);
    return failed("unknown", 500);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  try {
    // The pacing entry for the stored pair goes with the keys. Best effort: an unreadable file has nothing to forget.
    const stored = await readOpenDentalKeys().catch(() => null);
    if (stored) forgetGatesFor(stored);
    await forgetOpenDentalKeys();
    // The doctors' list read with those keys goes too. Best effort: the keys are already gone.
    await forgetProviders().catch((err) => logFailure("schedule_keys.providers_remove_failed", err));
    return json({ stored: false, checkedAtMs: null });
  } catch (err) {
    logFailure("schedule_keys.remove_failed", err);
    return failed("store_failed", 500);
  } finally {
    // The recheck answers read with the keys go whether or not forgetting worked: an ask after this says not connected, never a kept "found".
    resetLocalRechecks();
  }
}
