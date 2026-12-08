import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { featuredSample, SAMPLE_CASES, sampleKinds, sampleRows, sampleSourceCounts } from "@/demo-samples";
import { firstBrokenFinding } from "./BrokenPromiseCard";
import { countRows } from "./callListModel";
import { currentHref, visit } from "@/test-utils/fakeNavigation";
import { SampleListScreen } from "./SampleListScreen";
import { RUN_IT_URL, SAMPLE_WORDS } from "./sampleListWords";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

beforeEach(() => {
  visit("/");
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rows = sampleRows();
const counts = countRows(rows);

describe("the sample list", () => {
  it("says the owner is signed in only when told so by the server", () => {
    const line = "You’re signed in as the owner for 12 hours. Your calls skip the visitor limits.";
    const { unmount } = render(<SampleListScreen rows={rows} ownerSignedIn />);
    expect(screen.getByText(line)).toBeInTheDocument();
    unmount();
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByText(line)).toBeNull();
  });


  it("leads with the problem, then says what Overhear does and that code decides", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Catch the promises your voice agent breaks. Overhear puts what the agent told each caller next to what its tools did. Code decides the verdict, not an AI model.",
    );
  });

  it("puts the count above the list, with the real and edited counts taken from the cases", () => {
    const sources = sampleSourceCounts();
    expect(sources.real).toBe(SAMPLE_CASES.filter((c) => c.source === "real").length);
    expect(sources.real + sources.edited).toBe(rows.length);
    render(<SampleListScreen rows={rows} sources={sources} />);
    const heading = screen.getByRole("heading", { level: 2, name: new RegExp(`^${counts.failed} of ${rows.length} sample calls failed\\.`) });
    expect(heading).toHaveTextContent(`${sources.real} are real calls to our demo agent. ${sources.edited} are edits of them, each changed to test a different outcome, from the test suite.`);
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveTextContent(/failed/);
  });

  it("says nothing about the sources when it is not told them", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByText(/are real calls/)).toBeNull();
  });

  it("has one row per sample, each linking to its report", () => {
    render(<SampleListScreen rows={rows} />);
    for (const row of rows) expect(document.querySelector(`[data-call-id="${row.callId}"] a`)).toHaveAttribute("href", `/reports/${row.callId}`);
  });

  it("shows the length of each call but not when it started, since the samples share start times", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByText(/^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/)).toBeNull();
    expect(screen.getAllByText(/^\d+ (min|s)/).length).toBeGreaterThanOrEqual(rows.length);
  });

  it("shows one real broken promise under the headline, from the report itself, linking to that report", () => {
    const report = featuredSample().report;
    const broken = firstBrokenFinding(report);
    expect(broken).toBeDefined();
    render(<SampleListScreen rows={rows} featured={report} />);
    const card = screen.getByRole("region", { name: "A real call to our demo clinic agent" });
    expect(card).toHaveTextContent("Failed");
    expect(card).toHaveTextContent(broken!.finding.text);
    expect(within(card).getByText("Said")).toBeInTheDocument();
    expect(within(card).getByText("Did")).toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: "Show in the call" })).toBeNull();
    expect(within(card).getByRole("link", { name: "See the full report" })).toHaveAttribute("href", `/reports/${report.callId}`);
    expect(within(card).getByRole("link", { name: "or call the demo agent yourself" })).toHaveAttribute("href", "#call");
  });

  it("leaves out the whole-turn disclosure on the card, which would only repeat the highlighted sentence", () => {
    render(<SampleListScreen rows={rows} featured={featuredSample().report} />);
    const card = screen.getByRole("region", { name: "A real call to our demo clinic agent" });
    expect(within(card).queryByText("Whole turn")).toBeNull();
  });

  it("tags each row as a real call or an edit, and agrees with the count above the list", () => {
    const kinds = sampleKinds();
    const sources = sampleSourceCounts();
    render(<SampleListScreen rows={rows} kinds={kinds} sources={sources} />);
    expect(screen.getAllByText("Real call")).toHaveLength(sources.real);
    expect(screen.getAllByText("Edit")).toHaveLength(sources.edited);
    for (const row of rows) expect(within(document.querySelector(`[data-call-id="${row.callId}"]`) as HTMLElement).getByText(kinds[row.callId] === "real" ? "Real call" : "Edit")).toBeInTheDocument();
  });

  it("links to the code from the nav, next to the way to run it", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.getByRole("link", { name: "Overhear on GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear");
    const icon = screen.getByRole("link", { name: "Overhear on GitHub" });
    expect(icon.querySelector("svg[aria-hidden]")).not.toBeNull();
    expect(icon).toHaveClass("size-11");
  });

  it("says the footer covers Retell and LiveKit calls", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.getByText("Overhear runs on your computer with your Retell or LiveKit calls. Your calls never leave it.")).toBeInTheDocument();
  });

  it("has no card when it is not given a report", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByRole("region", { name: "A real call to our demo clinic agent" })).toBeNull();
  });

  it("orders the page: headline, the broken promise, the count and filters, the list, then the demo call band", () => {
    render(<SampleListScreen rows={rows} featured={featuredSample().report} />);
    const order = [
      screen.getByRole("heading", { level: 1 }),
      screen.getByRole("region", { name: "A real call to our demo clinic agent" }),
      screen.getByRole("navigation", { name: "Show calls" }),
      screen.getByRole("list", { name: "Look at these first" }),
      screen.getByRole("region", { name: "Call our demo agent. Get your own report in seconds." }),
    ];
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("region", { name: "Call our demo agent. Get your own report in seconds." })).toHaveAttribute("id", "call");
    expect(screen.getByRole("button", { name: "Call the demo agent" })).toHaveClass("bg-report-accent");
    const runIt = screen.getByRole("link", { name: "Run it on your calls" });
    expect(runIt).toHaveClass("border", "border-report-line-strong");
    expect(runIt).not.toHaveClass("bg-report-accent");
  });

  it("features a sample that has a broken promise, and the real failed call is the one it features", () => {
    const featured = featuredSample();
    expect(SAMPLE_CASES.find((c) => c.id === "sample-failed")?.source).toBe("real");
    expect(featured.report.verdict).toBe("failed");
    expect(firstBrokenFinding(featured.report)).toBeDefined();
  });

  it("has the hosted shell and no pull controls", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByText("Sample calls from our demo agent.")).toBeNull();
    expect(screen.getByRole("link", { name: "Run it on your calls" })).toHaveAttribute("href", RUN_IT_URL);
    expect(screen.queryByRole("link", { name: "Test call" })).toBeNull();
    for (const name of [/Check the last/, /Check again/, /Disconnect/, /Stop checking/]) expect(screen.queryByText(name)).toBeNull();
    expect(screen.getByText(SAMPLE_WORDS.footer)).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("links nowhere near the old grader pages", () => {
    render(<SampleListScreen rows={rows} />);
    for (const link of screen.getAllByRole("link")) expect(link.getAttribute("href")).not.toMatch(/^\/(demo|how-it-works|eval)/);
  });

  it("keeps the filter in the address and carries it to the reports", () => {
    visit("/?show=failed");
    render(<SampleListScreen rows={rows} />);
    const items = within(screen.getByRole("list", { name: "Failed" })).getAllByRole("listitem");
    expect(items).toHaveLength(counts.failed);
    expect(items[0].querySelector("a")).toHaveAttribute("href", expect.stringMatching(/\?from=failed$/));
  });

  it("changes the filter in place", () => {
    render(<SampleListScreen rows={rows} />);
    fireEvent.click(screen.getByRole("link", { name: /^Passed/ }));
    expect(currentHref()).toBe("/?show=passed");
  });
});
