// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { createOpenDentalReader, resetGatesForTests } from "./client";
import { appointmentRow, createFakeOpenDental, fakeClock } from "./fake";
import { deriveMoved, isOurs, recordFixtures, sameButClock, scrubRow } from "./record";

const KEYS = { developerKey: "devkey", customerKey: "custkey" };

function setup() {
  resetGatesForTests();
  const clock = fakeClock();
  const fake = createFakeOpenDental({ now: clock.now, developerKey: KEYS.developerKey, customerKey: KEYS.customerKey });
  const reader = createOpenDentalReader({ keys: KEYS, fetch: fake.fetch, now: clock.now, sleep: clock.sleep });
  return { fake, reader };
}

const ours = (aptNum: number, over: Record<string, unknown> = {}) => appointmentRow(aptNum, { Note: "overhear-demo:abc123", ...over });
const theirs = (aptNum: number, over: Record<string, unknown> = {}) => appointmentRow(aptNum, { Note: "Jane Roe, call back about crown", ProcDescript: "Crown", ...over });

describe("isOurs", () => {
  it("accepts a Note that starts with the tag", () => {
    expect(isOurs({ Note: "overhear-demo:2cea1e" })).toBe(true);
  });
  it.each([
    ["another developer's note", "someone else's test"],
    ["the tag only mid-Note", "copied from overhear-demo:2cea1e"],
    ["the tag after a space", " overhear-demo:2cea1e"],
    ["a similar prefix", "overhear-demo 2cea1e"],
    ["a different case", "Overhear-Demo:2cea1e"],
    ["an empty note", ""],
  ])("rejects %s", (_name, note) => {
    expect(isOurs({ Note: note })).toBe(false);
  });
  it("rejects a row with no Note and anything that is not a row", () => {
    expect(isOurs({})).toBe(false);
    expect(isOurs({ Note: 5 })).toBe(false);
    expect(isOurs(null)).toBe(false);
    expect(isOurs("overhear-demo:x")).toBe(false);
    expect(isOurs([{ Note: "overhear-demo:x" }])).toBe(false);
  });
});

describe("scrubRow", () => {
  it("keeps the tag, numbers, statuses and times as they are", () => {
    const row = ours(85, { PatNum: 34, AptStatus: "Broken" });
    expect(scrubRow(row)).toEqual(row);
  });
  it("blanks free text, including text after the tag", () => {
    const out = scrubRow(ours(85, { Note: "overhear-demo:abc123 call Jane Roe 555-0100", ProcDescript: "Crown, Jane Roe", colorOverride: "red", Extra: "anything typed", unschedStatus: "Jane" }));
    expect(out).toMatchObject({ Note: "overhear-demo:abc123", ProcDescript: "", colorOverride: "", Extra: "", unschedStatus: "" });
  });
  it("leaves nothing of a person in what it keeps", () => {
    expect(JSON.stringify(scrubRow(ours(1, { ProcDescript: "Jane Roe", Other: "Jane Roe" })))).not.toContain("Jane");
  });
  it("returns null for a row that is not ours", () => {
    expect(scrubRow(theirs(7))).toBeNull();
    expect(scrubRow(appointmentRow(7, { Note: "x overhear-demo:abc123" }))).toBeNull();
  });
});

describe("deriveMoved", () => {
  it("takes the row after the move, without the history-only fields", () => {
    const base = { AptNum: 1, AptStatus: "Scheduled", Note: "overhear-demo:a" };
    const moved = deriveMoved([
      { ...base, HistApptAction: "Created", AptDateTime: "2026-12-19 10:20:00 -08:00" },
      { ...base, HistApptAction: "Changed", AptDateTime: "2026-12-19 11:20:00 -08:00", HistApptNum: 2, ApptSource: "EConnector" },
      { ...base, HistApptAction: "Changed", AptStatus: "Broken", AptDateTime: "2026-12-19 11:20:00 -08:00" },
    ]);
    expect(moved).toEqual({ ...base, AptDateTime: "2026-12-19 11:20:00 -08:00" });
  });
  it("is null when the time never moved", () => {
    const row = { HistApptAction: "Created", AptDateTime: "2026-12-19 10:20:00 -08:00" };
    expect(deriveMoved([row, { ...row, HistApptAction: "Changed", AptStatus: "Broken" }])).toBeNull();
  });
});

describe("recordFixtures", () => {
  beforeEach(() => resetGatesForTests());

  it("records our row: the appointment, its history and the day listing", async () => {
    const { fake, reader } = setup();
    fake.upsert(ours(85));
    fake.upsert(ours(85, { AptDateTime: "2026-12-19 11:20:00 -08:00" }));
    fake.setStatus(85, "Broken");
    const { files } = await recordFixtures(reader, { aptNums: ["85"], range: { start: "2026-12-19", end: "2026-12-19" } });
    expect(files.map((f) => f.name)).toEqual(["day-2026-12-19", "appointment-85", "history-85", "derived-moved-85"]);
    expect(((files[2].json as Record<string, unknown>[]).map((r) => r.HistApptAction))).toEqual(["Created", "Changed", "Changed"]);
    expect(files[1].json).toMatchObject({ AptNum: 85, AptStatus: "Broken", Note: "overhear-demo:abc123" });
  });

  it("never writes a row from another developer, listed or asked for by number", async () => {
    const { fake, reader } = setup();
    fake.upsert(ours(10));
    fake.upsert(theirs(11));
    fake.upsert(appointmentRow(12, { Note: "see overhear-demo:abc123 for details" }));
    const { files, notes } = await recordFixtures(reader, { aptNums: ["11", "12"], range: { start: "2026-12-19", end: "2026-12-19" } });
    const text = JSON.stringify(files);
    expect(text).not.toContain("Jane Roe");
    expect(text).not.toContain("Crown");
    expect(text).not.toContain("see overhear-demo");
    expect(files.map((f) => f.name)).toEqual(["day-2026-12-19", "appointment-10", "history-10"]);
    expect((files[0].json as { AptNum: number }[]).map((r) => r.AptNum)).toEqual([10]);
    expect(notes.join("\n")).toContain("AptNum 11: not ours");
    expect(notes.join("\n")).toContain("AptNum 12: not ours");
  });

  it("drops another developer's history rows even when the appointment is ours", async () => {
    const { fake, reader } = setup();
    fake.upsert(theirs(20));
    fake.upsert(ours(20));
    const { files } = await recordFixtures(reader, { aptNums: ["20"] });
    const history = files.find((f) => f.name === "history-20")!.json as Record<string, unknown>[];
    expect(history).toHaveLength(1);
    expect(JSON.stringify(files)).not.toContain("Jane Roe");
  });

  it("skips an appointment that is absent and says so", async () => {
    const { reader } = setup();
    const { files, notes } = await recordFixtures(reader, { aptNums: ["999"] });
    expect(files).toEqual([]);
    expect(notes).toEqual(["AptNum 999: not found, skipped."]);
  });

  it("sends GET requests only", async () => {
    const { fake, reader } = setup();
    fake.upsert(ours(1));
    await recordFixtures(reader, { aptNums: ["1"], range: { start: "2026-12-19", end: "2026-12-19" } });
    expect(fake.requests.length).toBeGreaterThan(0);
    expect(new Set(fake.requests.map((r) => r.method))).toEqual(new Set(["GET"]));
  });

  it("is idempotent: the same names and the same files each time", async () => {
    const { fake, reader } = setup();
    fake.upsert(ours(1));
    const a = await recordFixtures(reader, { aptNums: ["1"] });
    const b = await recordFixtures(reader, { aptNums: ["1"] });
    expect(b.files.map((f) => f.name)).toEqual(a.files.map((f) => f.name));
    expect(b.files.every((f, i) => sameButClock(f.json, a.files[i].json))).toBe(true);
  });
});

describe("sameButClock", () => {
  it("ignores serverDateTime and nothing else", () => {
    expect(sameButClock({ serverDateTime: "a", AptNum: 1 }, { serverDateTime: "b", AptNum: 1 })).toBe(true);
    expect(sameButClock([{ serverDateTime: "a", AptNum: 1 }], [{ serverDateTime: "b", AptNum: 2 }])).toBe(false);
  });
});
