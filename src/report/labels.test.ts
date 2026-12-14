import { describe, expect, it } from "vitest";
import { PLATFORMS, RESULTS } from "./schema";
import {
  FIELD_STATUS_LABEL,
  NO_CONTENT_LINE,
  NO_CONTENT_REASONS,
  NOT_A_RETELL_CALL,
  ruleCountLine,
  keptRowTitle,
  scopeLead,
  scopeOf,
  showTimeInCall,
  STEP_LABEL,
  PROVENANCE,
  REASON_LINE,
  REASON_TAG,
  headlineFor,
  PLATFORM_LABEL,
  RESULT_LABEL,
  TIER_LABEL,
  evidenceFact,
  capitalize,
  experienceChecked,
  experienceLine,
  experienceLineFor,
  formatDuration,
  rulesSummary,
} from "./labels";

describe("labels for the call detail screen", () => {
  it("names every platform and both evidence tiers", () => {
    for (const p of PLATFORMS) expect(PLATFORM_LABEL[p]).toBeTruthy();
    expect(TIER_LABEL[1]).toBe("Call record only");
    expect(TIER_LABEL[2]).toBe("Call record and backend log");
  });

  it("says the schedule was checked when the report holds a schedule read", () => {
    expect(evidenceFact(1, 0)).toBe("Call record only");
    expect(evidenceFact(1, 0, true)).toBe("Call record and Open Dental schedule");
    expect(evidenceFact(2, 1, true)).toBe("Call record, backend log and Open Dental schedule, 1 gap");
  });

  it("names every result and every field status", () => {
    for (const r of RESULTS) expect(RESULT_LABEL[r]).toBeTruthy();
    expect(Object.keys(FIELD_STATUS_LABEL).sort()).toEqual(["differs", "match", "not_spoken", "unresolved"]);
  });

  it("capitalizes the first letter only", () => {
    expect(capitalize("promises backed by the system")).toBe("Promises backed by the system");
    expect(capitalize("")).toBe("");
  });

  it("formats a length with units", () => {
    expect(formatDuration(161403)).toBe("2 min 41 s");
    expect(formatDuration(68001)).toBe("1 min 8 s");
    expect(formatDuration(42000)).toBe("42 s");
    expect(formatDuration(120000)).toBe("2 min");
  });

  describe("rulesSummary", () => {
    it("counts broken, unchecked and kept rules, worst first", () => {
      const r = (result: (typeof RESULTS)[number]) => ({ result });
      expect(rulesSummary([r("violated"), r("passed"), r("passed"), r("passed"), r("not_run")])).toBe("1 broken, 3 kept");
      expect(rulesSummary([r("unverified"), r("passed")])).toBe("1 couldn't check, 1 kept");
    });
    it("says plainly when no rule applied", () => {
      expect(rulesSummary([{ result: "not_applicable" }, { result: "not_run" }])).toBe("None applied");
    });
  });

  it("counts rules that did not apply or were not checked", () => {
    expect(ruleCountLine("not_applicable", 1)).toBe("1 rule didn't apply");
    expect(ruleCountLine("not_applicable", 5)).toBe("5 rules didn't apply");
    expect(ruleCountLine("not_run", 1)).toBe("1 rule not checked");
    expect(ruleCountLine("not_run", 2)).toBe("2 rules not checked");
  });
});

describe("words for a call with no report", () => {
  it("has one plain sentence for every no_content reason", () => {
    expect(NO_CONTENT_REASONS).toEqual(["storage_stripped", "never_connected", "no_transcript"]);
    expect(Object.keys(NO_CONTENT_LINE).sort()).toEqual([...NO_CONTENT_REASONS].sort());
    for (const r of NO_CONTENT_REASONS) expect(NO_CONTENT_LINE[r]).toMatch(/^[A-Z].*\.$/);
    expect(new Set(Object.values(NO_CONTENT_LINE)).size).toBe(NO_CONTENT_REASONS.length);
  });

  it("says what a record that is not a Retell call is, and what to pass instead", () => {
    expect(NOT_A_RETELL_CALL.message).toMatch(/call_id/);
    expect(NOT_A_RETELL_CALL.fix).toMatch(/get-call/);
  });
});

describe("the call experience line", () => {
  it("counts the problems, or says none were found", () => {
    expect(experienceLine(0)).toBe("Call experience: no problems found");
    expect(experienceLine(1)).toBe("Call experience: 1 problem");
    expect(experienceLine(3)).toBe("Call experience: 3 problems");
  });

  it("does not read as both fine and broken when a passed call has problems a caller would notice", () => {
    expect(experienceLineFor(2, "passed")).toBe("Promises kept. 2 things a caller would notice.");
    expect(experienceLineFor(1, "passed")).toBe("Promises kept. 1 thing a caller would notice.");
    expect(experienceLineFor(1, "passed", ["no_promises_made"])).toBe("No promises were made. 1 thing a caller would notice.");
    expect(experienceLineFor(2, "passed")).not.toMatch(/problem/);
  });

  it("keeps the plain line for every other case, so only a passed call with problems changes", () => {
    expect(experienceLineFor(0, "passed")).toBe(experienceLine(0));
    for (const v of ["failed", "needs_review", "nothing_done"] as const) expect(experienceLineFor(3, v)).toBe(experienceLine(3));
  });

  it("a passed call with only things a caller would notice never says problem", () => {
    for (const n of [1, 2, 5]) expect(experienceLineFor(n, "passed", ["request_not_checked"])).toMatch(/^Promises kept\. \d+ things? a caller would notice\.$/);
  });

  it("asks for a person to look when the call needs review for what the caller went through", () => {
    expect(headlineFor("needs_review", [], [{ kind: "experience" }])).toBe("No rule was broken, but the call went badly for the caller. Please review it.");
    expect(REASON_LINE.experience).toBe(headlineFor("needs_review", [], [{ kind: "experience" }]));
    expect(REASON_TAG.experience).toBe("Caller experience");
  });

  it("prefers every other reason's line over the experience line", () => {
    for (const kind of ["unverified_result", "deferral", "tool_failed", "unanswered_request"] as const) {
      expect(headlineFor("needs_review", [], [{ kind: "experience" }, { kind }])).toBe(REASON_LINE[kind]);
    }
  });

  it("names the checks that ran, in a sentence", () => {
    expect(experienceChecked(["agent_ends_call"])).toBe("Checked: how the call ends.");
    expect(experienceChecked(["agent_ends_call", "error_handled"])).toBe("Checked: how the call ends and how errors are handled.");
    expect(experienceChecked(["agent_ends_call", "error_handled", "spoken_format"])).toBe("Checked: how the call ends, how errors are handled and how dates and times are read.");
  });
});

describe("the report page's words", () => {
  it("counts the scope: broken, couldn't check, kept, and leaves out what did not run or did not apply", () => {
    const r = (result: "violated" | "unverified" | "passed" | "not_run" | "not_applicable") => ({ result });
    expect(scopeOf([r("violated"), r("passed"), r("passed"), r("passed"), r("not_run")])).toEqual({
      checked: 4,
      parts: [
        { count: 1, word: "broken", held: false },
        { count: 3, word: "kept", held: true },
      ],
    });
    expect(scopeOf([r("unverified"), r("passed")]).parts.map((p) => `${p.count} ${p.word}`)).toEqual(["1 couldn't check", "1 kept"]);
    expect(scopeOf([r("not_applicable"), r("not_run")])).toEqual({ checked: 0, parts: [] });
  });

  it("says the scope lead in the singular and the plural", () => {
    expect(scopeLead(1)).toBe("Overhear checked 1 rule against the call record.");
    expect(scopeLead(4)).toBe("Overhear checked 4 rules against the call record.");
  });

  it("names the kept row, with other only when a rule above it did not hold", () => {
    expect(keptRowTitle(3, true)).toBe("3 other rules kept");
    expect(keptRowTitle(1, true)).toBe("1 other rule kept");
    expect(keptRowTitle(4, false)).toBe("4 rules kept");
  });

  it("names a timestamp's jump link for the moment it shows", () => {
    expect(showTimeInCall("2:01")).toBe("Show 2:01 in the call");
  });

  it("says the position among the samples, the provenance, and All sample calls", () => {
    expect(STEP_LABEL.position(1, 9)).toBe("Call 1 of 9");
    expect(STEP_LABEL.backSamples.all).toBe("All sample calls");
    expect(PROVENANCE).toEqual({ real: "A real call to our demo clinic agent", edit: "Edited test case" });
  });
});
