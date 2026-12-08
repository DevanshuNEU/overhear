import { describe, expect, it } from "vitest";
import { DEMO_PERSONAS } from "./personas";

describe("the demo patients", () => {
  it("each have a different birth date, so two close names never share one", () => {
    expect(new Set(DEMO_PERSONAS.map((p) => p.dob)).size).toBe(DEMO_PERSONAS.length);
  });

  it("have plain names with only letters, so the spelling line and speech-to-text stay simple", () => {
    for (const p of DEMO_PERSONAS) expect(p.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  });
});
