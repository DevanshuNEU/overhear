// Checks a developer key and customer key against Open Dental with ONE read-only GET, before anything is saved.
//
// The read asks for an appointment number that cannot exist (ten nines). Open Dental authenticates first, so a good pair
// gets its fixed "Appointment not found." (a 404) and a bad pair gets a 401 or 403; no patient row ever comes back. The
// request goes through the same client as every other read: GET only, fixed base URL, key only in the Authorization
// header, a short timeout, no retries.
import { createOpenDentalReader, forgetGatesFor } from "./client";
import type { OpenDentalKeys } from "./keys";

export type KeysCheck = "ok" | "refused" | "unreachable" | "unknown";

const CHECK_TIMEOUT_MS = 8000;
const GATE_NAME = "keys-check";
const NO_SUCH_APPOINTMENT = "9999999999";

export async function checkOpenDentalKeys(keys: OpenDentalKeys, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<KeysCheck> {
  try {
    const reader = createOpenDentalReader({
      keys,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs ?? CHECK_TIMEOUT_MS,
      maxAttempts: 1,
      minGapMs: 0,
      gateName: GATE_NAME,
      check: true,
    });
    const read = await reader.readById(NO_SUCH_APPOINTMENT);
    if (read.outcome === "absent" || read.outcome === "found") return "ok";
    if (read.reason === "unauthorized") return "refused";
    if (read.reason === "office_unreachable") return "unreachable";
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    // One read, one pair: its pacing entry is not needed again.
    forgetGatesFor(keys, GATE_NAME);
  }
}
