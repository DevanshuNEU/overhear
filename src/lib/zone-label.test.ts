import { describe, expect, it } from "vitest";
import { calledWords } from "@/callbacks/view";
import { formatStarted } from "@/components/report/format";
import { formatCallTime } from "@/app/callListModel";
import { clinicZone, machineZone, policyZone, withZone, zoneLabel } from "./zone-label";

// 4:33 PM Eastern, 1:33 PM Pacific, on 15 December 2026: the same instant the walkthrough saw on three screens.
const AT = Date.UTC(2026, 11, 15, 21, 33);

describe("zoneLabel", () => {
  it("is the short generic name of a US zone, the same in winter and summer", () => {
    expect(zoneLabel(AT, "America/Los_Angeles")).toBe("PT");
    expect(zoneLabel(AT, "America/New_York")).toBe("ET");
    expect(zoneLabel(Date.UTC(2026, 6, 15, 21, 33), "America/Los_Angeles")).toBe("PT");
  });

  it("says UTC for UTC and falls back to the offset where a zone has no short name", () => {
    expect(zoneLabel(AT, "UTC")).toBe("UTC");
    expect(zoneLabel(AT, "Asia/Kolkata")).toMatch(/^(IST|GMT\+5:30)$/);
    expect(zoneLabel(AT, "Not/AZone")).toBe("UTC");
  });

  it("adds the label to a time already written", () => {
    expect(withZone("1:33 PM", AT, "America/Los_Angeles")).toBe("1:33 PM PT");
  });

  it("names this computer's zone", () => {
    expect(typeof machineZone()).toBe("string");
  });
});

describe("one rule for every time on a screen: it names its zone", () => {
  it("prints the same instant with the zone of the screen it is on, in the call list, a report and the call-back list", () => {
    expect(formatCallTime(AT, "America/New_York", true)).toBe("Dec 15, 16:33 ET");
    expect(formatStarted(AT, "America/Los_Angeles")).toBe("Dec 15, 2026, 1:33 PM PT");
    expect(calledWords(AT, "America/Los_Angeles", AT + 60_000)).toBe("Tue 1:33 PM PT");
  });
});

describe("clinicZone and policyZone", () => {
  const report = (tz: string | undefined, practiceTz: string | undefined, made = "UTC") => ({ timezone: made, policy: { ...(tz ? { timezone: tz } : {}), ...(practiceTz ? { schedule: { practiceTz } } : {}) } });

  it("shows times in the policy timezone, even when the database stamps are in another zone", () => {
    expect(clinicZone(report("America/New_York", "America/Los_Angeles"))).toBe("America/New_York");
    expect(policyZone({ timezone: "America/New_York", schedule: { practiceTz: "America/Los_Angeles" } })).toBe("America/New_York");
  });

  it("falls back to practiceTz, then the zone the report was made in", () => {
    expect(clinicZone(report(undefined, "America/Los_Angeles"))).toBe("America/Los_Angeles");
    expect(clinicZone(report(undefined, undefined, "Europe/London"))).toBe("Europe/London");
    expect(policyZone(undefined)).toBeUndefined();
  });

  it("the call-back page and the report label a time with the same clinic zone", () => {
    const r = report("America/New_York", "America/Los_Angeles");
    expect(zoneLabel(AT, clinicZone(r))).toBe("ET");
  });
});
