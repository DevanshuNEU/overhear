// Shared source of truth for the demo test personas. Both the data setup
// (ensureDemoData) and the "Try it yourself" card render from this list, so a
// persona shown on the page is always one the caller can actually verify as.
// All synthetic. The first one shown leads the call sheet; the rest are there so a visitor can call as someone like
// them. Names are short and spelled the way they sound, so speech-to-text writes them down right, and every birth
// date is different, so two close names never share one. One patient per country. Patients from older lists stay in the database (setup only
// adds), so a page someone opened before still works.
export interface Persona {
  name: string;
  dob: string; // YYYY-MM-DD
  phone: string; // made up, always (2xx) 555-01NN. Callers confirm the last four and the agent never reads the full number aloud. The hosted /callbacks page does show the full number of the persona a call used.
}

export const DEMO_PERSONAS: Persona[] = [
  { name: "Devanshu Chicholikar", dob: "1994-07-14", phone: "(415) 555-0142" },
  { name: "Maya Shah", dob: "1992-05-14", phone: "(212) 555-0117" }, // India
  { name: "Emily Carter", dob: "1997-01-30", phone: "(617) 555-0163" }, // United States
  { name: "Oliver Hughes", dob: "1982-11-11", phone: "(206) 555-0128" }, // United Kingdom
  { name: "Diego Hernandez", dob: "1989-03-21", phone: "(312) 555-0175" }, // Mexico
  { name: "Kofi Mensah", dob: "1984-12-03", phone: "(404) 555-0136" }, // Ghana
  { name: "Zara Okafor", dob: "1993-02-26", phone: "(512) 555-0191" }, // Nigeria
  { name: "Luca Rossi", dob: "1990-09-12", phone: "(303) 555-0104" }, // Italy
  { name: "Lena Fischer", dob: "1986-06-19", phone: "(718) 555-0158" }, // Germany
];

/**
 * Patients who are in the sample calls but are not offered to callers, seeded, or sent to the Retell agent: they only have a made-up
 * phone, so the call-back list can show one for them. Kept apart from DEMO_PERSONAS on purpose.
 */
export const PHONE_ONLY_PERSONAS: Persona[] = [{ name: "Jordan Ellis", dob: "1985-03-14", phone: "(646) 555-0183" }];

const digits = (v: string) => v.replace(/\D/g, "");

/** The made-up phone on file for a demo persona, found by exact name (any case) and birth date. Undefined for anyone else. */
export function personaPhone(name: string | undefined, dob: string | undefined): string | undefined {
  if (!name || !dob) return undefined;
  const n = name.trim().replace(/\s+/g, " ").toLowerCase();
  return [...DEMO_PERSONAS, ...PHONE_ONLY_PERSONAS].find((p) => p.name.toLowerCase() === n && p.dob === dob.trim())?.phone;
}

/** The last four digits of the phone on file for a demo persona, or undefined. */
export function personaPhoneLast4(name: string | undefined, dob: string | undefined): string | undefined {
  const phone = personaPhone(name, dob);
  return phone ? digits(phone).slice(-4) : undefined;
}
