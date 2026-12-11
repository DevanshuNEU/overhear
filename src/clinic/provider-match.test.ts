import { describe, it, expect } from "vitest";
import { matchesProviderName, normalizeProviderName, resolveProvider, soundKey } from "./provider-match";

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

describe("resolveProvider", () => {
  const CLINIC = ["Dr. Priya Nair", "Dr. Amara Osei", "Dr. Miguel Torres"];
  it.each(["Ozay", "Osay", "O'Say", "Dr Osei", "osei", "Dr. Ozay", "Doctor Osei", "Amara Osei", "Dr. Amara Ozay"])(
    "%j resolves to Dr. Amara Osei",
    (q) => {
      expect(resolveProvider(q, CLINIC)).toEqual({ kind: "one", name: "Dr. Amara Osei" });
    },
  );
  it.each(["Dr. Lee", "Dr. Smith", "Priya", "", "Dr.", "Dr. Wong"])("%j matches nobody", (q) => {
    expect(resolveProvider(q, CLINIC)).toEqual({ kind: "none" });
  });
  it("does not guess when two sound-alike names both fit", () => {
    expect(resolveProvider("Ozay", [...CLINIC, "Dr. Jon Osay"])).toEqual({ kind: "many" });
  });
  it("does not guess when two doctors share the surname", () => {
    expect(resolveProvider("Dr. Nair", [...CLINIC, "Dr. Anil Nair"])).toEqual({ kind: "many" });
  });
  it("an exact surname wins over a sound-alike", () => {
    expect(resolveProvider("Osei", [...CLINIC, "Dr. Jon Osay"])).toEqual({ kind: "one", name: "Dr. Amara Osei" });
  });
  it("sound keys keep different names apart", () => {
    expect(soundKey("Nair")).not.toBe(soundKey("Torres"));
    expect(soundKey("Osei")).toBe(soundKey("Ozay"));
  });
});
