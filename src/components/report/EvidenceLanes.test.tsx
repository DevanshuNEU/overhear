import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { DidLane, SaidLane } from "./EvidenceLanes";
import type { Evidence } from "@/report/schema";

const base: Evidence = { callId: "c", platform: "retell", agentVersion: null, tier: 1, ordering: "sequence", callFields: {}, callStartMs: null, gaps: [], items: [] };
const call = (seq: number, id: string, name: string) => ({ kind: "tool_call" as const, seq, id, name, args: {} });
const result = (seq: number, id: string, payload: unknown, ok: boolean | null = true) => ({ kind: "tool_result" as const, seq, id, ok, platformOk: ok, payload });

describe("DidLane", () => {
  it("names a result by the call it answers", () => {
    const e: Evidence = { ...base, items: [call(1, "t", "check_availability"), result(2, "t", {})] };
    render(<DidLane evidence={e} seqs={[2]} />);
    expect(screen.getByText("check_availability succeeded")).toBeInTheDocument();
  });

  it("does not name a result whose call id belongs to more than one call", () => {
    const e: Evidence = { ...base, items: [call(1, "t", "check_availability"), call(2, "t", "book_appointment"), result(3, "t", {})] };
    render(<DidLane evidence={e} seqs={[3]} />);
    expect(screen.queryByText(/check_availability/)).not.toBeInTheDocument();
    expect(screen.queryByText(/book_appointment/)).not.toBeInTheDocument();
    expect(screen.getByText("t succeeded")).toBeInTheDocument();
  });

  it("lets a long action name wrap instead of widening the page", () => {
    const e: Evidence = { ...base, items: [call(1, "t", "a_very_long_tool_name_".repeat(8))] };
    render(<DidLane evidence={e} seqs={[1]} />);
    const line = document.querySelector("[data-line]")!;
    expect(line.className).toContain("min-w-0");
    expect(line.className).toContain("[overflow-wrap:anywhere]");
  });

  it("still renders when a raw record cannot be turned into text, and says so in the disclosure", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const payload of [BigInt(7), circular]) {
      const e: Evidence = { ...base, items: [call(1, "t", "check_availability"), result(2, "t", payload)] };
      const { container, unmount } = render(<DidLane evidence={e} seqs={[1, 2]} />);
      const all = container.querySelectorAll("details[data-raw]");
      const details = all[all.length - 1]; // the result's record, after the call's
      fireEvent.click(details.querySelector("summary")!);
      expect(details).toHaveTextContent("The raw record couldn't be shown.");
      unmount();
    }
  });
});

describe("a timestamp that jumps to the call", () => {
  const turn = { kind: "turn" as const, seq: 1, role: "agent" as const, text: "You are booked.", startSec: 107, interrupted: false };
  const link = () => {
    render(<SaidLane evidence={{ ...base, items: [turn] }} seqs={[1]} detections={[]} markClass="" jump />);
    return screen.getByRole("link", { name: "Show 1:47 in the call" });
  };

  it("has a box of at least 24 by 24, and 44 on a coarse pointer, without moving the text around it", () => {
    const cls = link().className;
    expect(cls).toContain("min-h-6");
    expect(cls).toContain("min-w-6");
    expect(cls).toContain("pointer-coarse:min-h-11");
    expect(cls).toContain("pointer-coarse:min-w-11");
    // The extra box is taken back with negative margins, so the line keeps its height and the words keep their place.
    expect(cls).toMatch(/-my-/);
  });

  it("keeps its name and its address", () => {
    expect(link()).toHaveAttribute("href", "#item-1");
  });
});
