// Tells whether a pair of Open Dental keys is the one Open Dental publishes for its shared test database. That database is reset
// without notice, which is the one place the "schedule was reset" rule applies. On any other keys the rule is off.
//
// The pair is public (https://www.opendental.com/site/apisetup.html), but it is kept here only as a SHA-256 of
// `<developer key>|<customer key>`, the way src/demo/retired.ts keeps retired personas: a match proves the keys, and nothing here
// can be used to read a clinic. Never throws, never returns a key.
import { createHash } from "node:crypto";
import type { OpenDentalKeys } from "./keys";

/** SHA-256 of `<developer key>|<customer key>` for Open Dental's published test database keys. */
export const PUBLISHED_TEST_KEYS_SHA256 = "e420027a575d172beca769960283a88ed624455073fa427a23eff9bba22497d3";

export function publishedTestKeysDigest(keys: OpenDentalKeys): string {
  return createHash("sha256").update(`${keys.developerKey}|${keys.customerKey}`).digest("hex");
}

/** True for the published test database keys, and for nothing else. */
export function isPublishedTestKeys(keys: OpenDentalKeys): boolean {
  return publishedTestKeysDigest(keys) === PUBLISHED_TEST_KEYS_SHA256;
}
