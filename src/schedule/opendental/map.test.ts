// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureJson, fixtureText, FIXTURE_STATUS, scheduledRow } from "./fixtures/load";
import { activeFor, classifyResponse, mapAppointment, mapAbsent, mapProviders, parseOdTime } from "./map";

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
      createdOffsetMinutes: -480,
      changedAt: Date.UTC(2026, 11, 10, 5, 41, 45),
      changedOffsetMinutes: -480,
      note: "overhear-demo:2cea1e",
      op: 1,
      provNum: 1,
      lengthMinutes: 40,
      serverTimeMs: null,
      serverOffsetMinutes: null,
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

describe("every fixture file", () => {
  const dir = path.join(__dirname, "fixtures");
  const onDisk = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, "")).sort();

  it("is listed in FIXTURE_STATUS, and every listed name is a file", () => {
    expect(Object.keys(FIXTURE_STATUS).sort()).toEqual(onDisk);
  });

  it.each(Object.keys(FIXTURE_STATUS) as (keyof typeof FIXTURE_STATUS)[])("%s is valid JSON the mapper and the classifier can read", (name) => {
    const json = fixtureJson(name);
    const status = FIXTURE_STATUS[name];
    const verdict = classifyResponse(status, fixtureText(name));
    if (status >= 200 && status < 300) {
      expect(verdict).toEqual({ kind: "ok" });
      const rows = Array.isArray(json) ? json : [json];
      if (name === "providers-test-database") {
        expect(mapProviders(rows)).toHaveLength(4);
        return;
      }
      for (const row of rows) {
        // History rows have no serverDateTime and carry history-only fields; both still map.
        expect(mapAppointment(row, READ_AT).outcome).toBe(name === "appointment-no-offset" ? "could_not_read" : "found");
      }
    } else {
      expect(verdict.kind === "absent" || verdict.kind === "fail").toBe(true);
      expect(typeof json).toBe("string");
    }
  });

  it("holds no free text but our tag: every Note starts with the tag and no other text field is filled", () => {
    const FREE = ["ProcDescript", "colorOverride", "unschedStatus"];
    for (const name of ["appointment-85", "history-85", "day-2026-12-19", "derived-moved-85"] as const) {
      const json = fixtureJson(name);
      for (const row of (Array.isArray(json) ? json : [json]) as Record<string, unknown>[]) {
        expect(String(row.Note)).toMatch(/^overhear-demo:[A-Za-z0-9_-]*$/);
        for (const key of FREE) expect(row[key] ?? "").toBe("");
      }
    }
  });
});

describe("recorded fixtures of appointment 85", () => {
  it("maps the recorded Broken row to the same read as the first capture, apart from the server clock", () => {
    const recorded = mapAppointment(fixtureJson("appointment-85"), READ_AT);
    const first = mapAppointment(fixtureJson("appointment-broken"), READ_AT);
    expect(recorded).toMatchObject({ outcome: "found", recordId: "85", status: "Broken", active: false, startLocal: "2026-12-19 11:20:00" });
    expect({ ...recorded, serverTimeMs: null }).toEqual({ ...first, serverTimeMs: null });
  });

  it("maps the recorded day listing to the one appointment", () => {
    const rows = fixtureJson("day-2026-12-19") as unknown[];
    expect(rows.map((r) => mapAppointment(r, READ_AT)).map((r) => r.outcome === "found" && r.recordId)).toEqual(["85"]);
  });

  it("history shows Created, then a move, then Broken", () => {
    const rows = fixtureJson("history-85") as Record<string, unknown>[];
    expect(rows.map((r) => [r.HistApptAction, r.AptStatus, String(r.AptDateTime).slice(11, 16)])).toEqual([
      ["Created", "Scheduled", "10:20"],
      ["Changed", "Scheduled", "11:20"],
      ["Changed", "Broken", "11:20"],
    ]);
  });

  it("the derived updated-time state is the history row after the move: Scheduled at 11:20", () => {
    expect(mapAppointment(fixtureJson("derived-moved-85"), READ_AT)).toMatchObject({
      outcome: "found",
      recordId: "85",
      status: "Scheduled",
      active: true,
      startLocal: "2026-12-19 11:20:00",
      startOffsetMinutes: -480,
      serverTimeMs: null,
    });
  });
});

describe("synthetic-500", () => {
  it("is a 500 that is a could-not-read, retried, and never absent", () => {
    expect(classifyResponse(FIXTURE_STATUS["synthetic-500"], fixtureText("synthetic-500"))).toEqual({ kind: "fail", reason: "server_error", retry: true });
  });
});

describe("mapProviders", () => {
  // SYNTHETIC rows in the shape of GET /providers (ProvNum, Abbr, FName, LName, IsHidden). Made up, not recorded.
  const rows = [
    { ProvNum: 1, Abbr: "DOC1", FName: "Amara", LName: "Osei", IsHidden: "false" },
    { ProvNum: 3, Abbr: "DOC2", FName: "Priya", LName: "Nair", IsHidden: "false" },
  ];

  it("gives each provider's id as text and its spoken names, Dr. surname first", () => {
    expect(mapProviders(rows)).toEqual([
      { id: "1", names: ["Dr. Osei", "Amara Osei", "DOC1"] },
      { id: "3", names: ["Dr. Nair", "Priya Nair", "DOC2"] },
    ]);
  });

  it("leaves out a part that is empty and keeps a provider that has only an abbreviation", () => {
    expect(mapProviders([{ ProvNum: 5, Abbr: "HYG1", FName: "", LName: "" }])).toEqual([{ id: "5", names: ["HYG1"] }]);
    expect(mapProviders([{ ProvNum: 6, Abbr: "", FName: "", LName: "Reyes" }])).toEqual([{ id: "6", names: ["Dr. Reyes"] }]);
  });

  it("keeps the first of a provider that appears twice", () => {
    expect(mapProviders([rows[0], { ...rows[0], LName: "Other" }])).toEqual([{ id: "1", names: ["Dr. Osei", "Amara Osei", "DOC1"] }]);
  });

  it("is null when any row cannot be read: a partial list is never returned", () => {
    expect(mapProviders([rows[0], { Abbr: "X", LName: "NoNumber" }])).toBeNull();
    expect(mapProviders([rows[0], { ProvNum: 0, LName: "Zero" }])).toBeNull();
    expect(mapProviders([rows[0], { ProvNum: "7", LName: "Text" }])).toBeNull();
    expect(mapProviders([rows[0], "nope"])).toBeNull();
    expect(mapProviders([rows[0], { ProvNum: 8, LName: 5 }])).toBeNull();
  });

  it("keeps only the id and the names: a live row's SSN, birthdate and every other field never leave it", () => {
    const live = { ProvNum: 1, Abbr: "DOC1", FName: "Doctor", LName: "One", IsHidden: "false", SSN: "123-45-6789", Birthdate: "1970-01-01", StateLicense: "L-9", NationalProvID: "1234567893", Phone: "555-0100" };
    const out = mapProviders([live]);
    expect(out).toEqual([{ id: "1", names: ["Dr. One", "Doctor One", "DOC1"] }]);
    expect(Object.keys(out![0]).sort()).toEqual(["id", "names"]);
    expect(JSON.stringify(out)).not.toMatch(/123-45|1970|L-9|1234567893|555-0100/);
  });

  it("reads the shape of the test database's list", () => {
    const rows = fixtureJson("providers-test-database") as unknown[];
    expect(mapProviders(rows)).toEqual([
      { id: "1", names: ["Dr. One", "Doctor One", "DOC1"] },
      { id: "2", names: ["Dr. One", "Hygienist One", "HYG1"] },
      { id: "3", names: ["Dr. Two", "Doctor Two", "DOC2"] },
      { id: "4", names: ["Dr. Two", "Hygienist Two", "HYG2"] },
    ]);
  });

  it("drops control characters and cuts a very long name, so nothing odd reaches a report", () => {
    const [p] = mapProviders([{ ProvNum: 9, Abbr: "", FName: "A\u0000B", LName: "C".repeat(200) }])!;
    for (const name of p.names) {
      expect(name.length).toBeLessThanOrEqual(80);
      expect(name).not.toMatch(/\p{C}/u);
    }
  });
});
