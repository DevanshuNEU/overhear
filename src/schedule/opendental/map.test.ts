// @vitest-environment node
import { describe, expect, it } from "vitest";
import { fixtureJson, fixtureText, FIXTURE_STATUS, scheduledRow } from "./fixtures/load";
import { activeFor, classifyResponse, mapAppointment, mapAbsent, parseOdTime } from "./map";

const READ_AT = 1_800_000_000_000;

describe("parseOdTime", () => {
  it("reads a Pacific winter time", () => {
    expect(parseOdTime("2026-12-19 10:20:00 -08:00")).toEqual({
      local: "2026-12-19 10:20:00",
      offsetMinutes: -480,
      epochMs: Date.UTC(2026, 11, 19, 18, 20, 0),
      year: 2026,
    });
  });
  it("reads a Pacific summer time", () => {
    const t = parseOdTime("2026-07-01 09:00:00 -07:00");
    expect(t?.offsetMinutes).toBe(-420);
    expect(t?.epochMs).toBe(Date.UTC(2026, 6, 1, 16, 0, 0));
  });
  it("reads a half-hour offset east of UTC", () => {
    const t = parseOdTime("2026-12-19 10:20:00 +05:30");
    expect(t?.offsetMinutes).toBe(330);
    expect(t?.epochMs).toBe(Date.UTC(2026, 11, 19, 4, 50, 0));
  });
  it("parses year 1, which Open Dental uses for an empty time, and reports the year", () => {
    expect(parseOdTime("0001-01-01 00:00:00 -08:00")).toMatchObject({ year: 1 });
  });
  it.each([
    ["no offset", "2026-12-19 10:20:00"],
    ["offset without colon", "2026-12-19 10:20:00 -0800"],
    ["T separator", "2026-12-19T10:20:00 -08:00"],
    ["date only", "2026-12-19"],
    ["empty", ""],
    ["trailing text", "2026-12-19 10:20:00 -08:00 PST"],
    ["leading space", " 2026-12-19 10:20:00 -08:00"],
    ["month 13", "2026-13-19 10:20:00 -08:00"],
    ["Feb 30", "2026-02-30 10:20:00 -08:00"],
    ["hour 24", "2026-12-19 24:20:00 -08:00"],
    ["offset minutes 60", "2026-12-19 10:20:00 -08:60"],
    ["offset hours 15", "2026-12-19 10:20:00 +15:00"],
    ["no sign", "2026-12-19 10:20:00 08:00"],
  ])("rejects %s", (_name, text) => {
    expect(parseOdTime(text)).toBeNull();
  });
  it("rejects a value that is not a string", () => {
    expect(parseOdTime(20261219 as unknown as string)).toBeNull();
    expect(parseOdTime(null as unknown as string)).toBeNull();
  });
});

describe("activeFor", () => {
  it.each(["Scheduled", "Complete", "ASAP"])("%s is active", (s) => expect(activeFor(s)).toBe(true));
  it.each(["Broken", "UnschedList", "Planned", "PtNote", "PtNoteCompleted"])("%s is not active", (s) => expect(activeFor(s)).toBe(false));
  it.each(["", "scheduled", "Cancelled", "Scheduled ", "7"])("%j is unknown", (s) => expect(activeFor(s)).toBe("unknown"));
});

describe("mapAppointment", () => {
  it("maps the Scheduled row", () => {
    const read = mapAppointment(scheduledRow(), READ_AT);
    expect(read).toEqual({
      source: "opendental",
      outcome: "found",
      recordId: "85",
      patientRef: "34",
      status: "Scheduled",
      active: true,
      startLocal: "2026-12-19 10:20:00",
      startOffsetMinutes: -480,
      createdAt: Date.UTC(2026, 11, 10, 5, 41, 45),
      changedAt: Date.UTC(2026, 11, 10, 5, 41, 45),
      note: "overhear-demo:2cea1e",
      op: 1,
      provNum: 1,
      serverTimeMs: null,
      readAtMs: READ_AT,
    });
  });

  it("maps the Broken row, with the server clock", () => {
    const read = mapAppointment(fixtureJson("appointment-broken"), READ_AT);
    expect(read).toMatchObject({
      outcome: "found",
      recordId: "85",
      status: "Broken",
      active: false,
      startLocal: "2026-12-19 11:20:00",
      startOffsetMinutes: -480,
      changedAt: Date.UTC(2026, 11, 10, 5, 41, 48),
      serverTimeMs: Date.UTC(2026, 11, 10, 5, 42, 3),
    });
  });

  it("maps every row of a range read", () => {
    const rows = fixtureJson("range-broken") as unknown[];
    expect(rows.map((r) => mapAppointment(r, READ_AT).outcome)).toEqual(["found"]);
  });

  it("cannot tell from a row without offsets", () => {
    const read = mapAppointment(fixtureJson("appointment-no-offset"), READ_AT);
    expect(read).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response", recordId: "85" });
  });

  it("keeps an unknown status as found with active unknown", () => {
    const read = mapAppointment({ ...scheduledRow(), AptStatus: "Teleported" }, READ_AT);
    expect(read).toMatchObject({ outcome: "found", status: "Teleported", active: "unknown" });
  });

  it("cannot tell when the start time is malformed", () => {
    const read = mapAppointment({ ...scheduledRow(), AptDateTime: "next Tuesday" }, READ_AT);
    expect(read).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });

  it("cannot tell when the change stamp is malformed", () => {
    const read = mapAppointment({ ...scheduledRow(), DateTStamp: "2026-12-09 21:41:45" }, READ_AT);
    expect(read.outcome).toBe("could_not_read");
  });

  it("cannot tell when the status is not a string", () => {
    expect(mapAppointment({ ...scheduledRow(), AptStatus: 1 }, READ_AT).outcome).toBe("could_not_read");
  });

  it("cannot tell when AptNum or PatNum is missing", () => {
    const noApt = { ...scheduledRow(), AptNum: undefined };
    const noPat = { ...scheduledRow(), PatNum: undefined };
    expect(mapAppointment(noApt, READ_AT)).toMatchObject({ outcome: "could_not_read", recordId: null });
    expect(mapAppointment(noPat, READ_AT).outcome).toBe("could_not_read");
  });

  it.each([null, "Appointment not found.", 5, [], undefined])("cannot tell from %j", (raw) => {
    expect(mapAppointment(raw, READ_AT)).toMatchObject({ outcome: "could_not_read", reason: "unreadable_response" });
  });

  it("keeps the read found with an unknown start when AptDateTime is empty (year 1)", () => {
    const read = mapAppointment({ ...scheduledRow(), AptDateTime: "0001-01-01 00:00:00 -08:00" }, READ_AT);
    expect(read).toMatchObject({ outcome: "found", startLocal: null, startOffsetMinutes: null, status: "Scheduled" });
  });

  it("makes createdAt and changedAt null for year 1 and for any year below 1900", () => {
    for (const empty of ["0001-01-01 00:00:00 -08:00", "1899-12-31 23:59:59 -08:00"]) {
      const read = mapAppointment({ ...scheduledRow(), SecDateTEntry: empty, DateTStamp: empty }, READ_AT);
      expect(read).toMatchObject({ outcome: "found", createdAt: null, changedAt: null });
    }
    expect(mapAppointment({ ...scheduledRow(), DateTStamp: "1900-01-01 00:00:00 -08:00" }, READ_AT)).toMatchObject({ changedAt: expect.any(Number) });
  });

  it("makes a start before 1900 unknown too", () => {
    expect(mapAppointment({ ...scheduledRow(), AptDateTime: "1850-05-05 10:00:00 -08:00" }, READ_AT)).toMatchObject({ startLocal: null });
  });

  it("treats a missing note as empty", () => {
    const row = { ...scheduledRow(), Note: undefined };
    expect(mapAppointment(row, READ_AT)).toMatchObject({ outcome: "found", note: "" });
  });
});

describe("mapAbsent", () => {
  it("says the appointment is absent", () => {
    expect(mapAbsent("85", READ_AT)).toEqual({ source: "opendental", outcome: "absent", recordId: "85", readAtMs: READ_AT });
  });
});

describe("classifyResponse", () => {
  it("passes the 200 fixtures", () => {
    expect(classifyResponse(FIXTURE_STATUS["appointment-broken"], fixtureText("appointment-broken"))).toEqual({ kind: "ok" });
  });
  it("calls the 404 fixture absent", () => {
    expect(classifyResponse(FIXTURE_STATUS["missing-404"], fixtureText("missing-404"))).toEqual({ kind: "absent" });
  });
  it("calls the bad-format 400 fixture our own bad request, not retried", () => {
    expect(classifyResponse(FIXTURE_STATUS["bad-format-400"], fixtureText("bad-format-400"))).toEqual({ kind: "fail", reason: "od_bad_request", retry: false });
  });
  it("calls a 400 that names no parameter office unreachable, retried", () => {
    expect(classifyResponse(400, '"The server is not available."')).toEqual({ kind: "fail", reason: "office_unreachable", retry: true });
    expect(classifyResponse(400, "")).toEqual({ kind: "fail", reason: "office_unreachable", retry: true });
  });
  it("never calls a 400 absent", () => {
    for (const body of ['"Appointment not found."', '"dateStart format must be yyyy-MM-dd."', "", "{}"]) {
      expect(classifyResponse(400, body)).not.toEqual({ kind: "absent" });
    }
  });
  it("calls a 404 whose body is not the appointment message a failure, not absent", () => {
    expect(classifyResponse(404, "<html>Not Found</html>")).toMatchObject({ kind: "fail" });
    expect(classifyResponse(404, '"Not found."')).toMatchObject({ kind: "fail" });
  });
  it.each([
    [429, "rate_limited", true],
    [504, "timeout", true],
    [500, "server_error", true],
    [503, "server_error", true],
    [401, "unauthorized", false],
    [403, "unauthorized", false],
    [418, "unexpected_status", false],
    [302, "unexpected_status", false],
  ])("status %i is %s, retry %s", (status, reason, retry) => {
    expect(classifyResponse(status, "")).toEqual({ kind: "fail", reason, retry });
  });
});
