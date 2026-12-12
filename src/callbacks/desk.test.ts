import { describe, expect, it } from "vitest";
import { callbackList } from "./rows";
import { deskRow, deskState, deskView, parseStoredEvent, parseStoredEvents, reduceDesk, type DeskEvent } from "./desk";

const K = "call_a:booked_on_schedule:0";
const ev = (type: string, atMs: number, key = K) => ({ type, key, atMs }) as DeskEvent;
const statusAfter = (...events: DeskEvent[]) => deskRow(deskState(events), K).status;

describe("desk reducer", () => {
  it("starts open", () => {
    expect(deskRow({}, K)).toEqual({ status: "open" });
  });

  it.each([
    [["claimed"], "claimed"],
    [["claimed", "handed_back"], "open"],
    [["claimed", "left_message"], "left_message"],
    [["claimed", "couldnt_reach"], "couldnt_reach"],
    [["claimed", "rebooked"], "rebooked_checking"],
    [["false_alarm"], "false_alarm"],
    [["claimed", "false_alarm"], "false_alarm"],
    [["claimed", "left_message", "claimed"], "claimed"],
    [["claimed", "left_message", "claimed", "handed_back"], "left_message"],
    [["claimed", "couldnt_reach", "claimed", "left_message"], "left_message"],
    [["claimed", "left_message", "false_alarm"], "false_alarm"],
  ] as const)("%j ends %s", (types, status) => {
    expect(statusAfter(...types.map((t, i) => ev(t, 1000 + i)))).toBe(status);
  });

  it("ignores an outcome or a hand back on a row nobody claimed", () => {
    for (const t of ["handed_back", "left_message", "couldnt_reach", "rebooked"]) expect(statusAfter(ev(t, 1))).toBe("open");
  });

  it("keeps the first claim when claimed twice, and ignores a repeated hand back", () => {
    const s = deskState([ev("claimed", 10), ev("claimed", 20), ev("handed_back", 30), ev("handed_back", 40)]);
    expect(deskRow(s, K)).toEqual({ status: "open" });
    expect(deskRow(deskState([ev("claimed", 10), ev("claimed", 20)]), K).claimedAtMs).toBe(10);
  });

  it("notes the outcome time and keeps it while the row is claimed again", () => {
    const s = deskState([ev("claimed", 1), ev("left_message", 2), ev("claimed", 3)]);
    expect(deskRow(s, K)).toMatchObject({ status: "claimed", outcome: { type: "left_message", atMs: 2 }, claimedAtMs: 3 });
  });

  it("closed rows stay closed: later events change nothing", () => {
    const rebooked = [ev("claimed", 1), ev("rebooked", 2)];
    for (const t of ["claimed", "handed_back", "left_message", "false_alarm", "sent_to_vendor", "rebooked"]) {
      expect(deskState([...rebooked, ev(t, 9)])).toEqual(deskState(rebooked));
    }
    expect(deskRow(deskState(rebooked), K).closedAtMs).toBe(2);
    expect(statusAfter(ev("false_alarm", 1), ev("claimed", 2))).toBe("false_alarm");
  });

  it("notes the vendor send once, on an open row or a claimed one, and keeps it through later events", () => {
    const s = deskState([ev("sent_to_vendor", 5), ev("sent_to_vendor", 6), ev("claimed", 7)]);
    expect(deskRow(s, K)).toMatchObject({ status: "claimed", vendorAtMs: 5 });
  });

  it("ignores an unknown event type and a bad time, and keeps rows apart by key", () => {
    const base = deskState([ev("claimed", 1)]);
    expect(reduceDesk(base, ev("explode", 2))).toBe(base);
    expect(reduceDesk(base, ev("claimed", Number.NaN, "other"))).toBe(base);
    const two = deskState([ev("claimed", 1), ev("false_alarm", 2, "call_b:booked_on_schedule:1")]);
    expect(deskRow(two, K).status).toBe("claimed");
    expect(deskRow(two, "call_b:booked_on_schedule:1").status).toBe("false_alarm");
  });

  it("does not change the state it was given", () => {
    const before = deskState([ev("claimed", 1)]);
    const frozen = JSON.stringify(before);
    reduceDesk(before, ev("rebooked", 2));
    expect(JSON.stringify(before)).toBe(frozen);
  });
});

describe("desk hook", () => {
  it("closed rows are closed, others are not", () => {
    const view = deskView(deskState([ev("claimed", 1), ev("rebooked", 2), ev("left_message", 3, "x")]));
    expect(view.isClosed?.(K)).toBe(true);
    expect(view.isClosed?.("x")).toBe(false);
    expect(view.isClosed?.("never")).toBe(false);
  });

  it("is what callbackList takes", () => {
    expect(callbackList({ reports: [], nowMs: 1, desk: deskView({}) }).rows).toEqual([]);
  });
});

describe("stored events", () => {
  it("keeps good events, drops corrupt ones and cuts a long list", () => {
    expect(parseStoredEvent({ type: "claimed", atMs: 5 })).toEqual({ type: "claimed", atMs: 5 });
    for (const bad of [null, 3, "x", {}, { type: "claimed" }, { type: "nope", atMs: 5 }, { type: "claimed", atMs: -1 }, { type: "claimed", atMs: 1.5 }, { type: "claimed", atMs: "5" }]) {
      expect(parseStoredEvent(bad)).toBeNull();
    }
    expect(parseStoredEvents("junk")).toEqual([]);
    expect(parseStoredEvents([{ type: "claimed", atMs: 1 }, 7, { type: "bad", atMs: 2 }])).toEqual([{ type: "claimed", atMs: 1 }]);
    expect(parseStoredEvents(Array.from({ length: 80 }, (_, i) => ({ type: "claimed", atMs: i + 1 })))).toHaveLength(50);
  });
});

describe("the schedule recheck", () => {
  const VISIT = "Monday, December 14 at 9:00 AM with Dr. Nair";
  const rebooked = [ev("claimed", 1), ev("rebooked", 2)];
  const after = (...more: DeskEvent[]) => deskRow(deskState([...rebooked, ...more]), K);
  const found = (atMs: number, visit: string | null = VISIT) => ({ ...ev("recheck_found", atMs), ...(visit ? { visit } : {}) }) as DeskEvent;

  it("closes a rebooked row with its visit when the recheck found it, and the close time stays the Rebooked click", () => {
    expect(after(found(9))).toMatchObject({ status: "rebooked_found", foundVisit: VISIT, closedAtMs: 2 });
  });

  it("never finds a row that was not rebooked, and never finds without a visit", () => {
    expect(deskRow(deskState([ev("claimed", 1), found(2)]), K).status).toBe("claimed");
    expect(deskRow(deskState([found(2)]), K).status).toBe("open");
    expect(after(found(9, null)).status).toBe("rebooked_checking");
    expect(after(found(9, "bad <script>")).status).toBe("rebooked_checking");
  });

  it("goes checking, missing, checking again, then found", () => {
    expect(after(ev("recheck_missing", 5)).status).toBe("rebooked_missing");
    expect(after(ev("recheck_missing", 5), ev("recheck_again", 6)).status).toBe("rebooked_checking");
    expect(after(ev("recheck_missing", 5), ev("recheck_again", 6), found(7)).status).toBe("rebooked_found");
    expect(after(ev("recheck_missing", 5), found(7)).status).toBe("rebooked_found");
    expect(after(ev("recheck_again", 6)).status).toBe("rebooked_checking");
  });

  it("reopens a rebooked row, missing or not, back to open and unclaimed, ready to be claimed again", () => {
    for (const r of [after(ev("reopened", 5)), after(ev("recheck_missing", 5), ev("reopened", 6))]) {
      expect(r).toEqual({ status: "open" });
    }
    expect(deskRow(deskState([...rebooked, ev("reopened", 5), ev("claimed", 6)]), K)).toMatchObject({ status: "claimed", claimedAtMs: 6 });
  });

  it("leaves a found row closed for good, and a row that was never rebooked alone", () => {
    const done = deskState([...rebooked, found(5)]);
    for (const t of ["reopened", "recheck_missing", "recheck_again", "claimed"]) expect(deskState([...rebooked, found(5), ev(t, 9)])).toEqual(done);
    expect(deskRow(deskState([ev("claimed", 1), ev("reopened", 2)]), K).status).toBe("claimed");
    expect(deskRow(deskState([ev("false_alarm", 1), ev("reopened", 2)]), K).status).toBe("false_alarm");
  });

  it("counts a missing row as closed for the list, and keeps a visit only on a found event", () => {
    expect(deskView(deskState([...rebooked, ev("recheck_missing", 3)])).isClosed?.(K)).toBe(true);
    expect(deskView(deskState([...rebooked, ev("reopened", 3)])).isClosed?.(K)).toBe(false);
    expect(parseStoredEvent({ type: "recheck_found", atMs: 5, visit: VISIT })).toEqual({ type: "recheck_found", atMs: 5, visit: VISIT });
    expect(parseStoredEvent({ type: "recheck_found", atMs: 5 })).toBeNull();
    expect(parseStoredEvent({ type: "recheck_found", atMs: 5, visit: "<b>x</b>" })).toBeNull();
    expect(parseStoredEvent({ type: "claimed", atMs: 5, visit: VISIT })).toEqual({ type: "claimed", atMs: 5 });
  });
});
