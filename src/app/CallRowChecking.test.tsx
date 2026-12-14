import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { PullRow } from "@/pull/pull";
import { CallRow } from "./CallRow";

const checking: PullRow = { callId: "call_1", startedAt: Date.UTC(2026, 10, 5, 20, 42), durationMs: 149000, state: "report", checking: true };

describe("CallRow while the clinic's schedule is being checked", () => {
  it("says Checking and the calm sentence, with no verdict word, and still links to the report", () => {
    render(
      <ul>
        <CallRow row={checking} timeZone="UTC" settled retrying={false} retryFailed={false} />
      </ul>,
    );
    expect(screen.getByText("Checking")).toBeInTheDocument();
    expect(screen.getByText("Checking the clinic’s schedule.")).toBeInTheDocument();
    for (const word of ["Passed", "Failed", "Needs review", "Couldn’t check"]) expect(screen.queryByText(word)).toBeNull();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/reports/call_1");
    expect(document.querySelector("li")?.getAttribute("data-state")).toBe("checking");
  });
});
