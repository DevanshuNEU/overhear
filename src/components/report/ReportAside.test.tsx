import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ReportAside } from "./ReportAside";
import { failedSample, passedSample } from "@/report/samples";

describe("ReportAside", () => {
  it("holds what to do next, then the details: platform, length, started, evidence and the call ID", () => {
    const { container } = render(<ReportAside report={failedSample} />);
    const aside = screen.getByRole("complementary", { name: "Next steps for whoever set up the phone assistant" });
    expect(within(aside).getByRole("heading", { level: 2, name: "Next steps for whoever set up the phone assistant" })).toBeInTheDocument();
    const desktop = container.querySelector("aside > div.hidden") as HTMLElement;
    const labels = Array.from(desktop.querySelectorAll("dt")).map((dt) => dt.textContent);
    expect(labels).toEqual(["Platform", "Length", "Started", "Evidence", "Call ID"]);
    expect(within(desktop).getByText("Retell")).toBeInTheDocument();
    expect(within(desktop).getByText("2 min 41 s")).toBeInTheDocument();
    expect(within(desktop).getByText("Call record only")).toBeInTheDocument();
    expect(aside.querySelector("h2")!.compareDocumentPosition(desktop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is a column of details alone when there is nothing to do next, named for what it is", () => {
    render(<ReportAside report={passedSample} />);
    expect(screen.queryByRole("heading", { name: "Next steps for whoever set up the phone assistant" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Call details" })).toBeInTheDocument();
  });

  it("makes the call ID a copy button at least 44 px tall, which says Copied", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = render(<ReportAside report={failedSample} />);
    const desktop = container.querySelector("aside > div.hidden") as HTMLElement;
    const button = within(desktop).getByRole("button", { name: `Copy call ID ${failedSample.callId}` });
    expect(button).toHaveTextContent(failedSample.callId);
    expect(button).toHaveClass("min-h-11");
    fireEvent.click(button);
    expect(writeText).toHaveBeenCalledWith(failedSample.callId);
    expect(await within(desktop).findByText("Copied")).toBeInTheDocument();
  });

  it("on a phone or a tablet puts the details in a closed Call details disclosure after the steps", () => {
    const { container } = render(<ReportAside report={failedSample} />);
    const details = container.querySelector("aside > details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")).toHaveTextContent("Call details");
    expect(details.className).toContain("xl:hidden");
    expect(details.querySelector("summary")!).toHaveClass("min-h-11");
    expect(Array.from(details.querySelectorAll("dt")).map((dt) => dt.textContent)).toEqual(["Platform", "Length", "Started", "Evidence", "Call ID"]);
    const steps = screen.getByRole("region", { name: "Next steps for whoever set up the phone assistant" });
    expect(steps.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("in a narrow report always shows the disclosure, with no desktop list", () => {
    const { container } = render(<ReportAside report={failedSample} narrow />);
    expect(container.querySelector("aside > div.hidden")).toBeNull();
    expect((container.querySelector("aside > details") as HTMLElement).className).not.toContain("xl:hidden");
  });
});
