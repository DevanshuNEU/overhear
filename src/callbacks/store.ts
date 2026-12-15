// The local desk store: one JSON file per row of the "Patients to call back" list, in `$OVERHEAR_HOME/callbacks/` (default
// `~/.overhear/callbacks/`), named `<callId>.<contract>.<findingIndex>.json`. A file holds the row key and its events (a type
// and a time each): no patient name, no phone number, no transcript. Same rules as the check store (src/schedule/store.ts):
// the folder is 0700 and refused inside a git repository, a file is 0600 written through a temp file, read without following
// a symlink. Local mode only: the hosted copy keeps this in the browser's sessionStorage and never sends it anywhere.
import { promises as fs } from "node:fs";
import path from "node:path";
import { overhearHome } from "@/local-store/home";
import { mayWrite, removalEpoch } from "@/local-store/removal-epoch";
import { checkPrivateDir, ensurePrivateDir, ensurePrivateHome, PrivateStoreError, readPrivateFile, removeTemps, tempNamePattern, writePrivateFile } from "@/local-store/private-dir";
import { refuseInRepo as refuseInRepoShared } from "@/local-store/repo-guard";
import { ROW_KEY } from "./row-key";
import { EVENT_CAP, parseStoredEvents, type StoredEvent } from "./desk";

const FOLDER = "callbacks";
const KEY = ROW_KEY;
export const MAX_DESK_BYTES = 16 * 1024;

export type DeskStoreErrorCode = "bad_key" | "too_many" | "in_repo" | "removed";

/** The store refused a key, a full list or a folder. The message never holds what a file held. */
export class DeskStoreError extends Error {
  constructor(
    readonly code: DeskStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DeskStoreError";
  }
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const isGone = (err: unknown) => errno(err) === "ENOENT" || errno(err) === "ENOTDIR";

/** True for a row key the store accepts. Nothing else is turned into a file name. */
export const isRowKey = (key: unknown): key is string => typeof key === "string" && KEY.test(key);

/** The file name for a row key, or null when the key is not one. */
export function fileNameFor(key: string): string | null {
  const m = KEY.exec(key);
  return m ? `${m[1]}.${m[2]}.${m[3]}.json` : null;
}

/** The folder the files live in. */
export function callbacksDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(overhearHome(env), FOLDER);
}

async function resolvedWhereItWouldBe(target: string): Promise<string> {
  const missing: string[] = [];
  let here = path.resolve(target);
  for (;;) {
    try {
      return path.join(await fs.realpath(here), ...missing.reverse());
    } catch (err) {
      const up = path.dirname(here);
      if (!isGone(err) || up === here) return path.resolve(target);
      missing.push(path.basename(here));
      here = up;
    }
  }
}

const refuseInRepo = (start: string): Promise<void> =>
  refuseInRepoShared(start, () => new DeskStoreError("in_repo", "The folder for the call-back list is inside a git repository, so nothing is kept there. Set OVERHEAR_HOME to a folder outside any repository."));

/** The checked folder, or null when reading and there is none yet. Writing creates it. */
async function openFolder(access: "read" | "write"): Promise<string | null> {
  const home = path.resolve(overhearHome());
  const dir = path.join(home, FOLDER);
  await refuseInRepo(dir);
  await refuseInRepo(await resolvedWhereItWouldBe(dir));
  if (access === "write") {
    await ensurePrivateHome(home);
    await ensurePrivateDir(dir);
  } else {
    try {
      await checkPrivateDir(home);
      await checkPrivateDir(dir);
    } catch (err) {
      if (isGone(err)) return null;
      throw err;
    }
  }
  await refuseInRepo(await fs.realpath(dir));
  return dir;
}

/** The events of one file's text; a file that is not valid JSON or not our shape holds none. */
function eventsIn(text: string | null, key: string): StoredEvent[] {
  if (text === null) return [];
  try {
    const raw = JSON.parse(text) as { key?: unknown; events?: unknown };
    return raw && raw.key === key ? parseStoredEvents(raw.events) : [];
  } catch {
    return [];
  }
}

async function readEvents(dir: string, key: string, name: string): Promise<StoredEvent[]> {
  const text = await readPrivateFile(path.join(dir, name), { hint: "Remove the file and try again.", maxBytes: MAX_DESK_BYTES });
  return eventsIn(text, key);
}

/** Writes run one at a time in this process, so two appends to one file cannot lose one. */
let writing: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = writing.then(job, job);
  writing = run.catch(() => undefined);
  return run;
}

/** Resolves when the writes started so far have finished. */
export async function whenDeskWritesIdle(): Promise<void> {
  await writing;
}

/** The events kept for a row, oldest first. None when there is no file, or when it is corrupt. */
export async function loadDeskEvents(key: string): Promise<StoredEvent[]> {
  const name = fileNameFor(key);
  if (name === null) throw new DeskStoreError("bad_key", "That is not a row of the list.");
  const dir = await openFolder("read");
  if (dir === null) return [];
  return readEvents(dir, key, name);
}

/** Adds one event to a row's file and returns the whole list. Refuses a list that would pass the cap. */
export function appendDeskEvent(key: string, event: StoredEvent): Promise<StoredEvent[]> {
  const name = fileNameFor(key);
  if (name === null) return Promise.reject(new DeskStoreError("bad_key", "That is not a row of the list."));
  // The removal number this mark began under: past a "remove everything" it writes nothing (src/local-store/removal-epoch.ts).
  const epoch = removalEpoch();
  return oneAtATime(async () => {
    if (!mayWrite(epoch)) throw new DeskStoreError("removed", "Everything Overhear saved was just removed, so this was not kept.");
    const dir = (await openFolder("write")) as string;
    const events = await readEvents(dir, key, name);
    if (events.length >= EVENT_CAP) throw new DeskStoreError("too_many", "This row has as many notes as Overhear keeps.");
    const next = [...events, event];
    await removeTemps(dir, tempNamePattern(name));
    await writePrivateFile(dir, name, `${JSON.stringify({ key, events: next }, null, 2)}\n`);
    return next;
  });
}

export { PrivateStoreError };
