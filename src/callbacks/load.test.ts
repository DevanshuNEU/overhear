import { afterEach, describe, expect, it, vi } from "vitest";
import { clearPulls } from "@/pull/pull";
import { loadCallbackView } from "./load";
import { visitWords } from "./view";
import { visitInZone } from "./rows";

afterEach(() => {
  vi.unstubAllEnvs();
  clearPulls();
});

describe("loadCallbackView", () => {
  it("on a hosted copy with no demo-call cookie shows the built-in sample calls, tagged as samples", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    const view = await loadCallbackView(Date.UTC(2026, 11, 12, 15));
    expect(view.hasSamples).toBe(true);
    expect(view.state).not.toBe("no_calls");
    expect([...view.rows, ...view.couldntCheck].every((r) => r.sample)).toBe(true);
    expect(view.rows.every((r) => r.urgency === undefined)).toBe(true);
    expect(view.more).toBe("");
  });

  it("lists the four edited copies of the real call with what was changed, and counts them in the headline", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    const view = await loadCallbackView(Date.UTC(2026, 11, 13, 15));
    const edited = view.rows.filter((r) => r.callId.startsWith("call_mut_real_od_"));
    expect(edited.map((r) => r.kind).sort()).toEqual(["booked_twice", "never_made", "wrong_provider", "wrong_time"]);
    expect(edited.every((r) => r.sample && r.edit)).toBe(true);
    expect(view.counts).toMatchObject({ checked: 6, onSchedule: 1, needCallback: 7, couldntCheck: 0 });
    expect(view.headline).toBe("6 patients need a call back.");
    expect(view.status).toBe("1 of 6 bookings from these calls is on the schedule.");
  });

  it("in local mode with nothing pulled shows the no-calls state", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    const view = await loadCallbackView();
    expect(view.state).toBe("no_calls");
    expect(view.hasSamples).toBe(false);
  });
});

describe("visitWords", () => {
  const now = Date.UTC(2026, 11, 11, 17); // Friday, December 11, 9:00 AM in Los Angeles
  it("says today, tomorrow, a weekday, a date, and nothing for a visit already past", () => {
    const tz = "America/Los_Angeles";
    expect(visitWords({ date: "2026-12-11", time: "09:00" }, now, tz)).toBe("today at 9:00 AM");
    expect(visitWords({ date: "2026-12-12" }, now, tz)).toBe("tomorrow");
    expect(visitWords({ date: "2026-12-14", time: "14:00" }, now, tz)).toBe("Monday at 2:00 PM");
    expect(visitWords({ date: "2026-12-20" }, now, tz)).toBe("December 20");
    expect(visitWords({ date: "2026-12-10", time: "09:00" }, now, tz)).toBeNull();
  });
});

describe("a visit shown in the clinic zone", () => {
  const LA = "America/Los_Angeles";
  const NY = "America/New_York";

  it("moves the schedule's wall time to the clinic's, so 1 PM on the schedule is 4 PM Eastern", () => {
    expect(visitInZone({ date: "2027-02-19", time: "13:00" }, LA, NY)).toEqual({ date: "2027-02-19", time: "16:00" });
    expect(visitInZone({ date: "2027-02-19", time: "13:00" }, NY, NY)).toEqual({ date: "2027-02-19", time: "13:00" });
    expect(visitInZone({ date: "2027-02-19" }, LA, NY)).toEqual({ date: "2027-02-19" });
  });

  it("near midnight the date moves too, and 'today' and 'tomorrow' follow the clinic's day", () => {
    // 11:00 PM Friday in Los Angeles is 2:00 AM Saturday in New York.
    const visit = visitInZone({ date: "2027-02-19", time: "23:00" }, LA, NY);
    expect(visit).toEqual({ date: "2027-02-20", time: "02:00" });
    const fridayNoonEastern = Date.UTC(2027, 1, 19, 17);
    expect(visitWords(visit, fridayNoonEastern, NY)).toBe("tomorrow at 2:00 AM");
    // Shown unconverted in the clinic zone it would say "today at 11:00 PM".
    expect(visitWords({ date: "2027-02-19", time: "23:00" }, fridayNoonEastern, NY)).toBe("today at 11:00 PM");
    expect(visitWords(visit, Date.UTC(2027, 1, 20, 17), NY)).toBe("today at 2:00 AM");
    expect(visitWords(visit, Date.UTC(2027, 1, 21, 17), NY)).toBeNull();
  });
});
