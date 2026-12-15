// The local check store: one JSON file per booking in `$OVERHEAR_HOME/checks/` (default `~/.overhear/checks/`), named
// `<callId>-<forSeq>.json`. A file holds ids, times and reads, never transcript text or a patient name.
// - The home folder and `checks/` must be real directories of yours, closed to others (0700). A missing one is created 0700.
// - The folder is refused when it, or any folder above it, holds a `.git`: patient data must not land in a repo.
// - A file is 0600, written through a temp file renamed into place, and read without following a symlink.
// - A listing never throws for one bad file: it names the file and says why, in a fixed sentence, never what it held.
//   A corrupt file is reported every time and never dropped or overwritten by this module.
import { promises as fs } from "node:fs";
import path from "node:path";
import type { ZodError } from "zod";
import { overhearHome } from "@/local-store/home";
import { checkPrivateDir, ensurePrivateDir, ensurePrivateHome, PrivateStoreError, readPrivateFile, removeTemps, tempNamePattern, writePrivateFile } from "@/local-store/private-dir";
import { refuseInRepo as refuseInRepoShared } from "@/local-store/repo-guard";
import { CheckFileSchema, type CheckFile } from "./check-file";

const FOLDER = "checks";
const CHECK_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*-\d+\.json$/;
/** A check file over this many bytes is neither written nor read. */
export const MAX_CHECK_BYTES = 1024 * 1024;

export type CheckStoreErrorCode = "in_repo" | "invalid_check" | "not_found";

/** The store refused a folder or a file. The message says what to do and never holds call content. */
export class CheckStoreError extends Error {
  constructor(
    readonly code: CheckStoreErrorCode,
    message: string,
    readonly fix: string,
  ) {
    super(`${message} ${fix}`);
    this.name = "CheckStoreError";
  }
}

/** One file that could not be used: its name and a fixed sentence. Never what it held. */
export type CheckProblem = { file: string; message: string };
export type CheckListing = { checks: CheckFile[]; problems: CheckProblem[] };

/** What runDue needs from a store. */
export interface CheckStore {
  list(): Promise<CheckListing>;
  save(file: CheckFile): Promise<void>;
}

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const isGone = (err: unknown) => errno(err) === "ENOENT" || errno(err) === "ENOTDIR";
/** A file name with anything unprintable replaced. The whole name: it is the file's identity. */
const plain = (name: string): string => name.replace(/[^\x21-\x7e]/g, "?");
/** The name cut for a sentence. Only for display: never compare a problem's file with it. */
const shown = (name: string): string => plain(name).slice(0, 100);

export const fileNameFor = (callId: string, forSeq: number): string => `${callId}-${forSeq}.json`;

/** The folder the checks live in. */
export function checksDir(env: Record<string, string | undefined> = process.env): string {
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
  refuseInRepoShared(
    start,
    (here) =>
      new CheckStoreError(
        "in_repo",
        `${here} holds a .git, so booking checks are not kept under it.`,
        "Set OVERHEAR_HOME to a folder outside any git repository.",
      ),
  );

/** The checked folder, or null when reading and there is none yet. Writing creates it. */
export async function openFolder(access: "read" | "write"): Promise<string | null> {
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

/** Saves run one at a time in this process, so two saves of one file cannot interleave. */
let saving: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(job: () => Promise<T>): Promise<T> {
  const run = saving.then(job, job);
  saving = run.catch(() => undefined);
  return run;
}

/** Resolves when the saves started so far have finished. */
export async function whenCheckSavesIdle(): Promise<void> {
  await saving;
}

/** Saves one check. The file is validated first, so a bad one never reaches the disk. */
export async function saveCheck(file: CheckFile): Promise<void> {
  const parsed = CheckFileSchema.safeParse(file);
  if (!parsed.success) {
    throw new CheckStoreError("invalid_check", `The check is not valid (check: ${issuePaths(parsed.error)}).`, "This is a bug in Overhear. Nothing was written.");
  }
  const name = fileNameFor(parsed.data.callId, parsed.data.forSeq);
  const text = `${JSON.stringify(parsed.data, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_CHECK_BYTES) {
    throw new CheckStoreError("invalid_check", `The check is bigger than ${MAX_CHECK_BYTES} bytes.`, "Nothing was written.");
  }
  return oneAtATime(async () => {
    const dir = (await openFolder("write")) as string;
    await removeTemps(dir, tempNamePattern(name));
    await writePrivateFile(dir, name, text);
  });
}

function issuePaths(error: ZodError): string {
  const paths = [...new Set(error.issues.map((i) => i.path.map(String).join(".") || "(root)"))];
  return paths.slice(0, 5).join(", ");
}

async function readOne(dir: string, name: string): Promise<{ file: CheckFile } | { problem: string } | null> {
  const full = path.join(dir, name);
  let stat;
  try {
    stat = await fs.lstat(full);
  } catch (err) {
    if (isGone(err)) return null;
    throw err;
  }
  if (!stat.isFile()) return { problem: "is not a plain file, so it was not read" };
  let text: string | null;
  try {
    text = await readPrivateFile(full, { hint: "", maxBytes: MAX_CHECK_BYTES });
  } catch (err) {
    if (err instanceof PrivateStoreError && err.code === "file_unsafe") return { problem: "is not a 0600 file of yours, so it was not read" };
    if (err instanceof PrivateStoreError && err.code === "file_too_large") return { problem: "is bigger than 1 MB, so it was not read" };
    if (err instanceof PrivateStoreError) throw err;
    return { problem: "could not be read" };
  }
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message can quote the text. Never let it out.
    return { problem: "is not valid JSON" };
  }
  const parsed = CheckFileSchema.safeParse(raw);
  if (!parsed.success) return { problem: `is not a valid check (check: ${issuePaths(parsed.error)})` };
  if (name !== fileNameFor(parsed.data.callId, parsed.data.forSeq)) return { problem: "has a name that is not its call id and seq" };
  return { file: parsed.data };
}

/** Every check in the folder, and a problem for each file that cannot be used. Never throws for one bad file. */
export async function listChecks(): Promise<CheckListing> {
  const dir = await openFolder("read");
  if (dir === null) return { checks: [], problems: [] };
  const names = (await fs.readdir(dir)).filter((n) => CHECK_NAME.test(n)).sort();
  const checks: CheckFile[] = [];
  const problems: CheckProblem[] = [];
  for (const name of names) {
    const one = await readOne(dir, name);
    if (one === null) continue;
    if ("file" in one) checks.push(one.file);
    else problems.push({ file: plain(name), message: `${shown(name)} ${one.problem}.` });
  }
  return { checks, problems };
}

/** One check by call id and seq, or null when there is none. A corrupt file throws CheckStoreError invalid_check. */
export async function loadCheck(callId: string, forSeq: number): Promise<CheckFile | null> {
  const dir = await openFolder("read");
  if (dir === null) return null;
  const name = fileNameFor(callId, forSeq);
  if (!CHECK_NAME.test(name)) return null;
  const one = await readOne(dir, name);
  if (one === null) return null;
  if ("file" in one) return one.file;
  throw new CheckStoreError("invalid_check", `${shown(name)} ${one.problem}.`, "Fix or remove the file, then try again.");
}

/** The store on this computer, under OVERHEAR_HOME. */
export const localCheckStore: CheckStore = { list: listChecks, save: saveCheck };
