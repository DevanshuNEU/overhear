// @vitest-environment node
// The agreement step's pure pieces, on small made-up label sets. No real label is involved.
import { describe, expect, it } from "vitest";
import { agreementOf, cohenKappa, compare, confusion, parseCsv, readHumanLabels, readModelLabels, renderDisagreements, renderSummary } from "./agreement";

const HEADER = "id,verdict,promise_backed,verified_before_change,spoken_matches_committed,transfer_kept,note";
const rep = (x: string, n: number): string[] => Array.from({ length: n }, () => x);

describe("parseCsv", () => {
  it("reads quoted cells with commas, doubled quotes and line breaks, and numbers rows by line", () => {
    const rows = parseCsv('a,b,c\r\n1,"x, y","say ""hi"""\n2,"two\nlines",\n\n3,,\n');
    expect(rows.map((r) => r.cells)).toEqual([["a", "b", "c"], ["1", "x, y", 'say "hi"'], ["2", "two\nlines", ""], ["3", "", ""]]);
    expect(rows.map((r) => r.line)).toEqual([1, 2, 3, 6]);
  });

  it("keeps a last row with no trailing newline and fails on an unterminated quote", () => {
    expect(parseCsv("a,b\n1,2").map((r) => r.cells)).toEqual([["a", "b"], ["1", "2"]]);
    expect(() => parseCsv('a,b\n1,"2')).toThrow(/quoted cell/);
  });
});

describe("parseCsv strictness", () => {
  it("fails on text after a closing quote, by line, but allows doubled quotes inside", () => {
    expect(() => parseCsv('a,b\nx,"pass"ed,,\n')).toThrow(/line 2: text after a closing quote/);
    expect(parseCsv('"say ""hi"""\n')[0].cells).toEqual(['say "hi"']);
  });

  it("reports the header's own line when it is not the first line", () => {
    expect(() => readHumanLabels("\n\nid,verdict\n")).toThrow(/row 3: the header/);
  });

  it("rejects a pass 1 note or by that is not a string, by line, and defaults absent ones", () => {
    expect(() => readModelLabels('{"id":"a","verdict":"passed","note":5}\n{"id":"b","verdict":"passed","by":[]}')).toThrow(/line 1: note must be a string[\s\S]*line 2: by must be a string/);
    expect(readModelLabels('{"id":"a","verdict":"passed"}')[0]).toMatchObject({ note: "", by: "model" });
  });
});

describe("cohenKappa", () => {
  it("matches a hand-computed example", () => {
    // 50 pairs: both yes 20, pass 1 yes and pass 2 no 5, pass 1 no and pass 2 yes 10, both no 15.
    // observed 35/50 = 0.7; expected (25/50)(30/50) + (25/50)(20/50) = 0.3 + 0.2 = 0.5; kappa (0.7 - 0.5) / 0.5 = 0.4.
    const a = [...rep("yes", 20), ...rep("yes", 5), ...rep("no", 10), ...rep("no", 15)];
    const b = [...rep("yes", 20), ...rep("no", 5), ...rep("yes", 10), ...rep("no", 15)];
    expect(cohenKappa(a, b)).toBeCloseTo(0.4, 10);
    expect(agreementOf(a, b)).toMatchObject({ n: 50, agree: 35, percent: 70 });
  });

  it("is 1 for identical labels, 0 for chance, and null with no pairs", () => {
    expect(cohenKappa(["a", "b", "a"], ["a", "b", "a"])).toBe(1);
    expect(cohenKappa(["a", "a", "b", "b"], ["a", "b", "a", "b"])).toBeCloseTo(0, 10);
    expect(cohenKappa(["a", "a"], ["a", "a"])).toBe(1);
    expect(cohenKappa(["a", "a"], ["b", "b"])).toBe(0);
    expect(cohenKappa([], [])).toBeNull();
    expect(() => cohenKappa(["a"], [])).toThrow();
  });
});

describe("confusion", () => {
  it("counts pass 1 rows against pass 2 columns", () => {
    const m = confusion(["failed", "failed", "passed"], ["failed", "needs_review", "passed"]);
    expect(m.failed).toEqual({ failed: 1, needs_review: 1, passed: 0, nothing_done: 0 });
    expect(m.passed.passed).toBe(1);
    expect(m.nothing_done.failed).toBe(0);
  });
});

describe("readHumanLabels", () => {
  it("reads rows, blank contract cells as not labeled and quoted notes with commas", () => {
    const { labels } = readHumanLabels(`${HEADER}\nc1,failed,violated,,passed,,"said it, did not"\nc2,passed,passed,,,,\n`);
    expect(labels[0]).toMatchObject({ id: "c1", verdict: "failed", contracts: { promise_backed: "violated", spoken_matches_committed: "passed" }, note: "said it, did not" });
    expect(labels[1].contracts).toEqual({ promise_backed: "passed" });
  });

  it("fails loudly with row numbers: unknown values, bad consistency, duplicates, wrong cell counts, wrong header", () => {
    const text = [HEADER, "a,bogus,,,,,", "b,passed,violated,,,,", "c,nothing_done,unverified,,,,", "d,failed,maybe,,,,", "a,passed,,,,,", "e,passed", ""].join("\n");
    let message = "";
    try {
      readHumanLabels(text);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/row 2: unknown verdict "bogus"/);
    expect(message).toMatch(/row 3: promise_backed is violated, so the verdict must be failed/);
    expect(message).toMatch(/row 4: promise_backed is unverified, so the verdict cannot be nothing_done/);
    expect(message).toMatch(/row 5: unknown result "maybe" for promise_backed/);
    expect(message).toMatch(/row 6: a appears twice/);
    expect(message).toMatch(/row 7: expected 7 cells, found 2/);
    expect(() => readHumanLabels("id,verdict\na,passed\n")).toThrow(/row 1: the header/);
  });

  it("counts a row after a multi-line note by its own first line", () => {
    expect(() => readHumanLabels(`${HEADER}\na,passed,,,,,"two\nlines"\nb,bogus,,,,,\n`)).toThrow(/row 4: unknown verdict/);
  });
});

describe("a partly filled CSV", () => {
  it("skips rows that are entirely blank after the id and counts them", () => {
    const { labels, skipped } = readHumanLabels(`${HEADER}\na,,,,,,\nb,passed,passed,,,,\nc,,,,,,\n`);
    expect(labels.map((l) => l.id)).toEqual(["b"]);
    expect(skipped).toBe(2);
  });

  it("still fails a row with a blank verdict but something else filled in, by row number", () => {
    expect(() => readHumanLabels(`${HEADER}\na,,passed,,,,\n`)).toThrow(/row 2: unknown verdict "" \(blank/);
    expect(() => readHumanLabels(`${HEADER}\na,,,,,,only a note\n`)).toThrow(/row 2: unknown verdict ""/);
  });
});

describe("readModelLabels", () => {
  it("reads lines and reports bad ones by line number", () => {
    const ok = '{"id":"a","verdict":"failed","contracts":{"promise_backed":"violated"},"note":"n","by":"model"}\n\n{"id":"b","verdict":"passed","contracts":{},"note":"","by":"model"}\n';
    expect(readModelLabels(ok).map((l) => l.id)).toEqual(["a", "b"]);
    const bad = ['{"id":"a","verdict":"passed","contracts":{"promise_backed":"violated"}}', "nope", '{"id":"c","verdict":"failed","contracts":{"x":"passed"}}'].join("\n");
    expect(() => readModelLabels(bad)).toThrow(/line 1: promise_backed is violated[\s\S]*line 2: not JSON[\s\S]*line 3: unknown contract "x"/);
  });
});

describe("compare and the disagreement list", () => {
  const one = readModelLabels(
    [
      '{"id":"a","verdict":"failed","contracts":{"promise_backed":"violated"},"note":"model says a","by":"model"}',
      '{"id":"b","verdict":"passed","contracts":{"promise_backed":"passed","transfer_kept":"passed"},"note":"","by":"model"}',
      '{"id":"c","verdict":"needs_review","contracts":{},"note":"only model","by":"model"}',
    ].join("\n"),
  );
  const two = readHumanLabels(`${HEADER}\na,failed,violated,,,,human says a\nb,needs_review,passed,,,unverified,\nz,passed,,,,,not in pass 1\n`).labels;
  const result = compare(one, two);

  it("scores only the ids both passes hold, and each contract only where both labeled it", () => {
    expect(result.ids).toEqual(["a", "b"]);
    expect(result.verdict).toMatchObject({ n: 2, agree: 1, percent: 50 });
    expect(result.contracts.promise_backed).toMatchObject({ n: 2, agree: 2 });
    expect(result.contracts.transfer_kept).toMatchObject({ n: 1, agree: 0 });
    expect(result.contracts.verified_before_change.n).toBe(0);
    expect(result.contracts.verified_before_change.percent).toBeNull();
  });

  it("prints the summary with the matrix and lists every disagreement with both notes", () => {
    const summary = renderSummary(result);
    expect(summary).toContain("Conversations labeled in both passes: 2");
    expect(summary).toContain("Verdict confusion matrix");
    const list = renderDisagreements(result);
    expect(list).toContain("## b");
    expect(list).not.toContain("## a\n");
    expect(list).toContain("Differs on: verdict, transfer_kept");
    expect(list).toContain("verdict needs_review; contracts promise_backed=passed, transfer_kept=unverified");
    expect(list).not.toMatch(/reward/i);
  });
});
