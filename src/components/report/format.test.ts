import { describe, expect, it } from "vitest";
import { echoableId, formatClock, formatStarted, reportZone, shortened } from "./format";

describe("formatClock", () => {
  it("prints minutes and two-digit seconds, rounding down", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(142.585)).toBe("2:22");
    expect(formatClock(3601)).toBe("60:01");
  });
  it("never prints a negative time", () => {
    expect(formatClock(-5)).toBe("0:00");
  });
});

describe("formatStarted", () => {
  it("prints the date and time in the report's own timezone", () => {
    expect(formatStarted(1790205241776, "UTC")).toBe("Sep 23, 2026, 11:14 PM UTC");
    expect(formatStarted(1790205241776, "America/New_York")).toMatch(/Sep 23, 2026, 7:14 PM (EDT|GMT-4)/);
  });
  it("can leave the zone name off, so the page names it once", () => {
    expect(formatStarted(1790205241776, "America/New_York", false)).toBe("Sep 23, 2026, 7:14 PM");
  });
  it("shows times in the practice zone the call-back list uses, else the zone the report carries", () => {
    expect(reportZone({ timezone: "UTC", policy: { schedule: { practiceTz: "America/Los_Angeles" } } })).toBe("America/Los_Angeles");
    expect(reportZone({ timezone: "UTC", policy: {} })).toBe("UTC");
  });
  it("returns nothing for a timezone or a time it cannot print, so the page still renders", () => {
    expect(formatStarted(1790205241776, "Mars/Base")).toBeNull();
    expect(formatStarted(1790205241776, "")).toBeNull();
    expect(formatStarted(9e15, "UTC")).toBeNull();
  });
});

describe("echoableId", () => {
  it("passes an id that looks like one", () => {
    expect(echoableId("call_sample_failed")).toBe("call_sample_failed");
    expect(echoableId("call-1.2")).toBe("call-1.2");
  });
  it("refuses text that could pass for a message on a trusted page", () => {
    expect(echoableId("Contact support at x")).toBeNull();
    expect(echoableId("a".repeat(65))).toBeNull();
    expect(echoableId("")).toBeNull();
    expect(echoableId(null)).toBeNull();
  });
});

describe("shortened", () => {
  it("cuts long text and says it was cut", () => {
    expect(shortened("short", 10)).toBe("short");
    expect(shortened("abcdefghij", 5)).toBe("abcde...");
  });
});
