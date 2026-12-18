// @vitest-environment node
// tau2-bench is an eval format. The product's ingest path must refuse a tau2 simulation exactly as it refuses any other
// JSON it does not know, so a benchmark file dropped into the dashboard is never read as a customer's call.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AIRLINE_CANCEL } from "@/engine/testing/tau2-fixtures";
import { ingestFiles } from "./ingest";
import { clearFiles, fileCount } from "./store";

beforeEach(clearFiles);
afterEach(clearFiles);

describe("the product's file ingest", () => {
  it("sets a tau2 simulation aside as not a report, and stores nothing", () => {
    const problems = ingestFiles([{ name: "sim.json", text: JSON.stringify(AIRLINE_CANCEL) }]);
    expect(problems).toEqual([{ file: "sim.json", reason: "not_a_report" }]);
    expect(fileCount()).toBe(0);
  });
});
