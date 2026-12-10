// @vitest-environment node
import { describe, expect, it } from "vitest";
import { SCHEDULE_READ_REASONS } from "@/report/schema";
import { toScheduleEvidence } from "./to-evidence";
import type { CouldNotReadReason, FoundRead, ScheduleRead } from "./types";

const FOUND: FoundRead = {
  source: "opendental",
  readAtMs: 1_765_000_200_000,
  outcome: "found",
  recordId: "5012",
  patientRef: "77",
  status: "Scheduled",
  active: true,
  startLocal: "2026-12-14 09:30:00",
  startOffsetMinutes: -480,
  createdAt: 1_765_000_000_000,
  createdOffsetMinutes: -480,
  changedAt: 1_765_000_100_000,
  changedOffsetMinutes: -480,
  note: "called about her knee",
  op: 2,
  provNum: 3,
  lengthMinutes: null,
  serverTimeMs: 1_765_000_200_500,
};
const opts = { forSeq: 5, via: "by_id" as const, history: { status: "not_read" as const } };

describe("toScheduleEvidence", () => {
  it("converts a found read, with ids as strings and no note", () => {
    const item = toScheduleEvidence(FOUND, opts);
    expect(item).toEqual({
      kind: "schedule_read",
      source: "opendental",
      ref: "5012",
      via: "by_id",
      forSeq: 5,
      clock: "offset_unverified",
      readAtMs: 1_765_000_200_000,
      outcome: "found",
      reason: null,
      serverTimeMs: 1_765_000_200_500,
      row: {
        id: "5012",
        patientRef: "77",
        status: "Scheduled",
        active: true,
        startLocal: "2026-12-14 09:30:00",
        startOffsetMinutes: -480,
        createdAtMs: 1_765_000_000_000,
        createdOffsetMinutes: -480,
        changedAtMs: 1_765_000_100_000,
        changedOffsetMinutes: -480,
        providerId: "3",
        operatory: "2",
      },
      history: { status: "not_read" },
    });
    expect(JSON.stringify(item)).not.toMatch(/knee|note/);
  });

  it("converts an absent read and carries the history", () => {
    const read: ScheduleRead = { source: "opendental", readAtMs: 5, outcome: "absent", recordId: "9" };
    const history = { status: "read" as const, deletedAtMs: 7, events: 3 };
    expect(toScheduleEvidence(read, { forSeq: 5, via: "by_id", history })).toEqual({
      kind: "schedule_read",
      source: "opendental",
      ref: "9",
      via: "by_id",
      forSeq: 5,
      clock: "offset_unverified",
      readAtMs: 5,
      outcome: "absent",
      reason: null,
      serverTimeMs: null,
      row: null,
      history,
    });
  });

  it("converts a could_not_read read, dropping the error text and keeping the reason", () => {
    const read: ScheduleRead = {
      source: "opendental",
      readAtMs: 5,
      outcome: "could_not_read",
      recordId: "9",
      reason: "office_unreachable",
      error: { code: "office_unreachable", message: "x", fix: "y" },
    };
    const item = toScheduleEvidence(read, opts);
    expect(item).toMatchObject({ outcome: "could_not_read", reason: "office_unreachable", row: null, serverTimeMs: null, ref: "9" });
    expect(JSON.stringify(item)).not.toMatch(/"message"|"fix"/);
  });

  it("takes the ref from the options when the read carries no record id, and throws when neither has one", () => {
    const read: ScheduleRead = {
      source: "opendental",
      readAtMs: 5,
      outcome: "could_not_read",
      recordId: null,
      reason: "network",
      error: { code: "network", message: "x", fix: "y" },
    };
    expect(toScheduleEvidence(read, { ...opts, ref: "42" }).ref).toBe("42");
    expect(() => toScheduleEvidence(read, opts)).toThrow(/ref/);
  });

  it("keeps a year-1 start as null, not as a date", () => {
    const item = toScheduleEvidence({ ...FOUND, startLocal: null, startOffsetMinutes: null }, opts);
    expect(item.row).toMatchObject({ startLocal: null, startOffsetMinutes: null });
  });

  it("keeps an unknown active as unknown, never true", () => {
    expect(toScheduleEvidence({ ...FOUND, active: "unknown" }, opts).row?.active).toBe("unknown");
  });

  it("keeps the offset of each time, and marks the clock unverified", () => {
    const item = toScheduleEvidence({ ...FOUND, createdOffsetMinutes: -300, changedOffsetMinutes: 60 }, opts);
    expect(item.row).toMatchObject({ startOffsetMinutes: -480, createdOffsetMinutes: -300, changedOffsetMinutes: 60 });
    expect(item.clock).toBe("offset_unverified");
  });

  it("takes the clock from the caller: a caller that checked its practice's offsets may say offset_verified", () => {
    expect(toScheduleEvidence(FOUND, { ...opts, clock: "offset_verified" }).clock).toBe("offset_verified");
    expect(toScheduleEvidence(FOUND, { ...opts, clock: "offset_unverified" }).clock).toBe("offset_unverified");
    expect(toScheduleEvidence(FOUND, opts).clock).toBe("offset_unverified");
    const absentRead: ScheduleRead = { source: "opendental", readAtMs: 5, outcome: "absent", recordId: "9" };
    expect(toScheduleEvidence(absentRead, { ...opts, clock: "offset_verified" }).clock).toBe("offset_verified");
  });

  it("passes the via and the history through, including a history that could not be read", () => {
    const history = { status: "could_not_read" as const, reason: "timeout" as const };
    const item = toScheduleEvidence(FOUND, { forSeq: 9, via: "day_listing", history });
    expect(item).toMatchObject({ via: "day_listing", forSeq: 9, history });
  });

  it("keeps empty optional fields null", () => {
    const item = toScheduleEvidence({ ...FOUND, op: null, provNum: null, createdAt: null, createdOffsetMinutes: null, changedAt: null, changedOffsetMinutes: null, serverTimeMs: null }, opts);
    expect(item.row).toMatchObject({ operatory: null, providerId: null, createdAtMs: null, changedAtMs: null });
    expect(item.serverTimeMs).toBeNull();
  });

  it("uses the same reasons as the reader", () => {
    const all: Record<CouldNotReadReason, true> = {
      od_bad_request: true,
      office_unreachable: true,
      rate_limited: true,
      timeout: true,
      server_error: true,
      network: true,
      unauthorized: true,
      unexpected_status: true,
      unreadable_response: true,
      too_many_pages: true,
      aborted: true,
    };
    expect([...SCHEDULE_READ_REASONS].sort()).toEqual(Object.keys(all).sort());
  });
});
