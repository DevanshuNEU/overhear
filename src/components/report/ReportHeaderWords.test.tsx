import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { ReportHeader } from "./ReportHeader";
import { failedSample } from "@/report/samples";
import { RAW_DETAIL_LABEL, plainCodes, plainError } from "@/report/labels";

afterEach(cleanup);

describe("words a clinic reads in a report headline", () => {
  it("puts an engine code such as slot_taken in plain words in the headline", () => {
    const report = structuredClone(failedSample);
    const broken = report.results.find((c) => c.findings.some((f) => f.result === "violated"))!;
    broken.findings = broken.findings.filter((f) => f.result === "violated").slice(0, 1);
    broken.findings[0].text = 'At 1:47 the agent said "You are booked". The booking failed: slot_taken.';
    report.results = report.results.filter((c) => c === broken || !c.findings.some((f) => f.result === "violated"));
    const { container } = render(<ReportHeader report={report} />);
    const h1 = container.querySelector("h1") as HTMLElement;
    expect(h1.textContent).not.toContain("slot_taken");
    expect(h1.textContent).toContain("The booking failed: that time was already taken.");
  });

  it("maps codes in a sentence and leaves tool names and other text alone", () => {
    expect(plainCodes("The booking failed: slot_taken.")).toBe("The booking failed: that time was already taken.");
    expect(plainCodes("Called book_appointment.")).toBe("Called book_appointment.");
    expect(plainError("slot_taken")).toBe("that time was already taken");
    expect(plainError("some_new_code")).toBe("some new code");
    expect(plainError("slot already taken")).toBe("slot already taken");
  });

  it("calls the collapsed developer section Technical detail", () => {
    expect(RAW_DETAIL_LABEL).toBe("Technical detail");
  });
});
