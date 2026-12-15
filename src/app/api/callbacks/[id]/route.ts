// What the front desk did with one row of the "Patients to call back" list, kept on this computer (src/callbacks/store.ts).
// GET returns the row's events, POST adds one. The id is the row key, `<callId>:<contract>:<findingIndex>` with the colons
// URL-encoded, and is checked against that exact shape before it becomes a file name. Local mode only: a hosted copy
// answers 404 (the proxy and assertLocalRequest), and the hosted page keeps these in the browser instead.
import { parseStoredEvent } from "@/callbacks/desk";
import { appendDeskEvent, DeskStoreError, isRowKey, loadDeskEvents } from "@/callbacks/store";
import { readCapped } from "@/lib/read-capped";
import { assertLocalRequest, FRAME_HEADERS } from "@/pull/local";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store", ...FRAME_HEADERS };
/** An event is a few dozen bytes; anything bigger is not one. */
const MAX_BODY_BYTES = 512;

const MESSAGE = {
  bad_id: "That is not a row of the list.",
  bad_body: "That is not a note Overhear can keep.",
  unsupported: "Send the note as JSON.",
  too_large: "That request is too large.",
  too_many: "This row has as many notes as Overhear keeps.",
  unsafe: "Overhear cannot keep notes in that folder. Check OVERHEAR_HOME.",
  failed: "The note was not kept.",
} as const;
const STATUS = { bad_id: 400, bad_body: 400, unsupported: 415, too_large: 413, too_many: 409, unsafe: 500, failed: 500 } as const;

function fail(code: keyof typeof MESSAGE): Response {
  return Response.json({ error: code, message: MESSAGE[code] }, { status: STATUS[code], headers: NO_STORE });
}

function storeFailure(err: unknown): Response {
  if (err instanceof DeskStoreError) return fail(err.code === "bad_key" ? "bad_id" : err.code === "too_many" ? "too_many" : "unsafe");
  return fail("failed");
}

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  try {
    const { id } = await params;
    if (!isRowKey(id)) return fail("bad_id");
    return Response.json({ events: await loadDeskEvents(id) }, { headers: NO_STORE });
  } catch (err) {
    return storeFailure(err);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const refused = assertLocalRequest(request);
  if (refused) return refused;
  try {
    const { id } = await params;
    if (!isRowKey(id)) return fail("bad_id");
    if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return fail("unsupported");
    // Counted as it streams, so a chunked body with no content-length cannot be read past the cap.
    let text: string | null;
    try {
      text = await readCapped(request, MAX_BODY_BYTES);
    } catch {
      return fail("bad_body");
    }
    if (text === null) return fail("too_large");
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return fail("bad_body");
    }
    // Only the two known fields are read: anything else in the body is dropped, never stored.
    const event = parseStoredEvent(raw);
    if (!event) return fail("bad_body");
    return Response.json({ events: await appendDeskEvent(id, event) }, { status: 201, headers: NO_STORE });
  } catch (err) {
    return storeFailure(err);
  }
}
