// @vitest-environment node
// The engine's full report for every case equals its committed baseline file, and the baseline folder holds exactly
// one file per case. This is the lock that proves a change left today's reports byte-identical. When a report
// changes on purpose, run `npm run eval:baseline -- --write` and say why in the PR.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { baselineIds, baselinePath, baselineText, firstDifference } from "../../../scripts/engine-evals/baseline";
import { loadCases } from "../../../scripts/engine-evals/io";

const FIX = "If this is on purpose, run npm run eval:baseline -- --write and say why in the PR.";
const cases = loadCases();

describe("the engine baseline", () => {
  it("has exactly one file per case, and no others", () => {
    expect([...baselineIds()].sort()).toEqual(cases.map((c) => c.id).sort());
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s: the report equals its baseline", (id, c) => {
    const text = baselineText(c);
    const have = fs.readFileSync(baselinePath(id), "utf8");
    if (have !== text) {
      const where = firstDifference(JSON.parse(have), JSON.parse(text)) ?? "formatting only";
      expect.fail(`${id} differs from its baseline at ${where}. ${FIX}`);
    }
  });
});
