// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CheckFileSchema, type CheckFile, type ReadEvidence } from "./check-file";
import { BACKOFF_MS, dueOf, GHOST_GAP_MS, MAX_READS, morningInstant, newCheck, next, RECHECK_EVERY_MS, visitDateOf, type Event } from "./lifecycle";

const TZ = "America/Los_Angeles";
const MIN = 60_000;
const CALL_END = Date.UTC(2027, 0, 15, 18, 0, 0); // 10:00 in Los Angeles
const SETTLE = 2 * MIN;
const SETTLED = CALL_END + SETTLE;
const MORNING_JAN_20 = Date.UTC(2027, 0, 20, 14, 0, 0); // 06:00 PST

function check(over: Partial<Parameters<typeof newCheck>[0]> = {}): CheckFile {
  return newCheck({ callId: "call_1", forSeq: 3, ref: "85", practiceTz: TZ, callEndMs: CALL_END, settleMs: SETTLE, visitDate: "2027-01-20", nowMs: CALL_END, ...over });
}

const base = { kind: "schedule_read", source: "opendental", via: "by_id", ref: "85", forSeq: 3, clock: "offset_unverified", serverTimeMs: null } as const;
const NOT_READ = { status: "not_read" } as const;

function found(at: number, over: { start?: string | null; active?: boolean | "unknown" } = {}): ReadEvidence {
  return {
    ...base,
    readAtMs: at,
    outcome: "found",
    reason: null,
    history: NOT_READ,
    row: {
      id: "85",
      patientRef: "34",
      status: "Scheduled",
      active: over.active ?? true,
      startLocal: over.start === undefined ? "2027-01-20 10:20:00" : over.start,
      startOffsetMinutes: -480,
      createdAtMs: null,
      createdOffsetMinutes: null,
      changedAtMs: null,
      changedOffsetMinutes: null,
      providerId: null,
      operatory: null,
    },
  };
}
const absent = (at: number, history: ReadEvidence["history"]): ReadEvidence => ({ ...base, readAtMs: at, outcome: "absent", reason: null, row: null, history });
const noEvents = { status: "read", events: 0, deletedAtMs: null } as const;
const failed = (at: number): ReadEvidence => ({ ...base, readAtMs: at, outcome: "could_not_read", reason: "office_unreachable", row: null, history: NOT_READ });

const read = (f: CheckFile, e: ReadEvidence, now = e.readAtMs) => next(f, { type: "read", evidence: e }, now);
/** Applies reads in order, each at its own readAtMs. */
function feed(f: CheckFile, ...evs: ReadEvidence[]): CheckFile {
  return evs.reduce((acc, e) => read(acc, e).file, f);
}
const states = (f: CheckFile) => f.history.map((h) => h.to);

describe("a new check", () => {
  it("waits for the call's end plus the settle time", () => {
    const f = check();
    expect(f.state).toBe("awaiting_settle");
    expect(dueOf(f)).toEqual({ atMs: SETTLED, kind: "first" });
    expect(CheckFileSchema.safeParse(f).success).toBe(true);
  });
  it("a tick changes nothing and says what is due", () => {
    const f = check();
    const out = next(f, { type: "tick" } as Event, SETTLED - 1);
    expect(out.file).toBe(f);
    expect(out.due).toEqual({ atMs: SETTLED, kind: "first" });
  });
});

describe("the first read", () => {
  it("found and active: on_schedule, and the morning read is planned", () => {
    const { file, due } = read(check(), found(SETTLED));
    expect(file.state).toBe("on_schedule");
    expect(file.startLocal).toBe("2027-01-20 10:20:00");
    expect(due).toEqual({ atMs: MORNING_JAN_20, kind: "morning" });
  });
  it("found but not holding a slot: changed_after_call", () => {
    for (const active of [false, "unknown"] as const) expect(read(check(), found(SETTLED, { active })).file.state).toBe("changed_after_call");
  });
  it("absent before the settle time proves nothing", () => {
    const { file, due } = read(check(), absent(SETTLED - 1, noEvents));
    expect(file.state).toBe("awaiting_settle");
    expect(file.absentSamples).toEqual([]);
    expect(due).toEqual({ atMs: SETTLED, kind: "first" });
  });
});

describe("ghost needs two settled absent reads 30 s apart", () => {
  it("one sample is pending, and the second one is due 30 s later", () => {
    const { file, due } = read(check(), absent(SETTLED, noEvents));
    expect(file.state).toBe("pending");
    expect(due).toEqual({ atMs: SETTLED + GHOST_GAP_MS, kind: "confirm" });
  });
  it("a second sample under 30 s later does not count", () => {
    const f = feed(check(), absent(SETTLED, noEvents), absent(SETTLED + 29_999, noEvents));
    expect(f.state).toBe("pending");
    expect(dueOf(f)?.atMs).toBe(SETTLED + 29_999 + GHOST_GAP_MS);
  });
  it("a second sample 30 s later makes a ghost, with rechecks planned", () => {
    const { file, due } = read(feed(check(), absent(SETTLED, noEvents)), absent(SETTLED + GHOST_GAP_MS, noEvents));
    expect(file.state).toBe("ghost");
    expect(states(file)).toEqual(["awaiting_settle", "pending", "ghost"]);
    expect(due).toEqual({ atMs: SETTLED + GHOST_GAP_MS + RECHECK_EVERY_MS, kind: "recheck" });
    expect(file.morningAtMs).toBe(MORNING_JAN_20);
  });
  it("found between the samples is on_schedule, not a ghost", () => {
    const f = feed(check(), absent(SETTLED, noEvents), found(SETTLED + 40_000));
    expect(f.state).toBe("on_schedule");
    expect(f.absentSamples).toEqual([]);
  });
  it("absent with no way to read the history is read_failed, never a ghost", () => {
    const f = feed(check(), absent(SETTLED, NOT_READ));
    expect(f.state).toBe("read_failed");
    const g = feed(check(), absent(SETTLED, { status: "could_not_read", reason: "timeout" }));
    expect(g.state).toBe("read_failed");
  });
});

describe("removal after the call", () => {
  it("a removal stamped after the call's end is changed_after_call", () => {
    const f = feed(check(), absent(SETTLED, { status: "read", events: 2, deletedAtMs: CALL_END + 30_000 }));
    expect(f.state).toBe("changed_after_call");
    expect(f.history.at(-1)?.why).toBe("removed_after_call");
  });
  it("a removal during the call is a ghost at once", () => {
    expect(feed(check(), absent(SETTLED, { status: "read", events: 2, deletedAtMs: CALL_END - 10_000 })).state).toBe("ghost");
  });
  it("history with events but no removal is changed_after_call", () => {
    expect(feed(check(), absent(SETTLED, { status: "read", events: 1, deletedAtMs: null })).state).toBe("changed_after_call");
  });
});

describe("a read that could not be made", () => {
  it("backs off 1, 5, 15, then keeps 15, and is never absent", () => {
    let f = check();
    const waits: number[] = [];
    let t = SETTLED;
    for (let i = 0; i < 5; i += 1) {
      const out = read(f, failed(t));
      f = out.file;
      expect(f.state).toBe("read_failed");
      expect(f.absentSamples).toEqual([]);
      waits.push(out.due!.atMs - t);
      expect(out.due!.kind).toBe("first");
      t = out.due!.atMs;
    }
    expect(waits).toEqual([MIN, 5 * MIN, 15 * MIN, 15 * MIN, 15 * MIN]);
    expect(BACKOFF_MS).toEqual([MIN, 5 * MIN, 15 * MIN]);
    expect(f.failures).toBe(5);
    expect(f.retry?.attempts).toBe(5);
  });
  it("recovers into the state it came from, and the backoff starts over", () => {
    let f = feed(check(), failed(SETTLED), failed(SETTLED + MIN));
    const out = read(f, found(SETTLED + 6 * MIN));
    expect(out.file.state).toBe("on_schedule");
    expect(out.file.retry).toBeNull();
    expect(states(out.file)).toEqual(["awaiting_settle", "read_failed", "awaiting_settle", "on_schedule"]);
    expect(out.file.history.map((h) => h.why)).toEqual(["created", "read_failed_office_unreachable", "read_recovered", "found_active"]);
    f = read(out.file, failed(MORNING_JAN_20)).file;
    expect(f.retry?.attempts).toBe(1);
  });
  it("a failed morning read keeps the booking's place: found later is still on_schedule", () => {
    const f = feed(check(), found(SETTLED), failed(MORNING_JAN_20));
    expect(f.state).toBe("read_failed");
    expect(f.retry).toMatchObject({ kind: "morning", resume: "on_schedule" });
    const g = read(f, found(MORNING_JAN_20 + MIN)).file;
    expect(g.state).toBe("on_schedule");
    expect(g.morningAtMs).toBeNull();
  });
  it("keeps the samples when a confirming read fails", () => {
    const f = feed(check(), absent(SETTLED, noEvents), failed(SETTLED + GHOST_GAP_MS));
    expect(f.state).toBe("read_failed");
    expect(f.absentSamples).toEqual([SETTLED]);
    expect(f.retry).toMatchObject({ kind: "confirm", resume: "pending" });
    expect(read(f, absent(SETTLED + 2 * MIN, noEvents)).file.state).toBe("ghost");
  });
});

describe("the second (morning) read", () => {
  const onSchedule = () => feed(check(), found(SETTLED));

  it("found again: still on_schedule, and nothing more is due", () => {
    const out = read(onSchedule(), found(MORNING_JAN_20));
    expect(out.file.state).toBe("on_schedule");
    expect(out.due).toBeNull();
  });
  it("gone: gone_after_call, a ghost-list alert, with rechecks", () => {
    const out = read(onSchedule(), absent(MORNING_JAN_20, noEvents));
    expect(out.file.state).toBe("gone_after_call");
    expect(out.due?.kind).toBe("recheck");
  });
  it("gone is not a Failed for a one-sample absent: no history is needed", () => {
    expect(read(onSchedule(), absent(MORNING_JAN_20, NOT_READ)).file.state).toBe("gone_after_call");
  });
  it("staff moved the appointment: on_schedule stays, the moved start is recorded", () => {
    const out = read(onSchedule(), found(MORNING_JAN_20, { start: "2027-01-20 14:40:00" }));
    expect(out.file.state).toBe("on_schedule");
    expect(out.file.startLocal).toBe("2027-01-20 14:40:00");
    expect(out.file.moves).toEqual([{ atMs: MORNING_JAN_20, from: "2027-01-20 10:20:00", to: "2027-01-20 14:40:00" }]);
  });
  it("found but no longer holding a slot: changed_after_call", () => {
    expect(read(onSchedule(), found(MORNING_JAN_20, { active: false })).file.state).toBe("changed_after_call");
  });
  it("never flips on_schedule to anything but gone or changed", () => {
    for (const e of [found(MORNING_JAN_20), found(MORNING_JAN_20, { start: "2027-01-21 09:00:00" })]) {
      expect(read(onSchedule(), e).file.state).toBe("on_schedule");
    }
  });
  it("changed_after_call stays put when the morning read finds it active again", () => {
    const f = feed(check(), absent(SETTLED, { status: "read", events: 2, deletedAtMs: CALL_END + 1000 }), found(MORNING_JAN_20));
    expect(f.state).toBe("changed_after_call");
  });
});

describe("closed_fixed", () => {
  const gone = () => feed(check(), found(SETTLED), absent(MORNING_JAN_20, noEvents));

  it("a fresh found-and-active read after gone_after_call closes it, and nothing is due", () => {
    const out = read(gone(), found(MORNING_JAN_20 + RECHECK_EVERY_MS));
    expect(out.file.state).toBe("closed_fixed");
    expect(out.due).toBeNull();
  });
  it("a ghost closes the same way", () => {
    const g = feed(check(), absent(SETTLED, noEvents), absent(SETTLED + GHOST_GAP_MS, noEvents));
    expect(read(g, found(SETTLED + 2 * RECHECK_EVERY_MS)).file.state).toBe("closed_fixed");
  });
  it("absent, inactive and unreadable rechecks leave it as it was", () => {
    const g = gone();
    const t = MORNING_JAN_20 + RECHECK_EVERY_MS;
    expect(read(g, absent(t, noEvents)).file.state).toBe("gone_after_call");
    expect(read(g, found(t, { active: false })).file.state).toBe("gone_after_call");
    const out = read(g, failed(t));
    expect(out.file.state).toBe("gone_after_call");
    expect(out.due).toEqual({ atMs: t + RECHECK_EVERY_MS, kind: "recheck" });
  });
  it("closed_fixed only comes from a ghost or gone booking", () => {
    for (const f of [feed(check(), found(SETTLED)), feed(check(), found(SETTLED), found(MORNING_JAN_20))]) expect(f.state).not.toBe("closed_fixed");
  });
  it("stops rechecking after a day, but the morning read is still due", () => {
    const g = gone();
    const late = feed(g, absent(MORNING_JAN_20 + 23.5 * 60 * MIN, noEvents));
    expect(dueOf(late)).toBeNull();
  });
  it("a ghost found before the visit still gets its morning read", () => {
    const g = feed(check({ visitDate: "2027-01-25" }), absent(SETTLED, noEvents), absent(SETTLED + GHOST_GAP_MS, noEvents));
    const t = SETTLED + GHOST_GAP_MS + 23.5 * 60 * MIN;
    const late = feed(g, absent(t, noEvents));
    expect(dueOf(late)).toEqual({ atMs: morningInstant("2027-01-25", TZ), kind: "morning" });
    expect(read(late, found(morningInstant("2027-01-25", TZ)!)).file.state).toBe("closed_fixed");
  });
});

describe("the morning time", () => {
  it("is 06:00 practice time on the spring-forward date (2027-03-14, PDT)", () => {
    const f = read(check({ visitDate: "2027-03-14", callEndMs: Date.UTC(2027, 2, 10, 18), nowMs: Date.UTC(2027, 2, 10, 18) }), found(Date.UTC(2027, 2, 10, 18, 5)));
    expect(f.due).toEqual({ atMs: Date.UTC(2027, 2, 14, 13, 0, 0), kind: "morning" });
  });
  it("is 06:00 on the fall-back date (2027-11-07, PST)", () => {
    const end = Date.UTC(2027, 10, 3, 18);
    const f = read(check({ visitDate: "2027-11-07", callEndMs: end, nowMs: end }), found(end + 5 * MIN));
    expect(f.due).toEqual({ atMs: Date.UTC(2027, 10, 7, 14, 0, 0), kind: "morning" });
  });
  it("is 06:00 local either side of a change (1 h earlier in UTC in summer)", () => {
    expect(morningInstant("2027-03-13", TZ)).toBe(Date.UTC(2027, 2, 13, 14));
    expect(morningInstant("2027-03-15", TZ)).toBe(Date.UTC(2027, 2, 15, 13));
    expect(morningInstant("2027-11-06", TZ)).toBe(Date.UTC(2027, 10, 6, 13));
    expect(morningInstant("2027-11-08", TZ)).toBe(Date.UTC(2027, 10, 8, 14));
  });
  it("an unknown visit date means no second read", () => {
    const out = read(check({ visitDate: null }), found(SETTLED));
    expect(out.file.state).toBe("on_schedule");
    expect(out.file.morningAtMs).toBeNull();
    expect(out.due).toBeNull();
  });
  it("a visit date already past means no second read", () => {
    const out = read(check({ visitDate: "2027-01-15" }), found(SETTLED)); // 06:00 that day came before the call
    expect(out.due).toBeNull();
    expect(read(check({ visitDate: "2027-01-14" }), found(SETTLED)).due).toBeNull();
  });
  it("a visit date is the practice-local day of the start", () => {
    expect(visitDateOf(Date.UTC(2027, 0, 21, 3, 0), TZ)).toBe("2027-01-20");
    expect(visitDateOf(null, TZ)).toBeNull();
    expect(visitDateOf(Date.UTC(2027, 0, 21, 3, 0), "Not/AZone")).toBeNull();
  });
});

describe("a read with nothing due", () => {
  it("is kept and changes no state", () => {
    const f = feed(check({ visitDate: null }), found(SETTLED));
    const out = read(f, absent(SETTLED + 10 * MIN, noEvents));
    expect(out.file.state).toBe("on_schedule");
    expect(out.file.reads).toHaveLength(2);
  });
});

describe("what is stored", () => {
  it("keeps every read as its report item, and no note or name", () => {
    const f = feed(check(), found(SETTLED));
    expect(f.reads[0]).toEqual(found(SETTLED));
    expect(JSON.stringify(f)).not.toMatch(/note|transcript/i);
  });
  it("caps the reads, dropping the unreadable ones first", () => {
    let f = feed(check({ visitDate: null }), found(SETTLED));
    for (let i = 0; i < MAX_READS + 20; i += 1) f = read(f, i % 2 ? failed(SETTLED + i) : found(SETTLED + i)).file;
    expect(f.reads.length).toBeLessThanOrEqual(MAX_READS);
    expect(CheckFileSchema.safeParse(f).success).toBe(true);
    expect(f.reads[0].outcome).toBe("found");
  });
});
