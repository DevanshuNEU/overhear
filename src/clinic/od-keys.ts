// Where Open Dental keys come from. Readers use resolveOdKeys (env, else the stored keys file); the demo clinic's writer uses
// resolveWriterOdKeys (env only, refused in local mode), so the writer never gets a clinic's stored keys. Server-side only:
// nothing here is imported by a client component, no variable name starts with NEXT_PUBLIC_, and only those two return a key,
// which each caller keeps in a closure.
//
// A hosted deploy sets OD_DEVELOPER_KEY and OD_CUSTOMER_KEY. A local machine keeps them in opendental.json in the
// Overhear folder, which is the fallback when neither variable is set. Setting only one of the two is a mistake, not a
// reason to fall back to the file, so it is an error.
import { isLocalMode } from "@/pull/local";
import { isOpenDentalKeyShaped, OpenDentalKeysError, readOpenDentalKeys, type OpenDentalKeys } from "@/schedule/opendental/keys";

type Env = Record<string, string | undefined>;

/**
 * Keys for READING the schedule: the env pair, or the stored keys file when neither variable is set. Give the result to
 * a reader only, never to the writer (use resolveWriterOdKeys for that).
 */
export async function resolveOdKeys(env: Env = process.env): Promise<OpenDentalKeys> {
  const developerKey = env.OD_DEVELOPER_KEY || undefined;
  const customerKey = env.OD_CUSTOMER_KEY || undefined;
  if (developerKey === undefined && customerKey === undefined) return readOpenDentalKeys(env);
  if (!isOpenDentalKeyShaped(developerKey) || !isOpenDentalKeyShaped(customerKey)) {
    throw new OpenDentalKeysError("keys_invalid", "OD_DEVELOPER_KEY and OD_CUSTOMER_KEY must both be set, each 1 to 256 printable characters with no spaces or slashes.", "Set both variables again, or unset both to use the keys file.");
  }
  return { developerKey, customerKey };
}

/**
 * Keys for the demo clinic's WRITER. Env only: it never reads the stored keys file, and it refuses in local mode, where
 * Overhear only reads the clinic's schedule. Fixed text, no key in the error.
 */
export async function resolveWriterOdKeys(env: Env = process.env): Promise<OpenDentalKeys> {
  if (isLocalMode(env)) {
    throw new OpenDentalKeysError("keys_unsafe", "This copy only reads the schedule, so it never writes to Open Dental.", "Nothing to fix: writing is turned off on a local copy.");
  }
  const developerKey = env.OD_DEVELOPER_KEY || undefined;
  const customerKey = env.OD_CUSTOMER_KEY || undefined;
  if (!isOpenDentalKeyShaped(developerKey) || !isOpenDentalKeyShaped(customerKey)) {
    throw new OpenDentalKeysError("keys_missing", "OD_DEVELOPER_KEY and OD_CUSTOMER_KEY must both be set for the writer.", "Set both variables.");
  }
  return { developerKey, customerKey };
}

/** True when usable keys can be read from the env or the file. Never returns or logs a key. */
export async function odKeysPresent(env: Env = process.env): Promise<boolean> {
  try {
    await resolveOdKeys(env);
    return true;
  } catch {
    return false;
  }
}

/** True when the demo clinic's writer would get keys: resolveWriterOdKeys succeeds (env pair, not local mode). Never returns or logs a key. */
export async function writerOdKeysPresent(env: Env = process.env): Promise<boolean> {
  try {
    await resolveWriterOdKeys(env);
    return true;
  } catch {
    return false;
  }
}
