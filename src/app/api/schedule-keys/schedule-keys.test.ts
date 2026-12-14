// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeOpenDental, type FakeOpenDental } from "@/schedule/opendental/fake";
import { gateCountForTests, resetGatesForTests } from "@/schedule/opendental/client";
import { openDentalKeysPath, readOpenDentalKeys, writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { SCHEDULE_KEYS_MESSAGE } from "@/schedule/opendental/key-words";
import { loadProviders, nextStored, saveProviders } from "@/schedule/providers-store";
import { checksDir } from "@/schedule/store";

const DEV = "devSECRET0123456789abcdef";
const CUST = "custSECRET0123456789abcdef";
const HOST = "localhost:3000";
const ORIGIN = `http://${HOST}`;
const URL_ = "http://localhost:3000/api/schedule-keys";

let home: string;
let fake: FakeOpenDental;
let route: typeof import("./route");
let logs: unknown[][];

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-sk-"));
  fs.chmodSync(home, 0o700);
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
  fake = createFakeOpenDental({ developerKey: DEV, customerKey: CUST });
  vi.stubGlobal("fetch", vi.fn(fake.fetch));
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  resetGatesForTests();
  // A fresh module each test, so the rate limit's count starts at zero.
  vi.resetModules();
  route = await import("./route");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

function post(body: unknown, headers: Record<string, string> = {}, url = URL_) {
  return new Request(url, {
    method: "POST",
    headers: { host: HOST, origin: ORIGIN, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const get = (headers: Record<string, string> = {}) => new Request(URL_, { headers: { host: HOST, ...headers } });
const del = (headers: Record<string, string> = {}) => new Request(URL_, { method: "DELETE", headers: { host: HOST, origin: ORIGIN, ...headers } });
const good = { developerKey: DEV, customerKey: CUST };

const ROW = "c:booked_on_schedule:0";
/** Keeps an answer for a row in the local recheck cache, as a recheck would. */
async function keepAnAnswer() {
  const { localRecheckState } = await import("@/callbacks/local-recheck");
  const { recheckThrottled } = await import("@/callbacks/recheck-run");
  await recheckThrottled(localRecheckState(), "c", ROW, { now: () => Date.now(), report: () => undefined, reader: async () => { throw new Error("none"); }, providers: "none", defaultTz: null });
}
const keptAnswerNow = async () => (await import("@/callbacks/local-recheck")).keptLocalRecheck("c", ROW);

const noKeyIn = (text: string) => {
  for (const part of ["SECRET", DEV, CUST]) expect(text).not.toContain(part);
};

describe("GET /api/schedule-keys", () => {
  it("says no keys are stored", async () => {
    const res = await route.GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: false, checkedAtMs: null });
  });

  it("says stored and when they were checked, never a key", async () => {
    await writeOpenDentalKeys({ developerKey: DEV, customerKey: CUST }, process.env, { checkedAtMs: 1_800_000_000_000 });
    const res = await route.GET(get());
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ stored: true, checkedAtMs: 1_800_000_000_000 });
    noKeyIn(text);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("says stored with no time for keys saved without one", async () => {
    await writeOpenDentalKeys({ developerKey: DEV, customerKey: CUST });
    expect(await (await route.GET(get())).json()).toEqual({ stored: true, checkedAtMs: null });
  });

  it("says the file cannot be read, without its text, when it is unsafe", async () => {
    await writeOpenDentalKeys({ developerKey: DEV, customerKey: CUST });
    fs.chmodSync(openDentalKeysPath(), 0o644);
    const res = await route.GET(get());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).message).toBe(SCHEDULE_KEYS_MESSAGE.file_unreadable);
    noKeyIn(text);
  });
});

describe("POST /api/schedule-keys", () => {
  it("checks with one read-only GET, saves at 0600 and answers only that it is stored", async () => {
    const res = await route.POST(post(good));
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.stored).toBe(true);
    expect(body.message).toBe(SCHEDULE_KEYS_MESSAGE.saved);
    expect(typeof body.checkedAtMs).toBe("number");
    noKeyIn(text);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].method).toBe("GET");
    expect(fake.requests[0].authorization).toBe(`ODFHIR ${DEV}/${CUST}`);
    expect(fs.statSync(openDentalKeysPath()).mode & 0o777).toBe(0o600);
    expect(await readOpenDentalKeys()).toEqual(good);
    expect(await (await route.GET(get())).json()).toEqual({ stored: true, checkedAtMs: body.checkedAtMs });
  });

  it("trims the pasted text", async () => {
    await route.POST(post({ developerKey: `  ${DEV}\n`, customerKey: ` ${CUST} ` }));
    expect(await readOpenDentalKeys()).toEqual(good);
  });

  it("saves nothing when Open Dental refuses the keys", async () => {
    const res = await route.POST(post({ developerKey: "wrongDEV", customerKey: "wrongCUST" }));
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ stored: false, error: "refused", message: SCHEDULE_KEYS_MESSAGE.refused });
    expect(text).not.toContain("wrong");
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("keeps the keys already stored when new ones are refused", async () => {
    await writeOpenDentalKeys(good);
    await route.POST(post({ developerKey: "wrongDEV", customerKey: "wrongCUST" }));
    expect(await readOpenDentalKeys()).toEqual(good);
  });

  it("says the office server is unreachable when the eConnector is off, and saves nothing", async () => {
    fake.setOfficeOffline(true);
    const res = await route.POST(post(good));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ stored: false, error: "unreachable", message: SCHEDULE_KEYS_MESSAGE.unreachable });
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("says it could not check, and saves nothing, when the network drops or Open Dental errors", async () => {
    for (const step of ["network", { status: 500, body: "boom" }, { status: 200, body: "<html>" }] as const) {
      fake.script(step);
      const res = await route.POST(post(good));
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ stored: false, error: "unknown", message: SCHEDULE_KEYS_MESSAGE.unknown });
      noKeyIn(text);
    }
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("gives up on a hung check after a short time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fake.script("hang");
      const pending = route.POST(post(good));
      await vi.advanceTimersByTimeAsync(9000);
      const res = await pending;
      expect(res.status).toBe(503);
      expect(fs.existsSync(openDentalKeysPath())).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers 500 without the keys when they cannot be saved", async () => {
    const file = path.join(home, "a-file");
    fs.writeFileSync(file, "");
    vi.stubEnv("OVERHEAR_HOME", file);
    const res = await route.POST(post(good));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).error).toBe("store_failed");
    noKeyIn(text);
  });

  it("refuses bad shapes with 400, without calling Open Dental or saving", async () => {
    const cases: unknown[] = [
      "{not json " + DEV,
      [DEV, CUST],
      {},
      { developerKey: DEV },
      { customerKey: CUST },
      { developerKey: 1, customerKey: CUST },
      { developerKey: "", customerKey: CUST },
      { developerKey: DEV, customerKey: "   " },
      { developerKey: "has space", customerKey: CUST },
      { developerKey: "has/slash", customerKey: CUST },
      { developerKey: DEV, customerKey: "tab\there" },
      { developerKey: DEV, customerKey: "café" },
      { developerKey: "x".repeat(257), customerKey: CUST },
    ];
    for (const [i, body] of cases.entries()) {
      // The rate limit counts bad shapes too, so start a fresh count every eight.
      if (i > 0 && i % 8 === 0) {
        vi.resetModules();
        route = await import("./route");
      }
      const res = await route.POST(post(body));
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      noKeyIn(await res.text());
    }
    expect(fake.requests).toHaveLength(0);
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("refuses a body that is not JSON by type, or is too large, before reading it", async () => {
    const wrongType = await route.POST(post(good, { "content-type": "text/plain" }));
    expect(wrongType.status).toBe(415);
    const big = await route.POST(post({ ...good, pad: "x".repeat(20_000) }));
    expect(big.status).toBe(413);
    const declared = await route.POST(post(good, { "content-length": "999999" }));
    expect(declared.status).toBe(413);
    for (const res of [wrongType, big, declared]) noKeyIn(await res.text());
    expect(fake.requests).toHaveLength(0);
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("refuses a chunked body over the cap with no content-length, and stops reading it", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(512));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const req = new Request(URL_, { method: "POST", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, body, duplex: "half" } as RequestInit);
    expect(req.headers.get("content-length")).toBeNull();
    const res = await route.POST(req);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(20);
    expect(fake.requests).toHaveLength(0);
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("accepts a good body sent as a stream", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(good));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    const req = new Request(URL_, { method: "POST", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, body, duplex: "half" } as RequestInit);
    expect((await route.POST(req)).status).toBe(200);
  });

  it("does not keep a pacing entry for refused pairs", async () => {
    for (let i = 0; i < 5; i++) await route.POST(post({ developerKey: `wrongDEV${i}`, customerKey: `wrongCUST${i}` }));
    await route.POST(post(good));
    expect(gateCountForTests()).toBe(0);
  });

  it("never reads the keys from the URL or a cookie", async () => {
    const res = await route.POST(post({}, { cookie: `developerKey=${DEV}` }, `${URL_}?developerKey=${DEV}&customerKey=${CUST}`));
    expect(res.status).toBe(400);
    expect(fake.requests).toHaveLength(0);
  });

  it("answers 429 with retry-after after ten tries in a minute, and does not check or save", async () => {
    for (let i = 0; i < 10; i++) expect((await route.POST(post({ developerKey: "wrongDEV", customerKey: "wrongCUST" }))).status).toBe(422);
    const sent = fake.requests.length;
    const res = await route.POST(post(good));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await res.json()).message).toBe(SCHEDULE_KEYS_MESSAGE.rate_limited);
    expect(fake.requests).toHaveLength(sent);
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });
});

describe("kept recheck answers and the keys", () => {
  it("are cleared when new keys are saved", async () => {
    await keepAnAnswer();
    expect(await keptAnswerNow()).toBeDefined();
    expect((await route.POST(post(good))).status).toBe(200);
    expect(await keptAnswerNow()).toBeUndefined();
  });

  it("are kept when saving new keys fails", async () => {
    await keepAnAnswer();
    expect((await route.POST(post({ developerKey: "wrongSECRET0123456789abcdef", customerKey: CUST }))).status).toBe(422);
    expect(await keptAnswerNow()).toBeDefined();
  });

  it("are cleared on Disconnect even when forgetting the keys fails", async () => {
    await writeOpenDentalKeys(good);
    fs.rmSync(openDentalKeysPath());
    fs.mkdirSync(openDentalKeysPath());
    await keepAnAnswer();
    expect((await route.DELETE(del())).status).toBe(500);
    expect(await keptAnswerNow()).toBeUndefined();
  });
});

describe("DELETE /api/schedule-keys", () => {
  it("removes the stored keys", async () => {
    await writeOpenDentalKeys(good);
    const res = await route.DELETE(del());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: false, checkedAtMs: null });
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
    expect(await (await route.GET(get())).json()).toEqual({ stored: false, checkedAtMs: null });
  });

  it("is fine when nothing is stored", async () => {
    expect((await route.DELETE(del())).status).toBe(200);
  });

  it("removes the stored doctors' list too, and leaves the checks", async () => {
    await writeOpenDentalKeys(good);
    await saveProviders(nextStored(null, { v: 1, status: "read", list: [{ id: "3", names: ["Dr. Nair"] }] }, 1_000));
    const check = path.join(checksDir(), "call_1-3.json");
    fs.writeFileSync(check, "{}", { mode: 0o600 });
    expect((await route.DELETE(del())).status).toBe(200);
    expect(await loadProviders()).toBeNull();
    expect(fs.existsSync(path.join(checksDir(), "providers.json"))).toBe(false);
    expect(fs.existsSync(check)).toBe(true);
  });
});

describe("a folder inside a git repository", () => {
  it("is refused with a fixed sentence, and nothing is written", async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "overhear-sk-repo-")));
    try {
      fs.mkdirSync(path.join(repo, ".git"));
      const inside = path.join(repo, "home");
      vi.stubEnv("OVERHEAR_HOME", inside);
      const res = await route.POST(post(good));
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text).error).toBe("store_failed");
      noKeyIn(text);
      expect(fs.existsSync(inside)).toBe(false);
      expect(fs.readdirSync(repo)).toEqual([".git"]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("the route's local guards", () => {
  it("answers 404 on every method when OVERHEAR_LOCAL is unset, and changes nothing", async () => {
    await writeOpenDentalKeys(good);
    vi.stubEnv("OVERHEAR_LOCAL", "");
    expect((await route.GET(get())).status).toBe(404);
    expect((await route.POST(post({ developerKey: "newDEV", customerKey: "newCUST" }))).status).toBe(404);
    expect((await route.DELETE(del())).status).toBe(404);
    expect(await readOpenDentalKeys()).toEqual(good);
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses everything when Next has not said the server is on 127.0.0.1", async () => {
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "");
    expect((await route.GET(get())).status).toBe(403);
    expect((await route.POST(post(good))).status).toBe(403);
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a foreign Host", async () => {
    expect((await route.GET(get({ host: "evil.com" }))).status).toBe(403);
    expect((await route.POST(post(good, { host: "evil.com:3000", origin: "http://evil.com:3000" }))).status).toBe(403);
    expect(fs.existsSync(openDentalKeysPath())).toBe(false);
  });

  it("refuses a POST or DELETE from another origin", async () => {
    await writeOpenDentalKeys(good);
    for (const origin of ["http://evil.com", "null", "http://localhost:3001"]) {
      expect((await route.POST(post(good, { origin }))).status, origin).toBe(403);
      expect((await route.DELETE(del({ origin }))).status, origin).toBe(403);
    }
    expect((await route.POST(post(good, { origin: "" }))).status).toBe(403);
    expect(await readOpenDentalKeys()).toEqual(good);
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses a GET another site or port made, however it was loaded", async () => {
    await writeOpenDentalKeys(good);
    for (const site of ["cross-site", "same-site"]) {
      for (const dest of ["empty", "document"]) {
        expect((await route.GET(get({ "sec-fetch-site": site, "sec-fetch-dest": dest }))).status, `${site} ${dest}`).toBe(403);
      }
    }
    expect((await route.GET(get({ "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" }))).status).toBe(200);
  });

  it("forbids framing on every answer, refusals included", async () => {
    const answers = [await route.GET(get()), await route.POST(post(good)), await route.DELETE(del()), await route.GET(get({ host: "evil.com" })), await route.POST(post("nope"))];
    for (const res of answers) {
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
    }
  });
});

describe("no key reaches a log line", () => {
  it("holds across success, refusal, unreachable, bad shape and store failure", async () => {
    await route.POST(post(good));
    await route.POST(post({ developerKey: "wrongSECRET", customerKey: "wrongSECRET2" }));
    fake.setOfficeOffline(true);
    await route.POST(post(good));
    await route.POST(post(`{"developerKey": ${DEV}`));
    await route.GET(get());
    await route.DELETE(del());
    vi.stubEnv("OVERHEAR_HOME", path.join(home, "nope", "x"));
    await route.POST(post(good));
    const all = JSON.stringify(logs);
    noKeyIn(all);
    expect(all).not.toContain("wrongSECRET");
  });
});
