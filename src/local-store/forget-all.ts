// "Remove everything Overhear saved on this computer": the one action that leaves the copy in its first-run state.
//
// Everything Overhear writes under the private folder (OVERHEAR_HOME, default ~/.overhear). This list is the result of reading
// every write in src/ (writePrivateFile and ensurePrivateDir are the only writers):
//   config.json                      the Retell key (src/pull/key-store.ts), plus its temp files
//   opendental.json                  the Open Dental keys (src/schedule/opendental/keys.ts), plus its temp files
//   checks/<callId>-<seq>.json       the schedule checks (src/schedule/store.ts)
//   checks/providers.json            the practice's providers (src/schedule/providers-store.ts)
//   callbacks/<row>.json             the call-back marks (src/callbacks/store.ts)
//   pinned/pin-<id>.json             the kept tests (src/pinned/store.ts)
//   .<name>.<16 hex>.tmp             a temp file a crashed write left, in any of those folders
// Not on the list on purpose: policy.json is the team's own file (src/local-store/policy-file.ts). Overhear only reads it, so
// it is theirs to keep or delete. Nothing else under the folder is Overhear's.
//
// What this never does: remove the folder with a recursive delete (OVERHEAR_HOME may be a folder that holds other things), follow
// a symlink, or touch a file whose name is not one of the shapes above. A folder is emptied of those names and then removed only
// when it is empty. A symlinked, foreign or non-directory folder is refused, and that group is reported as failed.
//
// Memory goes first and always: the pulled calls and their records, the Files page, the test calls, the recheck cache, the
// provider attempt and tick state, and the pacing gates (which are named by the keys). A schedule tick that is reading when this
// runs cannot write a check back: it holds the removal number it began under (removal-epoch.ts) and drops its saves once the
// number moves. This also waits briefly for that tick and for saves already running, so the files come off after them.
//
// Nothing here returns or logs a path, a key or a patient's data. The answer names groups, never files.
import { promises as fs } from "node:fs";
import path from "node:path";
import { ROW_CONTRACTS } from "@/callbacks/row-key";
import { resetLocalRechecks } from "@/callbacks/local-recheck";
import { forgetTickState, whenTickIdle } from "@/local-schedule/tick";
import { clearFiles } from "@/files/store";
import { clearPulls } from "@/pull/pull";
import { removeKey } from "@/pull/key-store";
import { clearTestCalls } from "@/pull/test-call";
import { forgetAllGates } from "@/schedule/opendental/client";
import { forgetOpenDentalKeys } from "@/schedule/opendental/keys";
import { whenCheckSavesIdle } from "@/schedule/store";
import { overhearHome } from "./home";
import { checkDirIdentity } from "./private-dir";
import { startRemoval } from "./removal-epoch";

export const REMOVAL_GROUPS = ["retell_key", "open_dental_keys", "checks", "call_backs", "kept_tests"] as const;
export type RemovalGroup = (typeof REMOVAL_GROUPS)[number];

/**
 * `removed`: the groups that held something and no longer do. `failed`: the groups that could not be emptied (an unsafe folder, a
 * file system error). A group that held nothing is in neither. Memory is cleared whatever failed.
 */
export type RemovalResult = { removed: RemovalGroup[]; failed: RemovalGroup[] };

/** How long to wait for a running tick before going on. Its saves are dropped by then anyway. */
const TICK_WAIT_MS = 3_000;

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const isGone = (err: unknown) => errno(err) === "ENOENT" || errno(err) === "ENOTDIR";

const ROW_FILE = new RegExp(`^[A-Za-z0-9_-]{1,128}\\.(?:${ROW_CONTRACTS.join("|")})\\.(?:0|[1-9]\\d{0,3})\\.json$`);
const CHECK_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*-\d+\.json$/;
/** A pin file: `pin-<id>.json` (src/pinned/store.ts). */
const PIN_FILE = /^pin-.+\.json$/;
const PROVIDERS_FILE = "providers.json";
/** A temp file of any of the stores: `.<name>.json.<16 hex>.tmp`. */
const TEMP_FILE = /^\.[A-Za-z0-9_][A-Za-z0-9_.-]*\.json\.[0-9a-f]{16}\.tmp$/;

/** True when the folder is there and is a real folder of this user's. False when it is missing. Throws when it is not safe to touch. */
async function isSafeFolder(dir: string): Promise<boolean> {
  try {
    await checkDirIdentity(dir);
    return true;
  } catch (err) {
    if (isGone(err)) return false;
    throw err;
  }
}

/**
 * Empties `folder` of the files whose names `owned` accepts. A symlink with such a name is unlinked, never followed. Anything
 * else is left: a folder planted under an owned name is a failure. The folder itself is removed when nothing else is in it.
 * Returns how many files were removed.
 */
async function emptyFolder(folder: string, owned: (name: string) => boolean): Promise<number> {
  if (!(await isSafeFolder(folder))) return 0;
  let removed = 0;
  let blocked = false;
  for (const name of await fs.readdir(folder)) {
    if (!owned(name)) continue;
    const file = path.join(folder, name);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch (err) {
      if (isGone(err)) continue;
      throw err;
    }
    if (stat.isDirectory()) {
      blocked = true;
      continue;
    }
    try {
      await fs.unlink(file);
      removed += 1;
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
  try {
    await fs.rmdir(folder);
  } catch (err) {
    // Not empty: something that is not Overhear's is in it, so the folder stays.
    if (!isGone(err) && errno(err) !== "ENOTEMPTY" && errno(err) !== "EEXIST") throw err;
  }
  if (blocked) throw new Error("A folder is where a file of Overhear's should be.");
  return removed;
}

const isCheckName = (name: string) => CHECK_FILE.test(name) || name === PROVIDERS_FILE || TEMP_FILE.test(name);
const isPinName = (name: string) => PIN_FILE.test(name) || TEMP_FILE.test(name);
const isRowName = (name: string) => ROW_FILE.test(name) || TEMP_FILE.test(name);

/** Whether the key file or the keys file is there now, so the answer says whether the group held anything. Never reads them. */
async function present(name: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(overhearHome(), name));
    return true;
  } catch {
    return false;
  }
}

/** Drops everything Overhear holds in memory. Safe to call at any time, and twice. */
function clearMemory(): void {
  clearPulls();
  clearTestCalls();
  clearFiles();
  resetLocalRechecks();
  forgetTickState();
  forgetAllGates();
}

/** Waits for a running tick, but not for long: it can sit in a slow read, and its saves are dropped once the removal has started. */
async function settleTick(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TICK_WAIT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([whenTickIdle().catch(() => undefined), limit]);
    await Promise.race([whenCheckSavesIdle().catch(() => undefined), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Removes every file Overhear saved and drops everything it holds in memory. Never throws for one group: a group that cannot
 * be emptied is in `failed`, and the rest still go. Local mode only; the route says so, this does not look.
 */
export async function removeEverything(): Promise<RemovalResult> {
  // From here a tick that began earlier saves nothing. Then memory, so no pull or recheck outlives its key.
  startRemoval();
  clearMemory();
  await settleTick();
  // A tick that finished in the wait may have left state behind.
  clearMemory();

  const removed: RemovalGroup[] = [];
  const failed: RemovalGroup[] = [];
  const home = overhearHome();

  const run = async (group: RemovalGroup, held: () => Promise<boolean | number>, work: () => Promise<unknown>) => {
    try {
      const before = await held();
      await work();
      if (before) removed.push(group);
    } catch {
      failed.push(group);
    }
  };

  // The key files first: removeKey and forgetOpenDentalKeys check the home folder (not a symlink, yours) themselves.
  await run("retell_key", () => present("config.json"), () => removeKey());
  await run("open_dental_keys", () => present("opendental.json"), () => forgetOpenDentalKeys());
  await run("checks", async () => (await emptyCount(path.join(home, "checks"), isCheckName)), () => emptyHomeFolder(home, "checks", isCheckName));
  await run("call_backs", async () => (await emptyCount(path.join(home, "callbacks"), isRowName)), () => emptyHomeFolder(home, "callbacks", isRowName));
  await run("kept_tests", () => emptyCount(path.join(home, "pinned"), isPinName), () => emptyHomeFolder(home, "pinned", isPinName));
  return { removed, failed };
}

/** How many owned files `folder` holds now, 0 when it is missing or unsafe (the removal then reports the unsafe folder itself). */
async function emptyCount(folder: string, owned: (name: string) => boolean): Promise<number> {
  try {
    if (!(await isSafeFolder(folder))) return 0;
    return (await fs.readdir(folder)).filter(owned).length;
  } catch {
    return 0;
  }
}

/** The home folder must be a real folder of yours before a subfolder is looked at: a symlinked home leads somewhere else. */
async function emptyHomeFolder(home: string, name: string, owned: (name: string) => boolean): Promise<void> {
  if (!(await isSafeFolder(home))) return;
  await emptyFolder(path.join(home, name), owned);
}
