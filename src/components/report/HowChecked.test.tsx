import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CallReportView } from "./CallReportView";
import { HowChecked } from "./HowChecked";
import { CODE_PATH, REPO_BLOB, codeUrl, mergedTrace, traceOf } from "./checkTrace";
import { CONTRACT_TITLE, HOW_CHECKED, KEEP_WORDS, RULE_SENTENCE } from "@/report/labels";
import { CONTRACT_IDS, type ContractId, type Finding } from "@/report/schema";
import { failedSample, needsReviewSample, passedSample } from "@/report/samples";
import { unverifiedSample } from "@/report/demo-states";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const failedTransfer = failedSample.results.find((c) => c.contract === "transfer_kept")!;
const firstTransfer = failedTransfer.findings[0];
const args = (contract: ContractId, finding = firstTransfer, report = failedSample) => ({ finding, evidence: report.evidence, detections: report.detections, contract, policy: report.policy });

const summaryIn = (section: HTMLElement) => within(section).getByText(HOW_CHECKED.trigger, { selector: "summary" });

/** The rule's disclosure on the failed sample, opened by clicking its summary. */
function openFirst(keep = false) {
  render(<CallReportView report={failedSample} keep={keep} />);
  const summary = summaryIn(screen.getByRole("region", { name: "Promised transfers happen" }));
  fireEvent.click(summary);
  return summary.closest("details")!;
}

describe("How this was checked, on the failed sample", () => {
  it("is a disclosure that is closed until it is asked for", () => {
    render(<CallReportView report={failedSample} />);
    const summary = summaryIn(screen.getByRole("region", { name: "Promised transfers happen" }));
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    fireEvent.click(summary);
    expect(details).toHaveAttribute("open");
  });

  it("is one per rule, after the rule's last finding, though the rule broke twice", () => {
    render(<CallReportView report={failedSample} />);
    expect(failedTransfer.findings).toHaveLength(2);
    const section = screen.getByRole("region", { name: "Promised transfers happen" });
    expect(within(section).getAllByText(HOW_CHECKED.trigger, { selector: "summary" })).toHaveLength(1);
    const how = summaryIn(section).closest("details")!;
    const articles = within(section).getAllByRole("article");
    expect(articles).toHaveLength(2);
    expect(articles[1].compareDocumentPosition(how) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(articles[1]).not.toContainElement(how);
  });

  it("is named for its rule, and says the rule, the steps of both findings in time order, and the code link", () => {
    const details = openFirst();
    expect(summaryIn(details.closest("section")!)).toHaveAccessibleName("How this was checked: Promised transfers happen");
    expect(details).toHaveTextContent(HOW_CHECKED.noModel);
    expect(details).toHaveTextContent(RULE_SENTENCE.transfer_kept);
    const steps = within(within(details).getByRole("list", { name: HOW_CHECKED.stepsLabel })).getAllByRole("listitem");
    const text = steps.map((li) => li.textContent ?? "");
    // 121 s and 142 s are the two claims' turns, and 161403 ms is when the call ended.
    expect(text[0]).toContain("2:01");
    expect(text[0]).toContain("Found a transfer claim");
    expect(text[0]).toContain("connect you with a nurse now");
    expect(text[1]).toContain("Looked for a transfer attempt in the call. No transfer tool was called after 2:01.");
    expect(text[1]).toContain("Tools called in this call: check_availability, verify_patient, book_appointment.");
    expect(text.findIndex((t) => t.includes("2:22") && t.includes("Found a transfer claim"))).toBe(2);
    expect(text.filter((t) => t.includes("The call ended with no transfer.")).length).toBe(1);
    expect(text[text.length - 2]).toContain("2:41");
    expect(text[text.length - 1]).toContain("Broken");
    const link = within(details).getByRole("link", { name: HOW_CHECKED.readCode });
    expect(link).toHaveAttribute("href", `${REPO_BLOB}src/engine/contracts/transfer-kept.ts`);
  });

  it("hosted: the keep line is not there", () => {
    const details = openFirst(false);
    expect(details).not.toHaveTextContent(HOW_CHECKED.keepPrompt);
    expect(within(details).queryByRole("button", { name: HOW_CHECKED.keepAction })).toBeNull();
  });

  it("local: the keep line opens the Keep as a test panel", () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ pins: [], problems: [] }), { status: 200 })));
    const details = openFirst(true);
    expect(details).toHaveTextContent(`${HOW_CHECKED.keepPrompt} ${HOW_CHECKED.keepAction}`);
    fireEvent.click(within(details).getByRole("button", { name: HOW_CHECKED.keepAction }));
    expect(screen.getByRole("heading", { name: KEEP_WORDS.heading })).toBeInTheDocument();
  });

  it("local: the keep line can't reopen the panel while a keep is being saved", () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => (init?.method === "POST" ? new Promise<Response>(() => {}) : Promise.resolve(new Response(JSON.stringify({ pins: [], problems: [] }), { status: 200 })))));
    const details = openFirst(true);
    const line = within(details).getByRole("button", { name: HOW_CHECKED.keepAction });
    fireEvent.click(line);
    fireEvent.click(screen.getByRole("button", { name: KEEP_WORDS.keep }));
    expect(line).toBeDisabled();
  });
});

describe("the merged steps of a rule", () => {
  const merged = (contract: ContractId, findings: Finding[], report = failedSample) =>
    mergedTrace({ findings, evidence: report.evidence, detections: report.detections, contract, policy: report.policy, result: findings[0].result });

  it("put the steps of every finding in time order, each lookup next to its own claim, and say the end once", () => {
    const t = merged("transfer_kept", failedTransfer.findings);
    expect(t.steps.map((s) => s.time).filter((x) => x !== null)).toEqual(["2:01", "2:22", "2:41"]);
    expect(t.steps[0].text).toMatch(/^Found a transfer claim/);
    expect(t.steps[1].text).toMatch(/^Looked for a transfer attempt/);
    expect(t.steps[2].time).toBe("2:22");
    expect(t.steps.filter((s) => /call ended/.test(s.text))).toHaveLength(1);
  });

  it("keep one finding's own steps as they were", () => {
    expect(merged("transfer_kept", [firstTransfer]).steps).toEqual(traceOf(args("transfer_kept")).steps);
  });

  it("say what could not be settled once per distinct sentence", () => {
    const rule = unverifiedSample.results.find((c) => c.result === "unverified")!;
    const t = mergedTrace({ findings: [...rule.findings, ...rule.findings], evidence: unverifiedSample.evidence, detections: unverifiedSample.detections, contract: rule.contract, policy: unverifiedSample.policy, result: "unverified" });
    const texts = [...new Set(rule.findings.filter((f) => f.result === "unverified").map((f) => f.text))];
    expect(t.missing).toBe(texts.join(" "));
  });
});

describe("the steps", () => {
  it("say Kept for a finding that held, with the actions it rests on", () => {
    const promise = passedSample.results.find((c) => c.contract === "promise_backed")!;
    const t = traceOf(args("promise_backed", promise.findings[0], passedSample));
    expect(t.result).toBe("passed");
    expect(t.steps[0].text).toMatch(/^Found a promise that something was done: /);
    expect(t.steps.some((s) => /Found: .*succeeded/.test(s.text))).toBe(true);
    render(<HowChecked findings={[promise.findings[0]]} result="passed" evidence={passedSample.evidence} detections={passedSample.detections} contract="promise_backed" policy={passedSample.policy} />);
    fireEvent.click(screen.getByText(HOW_CHECKED.trigger, { selector: "summary" }));
    expect(within(screen.getByRole("list", { name: HOW_CHECKED.stepsLabel })).getByText("Kept")).toBeInTheDocument();
  });

  it("name the change an identity check guarded apart from the check itself", () => {
    const v = passedSample.results.find((c) => c.contract === "verified_before_change")!;
    const texts = traceOf(args("verified_before_change", v.findings[0], passedSample)).steps.map((s) => s.text);
    expect(texts).toEqual(["Found the change: book_appointment succeeded.", "Looked for an identity check that worked before the change. Found: verify_patient succeeded."]);
  });

  it("keep each confirmation's change next to its own claim when a rule has two", () => {
    const spoken = passedSample.results.find((c) => c.contract === "spoken_matches_committed")!;
    const first = spoken.findings[0];
    const later = { ...first, said: [46], did: [20, 22] };
    const texts = mergedTrace({ findings: [first, later], evidence: passedSample.evidence, detections: passedSample.detections, contract: "spoken_matches_committed", policy: passedSample.policy, result: "passed" }).steps.map((s) => s.text);
    const changes = texts.flatMap((t, i) => (t.startsWith("Found the change that worked") ? [i] : []));
    const claims = texts.flatMap((t, i) => (t.startsWith("Found the agent confirming") ? [i] : []));
    expect(changes).toHaveLength(2);
    expect(claims).toHaveLength(2);
    expect(changes[0]).toBeLessThan(claims[0]);
    expect(changes[1]).toBeGreaterThan(claims[0]);
    expect(changes[1]).toBeLessThan(claims[1]);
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
    expect(screen.queryByText(HOW_CHECKED.trigger, { selector: "summary" })).toBeNull();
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
