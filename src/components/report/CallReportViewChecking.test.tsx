import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { CallReportView } from "./CallReportView";
import { failedSample } from "@/report/samples";
import { VERDICT_LABEL } from "@/report/labels";
import type { CallReport } from "@/report/schema";

// A first-pass report of a call whose booking is still being looked up: the engine's provisional result for the schedule rule is
// Couldn't check, and the call's verdict is whatever the first pass said. None of that is shown while the call is being checked.
const firstSeq = failedSample.evidence.items.find((i) => i.kind === "turn")!.seq;
const report: CallReport = {
  ...failedSample,
  results: [...failedSample.results.filter((c) => c.contract !== "booked_on_schedule"), { contract: "booked_on_schedule", result: "unverified", findings: [{ result: "unverified", text: "The schedule had not shown the record yet.", said: [firstSeq], did: [], asked: [], fields: [], gaps: [] }] }],
};

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the report page of a local call still being checked on the schedule", () => {
  it("shows a Checking banner in place of the verdict, and no verdict word anywhere", () => {
    render(<CallReportView report={report} checking={{ dueInSec: 20 }} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Checking the clinic’s schedule.");
    expect(document.querySelector("[data-checking-banner] [role=status]")).toHaveTextContent("Checking");
    expect(document.body).toHaveTextContent("checked in 20 seconds. This page updates.");
    for (const word of Object.values(VERDICT_LABEL)) expect(screen.queryByText(word)).toBeNull();
    expect(document.querySelector("[data-answer], [data-headline], [data-todo]")).toBeNull();
  });

  it("keeps the schedule rule pending, and shows no result for it", () => {
    render(<CallReportView report={report} checking={{}} />);
    const rule = document.querySelector("[data-pending-rule]")!;
    expect(rule).toHaveTextContent("On the practice schedule");
    expect(rule).toHaveTextContent("Checking");
    expect(rule).not.toHaveTextContent("Waiting");
    expect(document.body).toHaveTextContent("The verdict shows here once the schedule has been read.");
    expect(document.body).not.toHaveTextContent("Couldn’t check");
  });

  it("still shows the call: the transcript and the call details", () => {
    render(<CallReportView report={report} checking={{}} />);
    expect(screen.getAllByRole("button", { name: `Copy call ID ${report.callId}` }).length).toBeGreaterThan(0);
    const firstTurn = report.evidence.items.find((i) => i.kind === "turn");
    expect(firstTurn).toBeDefined();
    if (firstTurn?.kind === "turn") expect(document.body).toHaveTextContent(firstTurn.text.slice(0, 20));
  });

  it("renders the page again every 5 seconds, so the verdict appears in place", async () => {
    render(<CallReportView report={report} checking={{}} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("restarts the countdown from each new server answer instead of subtracting the wait twice", async () => {
    const { rerender } = render(<CallReportView report={report} checking={{ dueInSec: 20 }} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    // The page rendered again: the server now says 15 seconds are left.
    rerender(<CallReportView report={report} checking={{ dueInSec: 15 }} />);
    expect(document.body).toHaveTextContent("checked in 15 seconds.");
  });

  it("links no mark in the timeline to a rule, reason or gap that is not shown", () => {
    render(<CallReportView report={report} checking={{}} />);
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')].map((a) => a.getAttribute("href")!.slice(1));
    for (const id of links) expect(document.getElementById(id), id).not.toBeNull();
    expect(document.body).not.toHaveTextContent("The schedule had not shown the record yet.");
  });

  it("is the ordinary report, verdict and all, when nothing is being checked", () => {
    render(<CallReportView report={report} />);
    expect(screen.getByText(VERDICT_LABEL.failed)).toBeInTheDocument();
    expect(document.querySelector("[data-pending-rule]")).toBeNull();
  });
});
