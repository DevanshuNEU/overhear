// Whether Open Dental keys are saved on this computer, as a plain yes or no for a page to show. Any problem with the
// file (unsafe, unreadable) reads as no: the settings page says what is wrong. Never returns a key.
import { readOpenDentalKeysStatus } from "./keys";

export async function openDentalConnected(): Promise<boolean> {
  try {
    return (await readOpenDentalKeysStatus()).stored;
  } catch {
    return false;
  }
}
