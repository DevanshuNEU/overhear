import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { CallReportView } from "./CallReportView";
import { failedSample, goodbyeLoopSample, needsReviewSample, passedSample } from "@/report/samples";
import { nothingDoneSample, unverifiedSample } from "@/report/demo-states";
import { CONTRACT_TITLE, capitalize } from "@/report/labels";
import { ABSENCE_VARIANTS, resultBeforeCall } from "@/report/samples/variants.fixture";

describe("CallReportView on the failed sample", () => {
  const report = failedSample;
  const setup = () => render(<CallReportView report={report} />);

  it("leads with the verdict and the answer", () => {
    setup();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("The agent said twice that it was transferring the caller");
    expect(screen.getByText("Failed")).toBeInTheDocument();
  });

  it("puts the call id in the aside as a copy button, once for the desktop list and once in the phone disclosure", () => {
    setup();
    expect(screen.getAllByRole("button", { name: `Copy call ID ${report.callId}` })).toHaveLength(2);
    expect(within(screen.getByRole("banner")).queryByText(report.callId)).toBeNull();
  });

  it("answers first with the broken rule, and adds no stored headline after it", () => {
    setup();
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.querySelector("[data-answer]")).toHaveTextContent("The agent said twice that it was transferring the caller, at 2:01 and 2:22. No transfer was attempted.");
    expect(h1.querySelector("[data-headline]")).toBeNull();
    expect(h1).not.toHaveTextContent(report.headline);
  });

  it("does not say a sentence twice in a row: when one finding is the lead, its section goes straight to the evidence", () => {
    const base = report.results.find((c) => c.contract === "transfer_kept")!;
    const once = { ...report, results: report.results.map((c) => (c.contract === "transfer_kept" ? { ...c, findings: base.findings.slice(0, 1) } : c)) };
    render(<CallReportView report={once} />);
    const sentence = "At 2:01 the agent said it was transferring the caller. No transfer was attempted.";
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(sentence);
    const section = screen.getByRole("region", { name: "Promised transfers happen" });
    expect(within(section).getByText(sentence)).toHaveClass("sr-only");
    expect(within(section).getByRole("group", { name: "Said" })).toBeInTheDocument();
  });

  it("keeps each finding's own sentence when the lead is the rule's template", () => {
    setup();
    const section = screen.getByRole("region", { name: "Promised transfers happen" });
    for (const f of report.results.find((c) => c.contract === "transfer_kept")!.findings) {
      expect(within(section).getByText(f.text)).not.toHaveClass("sr-only");
    }
  });

  it("shows only the claim and the sentence either side, with the whole turn behind a disclosure", () => {
    setup();
    const said = within(screen.getByRole("region", { name: "Promised transfers happen" })).getAllByRole("group", { name: "Said" })[0];
    const details = said.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(within(details).getByText("Whole turn")).toBeInTheDocument();
    const preview = said.querySelector("[data-preview]")!;
    expect(preview).toHaveTextContent("Your appointment with Dr. Nair is confirmed for September 24th at 9:00 AM.");
    expect(preview).toHaveTextContent("I'll go ahead and connect you with a nurse now");
    expect(preview).toHaveTextContent("Is there anything else I can help you with before I transfer you?");
    expect(preview).not.toHaveTextContent("Now let me book that appointment");
    expect(details).toHaveTextContent("Now let me book that appointment");
  });

  it("shows the call details in the aside with units, and no facts row in the main column", () => {
    const { container } = setup();
    const facts = container.querySelector("aside dl") as HTMLElement;
    expect(within(facts).getByText("Retell")).toBeInTheDocument();
    expect(within(facts).getByText("2 min 41 s")).toBeInTheDocument();
    expect(within(facts).getByText("Call record only")).toBeInTheDocument();
    expect(within(facts).getByText(/Sep 23, 2026.*UTC/)).toBeInTheDocument();
    expect(within(facts).queryByText("Rules")).toBeNull();
    expect(screen.queryByRole("list", { name: "Key facts" })).toBeNull();
  });

  it("says the scope under the headline: how many rules ran, and how they came out", () => {
    const { container } = setup();
    const scope = container.querySelector("[data-scope]")!;
    expect(scope).toHaveTextContent("Overhear checked 4 rules against the call record. 1 broken, 3 kept.");
    expect(scope.querySelector("strong")).toHaveTextContent("1 broken");
    expect(screen.getByRole("heading", { level: 1 }).compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens the violated contract with its finding, said words and an empty did lane", () => {
    setup();
    const section = screen.getByRole("region", { name: capitalize(CONTRACT_TITLE.transfer_kept) });
    expect(within(section).getByRole("heading", { level: 3 }).nextElementSibling).toHaveTextContent("Broken");
    const findings = within(section).getAllByRole("article");
    expect(findings).toHaveLength(2);
    expect(within(findings[0]).getByText(/At 2:01 the agent said it was transferring the caller/)).toBeInTheDocument();
    const said = within(findings[1]).getByRole("group", { name: "Said" });
    expect(said).toHaveTextContent("Transferring you to a nurse now");
    // The words that made the claim are marked, not the whole turn.
    expect(within(said).getByText("Transferring you to a nurse now - take care and feel better soon").tagName).toBe("MARK");
    expect(within(said).getByText("2:22")).toBeInTheDocument();
    // The Did lane proves the absence from the record: no transfer after the claim, and the tools the call did use.
    const did = within(findings[1]).getByRole("group", { name: "Did" });
    expect(did).toHaveTextContent("No transfer tool was called after 2:22.");
    expect(did).toHaveTextContent("Tools called in this call: check_availability, verify_patient, book_appointment.");
    expect(within(findings[0]).getByRole("group", { name: "Did" })).toHaveTextContent("No transfer tool was called after 2:01.");
  });

  it("collapses the contracts that held into one row, and each of them to one line inside it", () => {
    const { container } = setup();
    const other = screen.getByRole("region", { name: "Other rules" });
    const row = within(other).getByText("3 other rules kept", { selector: "span" }).closest("details")!;
    expect(row.open).toBe(false);
    expect(row.querySelector("summary")).toHaveTextContent("Promises backed by the system, identity checked before changes, spoken details match the booking");
    const held = Array.from(container.querySelectorAll("section[aria-labelledby] > details")).filter((d) => d.querySelector("summary")?.textContent?.includes("Kept"));
    expect(held).toHaveLength(3);
    for (const d of held) expect((d as HTMLDetailsElement).open).toBe(false);
    // They are not among the open rules.
    const rows = screen.getByRole("region", { name: "Said and did" });
    expect(within(rows).queryByRole("heading", { level: 3, name: "Promises backed by the system" })).toBeNull();
    expect(within(row).getByRole("heading", { level: 3, name: "Promises backed by the system" })).toBeInTheDocument();
  });

  it("shows what the system did for a kept promise: the call, its result and the compared details", () => {
    const { container } = setup();
    const rules = Array.from(container.querySelectorAll<HTMLElement>("section[aria-labelledby] > details"));
    const promise = rules.find((d) => d.querySelector("summary")?.textContent?.includes("Promises backed by the system"))!;
    // The call and its result are one line.
    expect(within(promise).getByText("book_appointment succeeded")).toBeInTheDocument();
    expect(within(promise).queryByText("Called book_appointment")).not.toBeInTheDocument();
    const spoken = rules.find((d) => d.querySelector("summary")?.textContent?.includes("Spoken details match the booking"))!;
    const table = within(spoken).getByRole("table");
    expect(within(table).getByText("Spoken: Dr. Nair")).toBeInTheDocument();
    expect(within(table).getByText("Dr. Priya Nair")).toBeInTheDocument();
    expect(within(table).getAllByText("Matches")).toHaveLength(3);
  });

  it("leaves out the length of a call whose length is negative or not a number", () => {
    for (const duration_ms of [-1000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const odd = { ...report, evidence: { ...report.evidence, callFields: { ...report.evidence.callFields, duration_ms } } };
      const { unmount } = render(<CallReportView report={odd} />);
      expect(screen.queryByText("Length")).not.toBeInTheDocument();
      expect(screen.getAllByText("Platform").length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("has no row for the rule that was not checked: the scope line says it instead", () => {
    const { container } = setup();
    const other = screen.getByRole("region", { name: "Other rules" });
    expect(within(other).queryByText(/not checked/)).toBeNull();
    expect(screen.queryByText("Booking matches the request")).toBeNull();
    expect(container.querySelector("[data-scope]")).toHaveTextContent("It doesn't check yet whether the booking matched what the caller asked for.");
  });

  it("gives every contract a heading, open or collapsed", () => {
    setup();
    for (const title of ["Promised transfers happen", "Promises backed by the system", "Identity checked before changes", "Spoken details match the booking"]) {
      expect(screen.getByRole("heading", { level: 3, name: title })).toBeInTheDocument();
    }
  });

  it("still renders when the report's timezone cannot be read, leaving out the start time", () => {
    render(<CallReportView report={{ ...report, timezone: "Mars/Base", policy: { ...report.policy, timezone: "Mars/Base" } }} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("The agent said twice");
    expect(screen.queryByText("Started")).not.toBeInTheDocument();
  });

  it("keeps raw payloads behind a disclosure", () => {
    const { container } = setup();
    const raw = container.querySelectorAll("details[data-raw]");
    expect(raw.length).toBeGreaterThan(0);
    for (const d of raw) expect((d as HTMLDetailsElement).open).toBe(false);
  });
});

describe("CallReportView on a call where no rule applied", () => {
  it("does not call the rules that did not apply unchecked, and does not list them one by one", () => {
    render(<CallReportView report={needsReviewSample} />);
    const other = screen.getByRole("region", { name: "Other rules" });
    // One result, one row: a count, with the five rules named on its second line.
    const row = within(other).getByText("5 rules didn't apply", { selector: "span" }).closest("details")!;
    expect(row.open).toBe(false);
    for (const title of needsReviewSample.results.map((c) => CONTRACT_TITLE[c.contract])) expect(row.querySelector("summary")).toHaveTextContent(new RegExp(title, "i"));
    expect(within(other).queryByText(/not checked/)).not.toBeInTheDocument();
  });
});

describe("CallReportView on the passed sample", () => {
  it("is calm: no violated section, the note stays in the headline, every rule collapsed", () => {
    const { container } = render(<CallReportView report={passedSample} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(passedSample.headline);
    expect(screen.queryByText("Broken")).not.toBeInTheDocument();
    expect(Array.from(container.querySelectorAll("section > details[open]"))).toHaveLength(0);
  });
});

describe("CallReportView on a call that needs review", () => {
  it("states why, under the headline, before the rules", () => {
    render(<CallReportView report={needsReviewSample} />);
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(needsReviewSample.reasons[0].text);
    const why = screen.getByRole("heading", { level: 2, name: "Why it needs review" });
    expect(why.compareDocumentPosition(screen.getByRole("region", { name: "Other rules" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("CallReportView on an unverified result", () => {
  const setup = () => render(<CallReportView report={unverifiedSample} />);

  it("opens each rule it could not check, with one line that points to the gap and not the gap again", () => {
    setup();
    const section = screen.getByRole("region", { name: "Promises backed by the system" });
    expect(within(section).getByRole("heading", { level: 3 }).nextElementSibling).toHaveTextContent("Couldn't check");
    expect(within(section).getByRole("link", { name: "See what we couldn't check." })).toHaveAttribute("href", "#gaps");
    expect(within(section).queryByText("A tool result gave no success signal")).not.toBeInTheDocument();
    expect(within(section).getByRole("group", { name: "Did" })).toHaveTextContent("book_appointment gave no success signal");
  });

  it("says the gap once, with the engine's detail and the three rules it stopped", () => {
    setup();
    const gaps = screen.getByRole("region", { name: "What we couldn't check" });
    expect(within(gaps).getAllByText("A tool result gave no success signal")).toHaveLength(1);
    expect(within(gaps).getByText(/^Rules it blocks: Promises backed by the system/)).toBeInTheDocument();
    // Not repeated in the rules below. (The timeline's tag for the same gap is a link, not a second explanation.)
    const rows = screen.getByRole("region", { name: "Said and did" });
    expect(within(rows).queryByText("A tool result gave no success signal")).not.toBeInTheDocument();
  });

  it("has no why-it-needs-review section when the only reason is a rule that could not be checked", () => {
    setup();
    expect(screen.queryByRole("region", { name: "Why it needs review" })).not.toBeInTheDocument();
  });

  it("lists what we could not check before the rules, counts the gaps in the call details, and says it in the scope line", () => {
    const { container } = setup();
    expect(screen.getByRole("region", { name: "What we couldn't check" })).toBeInTheDocument();
    expect(within(container.querySelector("aside dl") as HTMLElement).getByText("Call record only, 1 gap")).toBeInTheDocument();
    expect(container.querySelector("[data-scope]")).toHaveTextContent("couldn't check");
  });

  it("does not pass anything it could not check", () => {
    setup();
    expect(screen.queryByText("Passed")).not.toBeInTheDocument();
    expect(screen.getAllByText("Couldn't check").length).toBeGreaterThanOrEqual(3);
  });
});

describe("CallReportView on variants the schema allows", () => {
  it("shows a booking whose result arrived before its call as one call that came back, never as a call with no result", () => {
    render(<CallReportView report={resultBeforeCall} />);
    expect(screen.queryAllByText("book_appointment was called, no result came back")).toHaveLength(0);
    expect(screen.queryByText(/^tc_03 /)).not.toBeInTheDocument();
  });

  it("does not state an absence the record cannot prove, in the lead, the Did lane or the steps", () => {
    for (const [name, report] of Object.entries(ABSENCE_VARIANTS)) {
      const { unmount } = render(<CallReportView report={report} />);
      expect(screen.getByRole("heading", { level: 1 }), name).not.toHaveTextContent("No transfer was attempted.");
      expect(screen.queryByText(/No transfer tool was called/), name).not.toBeInTheDocument();
      expect(screen.getByRole("complementary", { name: "Next steps for whoever set up the phone assistant" }), name).not.toHaveTextContent("The record shows");
      unmount();
    }
  });
});

describe("CallReportView call experience", () => {
  it("with problems, is an open section after the rules and before the call", () => {
    render(<CallReportView report={passedSample} />);
    const line = screen.getByRole("region", { name: "Promises kept. 1 thing a caller would notice." });
    expect(line.closest("details")).toBeNull();
    const kept = screen.getByRole("region", { name: "Other rules" });
    expect(kept.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_CONTAINED_BY).toBeTruthy();
    const call = screen.getByRole("heading", { level: 2, name: "The call" });
    expect(line.compareDocumentPosition(call) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("with none, is one collapsed row that says what was checked", () => {
    render(<CallReportView report={failedSample} />);
    const row = screen.getByText("Call experience: no problems found", { selector: "span" }).closest("details")!;
    expect(row.open).toBe(false);
    expect(row.querySelector("summary")).toHaveTextContent("Checked: how the call ends, how errors are handled and how dates and times are read.");
  });

  it("shows no call experience line for a report where no check ran", () => {
    render(<CallReportView report={{ ...passedSample, experience: { ran: [], problems: [] } }} />);
    expect(screen.queryByText(/Call experience/)).toBeNull();
  });

  it("does not change the verdict or the headline when there are problems", () => {
    render(<CallReportView report={passedSample} />);
    expect(screen.getByText("Passed")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(passedSample.headline);
  });
});

describe("CallReportView on a Nothing done call", () => {
  it("shows the neutral badge and the whole headline, with the reason after the first sentence in muted type", () => {
    render(<CallReportView report={nothingDoneSample} />);
    expect(screen.getByText("Nothing done")).toBeInTheDocument();
    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1).toHaveTextContent(nothingDoneSample.headline);
    expect(h1.querySelector("[data-headline-rest]")).toHaveTextContent("The caller said almost nothing, and the agent took no action.");
    expect(h1.querySelector("[data-headline-rest]")).toHaveClass("text-report-muted");
  });

  it("is not styled as a pass or an alarm", () => {
    render(<CallReportView report={nothingDoneSample} />);
    const badge = screen.getByText("Nothing done").closest("span");
    expect(badge?.className).not.toMatch(/critical|warning|calm-mark/);
  });

  it("still shows its call experience line, and a problem on it does not alter the verdict", () => {
    const withProblem = { ...nothingDoneSample, experience: { ran: nothingDoneSample.experience.ran, problems: [{ check: "agent_ends_call" as const, text: "The agent said goodbye 2 times (at 0:08 and 0:11) and didn't end the call.", seqs: [3] }] } };
    render(<CallReportView report={withProblem} />);
    expect(screen.getByRole("region", { name: "Call experience: 1 problem" })).toBeInTheDocument();
    expect(screen.getByText("Nothing done")).toBeInTheDocument();
  });
});

describe("CallReportView for a call that needs review for what the caller went through", () => {
  it("asks for a person to look, in the headline and in the reason", () => {
    render(<CallReportView report={goodbyeLoopSample} />);
    expect(screen.getByText("Needs review")).toBeInTheDocument();
    expect(screen.getAllByText(/Listen to the call\./).length).toBeGreaterThan(0);
    expect(screen.getByText(/The agent said goodbye 5 times/, { selector: "h1, h1 *" })).toBeInTheDocument();
  });
});
