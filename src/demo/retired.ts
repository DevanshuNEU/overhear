// Server only (node:crypto): personas.ts is imported by a client component, so this lives apart from it.
import { createHash } from "node:crypto";

/**
 * Patients who were once offered and must not exist any more (a real person's name). Setup removes the exact name and birth date
 * from the database, with the bookings, request-log rows and schedule reads tied to it (src/demo/ensure.ts). Nothing else is touched.
 * Each entry is the SHA-256 of `<name lowercased, single spaces>|<YYYY-MM-DD>`, so the retired name is not written anywhere in the repo.
 */
export const RETIRED_PERSONAS: { sha256: string }[] = [{ sha256: "648a30de4f1d0613985a670096801b417da1b68334eeab71dfde1bd0b88907c8" }];

/** A name as the retirement matches it: trimmed, inner whitespace collapsed to one space, lowercased. The SQL match in ensure.ts uses the same rule. */
export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The digest of a name and birth date as RETIRED_PERSONAS holds it. */
export function retiredKey(name: string, dob: string): string {
  return createHash("sha256").update(`${normalizeName(name)}|${dob.trim()}`).digest("hex");
}

/** True for a name and birth date on RETIRED_PERSONAS, whether or not setup has removed the row yet. */
export function isRetiredPersona(name: string, dob: string): boolean {
  const key = retiredKey(name, dob);
  return RETIRED_PERSONAS.some((r) => r.sha256 === key);
}
