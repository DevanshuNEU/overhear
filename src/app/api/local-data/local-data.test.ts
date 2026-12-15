// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { writeKey } from "@/pull/key-store";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { DELETE } from "./route";

const HOST = "localhost:3000";
const ORIGIN = `http://${HOST}`;
const URL_ = `${ORIGIN}/api/local-data`;
const JSON_TYPE = { "content-type": "application/json" };
const CONFIRM = JSON.stringify({ confirm: "remove everything" });
let home: string;
let logs: unknown[][];

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-localdata-"));
  fs.chmodSync(home, 0o700);
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  await writeKey("retell-secret-0123");
  await writeOpenDentalKeys({ developerKey: "devSECRET0123", customerKey: "custSECRET0123" });
  fs.mkdirSync(path.join(home, "pinned"), { mode: 0o700 });
  fs.writeFileSync(path.join(home, "pinned", "pin-x.json"), "{}", { mode: 0o600 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const del = (body: string | null = CONFIRM, headers: Record<string, string> = {}) =>
  DELETE(new Request(URL_, { method: "DELETE", headers: { host: HOST, origin: ORIGIN, ...JSON_TYPE, ...headers }, ...(body === null ? {} : { body }) }));
const keptKey = () => fs.existsSync(path.join(home, "config.json"));

describe("DELETE /api/local-data", () => {
  it("removes everything with the confirming body, answers with group names only, and says no-store", async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true, removed: ["retell_key", "open_dental_keys", "kept_tests"] });
    for (const bad of [home, "SECRET", "secret"]) expect(text).not.toContain(bad);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(JSON.stringify(logs)).not.toMatch(/SECRET|secret/);
  });

  it("answers 404 on a hosted copy and removes nothing", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    expect((await del()).status).toBe(404);
    expect(keptKey()).toBe(true);
  });

  it("answers 404 from the proxy on a hosted copy", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    const res = await proxy(new NextRequest(new Request(URL_, { method: "DELETE", headers: { host: "overhear.up.railway.app", origin: "https://overhear.up.railway.app", ...JSON_TYPE }, body: "{}" })));
    expect(res.status).toBe(404);
  });

  it("refuses a foreign Origin, a missing Origin and a foreign Host, and removes nothing", async () => {
    expect((await del(CONFIRM, { origin: "https://evil.example" })).status).toBe(403);
    const noOrigin = new Request(URL_, { method: "DELETE", headers: { host: HOST, ...JSON_TYPE }, body: CONFIRM });
    expect((await DELETE(noOrigin)).status).toBe(403);
    expect((await del(CONFIRM, { host: "evil.example" })).status).toBe(403);
    expect(keptKey()).toBe(true);
  });

  it("refuses without the confirming body", async () => {
    for (const body of [null, "", "{}", "not json", "[]", JSON.stringify({ confirm: "yes" }), JSON.stringify({ confirm: true }), JSON.stringify({ confirm: "Remove everything" })]) {
      const res = await del(body);
      expect(res.status, String(body)).toBe(400);
    }
    expect(keptKey()).toBe(true);
  });

  it("refuses a body that is not JSON", async () => {
    const res = await del(CONFIRM, { "content-type": "text/plain" });
    expect(res.status).toBe(415);
    expect(keptKey()).toBe(true);
  });

  it("refuses a body that is too big, by its length header and by its bytes", async () => {
    const big = JSON.stringify({ confirm: "remove everything", pad: "x".repeat(2000) });
    expect((await del(big)).status).toBe(413);
    expect((await del(CONFIRM, { "content-length": "5000" })).status).toBe(413);
    const chunked = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const res = await DELETE(new Request(URL_, { method: "DELETE", headers: { host: HOST, origin: ORIGIN, ...JSON_TYPE }, body: chunked, duplex: "half" } as RequestInit));
    expect(res.status).toBe(413);
    expect(keptKey()).toBe(true);
  });

  it("answers 500 and names the group when one cannot be emptied, still removing the others", async () => {
    fs.rmSync(path.join(home, "pinned"), { recursive: true });
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-localdata-other-"));
    try {
      fs.symlinkSync(other, path.join(home, "pinned"));
      const res = await del();
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, failed: ["kept_tests"], removed: ["retell_key", "open_dental_keys"] });
      expect(JSON.stringify(body)).not.toContain(home);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("has no GET: reading it is not an action", async () => {
    const mod = (await import("./route")) as Record<string, unknown>;
    expect(Object.keys(mod).filter((k) => /^(GET|POST|PUT|PATCH)$/.test(k))).toEqual([]);
  });
});
