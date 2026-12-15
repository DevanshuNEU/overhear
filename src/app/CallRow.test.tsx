import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { PullRow } from "@/pull/pull";
import { CallRow } from "./CallRow";

const row: PullRow = { callId: "call_1", startedAt: Date.UTC(2026, 10, 5, 20, 42), durationMs: 149000, state: "report", verdict: "passed", headline: "h", experienceProblems: 2 };
const show = (r: PullRow) =>
  render(
    <ul>
      <CallRow row={r} timeZone="UTC" settled retrying={false} retryFailed={false} />
    </ul>,
  );

describe("CallRow", () => {
  it("names its link by the verdict, the time and the length, and describes it with the sentence", () => {
    show(row);
    const link = screen.getByRole("link");
    expect(link.getAttribute("aria-label")).toMatch(/^Call: Passed, .+, 2 min 29 s$/);
    expect(link.getAttribute("aria-label")!.length).toBeLessThan(60);
    expect(link).toHaveAccessibleDescription("Every promise was kept.");
  });

  it("does not say Passed and problems in the same breath", () => {
    show(row);
    expect(screen.getByText("Promises kept. 2 things a caller would notice.")).toBeInTheDocument();
    expect(screen.queryByText(/Call experience/)).toBeNull();
  });

  it("keeps the plain count for a failed call", () => {
    show({ ...row, verdict: "failed", lead: "The booking failed.", experienceProblems: 1 });
    expect(screen.getByText("Call experience: 1 problem")).toBeInTheDocument();
  });

  it("a call that needs review for the caller's experience says so, and keeps the plain count", () => {
    show({ ...row, verdict: "needs_review", headline: "h", lead: "The agent read a system error to the caller. Listen to the call.", experienceProblems: 1 });
    expect(screen.getByText("The agent read a system error to the caller. Listen to the call.")).toBeInTheDocument();
    expect(screen.getByText("Call experience: 1 problem")).toBeInTheDocument();
  });

  it("prints a file's call in the zone its report uses, and names the zone", () => {
    render(
      <ul>
        <CallRow row={{ ...row, timeZone: "UTC" }} timeZone="America/New_York" settled retrying={false} retryFailed={false} source="files" />
      </ul>,
    );
    expect(screen.getByText("Nov 5, 20:42 UTC")).toBeInTheDocument();
  });
});
