import { describe, it, expect } from "vitest";
import { matchesProviderName, normalizeProviderName } from "./provider-match";

const STORED = "Dr. Priya Nair";

describe("normalizeProviderName", () => {
  it("lowercases, drops a leading title, strips punctuation and collapses spaces", () => {
    expect(normalizeProviderName("  Dr.   Priya   Nair ")).toEqual(["priya", "nair"]);
    expect(normalizeProviderName("Doctor Nair")).toEqual(["nair"]);
    expect(normalizeProviderName("DR NAIR")).toEqual(["nair"]);
    expect(normalizeProviderName("Priya, Nair.")).toEqual(["priya", "nair"]);
  });
  it("keeps a title word that is not leading", () => {
    expect(normalizeProviderName("Priya Dr Nair")).toEqual(["priya", "dr", "nair"]);
  });
});

describe("matchesProviderName", () => {
  it.each(["Dr. Nair", "nair", "NAIR", "Doctor Priya Nair", "Priya Nair", "Dr Priya Nair", "Dr. Priya Nair", "doctor  nair."])(
    "matches %j to the stored name",
    (q) => {
      expect(matchesProviderName(q, STORED)).toBe(true);
    },
  );

  it("rejects a first name alone, a different doctor, a partial last name and a blank query", () => {
    expect(matchesProviderName("Priya", STORED)).toBe(false);
    expect(matchesProviderName("Dr. Lee", STORED)).toBe(false);
    expect(matchesProviderName("Nai", STORED)).toBe(false);
    expect(matchesProviderName("Dr.", STORED)).toBe(false);
    expect(matchesProviderName("   ", STORED)).toBe(false);
  });

  it("rejects a right last name with a wrong first name", () => {
    expect(matchesProviderName("Anil Nair", STORED)).toBe(false);
  });

  it("matches first plus last when the stored name has a middle name", () => {
    expect(matchesProviderName("Priya Nair", "Dr. Priya Anne Nair")).toBe(true);
    expect(matchesProviderName("Priya Anne Nair", "Dr. Priya Anne Nair")).toBe(true);
  });
});
