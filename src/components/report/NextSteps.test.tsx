import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { NextSteps } from "./NextSteps";
import { CallReportView } from "./CallReportView";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { unverifiedSample } from "@/report/demo-states";
import { PROVEN_NEXT_STEPS, REASON_NEXT_STEPS } from "@/report/labels";

describe("NextSteps", () => {
  it("lists the numbered steps for what broke, each with its lead and its sentence", () => {
    // The failed sample's record proves the transfer's absence, so its steps say what the record shows.
    render(<NextSteps report={failedSample} />);
    const section = screen.getByRole("region", { name: "Next steps for whoever set up the phone assistant" });
    const items = within(section).getAllByRole("listitem");
    const steps = PROVEN_NEXT_STEPS.transfer_kept!;
    expect(items).toHaveLength(steps.length);
    steps.forEach((step, i) => {
      expect(items[i]).toHaveTextContent(step.lead);
      expect(items[i]).toHaveTextContent(step.text);
      expect(within(items[i]).getByText(String(i + 1))).toBeInTheDocument();
    });
  });

  it("offers only the steps: copying the call id moved to the call details, and it promises nothing it cannot do", () => {
    render(<NextSteps report={failedSample} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Retell/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/regression/i)).not.toBeInTheDocument();
  });

  it("shows the step for a review reason, as a check that does not assume the cause", () => {
    render(<NextSteps report={needsReviewSample} />);
    const items = within(screen.getByRole("region", { name: "Next steps for whoever set up the phone assistant" })).getAllByRole("listitem");
    expect(items).toHaveLength(REASON_NEXT_STEPS.unanswered_request!.length);
    expect(items[0]).toHaveTextContent("Check what happened after the request.");
    expect(items[0]).toHaveTextContent("If a tool returned an error");
  });

  it("is a list a screen reader reads as one, even where the browser drops list styling", () => {
    render(<NextSteps report={failedSample} />);
    expect(within(screen.getByRole("region")).getByRole("list")).toHaveAttribute("role", "list");
  });

  it("is absent when there is nothing to do", () => {
    for (const report of [passedSample, unverifiedSample]) {
      const { container, unmount } = render(<NextSteps report={report} />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});

describe("CallReportView with next steps", () => {
  const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  it("puts the steps after the rules and before the call, so a phone reads answer, rules, steps, call", () => {
    render(<CallReportView report={failedSample} />);
    const aside = screen.getByRole("complementary", { name: "Next steps for whoever set up the phone assistant" });
    const header = screen.getByRole("heading", { level: 1 });
    const rows = screen.getByRole("region", { name: "Said and did" });
    const other = screen.getByRole("region", { name: "Other rules" });
    const call = screen.getByRole("heading", { level: 2, name: "The call" });
    expect(follows(header, rows)).toBe(true);
    expect(follows(rows, other)).toBe(true);
    expect(follows(other, aside)).toBe(true);
    expect(follows(aside, call)).toBe(true);
  });

  it("goes to the right column at 1280 and wider, level with the verdict, sticky and no taller than the window", () => {
    const { container } = render(<CallReportView report={failedSample} />);
    const aside = screen.getByRole("complementary");
    expect(aside.className).toContain("xl:col-start-2");
    expect(aside.className).toContain("xl:row-start-1");
    expect(aside.className).toContain("xl:row-span-3");
    expect(aside.className).toContain("xl:sticky");
    expect(container.innerHTML).toContain("xl:grid-cols-[minmax(0,1fr)_300px]");
    // Narrow windows keep the page's reading width; the column only widens it at xl.
    expect(container.innerHTML).toContain("max-w-[1040px]");
    expect(container.innerHTML).toContain("xl:max-w-none");
    // The sticky column never grows taller than the window, so its last step stays reachable.
    expect(aside.className).toContain("xl:max-h-[calc(100vh-3rem)]");
    expect(aside.className).toContain("xl:overflow-y-auto");
  });

  it("keeps the main column the same width with or without steps, so the layout does not jump between calls", () => {
    const wrapper = (report: typeof failedSample) => {
      const { container, unmount } = render(<CallReportView report={report} />);
      const cls = container.querySelector("[class*='xl:grid-cols-']")!.className;
      const hasSteps = screen.queryByRole("heading", { name: "Next steps for whoever set up the phone assistant" }) !== null;
      const hasAside = screen.queryByRole("complementary") !== null;
      unmount();
      return { cls, hasSteps, hasAside };
    };
    const withSteps = wrapper(failedSample);
    const without = wrapper(passedSample);
    expect(withSteps.hasSteps).toBe(true);
    expect(without.hasSteps).toBe(false);
    // The column is there either way, holding the call details, so the grid is the same.
    expect(without.hasAside).toBe(true);
    expect(without.cls).toBe(withSteps.cls);
  });
});
