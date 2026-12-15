// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isPublishedTestKeys, publishedTestKeysDigest } from "./test-keys";

describe("isPublishedTestKeys", () => {
  it("is true for Open Dental's published test keys and for nothing else", () => {
    expect(isPublishedTestKeys({ developerKey: "NFF6i0KrXrxDkZHt", customerKey: "VzkmZEaUWOjnQX2z" })).toBe(true);
    expect(isPublishedTestKeys({ developerKey: "NFF6i0KrXrxDkZHt", customerKey: "other" })).toBe(false);
    expect(isPublishedTestKeys({ developerKey: "VzkmZEaUWOjnQX2z", customerKey: "NFF6i0KrXrxDkZHt" })).toBe(false);
    expect(isPublishedTestKeys({ developerKey: "", customerKey: "" })).toBe(false);
  });

  it("holds only a digest in the module, never the keys", () => {
    const text = fs.readFileSync(path.join(__dirname, "test-keys.ts"), "utf8");
    expect(text).not.toContain("NFF6i0KrXrxDkZHt");
    expect(text).not.toContain("VzkmZEaUWOjnQX2z");
    expect(publishedTestKeysDigest({ developerKey: "a", customerKey: "b" })).toMatch(/^[0-9a-f]{64}$/);
  });
});
