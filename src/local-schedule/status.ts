// Whether a pulled call is still being checked on the clinic's schedule, and how long until the next read, for the report page.
// The pull store holds the flag (set by the second pass, rejudge.ts); the check files say when the next read is due.
// Nothing here throws, reads a key or makes a request.
import { pulledChecking } from "@/pull/pull";
import { dueOf } from "@/schedule/lifecycle";
import { localCheckStore, type CheckStore } from "@/schedule/store";
import { isChecking } from "./rejudge";

/** Waits longer than this are not counted down: a check retrying after a failed read may be a quarter of an hour away. */
const COUNTDOWN_MAX_SEC = 5 * 60;

export type CheckingStatus = { dueInSec?: number };

/** Null when the call is not being checked. Otherwise the seconds until the next read when it is soon, else nothing to count. */
export async function checkingStatus(callId: string, now: number = Date.now(), store: CheckStore = localCheckStore): Promise<CheckingStatus | null> {
  if (!pulledChecking().has(callId)) return null;
  try {
    const { checks } = await store.list();
    const due = checks
      .filter((c) => c.callId === callId && isChecking(c))
      .flatMap((c) => {
        const d = dueOf(c);
        return d === null ? [] : [d.atMs];
      });
    if (due.length === 0) return {};
    const sec = Math.max(0, Math.ceil((Math.min(...due) - now) / 1000));
    return sec <= COUNTDOWN_MAX_SEC ? { dueInSec: sec } : {};
  } catch {
    return {};
  }
}

/**
 * What the report page needs in one go: whether the call is still being checked and, when it is not, the report read again
 * afterwards. A tick can finish between the page's first read of the report and the flag going down; without the second read
 * the page would show the first pass's verdict and nothing would ever refresh it.
 */
export async function reportAfterChecking<T>(
  callId: string,
  read: (callId: string) => Promise<T>,
  status: (callId: string) => Promise<CheckingStatus | null> = checkingStatus,
): Promise<{ checking: CheckingStatus; fresh?: undefined } | { checking: null; fresh: T }> {
  const checking = await status(callId);
  if (checking) return { checking };
  return { checking: null, fresh: await read(callId) };
}
