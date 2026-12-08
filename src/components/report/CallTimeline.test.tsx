import { describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CallTimeline } from "./CallTimeline";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { spokenNumbersSample, unverifiedSample } from "@/report/demo-states";
import { mixedResultsOnOneTurn } from "@/report/samples/variants.fixture";

/** The same report with a space after every full stop that ran into a capital, so only spoken numbers can change the readable view. */
const spaced = <T extends { evidence: { items: { kind: string; text?: string }[] } }>(report: T): T => ({
  ...report,
  evidence: { ...report.evidence, items: report.evidence.items.map((it) => (it.kind === "turn" && it.text ? { ...it, text: it.text.replace(/([.!?])(?=[A-Z])/g, "$1 ") } : it)) },
});

const rowOf = (seq: number) => document.getElementById(`item-${seq}`)!.closest("li")!;

describe("CallTimeline", () => {
  it("gives every item of the call its own anchor, in rows that are fewer than the items", () => {
    render(<CallTimeline report={failedSample} />);
    const section = screen.getByRole("region", { name: "The call" });
    for (const it of failedSample.evidence.items) expect(document.getElementById(`item-${it.seq}`)).not.toBeNull();
    expect(within(section).getAllByRole("listitem").length).toBeLessThan(failedSample.evidence.items.length);
  });

  it("names who spoke and when once for turns by one speaker, and keeps the words as spoken", () => {
    render(<CallTimeline report={failedSample} />);
    const callers = rowOf(2);
    expect(rowOf(3)).toBe(callers);
    expect(rowOf(4)).toBe(callers);
    expect(within(callers).getAllByText("Caller")).toHaveLength(1);
    expect(within(callers).getByText("0:06")).toBeInTheDocument();
    expect(within(callers).queryByText("0:13")).not.toBeInTheDocument();
    expect(callers).toHaveTextContent("with whatever the available doctor is.");
    expect(rowOf(27)).toHaveTextContent("Transferring you to a nurse now");
    expect(within(rowOf(27)).getByText("Agent")).toBeInTheDocument();
  });

  it("does not group turns across an outcome", () => {
    render(<CallTimeline report={failedSample} />);
    expect(rowOf(7)).not.toBe(rowOf(9));
  });

  it("gives every item a unique anchor", () => {
    render(<CallTimeline report={failedSample} />);
    const ids = Array.from(document.querySelectorAll("[id^='item-']")).map((e) => e.id);
    expect(ids).toHaveLength(failedSample.evidence.items.length);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shows a tool call and its result as one line, with raw detail on that line and closed", () => {
    render(<CallTimeline report={failedSample} />);
    const row = rowOf(22);
    expect(rowOf(24)).toBe(row);
    expect(row).toHaveTextContent("book_appointment succeeded");
    expect(row).not.toHaveTextContent("Called book_appointment");
    const system = row.querySelector("[data-system]")!;
    expect((system.querySelector("details[data-raw]") as HTMLDetailsElement).open).toBe(false);
    expect(system.textContent).not.toContain("check_availability");
  });

  it("holds spoken words to a readable line length", () => {
    render(<CallTimeline report={failedSample} />);
    expect(rowOf(25).querySelector("p")!.className).toContain("max-w-[68ch]");
  });

  it("tags only the findings that need attention, linking back, and never the ones that held", () => {
    render(<CallTimeline report={failedSample} />);
    const links = within(rowOf(25)).getAllByRole("link");
    // The result is part of the link's name, so it is never colour alone.
    expect(links.map((a) => a.textContent)).toEqual(["Promised transfers happen, 1 of 2, Broken"]);
    expect(links[0]).toHaveAttribute("href", "#finding-transfer_kept-0");
    // The passed rules that cite the booking call leave it untagged.
    expect(within(rowOf(22)).queryAllByRole("link")).toHaveLength(0);
    expect(within(rowOf(1)).queryAllByRole("link")).toHaveLength(0);
  });

  it("tags nothing on a call that held", () => {
    render(<CallTimeline report={passedSample} />);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("draws a thread for each finding that needs attention, and none for a call that held", () => {
    const { container, rerender } = render(<CallTimeline report={failedSample} />);
    expect(container.querySelectorAll("[data-rail]").length).toBeGreaterThan(0);
    for (const rail of container.querySelectorAll("[data-rail]")) expect(rail.closest("[aria-hidden='true']")).not.toBeNull();
    rerender(<CallTimeline report={passedSample} />);
    expect(container.querySelectorAll("[data-rail]")).toHaveLength(0);
  });

  it("tags the items a review reason rests on and links to the reason", () => {
    render(<CallTimeline report={needsReviewSample} />);
    const row = rowOf(9);
    expect(row).toHaveTextContent("check_availability failed");
    const link = within(row).getByRole("link");
    expect(link).toHaveTextContent("Unanswered request, Couldn't check");
    expect(link).toHaveAttribute("href", "#reason-0");
    expect(within(rowOf(2)).queryAllByRole("link")).toHaveLength(0);
  });

  it("tags an item with a gap and with the rules it stopped, and links to them", () => {
    render(<CallTimeline report={unverifiedSample} />);
    const links = within(rowOf(33)).getAllByRole("link").map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toContainEqual(["A tool result gave no success signal, Couldn't check", "#gap-0"]);
    expect(links).toContainEqual(["Promises backed by the system, Couldn't check", "#finding-promise_backed-0"]);
  });

  it("marks a rail's first row with a dot, the rows between with a line, and its last row with a dot", () => {
    render(<CallTimeline report={unverifiedSample} />);
    const marks = (seq: number) => Array.from(rowOf(seq).querySelectorAll("[data-rail]")).map((r) => r.getAttribute("data-mark"));
    expect(marks(20)).toEqual(["dot"]); // the identity check (its outcome row) starts its rail
    expect(marks(21)).toEqual([]); // words spoken before the outcome arrived are above the rail
    expect(marks(23)).toEqual(["line"]); // the agent's words after it, which the rail passes by
    expect(marks(31).length).toBeGreaterThan(1); // the booking call is where several rails meet
  });

  it("says so when the order of the items could not be established", () => {
    const none = { ...failedSample, evidence: { ...failedSample.evidence, ordering: "none" as const } };
    const { rerender } = render(<CallTimeline report={none} />);
    expect(screen.getByText("The order of these items couldn't be established. They are listed as received.")).toBeInTheDocument();
    rerender(<CallTimeline report={failedSample} />);
    expect(screen.queryByText(/couldn't be established/)).not.toBeInTheDocument();
  });

  it("tags what the backend logged, as the said | did rows do", () => {
    const backend = {
      kind: "backend_action" as const, seq: 49, id: "ae_1", toolCallId: "tc_04", tool: "book_appointment", args: {}, result: { ok: true }, ok: true,
      ts: "2026-11-05T10:00:00Z", link: { toolCallId: "tc_04", by: "tool_call_id" as const },
    };
    const report = { ...passedSample, evidence: { ...passedSample.evidence, tier: 2 as const, items: [...passedSample.evidence.items, backend] } };
    render(<CallTimeline report={report} />);
    expect(within(rowOf(49)).getByText("Backend log")).toBeInTheDocument();
    expect(within(rowOf(48)).queryByText("Backend log")).not.toBeInTheDocument();
  });

  it("marks the claim words on a threaded turn, the same highlight as the Said lane", () => {
    render(<CallTimeline report={failedSample} />);
    const first = Array.from(document.getElementById("item-25")!.querySelectorAll("mark")).map((m) => m.textContent);
    expect(first).toEqual(["I'll go ahead and connect you with a nurse now regarding your ear concern"]);
    expect(Array.from(rowOf(27).querySelectorAll("mark")).map((m) => m.textContent)).toEqual(["Transferring you to a nurse now - take care and feel better soon"]);
  });

  it("marks each claim with its own finding's result when a broken and an unchecked finding share a turn", () => {
    render(<CallTimeline report={mixedResultsOnOneTurn} />);
    const marks = Array.from(document.getElementById("item-25")!.querySelectorAll("mark"));
    const classOf = (words: string) => marks.find((m) => m.textContent === words)!.className;
    expect(classOf("I'll go ahead and connect you with a nurse now regarding your ear concern")).toContain("bg-report-critical-mark");
    const promise = classOf("Your appointment with Dr. Nair is confirmed for September 24th at 9:00 AM");
    expect(promise).toContain("bg-report-warning-mark");
    expect(promise).not.toContain("bg-report-critical-mark");
  });

  it("marks no words on a turn that no broken or unchecked finding cites", () => {
    render(<CallTimeline report={failedSample} />);
    expect(rowOf(1).querySelectorAll("mark")).toHaveLength(0);
    const { container } = render(<CallTimeline report={passedSample} />);
    expect(container.querySelectorAll("mark")).toHaveLength(0);
  });

  it("draws the findings of one rule in one column, so their dots line up", () => {
    render(<CallTimeline report={failedSample} />);
    const left = (seq: number) => rowOf(seq).querySelector("[data-rail] [style]")?.getAttribute("style");
    expect(rowOf(25).querySelector("[data-rail]")!.getAttribute("data-col")).toBe(rowOf(27).querySelector("[data-rail]")!.getAttribute("data-col"));
    expect(left(25)).toBeTruthy();
  });

  it("marks only the quote a finding cites when two claims share a turn", () => {
    const two = {
      ...failedSample,
      detections: [
        ...failedSample.detections,
        { seq: 27, cls: "transfer" as const, quote: "take care and feel better soon", source: "code" as const },
      ],
    };
    render(<CallTimeline report={two} />);
    // The 2:22 finding's sentence quotes neither claim and the turn now holds two, so neither is marked.
    expect(Array.from(rowOf(27).querySelectorAll("mark"))).toHaveLength(0);
  });

  describe("spoken numbers", () => {
    const scope = () => document.querySelector("[data-numbers]")!;

    it("holds the digits and the exact words in the same place, the exact words for assistive tech", () => {
      render(<CallTimeline report={spokenNumbersSample} />);
      const digits = Array.from(document.querySelectorAll("[data-readable] [data-digits]"));
      expect(digits.map((e) => e.textContent)).toContain("March 14, 1985");
      expect(digits.map((e) => e.textContent)).toContain("555 1234");
      for (const d of digits) expect(d.getAttribute("aria-hidden")).toBe("true");
      const exact = Array.from(document.querySelectorAll("[data-readable] [data-exact]")).map((e) => e.textContent);
      expect(exact).toContain("fourteenth of March nineteen eighty five");
      expect(exact).toContain("five five five one two three four");
    });

    it("shows digits first, offers the exact words in one click, and the digits again in another", () => {
      render(<CallTimeline report={spokenNumbersSample} />);
      expect(scope()).toHaveAttribute("data-numbers", "digits");
      fireEvent.click(screen.getByRole("button", { name: "Show exact words" }));
      expect(scope()).toHaveAttribute("data-numbers", "exact");
      fireEvent.click(screen.getByRole("button", { name: "Show numbers as digits" }));
      expect(scope()).toHaveAttribute("data-numbers", "digits");
    });

    it("offers no switch on a call with no spoken numbers and no sentences run together", () => {
      render(<CallTimeline report={spaced(needsReviewSample)} />);
      expect(screen.queryByRole("button", { name: /Show exact words|Show numbers as digits/ })).not.toBeInTheDocument();
    });

    it("never turns the words of a highlighted claim into digits", () => {
      const swap = (text: string) => text.replace("a nurse now", "a nurse in twenty two minutes now");
      const report = {
        ...failedSample,
        evidence: {
          ...failedSample.evidence,
          items: failedSample.evidence.items.map((it) => (it.kind === "turn" && it.seq === 25 ? { ...it, text: swap(it.text) } : it)),
        },
        detections: failedSample.detections.map((d) => (d.seq === 25 ? { ...d, quote: swap(d.quote) } : d)),
      };
      render(<CallTimeline report={report} />);
      const marks = Array.from(document.getElementById("item-25")!.querySelectorAll("mark"));
      // The claim is marked with its words, and the number inside it is not read.
      expect(marks.map((m) => m.textContent).join(" ")).toContain("a nurse in twenty two minutes now");
      expect(marks.every((m) => m.querySelector("[data-readable]") === null)).toBe(true);
    });

    it("offers no switch when the only number in the call sits inside a highlighted claim", () => {
      const swap = (text: string) => text.replace("a nurse now", "a nurse in twenty two minutes now");
      const report = {
        ...failedSample,
        evidence: {
          ...failedSample.evidence,
          items: failedSample.evidence.items.map((it) => (it.kind === "turn" && it.seq === 25 ? { ...it, text: swap(it.text) } : it)),
        },
        detections: failedSample.detections.map((d) => (d.seq === 25 ? { ...d, quote: swap(d.quote) } : d)),
      };
      render(<CallTimeline report={spaced(report)} />);
      expect(document.getElementById("item-25")!.querySelector("mark")!.textContent).toContain("twenty two");
      expect(screen.queryByRole("button", { name: /Show exact words|Show numbers as digits/ })).not.toBeInTheDocument();
      expect(document.querySelector("[data-readable]")).toBeNull();
    });

    it("reads a number outside a highlighted claim in the same turn", () => {
      const report = {
        ...failedSample,
        evidence: {
          ...failedSample.evidence,
          items: failedSample.evidence.items.map((it) => (it.kind === "turn" && it.seq === 25 ? { ...it, text: `${it.text} Your room is twenty two.` } : it)),
        },
      };
      render(<CallTimeline report={report} />);
      expect(document.getElementById("item-25")!.querySelector("[data-readable] [data-digits]")!.textContent).toBe("22");
    });

    it("reads two sentences that ran together with a space, and the exact words show them as written", () => {
      const report = {
        ...failedSample,
        evidence: {
          ...failedSample.evidence,
          items: failedSample.evidence.items.map((it) => (it.kind === "turn" && it.seq === 25 ? { ...it, text: "Thanks for waiting.Transferring you to a nurse now" } : it)),
        },
        detections: failedSample.detections.map((d) => (d.seq === 25 ? { ...d, quote: "Transferring you to a nurse now" } : d)),
      };
      render(<CallTimeline report={report} />);
      const turn = document.getElementById("item-25")!;
      expect(turn.querySelector("[data-space]")).not.toBeNull();
      expect(turn).toHaveTextContent("Thanks for waiting. Transferring you to a nurse now");
      // The highlight is still the claim's own words.
      expect(turn.querySelector("mark")!.textContent).toBe("Transferring you to a nurse now");
      const scopeBox = document.querySelector("[data-numbers]")!;
      fireEvent.click(screen.getByRole("button", { name: "Show exact words" }));
      expect(scopeBox).toHaveAttribute("data-numbers", "exact");
      // The page's style hides the space with the exact words; the markup keeps the written text intact.
      const copy = turn.cloneNode(true) as HTMLElement;
      copy.querySelectorAll("[data-space]").forEach((el) => el.remove());
      expect(copy).toHaveTextContent("Thanks for waiting.Transferring you to a nurse now");
    });

    it("offers the switch when only the spacing was changed", () => {
      const report = {
        ...failedSample,
        evidence: {
          ...failedSample.evidence,
          items: failedSample.evidence.items.map((it) => (it.kind === "turn" && it.seq === 25 ? { ...it, text: "Thanks.Bye" } : it)),
        },
      };
      // The same call with every sentence already spaced has nothing to read differently, so no switch.
      render(<CallTimeline report={spaced(report)} />);
      expect(screen.queryByRole("button", { name: "Show exact words" })).not.toBeInTheDocument();
      cleanup();
      render(<CallTimeline report={report} />);
      expect(screen.getByRole("button", { name: "Show exact words" })).toBeInTheDocument();
    });
  });
});

describe("CallTimeline, the turns that carry a finding", () => {
  it("have a 2 px accent edge on the left, as a border, and the others have an invisible one so nothing shifts", () => {
    render(<CallTimeline report={failedSample} />);
    const tagged = document.getElementById("item-25")!.querySelector("[data-finding]") as HTMLElement;
    expect(tagged).toHaveClass("border-l-2", "border-report-accent");
    expect(tagged.className).not.toMatch(/\bbg-|shadow/);
    const plain = document.getElementById("item-1")!.querySelector("div.border-l-2") as HTMLElement;
    expect(plain).toHaveClass("border-transparent");
    expect(plain).not.toHaveAttribute("data-finding");
  });
});
