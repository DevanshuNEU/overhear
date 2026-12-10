// @vitest-environment node
// The reader's history read: GET /histappointments for one appointment number, mapped to the report's history union.
import { beforeEach, describe, expect, it } from "vitest";
import { createOpenDentalReader, OPEN_DENTAL_BASE, resetGatesForTests } from "./client";
import { appointmentRow, createFakeOpenDental, fakeClock } from "./fake";
import { fixtureJson, fixtureText } from "./fixtures/load";
import { mapHistory } from "./map";

const KEYS = { developerKey: "DEVKEYabc123", customerKey: "CUSTKEYdef456" };

beforeEach(() => resetGatesForTests());

function setup(over: { minGapMs?: number; maxAttempts?: number } = {}) {
  const clock = fakeClock(1_800_000_000_000);
  const fake = createFakeOpenDental({ now: clock.now, ...KEYS });
  const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, ...over });
  return { clock, fake, reader };
}

describe("mapHistory", () => {
  it("reads the recorded history of our own row: every row is an event and none is a removal", () => {
    expect(mapHistory(fixtureJson("history-85"))).toEqual({ status: "read", events: 3, deletedAtMs: null });
  });

  it("an empty list is a history with no events, not a failure", () => {
    expect(mapHistory([])).toEqual({ status: "read", events: 0, deletedAtMs: null });
  });

  // SYNTHETIC: history-85 plus one Deleted row, stamped 2026-12-09 21:45:10 -08:00.
  it("takes the stamp of the first Deleted row as the removal, and still counts every row", () => {
    expect(mapHistory(fixtureJson("synthetic-history-deleted-85"))).toEqual({ status: "read", events: 4, deletedAtMs: Date.UTC(2026, 11, 10, 5, 45, 10) });
  });

  it("only Deleted is a removal: Missed and Cancelled are events and nothing more", () => {
    const rows = ["Created", "Missed", "Cancelled", "Changed"].map((a, i) => ({ HistApptAction: a, HistDateTStamp: `2026-12-09 21:4${i}:00 -08:00` }));
    expect(mapHistory(rows)).toEqual({ status: "read", events: 4, deletedAtMs: null });
  });

  it("uses the first Deleted row when there are two", () => {
    const rows = [
      { HistApptAction: "Created", HistDateTStamp: "2026-12-09 21:40:00 -08:00" },
      { HistApptAction: "Deleted", HistDateTStamp: "2026-12-09 21:41:00 -08:00" },
      { HistApptAction: "Deleted", HistDateTStamp: "2026-12-09 21:42:00 -08:00" },
    ];
    expect(mapHistory(rows)).toEqual({ status: "read", events: 3, deletedAtMs: Date.UTC(2026, 11, 10, 5, 41, 0) });
  });

  it("cannot tell, never 'no events', when the answer is not a list of rows or a Deleted row has no readable stamp", () => {
    const unreadable = { status: "could_not_read", reason: "unreadable_response" };
    expect(mapHistory({ not: "a list" })).toEqual(unreadable);
    expect(mapHistory([1])).toEqual(unreadable);
    expect(mapHistory([{ HistApptAction: "Deleted" }])).toEqual(unreadable);
    expect(mapHistory([{ HistApptAction: "Deleted", HistDateTStamp: "0001-01-01 00:00:00 -08:00" }])).toEqual(unreadable);
  });
});

describe("the reader's readHistory", () => {
  it("asks GET /histappointments for the number, with the offset format and the key", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    await reader.readHistory!("85");
    const req = fake.requests[0];
    expect(req.method).toBe("GET");
    expect(req.url.startsWith(`${OPEN_DENTAL_BASE}/histappointments?AptNum=85&`)).toBe(true);
    expect(new URL(req.url).searchParams.get("DateTimeFormatString")).toBe("yyyy-MM-dd HH:mm:ss zzz");
    expect(req.authorization).toBe("ODFHIR DEVKEYabc123/CUSTKEYdef456");
  });

  it("reads the history of a row we made, and the one a removal leaves (synthetic)", async () => {
    const { fake, reader } = setup();
    fake.upsert(appointmentRow(85));
    expect(await reader.readHistory!("85")).toEqual({ status: "read", events: 1, deletedAtMs: null });
    fake.script({ status: 200, body: fixtureText("synthetic-history-deleted-85") });
    expect(await reader.readHistory!("85")).toEqual({ status: "read", events: 4, deletedAtMs: Date.UTC(2026, 11, 10, 5, 45, 10) });
  });

  it("a 200 with an empty list is read with no events", async () => {
    const { reader } = setup();
    expect(await reader.readHistory!("999")).toEqual({ status: "read", events: 0, deletedAtMs: null });
  });

  it("goes through the same gate as every other read", async () => {
    const { fake, reader } = setup({ minGapMs: 5_000 });
    fake.upsert(appointmentRow(85));
    await reader.readById("85");
    await reader.readHistory!("85");
    expect(fake.requests[1].atMs - fake.requests[0].atMs).toBeGreaterThanOrEqual(5_000);
  });

  it("says why it could not read, never 'no events'", async () => {
    const { fake, reader } = setup({ maxAttempts: 1 });
    fake.script({ status: 404, body: '"Not found."' });
    expect(await reader.readHistory!("85")).toEqual({ status: "could_not_read", reason: "unexpected_status" });
    fake.script({ status: 500, body: fixtureText("synthetic-500") });
    expect(await reader.readHistory!("85")).toEqual({ status: "could_not_read", reason: "server_error" });
    fake.script({ status: 200, body: '{"not":"a list"}' });
    expect(await reader.readHistory!("85")).toEqual({ status: "could_not_read", reason: "unreadable_response" });
    fake.setOfficeOffline(true);
    expect(await reader.readHistory!("85")).toEqual({ status: "could_not_read", reason: "office_unreachable" });
  });

  it("refuses a number that is not an appointment number, without a request", async () => {
    const { fake, reader } = setup();
    expect(await reader.readHistory!("085")).toEqual({ status: "could_not_read", reason: "od_bad_request" });
    expect(await reader.readHistory!("1; x")).toEqual({ status: "could_not_read", reason: "od_bad_request" });
    expect(fake.requests).toHaveLength(0);
  });
});
