import { describe, expect, it } from "vitest";
import { DEMO_PERSONAS, PHONE_ONLY_PERSONAS, personaPhone, personaPhoneLast4 } from "./personas";

describe("the demo patients", () => {
  it("each have a different birth date, so two close names never share one", () => {
    expect(new Set(DEMO_PERSONAS.map((p) => p.dob)).size).toBe(DEMO_PERSONAS.length);
  });

  it("have plain names with only letters, so the spelling line and speech-to-text stay simple", () => {
    for (const p of DEMO_PERSONAS) expect(p.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  });

  it("each have a different made-up phone, all in the fictional (2xx) 555-01NN range", () => {
    expect(new Set(DEMO_PERSONAS.map((p) => p.phone)).size).toBe(DEMO_PERSONAS.length);
    for (const p of DEMO_PERSONAS) expect(p.phone).toMatch(/^\([2-9]\d\d\) 555-01\d\d$/);
  });

  it("looks a phone up by exact name and birth date, and gives nothing for anyone else", () => {
    expect(personaPhone("Maya Shah", "1992-05-14")).toBe(DEMO_PERSONAS[0].phone);
    expect(personaPhone("maya  shah", "1992-05-14")).toBe(DEMO_PERSONAS[0].phone);
    expect(personaPhone("Maya Shah", "1990-01-01")).toBeUndefined();
    expect(personaPhone("Jordan Ellis", "1985-03-14")).toBe("(646) 555-0183");
    expect(personaPhone("Jordan Ellis", "1985-03-15")).toBeUndefined();
    expect(personaPhone(undefined, undefined)).toBeUndefined();
    expect(personaPhoneLast4("Maya Shah", "1992-05-14")).toBe(DEMO_PERSONAS[0].phone.slice(-4));
  });
});

describe("Jordan Ellis, the patient in the sample calls", () => {
  it("has a phone for the call-back list but is not offered to callers or sent to the agent", () => {
    expect(DEMO_PERSONAS.map((p) => p.name)).not.toContain("Jordan Ellis");
    expect(PHONE_ONLY_PERSONAS.map((p) => p.name)).toEqual(["Jordan Ellis"]);
    expect(PHONE_ONLY_PERSONAS[0].phone).toMatch(/^\([2-9]\d\d\) 555-01\d\d$/);
    expect(personaPhone("Jordan Ellis", "1985-03-14")).toBe(PHONE_ONLY_PERSONAS[0].phone);
  });
});
