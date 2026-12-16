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
    expect(plainError("some_new_code")).toBe("the tool returned an error");
    expect(plainError("slot already taken")).toBe("slot already taken");
  });

  it("puts an unknown code in a neutral sentence, naming the kind of tool", () => {
    expect(plainCodes("The booking failed: some_new_code.")).toBe("The booking failed: the booking tool returned an error.");
    expect(plainCodes("The cancellation failed: ERR_TIMEOUT.")).toBe("The cancellation failed: the cancellation tool returned an error.");
  });

  it("treats a code with no letters as a code", () => {
    expect(plainCodes("The booking failed: 5003.")).toBe("The booking failed: the booking tool returned an error.");
    expect(plainError("404")).toBe("the tool returned an error");
  });

  it("leaves a reason already written in words alone", () => {
    expect(plainCodes("The booking failed: no reason given.")).toBe("The booking failed: no reason given.");
    expect(plainCodes("The booking failed: the clinic was closed.")).toBe("The booking failed: the clinic was closed.");
  });

  it("rewrites nothing when the reason is words, however it starts", () => {
    for (const reason of ["A slot was already taken.", "HTTP 409: Conflict.", "2026-11-06 is a holiday.", "-", "...", "I"]) {
      expect(plainCodes(`The booking failed: ${reason}`)).toBe(`The booking failed: ${reason}`);
    }
  });

  it("treats a letter-plus-digit code as a code, but not a lone letter", () => {
    expect(plainError("E4021")).toBe("the tool returned an error");
    expect(plainCodes("The booking failed: E4021.")).toBe("The booking failed: the booking tool returned an error.");
    expect(plainCodes("The booking failed: ERR42.")).toBe("The booking failed: the booking tool returned an error.");
    expect(plainError("I")).toBe("I");
    expect(plainError("A")).toBe("A");
  });

  it("decides on the whole reason, so a code followed by quoted words is left alone", () => {
    const text = 'The booking failed: ERR_TIMEOUT "retry later".';
    expect(plainCodes(text)).toBe(text);
  });

  it("never touches the agent's quoted words", () => {
    const said = 'At 1:47 the agent said "Sorry, the system failed: 503 so I will retry". The booking failed: slot_taken.';
    expect(plainCodes(said)).toBe('At 1:47 the agent said "Sorry, the system failed: 503 so I will retry". The booking failed: that time was already taken.');
    expect(plainCodes('The agent said "the booking failed: slot_taken".')).toBe('The agent said "the booking failed: slot_taken".');
  });

  it("calls the collapsed developer section Technical detail", () => {
    expect(RAW_DETAIL_LABEL).toBe("Technical detail");
  });
});
