// @vitest-environment node
// The call-back list's local route: what the front desk did with one row, kept in a file on this computer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callbacksDir } from "@/callbacks/store";
import { GET, POST } from "./[id]/route";

const HOST = "localhost:3000";
const ORIGIN = `http://${HOST}`;
const KEY = "call_8f2a9c:booked_on_schedule:0";
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-cbroute-"));
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const url = (id: string) => `http://${HOST}/api/callbacks/${encodeURIComponent(id)}`;
const get = (id = KEY, headers: Record<string, string> = {}) => GET(new Request(url(id), { headers: { host: HOST, ...headers } }), ctx(id));
const post = (body: unknown, id = KEY, headers: Record<string, string> = {}) =>
  POST(
    new Request(url(id), {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    ctx(id),
  );

describe("GET and POST /api/callbacks/[id]", () => {
  it("returns no events for a row nobody touched, then the events in order, with no-store and frame headers", async () => {
    const empty = await get();
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ events: [] });
    expect(empty.headers.get("cache-control")).toBe("no-store");
    expect(empty.headers.get("x-frame-options")).toBe("DENY");

    expect((await post({ type: "claimed", atMs: 1000 })).status).toBe(201);
    const res = await post({ type: "left_message", atMs: 2000 });
    expect(await res.json()).toEqual({ events: [{ type: "claimed", atMs: 1000 }, { type: "left_message", atMs: 2000 }] });
    expect((await (await get()).json()).events).toHaveLength(2);
  });

  it("keeps only the type and the time: anything else in the body is not stored", async () => {
    await post({ type: "claimed", atMs: 5, patient: "Jordan Ellis", phone: "555-0100" });
    const text = fs.readFileSync(path.join(callbacksDir(), "call_8f2a9c.booked_on_schedule.0.json"), "utf8");
    expect(text).not.toContain("Jordan");
    expect(text).not.toContain("555");
  });

  it("refuses a bad id with a 400 and writes nothing", async () => {
    for (const id of ["..", "../../x", "a/b", "call_1:booked_on_schedule:-1", "call_1:booked_on_schedule:x", "call_1:other:0", "call.1:booked_on_schedule:0", "", "call_1"]) {
      expect((await get(id)).status, `GET ${id}`).toBe(400);
      expect((await post({ type: "claimed", atMs: 1 }, id)).status, `POST ${id}`).toBe(400);
    }
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("refuses a bad body with a 400: not JSON, not an object, an unknown type, a bad time, a missing field", async () => {
    for (const body of ["not json", "[]", "null", { type: "explode", atMs: 1 }, { type: "claimed", atMs: -5 }, { type: "claimed", atMs: 1.5 }, { type: "claimed", atMs: "1" }, { type: "claimed" }, { atMs: 1 }, {}]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error).toBe("bad_body");
    }
    expect(fs.existsSync(callbacksDir())).toBe(false);
  });

  it("refuses a body that is not JSON by type, and one that is too large", async () => {
    expect((await post({ type: "claimed", atMs: 1 }, KEY, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(JSON.stringify({ type: "claimed", atMs: 1, pad: "x".repeat(600) }))).status).toBe(413);
  });

  it("refuses a chunked body over the cap with a 413, and stops reading it", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode("x".repeat(100)));
        if (pulled > 1000) controller.close();
      },
    });
    const res = await POST(
      new Request(url(KEY), { method: "POST", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit),
      ctx(KEY),
    );
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(50);
  });

  it("refuses a fifty-first event with a 409 once the row is full", async () => {
    for (let i = 0; i < 50; i++) expect((await post({ type: "claimed", atMs: i + 1 })).status).toBe(201);
    const res = await post({ type: "claimed", atMs: 99 });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("too_many");
  });

  it("never answers with a file path or a message from the system", async () => {
    fs.mkdirSync(path.join(home, ".git"));
    const res = await post({ type: "claimed", atMs: 1 });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(home);
  });
});

describe("the local-mode guard", () => {
  it("refuses a change from another origin or with no Origin, and a foreign Host", async () => {
    expect((await post({ type: "claimed", atMs: 1 }, KEY, { origin: "http://evil.example" })).status).toBe(403);
    const noOrigin = new Request(url(KEY), { method: "POST", headers: { host: HOST, "content-type": "application/json" }, body: JSON.stringify({ type: "claimed", atMs: 1 }) });
    expect((await POST(noOrigin, ctx(KEY))).status).toBe(403);
    expect((await get(KEY, { host: "evil.example" })).status).toBe(403);
    expect(fs.existsSync(callbacksDir())).toBe(false);
  });

  it("refuses a read another site makes", async () => {
    expect((await get(KEY, { "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" })).status).toBe(403);
    expect((await get(KEY, { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await get(KEY, { "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("refuses when the server is not bound to 127.0.0.1", async () => {
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://0.0.0.0:3000");
    expect((await get()).status).toBe(403);
  });

  it("answers 404 on a hosted copy, for both methods, and writes nothing", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    expect((await get()).status).toBe(404);
    expect((await post({ type: "claimed", atMs: 1 })).status).toBe(404);
    expect(fs.existsSync(callbacksDir())).toBe(false);
  });
});
