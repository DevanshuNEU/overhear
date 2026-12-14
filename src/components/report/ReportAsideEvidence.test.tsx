import { describe, expect, it } from "vitest";
import { render, within } from "@testing-library/react";
import { ReportAside } from "./ReportAside";
import { passedSample } from "@/report/samples";

describe("ReportAside evidence", () => {
  it("says the schedule was checked when the report holds a schedule read", () => {
    const report = structuredClone(passedSample);
    report.evidence.items.push({
      kind: "schedule_read",
      seq: 9999,
      source: "opendental",
      via: "by_id",
      ref: "69",
      forSeq: 1,
      clock: "server",
      readAtMs: 1790205241776,
      outcome: "found",
      reason: null,
      serverTimeMs: null,
      row: null,
      history: { status: "not_read" },
    } as never);
    const { container } = render(<ReportAside report={report} />);
    const desktop = container.querySelector("aside > div.hidden") as HTMLElement;
    expect(within(desktop).getByText(/Open Dental schedule/)).toBeInTheDocument();
    expect(within(desktop).queryByText("Call record only")).toBeNull();
  });

  it("keeps Call record only when no schedule was read", () => {
    const { container } = render(<ReportAside report={passedSample} />);
    const desktop = container.querySelector("aside > div.hidden") as HTMLElement;
    expect(within(desktop).getByText("Call record only")).toBeInTheDocument();
  });
});
