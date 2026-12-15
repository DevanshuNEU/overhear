// "Remove everything Overhear saved on this computer": the one action that leaves nothing of what Overhear itself saved.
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
// What this never does:
// - Remove the folder with a recursive delete (OVERHEAR_HOME may be a folder that holds other things), follow a symlink, or touch a
//   file whose name is not one of the shapes above.
// - Run in a folder Overhear could not have written to. Before anything is removed the home folder gets the checks every writer
//   makes: a real directory of this user's, closed to others (0700), not the user's own home folder (os.homedir(), by its path or its
//   real path), and not inside a git repository (the folder and its real path). If it fails, nothing is removed and every group is
//   reported as failed. So OVERHEAR_HOME=$HOME or a project checkout loses nothing, even if a file there has one of Overhear's
//   names. (A home folder is usually closed to others only by chance: on a 0700 one outside any repository, the repository check
//   alone would not have stopped ~/config.json from being unlinked, so the home folder is refused by name.)
// - Remove a file that is not a regular file of this user's. A symlink is unlinked itself, never followed. Anything else under
//   one of its names stays and counts as a failure.
// A folder is emptied of those names and then removed only when it is empty.
//
// Order, so nothing is written back after the files go:
// 1. The removal starts (removal-epoch.ts): a tick, a pin save or a call-back mark that began earlier writes nothing from here on,
//    and no new tick starts until the removal has ended.
// 2. Memory is dropped: pulled calls and their records, the Files page, test calls, the recheck cache and a waiting tick kick.
// 3. Each of a running tick, the check saves, the pin saves and the call-back writes is waited for, each with its own bound.
// 4. The pacing gates (named by the keys) go once the old tick has finished. If it did not finish in time, the tick drops them
//    itself when it ends, so the 5 s spacing between its Open Dental reads holds meanwhile.
// 5. The files go. 6. The removal ends, which moves the number again.
//
// Nothing here returns or logs a path, a key or a patient's data. The answer names groups, never files.
import { promises as fs } from "node:fs";
import path from "node:path";
import { resetLocalRechecks } from "@/callbacks/local-recheck";
import { ROW_CONTRACTS } from "@/callbacks/row-key";
import { whenDeskWritesIdle } from "@/callbacks/store";
import { clearFiles } from "@/files/store";
import { forgetTickState, whenTickIdle } from "@/local-schedule/tick";
import { whenPinSavesIdle } from "@/pinned/store";
import { clearPulls } from "@/pull/pull";
import { clearTestCalls } from "@/pull/test-call";
import { forgetAllGates } from "@/schedule/opendental/client";
import { whenCheckSavesIdle } from "@/schedule/store";
import { whenKeyWritesIdle } from "./key-writes";
import { overhearHome } from "./home";
import { checkDirIdentity, checkPrivateDir, refuseUserHome, tempNamePattern } from "./private-dir";
import { finishRemoval, startRemoval } from "./removal-epoch";
import { refuseInRepo } from "./repo-guard";

export const REMOVAL_GROUPS = ["retell_key", "open_dental_keys", "checks", "call_backs", "kept_tests"] as const;
export type RemovalGroup = (typeof REMOVAL_GROUPS)[number];

/**
 * `removed`: the groups that held something and no longer do. `failed`: the groups that could not be emptied (an unsafe folder, a
 * file system error). A group that held nothing is in neither. Memory is cleared whatever failed.
 */
export type RemovalResult = { removed: RemovalGroup[]; failed: RemovalGroup[] };

/** How long each wait lasts: a running tick, then the check saves, the pin saves and the call-back writes. */
let waitMs = 3_000;
/** Shortens the waits so a test of a save that never ends does not take seconds. Pass nothing to go back. For tests. */
export function tuneRemovalWaitForTests(ms = 3_000): void {
  waitMs = ms;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const isGone = (err: unknown) => errno(err) === "ENOENT" || errno(err) === "ENOTDIR";

const ROW_FILE = new RegExp(`^[A-Za-z0-9_-]{1,128}\\.(?:${ROW_CONTRACTS.join("|")})\\.(?:0|[1-9]\\d{0,3})\\.json$`);
const CHECK_FILE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*-\d+\.json$/;
/** A pin file: `pin-<id>.json` (src/pinned/store.ts). */
const PIN_FILE = /^pin-.+\.json$/;
const PROVIDERS_FILE = "providers.json";
/** The temp file a writer makes for a target name: `.<name>.<16 hex>.tmp`. Built from the folder's own target names, so a stranger's .tmp file never matches. */
const tempOf = (target: RegExp): RegExp => new RegExp(`^\\.(?:${target.source.replace(/^\^|\$$/g, "")})\\.[0-9a-f]{16}\\.tmp$`);
const CHECK_TEMP = tempOf(new RegExp(`^(?:${CHECK_FILE.source.replace(/^\^|\$$/g, "")}|providers\\.json)$`));
const ROW_TEMP = tempOf(ROW_FILE);
const PIN_TEMP = tempOf(PIN_FILE);
const RETELL_KEY_FILE = /^config\.json$/;
const RETELL_KEY_TEMP = tempNamePattern("config.json");
const OD_KEYS_FILE = /^opendental\.json$/;
const OD_KEYS_TEMP = tempNamePattern("opendental.json");

const isRetellName = (name: string) => RETELL_KEY_FILE.test(name) || RETELL_KEY_TEMP.test(name);
const isOpenDentalName = (name: string) => OD_KEYS_FILE.test(name) || OD_KEYS_TEMP.test(name);
const isCheckName = (name: string) => CHECK_FILE.test(name) || name === PROVIDERS_FILE || CHECK_TEMP.test(name);
const isRowName = (name: string) => ROW_FILE.test(name) || ROW_TEMP.test(name);
const isPinName = (name: string) => PIN_FILE.test(name) || PIN_TEMP.test(name);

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

const unsafeHome = () => new Error("The Overhear folder is not one Overhear could have written to.");

/**
 * The checks every writer makes on the home folder, run before anything is removed: a real directory of this user's, mode 0700,
 * and not inside a git repository, by its own path and by its real path. "absent" when there is no folder. Throws otherwise.
 */
async function guardHome(home: string): Promise<"absent" | "ok"> {
  try {
    await checkPrivateDir(home);
  } catch (err) {
    if (isGone(err)) return "absent";
    throw err;
  }
  await refuseUserHome(home);
  await refuseInRepo(home, unsafeHome);
  await refuseInRepo(await fs.realpath(home), unsafeHome);
  return "ok";
}

/** True for a regular file that belongs to this user, or for a symlink (which is unlinked itself, never followed). */
function mayUnlink(stat: import("node:fs").Stats): boolean {
  if (stat.isSymbolicLink()) return true;
  if (!stat.isFile()) return false;
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

/**
 * Removes the entries of `folder` whose names `owned` accepts. Anything that is not a regular file of this user's (or a symlink,
 * unlinked itself) is left, and the group fails at the end. With `removeFolder`, the folder goes when nothing else is in it.
 */
async function emptyFolder(folder: string, owned: (name: string) => boolean, removeFolder: boolean): Promise<void> {
  if (!(await isSafeFolder(folder))) return;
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
    if (!mayUnlink(stat)) {
      blocked = true;
      continue;
    }
    try {
      await fs.unlink(file);
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
  if (removeFolder) {
    try {
      await fs.rmdir(folder);
    } catch (err) {
      // Not empty: something that is not Overhear's is in it, so the folder stays.
      if (!isGone(err) && errno(err) !== "ENOTEMPTY" && errno(err) !== "EEXIST") throw err;
    }
  }
  if (blocked) throw new Error("Something that is not a file of this user's is where one of Overhear's files should be.");
}

/** How many owned entries `folder` holds now, 0 when it is missing or unsafe (the removal then reports that itself). */
async function heldCount(folder: string, owned: (name: string) => boolean): Promise<number> {
  try {
    if (!(await isSafeFolder(folder))) return 0;
    return (await fs.readdir(folder)).filter(owned).length;
  } catch {
    return 0;
  }
}

/** Drops what Overhear holds in memory, except the pacing gates. Safe to call at any time, and twice. */
function clearMemory(): void {
  clearPulls();
  clearTestCalls();
  clearFiles();
  resetLocalRechecks();
  forgetTickState();
}

/** True when `wait` finished within `ms`. Never throws. */
async function within(wait: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([wait().then(() => true, () => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Removes every file Overhear saved and drops everything it holds in memory. Never throws for one group: a group that cannot
 * be emptied is in `failed`, and the rest still go. Local mode only; the route says so, this does not look.
 */
export async function removeEverything(): Promise<RemovalResult> {
  startRemoval();
  try {
    clearMemory();
    // Each wait has its own bound, so one that runs out does not shorten the next. A save that was admitted before the removal began
    // and is still pending when its wait ends may still land after the files are gone, so the group it writes to is not reported
    // as removed: it comes back as failed, and the person is told to try again.
    const stuck = new Set<RemovalGroup>();
    const tickDone = await within(whenTickIdle, waitMs);
    if (!tickDone) stuck.add("checks");
    if (!(await within(whenCheckSavesIdle, waitMs))) stuck.add("checks");
    if (!(await within(whenPinSavesIdle, waitMs))) stuck.add("kept_tests");
    if (!(await within(whenDeskWritesIdle, waitMs))) stuck.add("call_backs");
    if (!(await within(whenKeyWritesIdle, waitMs))) {
      stuck.add("retell_key");
      stuck.add("open_dental_keys");
    }
    // A tick still running keeps its gates (and so its 5 s spacing); it drops them when it ends.
    if (tickDone) forgetAllGates();
    clearMemory();
    const out = await removeFiles();
    if (stuck.size === 0) return out;
    return {
      removed: out.removed.filter((g) => !stuck.has(g)),
      failed: REMOVAL_GROUPS.filter((g) => out.failed.includes(g) || stuck.has(g)),
    };
  } finally {
    finishRemoval();
    forgetTickState();
  }
}

async function removeFiles(): Promise<RemovalResult> {
  const home = path.resolve(overhearHome());
  try {
    if ((await guardHome(home)) === "absent") return { removed: [], failed: [] };
  } catch {
    return { removed: [], failed: [...REMOVAL_GROUPS] };
  }

  const removed: RemovalGroup[] = [];
  const failed: RemovalGroup[] = [];
  const run = async (group: RemovalGroup, folder: string, owned: (name: string) => boolean, removeFolder: boolean) => {
    try {
      const held = await heldCount(folder, owned);
      await emptyFolder(folder, owned, removeFolder);
      if (held > 0) removed.push(group);
    } catch {
      failed.push(group);
    }
  };
  await run("retell_key", home, isRetellName, false);
  await run("open_dental_keys", home, isOpenDentalName, false);
  await run("checks", path.join(home, "checks"), isCheckName, true);
  await run("call_backs", path.join(home, "callbacks"), isRowName, true);
  await run("kept_tests", path.join(home, "pinned"), isPinName, true);
  return { removed, failed };
}
