import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { demoSamples, featuredSample, leadSample, SAMPLE_CASES, sampleKinds, sampleRows, sampleSourceCounts } from "@/demo-samples";
import { claimView, firstBrokenFinding, isSeptemberTransfer } from "./claimCard";
import { exampleCards } from "./exampleCardData";
import { countRows } from "./callListModel";
import { currentHref, visit } from "@/test-utils/fakeNavigation";
import { SampleListScreen } from "./SampleListScreen";
import { RUN_IT_URL } from "./sampleListWords";
import { experienceLineFor, VERDICT_LABEL } from "@/report/labels";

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


  it("says in plain words who it is for and what it does, and that the sample clinic is made up", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Check every appointment your AI assistant books.");
    expect(screen.getByText("For clinics whose AI phone assistant books appointments. Overhear checks that what it told the patient is on the Open Dental schedule, and lists the calls to follow up on.")).toBeInTheDocument();
    expect(screen.getByText("The sample calls on this page are to a made-up clinic, with made-up patients.")).toBeInTheDocument();
    // No jargon above the fold.
    const hero = screen.getByRole("heading", { level: 1 }).parentElement as HTMLElement;
    expect(hero.textContent).not.toMatch(/verdict|tool|contract|evidence|policy/i);
    expect(screen.getByText("Built for Retell. LiveKit support is in testing. Runs on your computer, so your calls stay there.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Works with Retell and LiveKit");
    // One colour: the headline has no muted second half.
    expect(screen.getByRole("heading", { level: 1 }).querySelector("span")).toBeNull();
  });

  it("puts the count above the list, with the real and edited counts taken from the cases", () => {
    const sources = sampleSourceCounts();
    expect(sources.real).toBe(SAMPLE_CASES.filter((c) => c.source === "real").length);
    expect(sources.real + sources.edited).toBe(rows.length);
    render(<SampleListScreen rows={rows} sources={sources} />);
    const heading = screen.getByRole("heading", { level: 2, name: `The dashboard, on ${rows.length} sample calls.` });
    expect(heading).toHaveAttribute("id", "samples");
    expect(screen.getByText(`What you see on your own calls, with the ones that broke a promise first. The clinic is made up. ${sources.real} are real calls to our demo agent and ${sources.edited} are edits of them.`)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).not.toHaveTextContent(/failed/);
  });

  it("says nothing about the sources when it is not told them", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByText(/are real calls/)).toBeNull();
  });

  it("lays the filters out as a wrapping row, so none is cut off", () => {
    render(<SampleListScreen rows={rows} />);
    const nav = screen.getByRole("navigation", { name: "Show calls" });
    expect(nav).toHaveClass("flex", "flex-wrap", "gap-x-5");
    expect(nav).not.toHaveClass("overflow-x-auto");
    expect(within(nav).getAllByRole("link")).toHaveLength(5);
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

  it("shows one real broken promise beside the headline, from the report itself, with no buttons inside the card", () => {
    const report = featuredSample().report;
    const broken = firstBrokenFinding(report);
    expect(broken).toBeDefined();
    render(<SampleListScreen rows={rows} featured={report} />);
    const card = screen.getByRole("region", { name: "A real call to our demo clinic assistant" });
    expect(card).toHaveTextContent("Failed");
    expect(card).toHaveTextContent(broken!.finding.text);
    expect(within(card).getByText("Said")).toBeInTheDocument();
    expect(within(card).getByText("Did")).toBeInTheDocument();
    expect(within(card).queryByRole("link")).toBeNull();
    expect(within(card).queryByRole("button")).toBeNull();
    expect(within(card).queryByText("Whole turn")).toBeNull();
    // The way in sits under the headline.
    expect(screen.getByRole("link", { name: "See the full report" })).toHaveAttribute("href", `/reports/${report.callId}`);
    expect(screen.getByRole("link", { name: "Call the demo agent" })).toHaveAttribute("href", "#call");
  });

  it("the hero card says only the claim, with its time, and one Did line, taken from the report", () => {
    const report = featuredSample().report;
    const view = claimView(report, firstBrokenFinding(report)!)!;
    render(<SampleListScreen rows={rows} featured={report} />);
    const card = screen.getByRole("region", { name: "A real call to our demo clinic assistant" });
    expect(view.time).toBe("2:01");
    expect(card.querySelector("mark")).toHaveTextContent(view.quote);
    expect(view.quote.length).toBeLessThan(120);
    // Only the claim sentence: the rest of the turn is not on the card.
    const turn = report.evidence.items.find((it) => it.kind === "turn" && it.role === "agent" && it.seq === firstBrokenFinding(report)!.finding.said[0]);
    expect(turn && turn.kind === "turn" && turn.text.length).toBeGreaterThan(view.quote.length);
    expect(card).not.toHaveTextContent("Is there anything else");
    expect(within(card).getByText(view.did)).toBeInTheDocument();
    expect(card).not.toHaveTextContent("Tools called in this call");
  });

  it("shows three example cards built from the sample reports, with a provenance tag each", () => {
    const cards = exampleCards();
    expect(cards.map((c) => [c.callId, c.title, c.tag])).toEqual([
      ["call_mut_spoken_time_one_hour_off", "Wrong time confirmed", "Edited test case"],
      ["call_real_od_booked_on_schedule", "Booking found on the schedule", "Real call"],
      ["call_sample_failed", "Transfer promised, none made", "Real call"],
    ]);
    render(<SampleListScreen rows={rows} examples={cards} />);
    expect(screen.getByRole("heading", { level: 2, name: "More sample calls." })).toBeInTheDocument();
    expect(screen.getByText("One is a real call edited so the time is wrong. One is a real call where the booking is on the Open Dental schedule. One is a real call where the assistant promised a nurse transfer and never made one. All are to a made-up clinic.")).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Example calls" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    items.forEach((item, i) => {
      const c = cards[i];
      const link = within(item).getByRole("link");
      expect(link).toHaveAttribute("href", `/reports/${c.callId}`);
      expect(link).toHaveTextContent(c.title);
      expect(link).toHaveTextContent(c.tag);
      expect(link).toHaveTextContent(VERDICT_LABEL[c.verdict]);
      expect(link).toHaveTextContent("Open the report");
      // The quote and the Did line come from the report's data, not from the words file.
      const report = demoSamples().find((s) => s.report.callId === c.callId)!.report;
      expect(report.detections.map((d) => d.quote)).toContain(c.claim.quote);
      expect(link.querySelector("mark")).toHaveTextContent(c.claim.quote);
      expect(within(link).getByText(c.claim.did)).toBeInTheDocument();
      expect(link).toHaveTextContent(`Said${c.claim.time}`);
    });
    // A failed card marks its claim as broken, the passed one calmly.
    expect(items[0].querySelector("mark")).toHaveClass("bg-report-critical-mark");
    expect(items[1].querySelector("mark")).toHaveClass("bg-report-calm-mark");
    expect(items[2].querySelector("mark")).toHaveClass("bg-report-critical-mark");
    expect(items[0]).toHaveTextContent("Booked 2:00 PM.");
  });

  it("an example card says how many call experience problems its report has, and only then", () => {
    const cards = exampleCards();
    render(<SampleListScreen rows={rows} examples={cards} />);
    const items = within(screen.getByRole("list", { name: "Example calls" })).getAllByRole("listitem");
    cards.forEach((c, i) => {
      const report = demoSamples().find((s) => s.report.callId === c.callId)!.report;
      const n = report.experience.problems.length;
      expect(c.experienceProblems).toBe(n);
      if (n > 0) expect(items[i]).toHaveTextContent(experienceLineFor(n, c.verdict, c.notes));
      else expect(items[i]).not.toHaveTextContent("Call experience");
    });
    const passed = cards.find((c) => c.callId === "call_real_od_booked_on_schedule")!;
    // The real Open Dental booking is Passed, and its card says so.
    expect(passed.verdict).toBe("passed");
    expect(items[1]).toHaveTextContent("Passed");
  });

  it("says how it decides, in three numbered steps with a link to the policy file", () => {
    render(<SampleListScreen rows={rows} examples={exampleCards()} />);
    const heading = screen.getByRole("heading", { level: 2, name: "How it works" });
    expect(heading.closest("section")).toHaveAttribute("id", "how-it-works");
    const steps = within(screen.getByRole("list", { name: "How Overhear works" })).getAllByRole("listitem");
    expect(steps.map((li) => li.querySelector("b")?.textContent)).toEqual(["Reads the call.", "Finds what it promised.", "Checks it against what happened."]);
    expect(steps[2]).toHaveTextContent("For a booking on the demo, that is the schedule in Open Dental.");
    expect(steps[2]).toHaveTextContent("Couldn\u2019t check");
    expect(screen.getByRole("link", { name: "setup file" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear/blob/master/docs/policy.md");
    const examples = screen.getByRole("heading", { level: 2, name: "More sample calls." });
    expect(heading.compareDocumentPosition(examples) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leads with a booking the assistant said it made, and says it is an edit of a real call", () => {
    const lead = leadSample();
    expect(lead.report.callId).toBe("call_mut_booking_result_failed");
    expect(firstBrokenFinding(lead.report)).toBeDefined();
    // The call sheet must not point at the September transfer when that call is not the lead.
    expect(isSeptemberTransfer(lead.report, lead.row.startedAt)).toBe(false);
    render(<SampleListScreen rows={rows} featured={lead.report} kinds={sampleKinds()} />);
    expect(screen.getByRole("region", { name: "A real call to our demo clinic assistant, edited so the booking fails" })).toBeInTheDocument();
  });

  it("the featured sample is the September 23 transfer call, so the sheet may point at it", () => {
    const { report, row } = featuredSample();
    expect(isSeptemberTransfer(report, row.startedAt)).toBe(true);
    expect(isSeptemberTransfer(report, row.startedAt + 3 * 86_400_000)).toBe(false);
    const other = demoSamples().find((s) => s.report.callId === "call_sample_passed")!;
    expect(isSeptemberTransfer(other.report, row.startedAt)).toBe(false);
  });

  it("shows no example cards when it is given none", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByRole("heading", { name: "More sample calls." })).toBeNull();
  });

  it("tags each row as a real call or an edit, and agrees with the count above the list", () => {
    const kinds = sampleKinds();
    const sources = sampleSourceCounts();
    render(<SampleListScreen rows={rows} kinds={kinds} sources={sources} />);
    expect(screen.getAllByText("Real call")).toHaveLength(sources.real);
    expect(screen.getAllByText("Edited test case")).toHaveLength(sources.edited);
    for (const row of rows) expect(within(document.querySelector(`[data-call-id="${row.callId}"]`) as HTMLElement).getByText(kinds[row.callId] === "real" ? "Real call" : "Edited test case")).toBeInTheDocument();
  });

  it("links to the code from the nav, next to the way to run it", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.getByRole("link", { name: "Overhear on GitHub" })).toHaveAttribute("href", "https://github.com/DevanshuNEU/overhear");
    const icon = screen.getByRole("link", { name: "Overhear on GitHub" });
    expect(icon.querySelector("svg[aria-hidden]")).not.toBeNull();
    expect(icon).toHaveClass("size-11");
  });

  it("has a skip link to the main part of the page, and leaves the footer to the layout", () => {
    render(<SampleListScreen rows={rows} />);
    const skip = screen.getByRole("link", { name: "Skip to the main content" });
    expect(skip).toHaveAttribute("href", "#main");
    expect(screen.getByRole("main")).toHaveAttribute("id", "main");
    expect(screen.queryByRole("contentinfo")).toBeNull();
  });

  it("has section links in the nav that scroll within the page, hidden on phones, and a Call-backs link that stays on phones", () => {
    render(<SampleListScreen rows={rows} />);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(within(nav).getByRole("link", { name: "Sample calls" })).toHaveClass("max-sm:hidden");
    expect(within(nav).getByRole("link", { name: "Live call" })).toHaveClass("max-sm:hidden");
    expect(within(nav).getByRole("link", { name: "Sample calls" })).toHaveAttribute("href", "#samples");
    expect(within(nav).getByRole("link", { name: "Live call" })).toHaveAttribute("href", "#call");
    const callbacks = within(nav).getByRole("link", { name: "Call-backs" });
    expect(callbacks).toHaveAttribute("href", "/callbacks");
    expect(callbacks).not.toHaveClass("max-sm:hidden");
    expect(callbacks).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Run it on your calls" })).toHaveAttribute("href", "#run");
    expect(document.getElementById("samples")).not.toBeNull();
    expect(document.getElementById("call")).not.toBeNull();
    expect(document.getElementById("run")).not.toBeNull();
  });

  it("run it on your own calls: the four commands, the CI line and a Copy button that says Copied for 2 seconds", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      render(<SampleListScreen rows={rows} />);
      const section = document.getElementById("run") as HTMLElement;
      expect(within(section).getByRole("heading", { level: 2, name: "Run it on your own calls." })).toBeInTheDocument();
      expect(within(section).getByText("Use a Retell API key or LiveKit session reports. Overhear runs on your computer, so your key goes only to Retell and your calls never leave the machine.")).toBeInTheDocument();
      expect(within(section).getByRole("link", { name: "Full setup on GitHub" })).toHaveAttribute("href", RUN_IT_URL);
      const block = within(section).getByLabelText("Commands to run Overhear");
      expect(block.textContent).toBe("git clone https://github.com/DevanshuNEU/overhear.git\ncd overhear\nnpm ci\nnpm run local");
      expect(block).toHaveClass("whitespace-pre-wrap", "[overflow-wrap:anywhere]");
      expect(block).not.toHaveClass("overflow-x-auto");
      expect(section).toHaveTextContent("In CI: npm run check -- reports/ exits 1 when any call broke a promise.");
      const button = within(section).getByRole("button", { name: "Copy" });
      expect(button).toHaveClass("min-h-11");
      await act(async () => {
        fireEvent.click(button);
      });
      expect(writeText).toHaveBeenCalledWith("git clone https://github.com/DevanshuNEU/overhear.git\ncd overhear\nnpm ci\nnpm run local");
      expect(within(section).getByRole("button", { name: "Copied" })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(1999);
      });
      expect(within(section).getByRole("button", { name: "Copied" })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(2);
      });
      expect(within(section).getByRole("button", { name: "Copy" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the Copy button stays Copy when the browser refuses to copy", async () => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn().mockRejectedValue(new Error("no")) }, configurable: true });
    render(<SampleListScreen rows={rows} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("has no card when it is not given a report", () => {
    render(<SampleListScreen rows={rows} />);
    expect(screen.queryByRole("region", { name: "A real call to our demo clinic assistant" })).toBeNull();
  });

  it("orders the page: headline, the broken promise, the example cards, the demo call band, the dashboard, then running it yourself", () => {
    render(<SampleListScreen rows={rows} featured={featuredSample().report} examples={exampleCards()} />);
    const order = [
      screen.getByRole("heading", { level: 1 }),
      screen.getByRole("region", { name: "A real call to our demo clinic assistant" }),
      screen.getByRole("list", { name: "Example calls" }),
      screen.getByRole("region", { name: "Call our demo agent. Get your own report in seconds." }),
      screen.getByRole("navigation", { name: "Show calls" }),
      screen.getByRole("list", { name: "Look at these first" }),
      screen.getByRole("heading", { level: 2, name: "Run it on your own calls." }),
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
    expect(screen.getByRole("link", { name: "Run it on your calls" })).toHaveAttribute("href", "#run");
    expect(screen.queryByRole("link", { name: "Test call" })).toBeNull();
    for (const name of [/Check the last/, /Check again/, /Disconnect/, /Stop checking/]) expect(screen.queryByText(name)).toBeNull();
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
