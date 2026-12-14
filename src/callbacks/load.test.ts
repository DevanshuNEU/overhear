import { afterEach, describe, expect, it, vi } from "vitest";
import { clearPulls } from "@/pull/pull";
import { loadCallbackView } from "./load";
import { visitWords } from "./view";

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
    expect(view.counts).toMatchObject({ checked: 6, onSchedule: 1, needCallback: 5, couldntCheck: 0 });
    expect(view.headline).toBe("5 patients need a call back.");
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
