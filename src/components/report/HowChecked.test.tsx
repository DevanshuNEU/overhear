import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CallReportView } from "./CallReportView";
import { HowChecked } from "./HowChecked";
import { CODE_PATH, REPO_BLOB, codeUrl, traceOf } from "./checkTrace";
import { CONTRACT_TITLE, HOW_CHECKED, KEEP_WORDS, RULE_SENTENCE } from "@/report/labels";
import { CONTRACT_IDS, type ContractId } from "@/report/schema";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { unverifiedSample } from "@/report/demo-states";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const failedTransfer = failedSample.results.find((c) => c.contract === "transfer_kept")!;
const firstTransfer = failedTransfer.findings[0];
const args = (contract: ContractId, finding = firstTransfer, report = failedSample) => ({ finding, evidence: report.evidence, detections: report.detections, contract, policy: report.policy });

function openFirst(keep = false) {
  render(<CallReportView report={failedSample} keep={keep} />);
  const section = screen.getByRole("region", { name: "Promised transfers happen" });
  fireEvent.click(within(section).getAllByRole("button", { name: /How this was checked/ })[0]);
  return screen.getByRole("dialog");
}

describe("How this was checked, on the failed sample", () => {
  it("opens a popover with the rule, the steps with the report's times, and the code link", () => {
    const pop = openFirst();
    expect(within(pop).getByRole("heading", { name: "Promised transfers happen" })).toBeInTheDocument();
    expect(pop).toHaveTextContent(HOW_CHECKED.noModel);
    expect(pop).toHaveTextContent(RULE_SENTENCE.transfer_kept);
    const steps = within(within(pop).getByRole("list", { name: HOW_CHECKED.stepsLabel })).getAllByRole("listitem");
    // 121.339 s is the claim's turn, and 161403 ms is when the call ended.
    expect(steps[0]).toHaveTextContent("2:01");
    expect(steps[0]).toHaveTextContent("Found a transfer claim: “I’ll go ahead and connect you with a nurse now regarding your ear concern”.".replace("’", "'"));
    expect(steps[1]).toHaveTextContent("Looked for a transfer attempt in the call. No transfer tool was called after 2:01.");
    expect(steps[1]).toHaveTextContent("Tools called in this call: check_availability, verify_patient, book_appointment.");
    expect(steps[2]).toHaveTextContent("2:41");
    expect(steps[2]).toHaveTextContent("The call ended with no transfer.");
    expect(steps[3]).toHaveTextContent("Broken");
    const link = within(pop).getByRole("link", { name: HOW_CHECKED.readCode });
    expect(link).toHaveAttribute("href", `${REPO_BLOB}src/engine/contracts/transfer-kept.ts`);
  });

  it("closes on Escape", () => {
    const pop = openFirst();
    fireEvent.keyDown(pop, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is a labelled button that opens from the keyboard's activation", () => {
    render(<CallReportView report={failedSample} />);
    const button = screen.getAllByRole("button", { name: /How this was checked/ })[0];
    expect(button).toHaveAccessibleName("How this was checked: Promised transfers happen");
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
  });

  it("hosted: the keep line is not there", () => {
    const pop = openFirst(false);
    expect(pop).not.toHaveTextContent(HOW_CHECKED.keepPrompt);
    expect(within(pop).queryByRole("button", { name: HOW_CHECKED.keepAction })).toBeNull();
  });

  it("local: the keep line opens the Keep as a test panel", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ pins: [], problems: [] }), { status: 200 })));
    const pop = openFirst(true);
    expect(pop).toHaveTextContent(`${HOW_CHECKED.keepPrompt} ${HOW_CHECKED.keepAction}`);
    fireEvent.click(within(pop).getByRole("button", { name: HOW_CHECKED.keepAction }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: KEEP_WORDS.heading })).toBeInTheDocument();
  });
});

describe("the steps", () => {
  it("say Kept for a finding that held, with the actions it rests on", () => {
    const promise = passedSample.results.find((c) => c.contract === "promise_backed")!;
    const t = traceOf(args("promise_backed", promise.findings[0], passedSample));
    expect(t.result).toBe("passed");
    expect(t.steps[0].text).toMatch(/^Found a promise that something was done: /);
    expect(t.steps.some((s) => /Found: .*succeeded/.test(s.text))).toBe(true);
    render(<HowChecked {...args("promise_backed", promise.findings[0], passedSample)} />);
    fireEvent.click(screen.getByRole("button", { name: /How this was checked/ }));
    expect(within(screen.getByRole("dialog")).getByText("Kept")).toBeInTheDocument();
  });

  it("compare the spoken details with the saved ones, field by field", () => {
    const spoken = passedSample.results.find((c) => c.contract === "spoken_matches_committed")!;
    const f = spoken.findings[0];
    const t = traceOf(args("spoken_matches_committed", f, passedSample));
    expect(t.steps.some((s) => s.text.startsWith("Compared what the agent said with what the system saved"))).toBe(true);
    for (const field of f.fields) expect(t.steps.some((s) => s.text.toLowerCase().startsWith(field.field.toLowerCase()))).toBe(true);
  });

  it("say what was missing for a finding that could not be checked", () => {
    const rule = unverifiedSample.results.find((c) => c.result === "unverified")!;
    const f = rule.findings.find((x) => x.result === "unverified")!;
    const t = traceOf(args(rule.contract, f, unverifiedSample));
    expect(t.result).toBe("unverified");
    expect(t.missing).toBe(f.text);
  });

  it("never name a step for a rule that did not apply: the needs-review call has no findings to open", () => {
    render(<CallReportView report={needsReviewSample} />);
    expect(screen.queryByRole("button", { name: /How this was checked/ })).toBeNull();
  });

  it("do not say a kept transfer came after the claim, which the report does not show", () => {
    const kept = { ...firstTransfer, result: "passed" as const, did: [22, 24] };
    const t = traceOf(args("transfer_kept", kept));
    expect(t.result).toBe("passed");
    const look = t.steps.find((s) => s.text.startsWith("Looked for a transfer attempt in the call."))!;
    expect(look.text).toContain("Found: book_appointment succeeded.");
    expect(t.steps.map((s) => s.text).join(" ")).not.toMatch(/after it/);
    expect(t.steps.some((s) => /call ended/.test(s.text))).toBe(false);
  });

  it("use no time the report does not hold", () => {
    const clocks = new Set(["2:01", "2:41"]);
    for (const s of traceOf(args("transfer_kept")).steps) if (s.time !== null) expect(clocks.has(s.time)).toBe(true);
    const noEnd = { ...failedSample, evidence: { ...failedSample.evidence, callFields: {} } };
    const t = traceOf(args("transfer_kept", firstTransfer, noEnd));
    expect(t.steps.some((s) => /call ended/.test(s.text))).toBe(false);
  });
});

describe("every rule has a sentence and a source file", () => {
  it.each([...CONTRACT_IDS])("%s", (id) => {
    expect(RULE_SENTENCE[id].length).toBeGreaterThan(20);
    expect(RULE_SENTENCE[id]).toMatch(/\.$/);
    expect(CONTRACT_TITLE[id]).toBeDefined();
    expect(CODE_PATH[id]).toMatch(/^src\/.+\.ts$/);
    expect(fs.existsSync(path.join(__dirname, "..", "..", "..", CODE_PATH[id]))).toBe(true);
    expect(codeUrl(id)).toBe(`https://github.com/DevanshuNEU/overhear/blob/master/${CODE_PATH[id]}`);
  });

  it("uses plain words: no dashes, no middle dots, no all-caps runs", () => {
    const text = [...Object.values(RULE_SENTENCE), ...Object.values(HOW_CHECKED)].join(" ");
    expect(text).not.toMatch(/[—–·]/);
    expect(text).not.toMatch(/\b[A-Z]{4,}\b/);
  });
});
