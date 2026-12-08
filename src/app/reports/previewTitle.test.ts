import { describe, expect, it } from "vitest";
import { previewTitle } from "./previewTitle";

describe("previewTitle", () => {
  it("keeps a short sentence as it is", () => {
    expect(previewTitle("The call broke a rule.")).toBe("The call broke a rule.");
  });
  it("cuts a long one at a word boundary, within about 70 characters", () => {
    const out = previewTitle("The agent said twice that it was transferring the caller, at 2:01 and again later in the call.");
    expect(out.length).toBeLessThanOrEqual(71);
    expect(out.endsWith("…")).toBe(true);
    expect(out).toBe("The agent said twice that it was transferring the caller, at 2:01 and…");
  });
});
