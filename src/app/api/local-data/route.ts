// DELETE /api/local-data: remove everything Overhear saved on this computer (src/local-store/forget-all.ts) and drop what it
// holds in memory. Local mode only: on a hosted copy it answers 404 (src/proxy.ts says so too). It runs only when the JSON body
// says { "confirm": "remove everything" }, so a stray request, a form post or a link cannot trigger it. The answer names
// groups, never a file, a path, a key or anything a call held.
import { readCapped } from "@/lib/read-capped";
import { removeEverything } from "@/local-store/forget-all";
import { assertLocalRequest, FRAME_HEADERS } from "@/pull/local";
import { logSafe, safeError } from "@/pull/redact";
import { CONFIRM_PHRASE, LOCAL_DATA_MESSAGE } from "@/local-store/forget-words";

export const dynamic = "force-dynamic";

// `{ "confirm": "remove everything" }` is about 35 bytes.
const MAX_BODY = 512;

const NO_STORE = { "cache-control": "no-store", ...FRAME_HEADERS };

function plain(text: string, status: number): Response {
  return new Response(text, { status, headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" } });
}

export async function DELETE(request: Request): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  try {
    const type = request.headers.get("content-type") ?? "";
    if (!/^application\/json\s*(;|$)/i.test(type)) return plain(LOCAL_DATA_MESSAGE.unsupported, 415);
    let text: string | null;
    try {
      text = await readCapped(request, MAX_BODY);
    } catch {
      return plain(LOCAL_DATA_MESSAGE.needsConfirm, 400);
    }
    if (text === null) return plain(LOCAL_DATA_MESSAGE.tooLarge, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return plain(LOCAL_DATA_MESSAGE.needsConfirm, 400);
    }
    const confirm = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { confirm?: unknown }).confirm : undefined;
    if (confirm !== CONFIRM_PHRASE) return plain(LOCAL_DATA_MESSAGE.needsConfirm, 400);

    const result = await removeEverything();
    logSafe("local_data.removed", { removed: result.removed.length, failed: result.failed.length });
    if (result.failed.length > 0) {
      return Response.json({ ok: false, removed: result.removed, failed: result.failed, message: LOCAL_DATA_MESSAGE.failed }, { status: 500, headers: NO_STORE });
    }
    return Response.json({ ok: true, removed: result.removed }, { status: 200, headers: NO_STORE });
  } catch (err) {
    const safe = safeError(err);
    logSafe("local_data.failed", { name: safe.name, code: safe.code });
    return Response.json({ ok: false, removed: [], failed: [], message: LOCAL_DATA_MESSAGE.failed }, { status: 500, headers: NO_STORE });
  }
}
