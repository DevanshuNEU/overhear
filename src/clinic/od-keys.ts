// Where the clinic writer gets its Open Dental keys. Server-side only: nothing here is imported by a client component,
// no variable name starts with NEXT_PUBLIC_, and no result holds a key except resolveOdKeys, whose caller keeps it in a closure.
//
// A hosted deploy sets OD_DEVELOPER_KEY and OD_CUSTOMER_KEY. A local machine keeps them in opendental.json in the
// Overhear folder, which is the fallback when neither variable is set. Setting only one of the two is a mistake, not a
// reason to fall back to the file, so it is an error.
import { isOpenDentalKeyShaped, OpenDentalKeysError, readOpenDentalKeys, type OpenDentalKeys } from "@/schedule/opendental/keys";

type Env = Record<string, string | undefined>;

export async function resolveOdKeys(env: Env = process.env): Promise<OpenDentalKeys> {
  const developerKey = env.OD_DEVELOPER_KEY || undefined;
  const customerKey = env.OD_CUSTOMER_KEY || undefined;
  if (developerKey === undefined && customerKey === undefined) return readOpenDentalKeys(env);
  if (!isOpenDentalKeyShaped(developerKey) || !isOpenDentalKeyShaped(customerKey)) {
    throw new OpenDentalKeysError("keys_invalid", "OD_DEVELOPER_KEY and OD_CUSTOMER_KEY must both be set, each 1 to 256 printable characters with no spaces or slashes.", "Set both variables again, or unset both to use the keys file.");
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
