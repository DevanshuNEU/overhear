// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createOpenDentalReader, gateCountForTests, OPEN_DENTAL_BASE, RequestGate, resetGatesForTests } from "./client";
import { OpenDentalKeysError } from "./keys";
import { appointmentRow, createFakeOpenDental, fakeClock, PAGE_SIZE, providerRow } from "./fake";

const KEYS = { developerKey: "DEVKEYabc123", customerKey: "CUSTKEYdef456" };
const START = 1_800_000_000_000;

// Request gates are shared per key for the whole process, and each test has its own fake clock.
beforeEach(() => resetGatesForTests());

function setup(over: { timeoutMs?: number; minGapMs?: number; maxAttempts?: number } = {}) {
  const clock = fakeClock(START);
  const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
  const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, ...over });
  return { clock, fake, reader };
}

describe("requests", () => {
  it("fixes the base URL and sends the ODFHIR header", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await reader.readById("85");
    expect(OPEN_DENTAL_BASE).toBe("https://api.opendental.com/api/v1");
    const req = fake.requests[0];
    expect(req.url.startsWith(`${OPEN_DENTAL_BASE}/appointments/85?`)).toBe(true);
    expect(req.authorization).toBe("ODFHIR DEVKEYabc123/CUSTKEYdef456");
  });

  it("always asks for the UTC offset on every time", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await reader.readById("85");
    await reader.listDay("2026-12-19");
    for (const r of fake.requests) {
      expect(new URL(r.url).searchParams.get("DateTimeFormatString")).toBe("yyyy-MM-dd HH:mm:ss zzz");
    }
  });

  it("sends only GET", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await reader.readById("85");
    await reader.readById("86");
    await reader.listDay("2026-12-19");
    expect(fake.requests.length).toBeGreaterThan(2);
    expect(new Set(fake.requests.map((r) => r.method))).toEqual(new Set(["GET"]));
  });

  it("gives a wrong key as unauthorized, not as missing", async () => {
    const clock = fakeClock(START);
    const fake = createFakeOpenDental({ now: clock.now, developerKey: "other", customerKey: "other" });
    const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "unauthorized" });
    expect(fake.requests).toHaveLength(1);
  });

  it("will not send a request for something that is not an appointment number", async () => {
    const { fake, reader } = setup();
    for (const ref of ["", "85/../x", "85?x=1", "-1", "abc", "85 ", "085", "0", "00085"]) {
      expect(await reader.readById(ref)).toMatchObject({ outcome: "could_not_read", reason: "od_bad_request" });
    }
    expect(await reader.listDay("12/19/2026")).toMatchObject({ outcome: "could_not_read", reason: "od_bad_request" });
    expect(fake.requests).toHaveLength(0);
  });
});

describe("keys", () => {
  it.each([
    ["empty developer key", { developerKey: "", customerKey: "x" }],
    ["key with a slash", { developerKey: "a/b", customerKey: "x" }],
    ["key with a space", { developerKey: "a", customerKey: "x y" }],
  ])("refuses to build a reader with %s, with a fix and no key in the text", (_n, keys) => {
    const clock = fakeClock(START);
    let thrown: unknown;
    try {
      createOpenDentalReader({ keys, fetch: createFakeOpenDental().fetch, now: clock.now, sleep: clock.sleep });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OpenDentalKeysError);
    expect(thrown).toMatchObject({ code: "keys_invalid" });
    expect((thrown as OpenDentalKeysError).fix.length).toBeGreaterThan(0);
    expect(JSON.stringify([(thrown as Error).message, (thrown as OpenDentalKeysError).fix])).not.toContain("x y");
  });
});

describe("reading by number", () => {
  it("finds an appointment", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    const read = await reader.readById("85");
    expect(read).toMatchObject({ outcome: "found", recordId: "85", status: "Scheduled", active: true, startLocal: "2026-12-19 10:20:00", startOffsetMinutes: -480 });
    expect(read.readAtMs).toBe(START);
  });

  it("sees a status change on the next read", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.setStatus(85, "Broken");
    expect(await reader.readById("85")).toMatchObject({ outcome: "found", status: "Broken", active: false });
  });

  it("says absent on a 404 with the appointment message, without retrying", async () => {
    const { fake, reader } = setup();
    expect(await reader.readById("999")).toMatchObject({ outcome: "absent", recordId: "999" });
    expect(fake.requests).toHaveLength(1);
  });

  it("says absent once a row is removed", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.remove(85);
    expect(await reader.readById("85")).toMatchObject({ outcome: "absent" });
  });

  it("does not call an answer for another appointment found", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: JSON.stringify(appointmentRow(86)) });
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });

  it("cannot tell from a body that is not JSON", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: "<html>proxy</html>" });
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });
});

describe("400 has two meanings, neither is missing", () => {
  it("treats a 400 that names a parameter as our own bad request and does not retry it", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 400, body: '"dateStart format must be yyyy-MM-dd."' });
    const read = await reader.readById("85");
    expect(read).toMatchObject({ outcome: "could_not_read", reason: "od_bad_request" });
    expect(fake.requests).toHaveLength(1);
    if (read.outcome === "could_not_read") expect(read.error.fix).toMatch(/bug in Overhear/);
  });

  it("treats a 400 with no complaint as the office being off, and retries with backoff", async () => {
    const { fake, reader, clock } = setup({ maxAttempts: 3 });
    fake.setOfficeOffline(true);
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable" });
    expect(fake.requests).toHaveLength(3);
    // Backoff sleeps grow: the gaps between attempts are not all the same.
    const gaps = fake.requests.slice(1).map((r, i) => r.atMs - fake.requests[i].atMs);
    expect(gaps[1]).toBeGreaterThan(gaps[0]);
    expect(clock.sleeps.length).toBeGreaterThan(0);
  });

  it("recovers when the office comes back between attempts", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.script({ status: 400, body: '"The server is unavailable."' });
    expect(await reader.readById("85")).toMatchObject({ outcome: "found" });
    expect(fake.requests).toHaveLength(2);
  });

  it("never returns absent for a 400, even one that says not found", async () => {
    const { fake, reader } = setup({ maxAttempts: 1 });
    fake.script({ status: 400, body: '"Appointment not found."' });
    const read = await reader.readById("85");
    expect(read.outcome).toBe("could_not_read");
  });
});

describe("could not read", () => {
  it("retries a 429 and then succeeds", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    fake.script({ status: 429, body: '"Too many requests."' });
    expect(await reader.readById("85")).toMatchObject({ outcome: "found" });
    expect(fake.requests).toHaveLength(2);
  });

  it("honours Retry-After on a 429", async () => {
    const { fake, reader, clock } = setup({ minGapMs: 0 });
    fake.upsert(appointmentRow(85));
    fake.script({ status: 429, body: '"slow"', headers: { "retry-after": "30" } });
    await reader.readById("85");
    expect(clock.sleeps.some((ms) => ms >= 30_000)).toBe(true);
  });

  it("gives up on a steady 429 as rate_limited", async () => {
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.script({ status: 429, body: "" }, { status: 429, body: "" });
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "rate_limited" });
  });

  it("retries a 504 and reports timeout when it keeps happening", async () => {
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.script({ status: 504, body: "" }, { status: 504, body: "" });
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "timeout" });
    expect(fake.requests).toHaveLength(2);
  });

  it("retries a 503", async () => {
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.script({ status: 503, body: "" }, { status: 503, body: "" });
    expect(await reader.readById("85")).toMatchObject({ reason: "server_error" });
  });

  it("retries a dropped connection, and never calls it absent", async () => {
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.script("network", "network");
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "network" });
    expect(fake.requests).toHaveLength(2);
  });

  it("times out a request that never answers", async () => {
    const { fake, reader } = setup({ timeoutMs: 20, maxAttempts: 2 });
    fake.script("hang", "hang");
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "timeout" });
    expect(fake.requests).toHaveLength(2);
  });

  it("times out a slow answer", async () => {
    const { fake, reader } = setup({ timeoutMs: 20, maxAttempts: 1 });
    fake.setDelay(200);
    expect(await reader.readById("85")).toMatchObject({ outcome: "could_not_read", reason: "timeout" });
  });

  it("uses a 15 second timeout by default", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const clock = fakeClock(START);
    const fake = createFakeOpenDental({ now: clock.now });
    await createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep }).readById("1");
    expect(spy).toHaveBeenCalledWith(15_000);
    spy.mockRestore();
  });

  it("stops at once when the caller aborts", async () => {
    const { fake, reader } = setup();
    const controller = new AbortController();
    fake.script("hang");
    const pending = reader.readById("85", controller.signal);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    controller.abort();
    expect(await pending).toMatchObject({ outcome: "could_not_read", reason: "aborted" });
    expect(fake.requests).toHaveLength(1);
  });
});

describe("secrets", () => {
  it("never logs, and never puts a key in a result", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.upsert(appointmentRow(85, { Note: "keep me out of logs" }));
    const results: unknown[] = [];
    results.push(await reader.readById("85"));
    fake.script({ status: 500, body: `{"echo":"${KEYS.developerKey}/${KEYS.customerKey}"}` }, { status: 500, body: `echo ${KEYS.developerKey}` });
    results.push(await reader.readById("85"));
    fake.script("network", "network");
    results.push(await reader.readById("85"));
    fake.script({ status: 400, body: `"dateStart format ${KEYS.customerKey}"` });
    results.push(await reader.readById("85"));
    results.push(await reader.listDay("2026-12-19"));
    const failed = results.filter((r) => (r as { outcome: string }).outcome === "could_not_read");
    expect(failed.length).toBeGreaterThanOrEqual(3);
    const text = JSON.stringify(failed);
    expect(text).not.toContain(KEYS.developerKey);
    expect(text).not.toContain(KEYS.customerKey);
    expect(text).not.toContain("echo");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });

  it("does not expose the keys on the reader", () => {
    const { reader } = setup();
    expect(JSON.stringify(reader)).not.toContain(KEYS.developerKey);
    expect(Object.values(reader).some((v) => typeof v === "string" && v.includes(KEYS.customerKey))).toBe(false);
  });
});

describe("request gate", () => {
  it("spaces requests 5000 ms apart by default", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await Promise.all([reader.readById("85"), reader.readById("85"), reader.readById("85")]);
    const times = fake.requests.map((r) => r.atMs);
    expect(times).toEqual([START, START + 5000, START + 10_000]);
  });

  it("does not wait when enough time has passed", async () => {
    const { fake, reader, clock } = setup();
    fake.upsert(appointmentRow(85));
    await reader.readById("85");
    clock.advance(7000);
    await reader.readById("85");
    expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 7000]);
  });

  it("applies to retries too", async () => {
    const { fake, reader } = setup({ maxAttempts: 2 });
    fake.script({ status: 500, body: "" }, { status: 500, body: "" });
    await reader.readById("85");
    const [a, b] = fake.requests.map((r) => r.atMs);
    expect(b - a).toBeGreaterThanOrEqual(5000);
  });

  it("takes the gap as an option", async () => {
    const { fake, reader } = setup({ minGapMs: 1000 });
    await Promise.all([reader.readById("1"), reader.readById("2")]);
    expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 1000]);
  });

  it("shares one gate between two readers on the same key", async () => {
    const clock = fakeClock(START);
    const fake = createFakeOpenDental({ now: clock.now });
    const a = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    const b = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    await Promise.all([a.readById("1"), b.readById("2"), a.readById("3")]);
    expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 5000, START + 10_000]);
  });

  it("does not share a gate between different keys", async () => {
    const clock = fakeClock(START);
    const fake = createFakeOpenDental({ now: clock.now });
    const a = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    const b = createOpenDentalReader({ keys: { developerKey: KEYS.developerKey, customerKey: "OTHERcustomer" }, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
    await Promise.all([a.readById("1"), b.readById("2")]);
    expect(fake.requests.map((r) => r.atMs)).toEqual([START, START]);
  });

  describe("one gate per customer key", () => {
    const readers = (names: (string | undefined)[], extra: Record<string, unknown> = {}) => {
      const clock = fakeClock(START);
      const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
      return { clock, fake, made: names.map((gateName) => createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, ...(gateName ? { gateName } : {}), ...extra })) };
    };

    it("in local mode, the reader and the recheck wait for each other, whatever their names", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      try {
        const { fake, made } = readers([undefined, "recheck"]);
        await Promise.all([made[0].readById("1"), made[1].readById("2"), made[0].readById("3")]);
        expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 5000, START + 10_000]);
        expect(gateCountForTests()).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("on a hosted copy, each gate name keeps its own spacing", async () => {
      const { fake, made } = readers([undefined, "clinic-writer"]);
      await Promise.all([made[0].readById("1"), made[1].readById("2")]);
      expect(fake.requests.map((r) => r.atMs)).toEqual([START, START]);
      expect(gateCountForTests()).toBe(2);
    });

    it("in local mode, a keys check waits out a read before it, and a read waits out the check", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      try {
        const clock = fakeClock(START);
        const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
        const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
        const check = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, gateName: "keys-check", minGapMs: 0, maxAttempts: 1, check: true });
        await Promise.all([reader.readById("1"), check.readById("9999999999"), reader.readById("2")]);
        expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 5000, START + 10_000]);
        expect(gateCountForTests()).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("in local mode, a keys check that comes first still leaves the next read 5 s behind it", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      try {
        const clock = fakeClock(START);
        const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
        const check = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, gateName: "keys-check", minGapMs: 0, maxAttempts: 1, check: true });
        const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
        await check.readById("9999999999");
        await Promise.all([reader.readById("1"), check.readById("9999999999")]);
        expect(fake.requests.map((r) => r.atMs)).toEqual([START, START + 5000, START + 10_000]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("keeps the gate of the key in use when several wrong keys are checked", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      try {
        const clock = fakeClock(START);
        const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
        const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
        await reader.readById("1");
        for (let i = 0; i < 12; i++) {
          const wrong = { developerKey: KEYS.developerKey, customerKey: `WRONGcust${i}` };
          await createOpenDentalReader({ keys: wrong, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, gateName: "keys-check", minGapMs: 0, maxAttempts: 1, check: true }).readById("9999999999");
        }
        expect(gateCountForTests()).toBeLessThanOrEqual(8);
        // The real key's gate is still the one a second reader gets: its read waits out the first one's spacing.
        const again = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, gateName: "recheck" });
        const before = fake.requests.length;
        await again.readById("2");
        expect(fake.requests.length).toBe(before + 1);
        const last = fake.requests[fake.requests.length - 1].atMs;
        expect(last - fake.requests[0].atMs).toBeGreaterThanOrEqual(5000);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("never has two requests in flight on one customer key", async () => {
      vi.stubEnv("OVERHEAR_LOCAL", "1");
      try {
        let inFlight = 0;
        let most = 0;
        const clock = fakeClock(START);
        const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
        const slow = (async (...args: Parameters<typeof fetch>) => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          try {
            return await fake.fetch(...args);
          } finally {
            inFlight -= 1;
          }
        }) as typeof fetch;
        const mk = (over: Record<string, unknown>) => createOpenDentalReader({ keys: KEYS, fetch: slow, now: clock.now, sleep: clock.sleep, ...over });
        const a = mk({});
        const b = mk({ gateName: "recheck" });
        const c = mk({ gateName: "keys-check", minGapMs: 0, maxAttempts: 1, check: true });
        await Promise.all([a.readById("1"), b.readById("2"), c.readById("9999999999"), a.readById("3")]);
        expect(most).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("stops waiting in the queue the moment the caller aborts, without sending", async () => {
    const clock = fakeClock(START);
    const gate = new RequestGate(5000, clock.now, clock.sleep);
    let finishFirst!: () => void;
    const first = gate.run(() => new Promise<void>((r) => (finishFirst = r)));
    const controller = new AbortController();
    const task = vi.fn(async () => "ran");
    const queued = gate.run(task, controller.signal);
    controller.abort();
    // The abort wins even though the first request is still running.
    await expect(queued).rejects.toBeDefined();
    expect(task).not.toHaveBeenCalled();
    finishFirst();
    await first;
    await expect(gate.run(async () => "after")).resolves.toBe("after");
  });

  it("lets one caller's abort leave the line moving", async () => {
    const clock = fakeClock(START);
    const gate = new RequestGate(5000, clock.now, clock.sleep);
    await gate.run(async () => {});
    const controller = new AbortController();
    const waiting = gate.run(async () => "ran", controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBeDefined();
    await expect(gate.run(async () => "next")).resolves.toBe("next");
  });
});

describe("listing a day", () => {
  it("returns the day's appointments with dateStart and dateEnd", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(1));
    fake.upsert(appointmentRow(2, { AptDateTime: "2026-12-20 09:00:00 -08:00" }));
    const listing = await reader.listDay("2026-12-19");
    expect(listing.outcome).toBe("listed");
    if (listing.outcome === "listed") expect(listing.reads.map((r) => (r.outcome === "found" ? r.recordId : null))).toEqual(["1"]);
    const url = new URL(fake.requests[0].url);
    expect(url.searchParams.get("dateStart")).toBe("2026-12-19");
    expect(url.searchParams.get("dateEnd")).toBe("2026-12-19");
  });

  it("treats a page longer than 100 as unreadable, not as a day", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: JSON.stringify(Array.from({ length: 101 }, (_, i) => appointmentRow(i + 1))) });
    const listing = await reader.listDay("2026-12-19");
    expect(listing).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
    expect("reads" in listing).toBe(false);
  });

  it("survives a very large page without a RangeError", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: JSON.stringify(Array.from({ length: 300_000 }, (_, i) => ({ AptNum: i + 1 }))) });
    expect(await reader.listDay("2026-12-19")).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });

  it("keeps one read per AptNum when paging returns a row twice", async () => {
    const { fake, reader } = setup();
    fake.script(
      { status: 200, body: JSON.stringify([appointmentRow(1), appointmentRow(2)]) },
      { status: 200, body: JSON.stringify([appointmentRow(2, { AptStatus: "Broken" }), appointmentRow(3)]) },
      { status: 200, body: "[]" },
    );
    const listing = await reader.listDay("2026-12-19");
    expect(listing.outcome).toBe("listed");
    if (listing.outcome !== "listed") return;
    expect(listing.reads.map((r) => r.recordId)).toEqual(["1", "2", "3"]);
    expect(listing.reads[1]).toMatchObject({ status: "Scheduled" });
  });

  it("does not take a short page for the last one, because the page size is not documented", async () => {
    const { fake, reader } = setup();
    fake.script(
      { status: 200, body: JSON.stringify(Array.from({ length: 40 }, (_, i) => appointmentRow(i + 1))) },
      { status: 200, body: JSON.stringify(Array.from({ length: 20 }, (_, i) => appointmentRow(i + 41))) },
      { status: 200, body: "[]" },
    );
    const listing = await reader.listDay("2026-12-19");
    expect(listing.outcome === "listed" && listing.reads).toHaveLength(60);
    expect(fake.requests.map((r) => new URL(r.url).searchParams.get("Offset"))).toEqual(["0", "40", "60"]);
  });

  it("returns an empty day as listed with no reads", async () => {
    const { reader } = setup();
    expect(await reader.listDay("2026-12-19")).toMatchObject({ outcome: "listed", reads: [] });
  });

  it("pages past 100 with Offset", async () => {
    const { fake, reader } = setup();
    for (let i = 1; i <= 230; i++) fake.upsert(appointmentRow(i));
    const listing = await reader.listDay("2026-12-19");
    expect(listing.outcome).toBe("listed");
    if (listing.outcome !== "listed") return;
    expect(listing.reads).toHaveLength(230);
    expect(new Set(listing.reads.map((r) => (r.outcome === "found" ? r.recordId : "x"))).size).toBe(230);
    expect(fake.requests.map((r) => new URL(r.url).searchParams.get("Offset"))).toEqual(["0", "100", "200", "230"]);
    expect(PAGE_SIZE).toBe(100);
  });

  it("asks for one more page when a page is exactly full, then stops on the empty one", async () => {
    const { fake, reader } = setup();
    for (let i = 1; i <= 100; i++) fake.upsert(appointmentRow(i));
    const listing = await reader.listDay("2026-12-19");
    expect(listing).toMatchObject({ outcome: "listed" });
    expect(fake.requests).toHaveLength(2);
  });

  it("returns no partial day when a later page fails", async () => {
    const { fake, reader } = setup({ maxAttempts: 1 });
    // Page one is full, page two fails.
    fake.script({ status: 200, body: JSON.stringify(Array.from({ length: 100 }, (_, i) => appointmentRow(i + 1))) }, { status: 504, body: "" });
    const broken = await reader.listDay("2026-12-19");
    expect(broken).toMatchObject({ outcome: "could_not_read", reason: "timeout" });
    expect("reads" in broken).toBe(false);
  });

  it("reports an office-off 400 for the whole day", async () => {
    const { fake, reader } = setup({ maxAttempts: 1 });
    fake.setOfficeOffline(true);
    expect(await reader.listDay("2026-12-19")).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable" });
  });

  it("stops a listing that never ends", async () => {
    const { fake, reader } = setup({ minGapMs: 0 });
    const full = JSON.stringify(Array.from({ length: 100 }, (_, i) => appointmentRow(i + 1)));
    for (let i = 0; i < 80; i++) fake.script({ status: 200, body: full });
    expect(await reader.listDay("2026-12-19")).toMatchObject({ outcome: "could_not_read", reason: "too_many_pages" });
  });

  it("keeps an unreadable row visible instead of dropping it", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: JSON.stringify([appointmentRow(1), { AptNum: 2 }]) });
    const listing = await reader.listDay("2026-12-19");
    expect(listing.outcome).toBe("listed");
    if (listing.outcome === "listed") expect(listing.reads.map((r) => r.outcome)).toEqual(["found", "could_not_read"]);
  });

  it("cannot tell when the answer is not a list", async () => {
    const { fake, reader } = setup();
    fake.script({ status: 200, body: '{"not":"a list"}' });
    expect(await reader.listDay("2026-12-19")).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });
});

describe("reading the providers", () => {
  it("returns every provider with its spoken names, with GET /providers", async () => {
    const { fake, reader } = setup();
    fake.setProviders([providerRow(1, { FName: "Amara", LName: "Osei", Abbr: "DOC1" }), providerRow(3, { FName: "Priya", LName: "Nair", Abbr: "DOC2" })]);
    const read = await reader.readProviders!();
    expect(read).toMatchObject({ outcome: "read", providers: [{ id: "1", names: ["Dr. Osei", "Amara Osei", "DOC1"] }, { id: "3", names: ["Dr. Nair", "Priya Nair", "DOC2"] }] });
    expect(new URL(fake.requests[0].url).pathname).toBe("/api/v1/providers");
    expect(fake.requests.every((r) => r.method === "GET" && r.authorization === "ODFHIR DEVKEYabc123/CUSTKEYdef456")).toBe(true);
  });

  it("pages with Offset until an empty page", async () => {
    const { fake, reader } = setup();
    fake.setProviders(Array.from({ length: PAGE_SIZE + 5 }, (_, i) => providerRow(i + 1, { LName: `Name${i + 1}` })));
    const read = await reader.readProviders!();
    expect(read.outcome === "read" && read.providers.length).toBe(PAGE_SIZE + 5);
    expect(fake.requests.map((r) => new URL(r.url).searchParams.get("Offset"))).toEqual(["0", String(PAGE_SIZE), String(PAGE_SIZE + 5)]);
  });

  it("stops when a page gives nothing new, as a server that ignores Offset would", async () => {
    const { fake, reader } = setup();
    const page = JSON.stringify([providerRow(1, { LName: "Osei" })]);
    fake.script({ status: 200, body: page }, { status: 200, body: page });
    const read = await reader.readProviders!();
    expect(read).toMatchObject({ outcome: "read", providers: [{ id: "1" }] });
    expect(fake.requests).toHaveLength(2);
  });

  it("goes through the same gate: requests are spaced", async () => {
    const { fake, reader, clock } = setup();
    fake.setProviders([providerRow(1, { LName: "Osei" })]);
    await reader.readById("1");
    await reader.readProviders!();
    const times = fake.requests.map((r) => r.atMs);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(5000);
    expect(clock.sleeps.length).toBeGreaterThan(0);
  });

  it("is could_not_read, never an empty list, when the office is off, the key is wrong or the answer is odd", async () => {
    const a = setup();
    a.fake.setOfficeOffline(true);
    expect(await a.reader.readProviders!()).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable" });

    const b = setup({ maxAttempts: 1 });
    b.fake.script({ status: 401, body: '"Unauthorized."' });
    expect(await b.reader.readProviders!()).toMatchObject({ outcome: "could_not_read", reason: "unauthorized" });

    const c = setup();
    c.fake.script({ status: 200, body: '{"not":"a list"}' });
    expect(await c.reader.readProviders!()).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });

    const d = setup();
    d.fake.script({ status: 200, body: JSON.stringify([{ Abbr: "X" }]) });
    expect(await d.reader.readProviders!()).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });

    const e = setup();
    e.fake.script({ status: 404, body: '"Appointment not found."' });
    expect(await e.reader.readProviders!()).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });

  it("carries no key and no response text in what it returns", async () => {
    const { fake, reader } = setup({ maxAttempts: 1 });
    fake.script({ status: 500, body: "secret body DEVKEYabc123" });
    const text = JSON.stringify(await reader.readProviders!());
    expect(text).not.toMatch(/DEVKEYabc123|CUSTKEYdef456|secret body/);
  });

  it("returns nothing but ids and names, even when the live rows carry an SSN and a birthdate", async () => {
    const { fake, reader } = setup();
    fake.setProviders([providerRow(1, { FName: "Doctor", LName: "One", SSN: "123-45-6789", Birthdate: "1970-01-01" })]);
    const read = await reader.readProviders!();
    expect(read).toMatchObject({ outcome: "read", providers: [{ id: "1", names: ["Dr. One", "Doctor One", "DOC1"] }] });
    expect(JSON.stringify(read)).not.toMatch(/123-45|1970|SSN|Birthdate/);
  });

  it("a list longer than the report can hold is could_not_read, never cut short", async () => {
    const { fake, reader } = setup({ minGapMs: 0 });
    fake.setProviders(Array.from({ length: 501 }, (_, i) => providerRow(i + 1, { LName: `Name${i + 1}` })));
    const read = await reader.readProviders!();
    expect(read).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
    expect("providers" in read).toBe(false);
    fake.setProviders(Array.from({ length: 500 }, (_, i) => providerRow(i + 1, { LName: `Name${i + 1}` })));
    const ok = await reader.readProviders!();
    expect(ok.outcome === "read" && ok.providers.length).toBe(500);
  });

  it("can be cancelled", async () => {
    const { reader } = setup();
    const controller = new AbortController();
    controller.abort();
    expect(await reader.readProviders!(controller.signal)).toMatchObject({ outcome: "could_not_read", reason: "aborted" });
  });
});

describe("listRange", () => {
  it("lists every appointment between two days, paged, with only GET requests", async () => {
    const { fake, reader } = setup({ minGapMs: 0 });
    for (let i = 0; i < PAGE_SIZE + 5; i++) fake.upsert(appointmentRow(300 + i, { AptDateTime: "2026-12-20 10:00:00 -08:00" }));
    fake.upsert(appointmentRow(1, { AptDateTime: "2026-12-10 10:00:00 -08:00" }));
    fake.upsert(appointmentRow(2, { AptDateTime: "2027-03-02 10:00:00 -08:00" }));
    const listing = await reader.listRange!("2026-12-12", "2027-02-10");
    expect(listing.outcome === "listed" && listing.reads.length).toBe(PAGE_SIZE + 5);
    expect(new Set(fake.requests.map((r) => r.method))).toEqual(new Set(["GET"]));
    const first = new URL(fake.requests[0].url).searchParams;
    expect([first.get("dateStart"), first.get("dateEnd")]).toEqual(["2026-12-12", "2027-02-10"]);
  });

  it("is could_not_read, never an empty list, when the office is off or the key is wrong", async () => {
    const { fake, reader } = setup({ minGapMs: 0, maxAttempts: 1 });
    fake.setOfficeOffline(true);
    expect(await reader.listRange!("2026-12-12", "2027-02-10")).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable" });
    fake.setOfficeOffline(false);
    fake.script({ status: 401, body: '"Unauthorized."' });
    expect(await reader.listRange!("2026-12-12", "2027-02-10")).toMatchObject({ outcome: "could_not_read", reason: "unauthorized" });
  });

  it("with a patient asks only for that patient's rows and stops at a short or empty page", async () => {
    const { fake, reader } = setup({ minGapMs: 0 });
    fake.upsert(appointmentRow(401, { PatNum: 7 }));
    fake.upsert(appointmentRow(402, { PatNum: 8 }));
    fake.upsert(appointmentRow(403, { PatNum: 7 }));
    const listing = await reader.listRange!("2026-12-12", "2027-01-11", undefined, "7");
    expect(listing.outcome === "listed" && listing.reads.map((r) => r.recordId)).toEqual(["401", "403"]);
    const asked = fake.requests.map((r) => new URL(r.url).searchParams);
    expect(asked.every((q) => q.get("PatNum") === "7")).toBe(true);
    expect(asked.length).toBeLessThanOrEqual(2);
  });

  it("reads at most 3 pages for one patient, then says too many rather than guessing", async () => {
    const { fake, reader } = setup({ minGapMs: 0 });
    for (let i = 0; i < PAGE_SIZE * 3 + 1; i++) fake.upsert(appointmentRow(1000 + i, { PatNum: 7, AptDateTime: "2026-12-20 10:00:00 -08:00" }));
    expect(await reader.listRange!("2026-12-12", "2027-01-11", undefined, "7")).toMatchObject({ outcome: "could_not_read", reason: "too_many_pages" });
    expect(fake.requests).toHaveLength(3);
  });

  it("will not send a patient number that is not a number", async () => {
    const { fake, reader } = setup();
    for (const bad of ["", "7&x=1", "0", "-1", "abc"]) {
      expect(await reader.listRange!("2026-12-12", "2027-01-11", undefined, bad)).toMatchObject({ outcome: "could_not_read", reason: "od_bad_request" });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("will not send a request for a bad or backwards range", async () => {
    const { fake, reader } = setup();
    for (const [a, b] of [["12/12/2026", "2027-02-10"], ["2026-12-12", "soon"], ["2027-02-10", "2026-12-12"]]) {
      expect(await reader.listRange!(a, b)).toMatchObject({ outcome: "could_not_read", reason: "od_bad_request" });
    }
    expect(fake.requests).toHaveLength(0);
  });
});
