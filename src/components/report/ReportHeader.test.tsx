import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ReportHeader } from "./ReportHeader";
import { KeepProvider } from "./KeepAsTest";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { unverifiedSample } from "@/report/demo-states";
import type { CallReport } from "@/report/schema";

const REQUEST = "It doesn't check yet whether the booking matched what the caller asked for.";
const scope = (report: CallReport) => {
  const { container, unmount } = render(<ReportHeader report={report} />);
  const el = container.querySelector("[data-scope]")!;
  const text = el.textContent;
  unmount();
  return text;
};
/** The same report with the request rule given another result. */
const withRequest = (report: CallReport, result: "not_run" | "not_applicable"): CallReport => ({ ...report, results: report.results.map((c) => (c.contract === "committed_matches_request" ? { ...c, result } : c)) });

describe("the scope line", () => {
  it("says how many rules ran, then the broken ones and the kept ones", () => {
    expect(scope(failedSample)).toBe(`Overhear checked 4 rules against the call record. 1 broken, 3 kept. ${REQUEST}`);
  });

  it("puts the rules it could not check where the broken ones go", () => {
    expect(scope(withRequest(unverifiedSample, "not_applicable"))).toMatch(/^Overhear checked \d+ rules against the call record\. \d+ couldn't check(, \d+ kept)?\.$/);
  });

  it("says only the parts that are not zero: all kept is just the kept count", () => {
    expect(scope(withRequest(passedSample, "not_applicable"))).toMatch(/^Overhear checked (\d+) rules against the call record\. \1 kept\.$/);
  });

  it("says no rule applied when none did, and adds nothing about the request", () => {
    expect(scope(needsReviewSample)).toBe("No rule applied to this call.");
  });

  it("adds the request sentence when the request rule did not run, and only then", () => {
    expect(scope(withRequest(passedSample, "not_run"))).toContain(REQUEST);
    expect(scope(withRequest(passedSample, "not_applicable"))).not.toContain(REQUEST);
    expect(scope(withRequest(needsReviewSample, "not_run"))).toBe(`No rule applied to this call. ${REQUEST}`);
  });

  it("says a single rule in the singular", () => {
    const one: CallReport = { ...passedSample, results: passedSample.results.map((c, i) => (i === 0 ? c : { ...c, result: "not_applicable" as const })) };
    expect(scope(one)).toBe("Overhear checked 1 rule against the call record. 1 kept.");
  });

  it("has no facts row in the header: platform, length and the rest live in the aside", () => {
    const { container } = render(<ReportHeader report={failedSample} />);
    expect(container.querySelector("ul")).toBeNull();
    expect(screen.queryByText("Platform")).toBeNull();
    expect(screen.queryByText(failedSample.callId)).toBeNull();
  });
});

describe("the provenance beside the verdict", () => {
  it("is there on a hosted sample and absent on a local call", () => {
    const hosted = render(<ReportHeader report={failedSample} provenance="Edited test case" />);
    expect(hosted.container.querySelector("[data-provenance]")).toHaveTextContent("Edited test case");
    hosted.unmount();
    const local = render(<ReportHeader report={failedSample} />);
    expect(local.container.querySelector("[data-provenance]")).toBeNull();
  });

  it("keeps Keep as a test at the end of the same row in local mode", () => {
    render(
      <KeepProvider report={failedSample}>
        <ReportHeader report={failedSample} keep provenance="A real call to our demo clinic agent" />
      </KeepProvider>,
    );
    expect(screen.getByRole("button", { name: /Keep as a test/ })).toBeInTheDocument();
    expect(screen.getByText("A real call to our demo clinic agent")).toBeInTheDocument();
  });
});
