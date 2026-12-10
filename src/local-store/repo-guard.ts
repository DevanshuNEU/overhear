// The "not inside a git repository" check for folders that hold patient or call data. Pinned calls use it today (src/pinned/store.ts).
// A later local check store will use it too, so that data cannot land in a repo by accident.
import { promises as fs } from "node:fs";
import path from "node:path";

const errno = (err: unknown) => (err as NodeJS.ErrnoException).code;
const isGone = (err: unknown) => errno(err) === "ENOENT" || errno(err) === "ENOTDIR";

/** True when `dir` holds a `.git` (a folder in a checkout, a file in a worktree). Unsure counts as yes. */
async function holdsGit(dir: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(dir, ".git"));
    return true;
  } catch (err) {
    if (isGone(err)) return false;
    return true;
  }
}

/**
 * Throws when `start` or any folder above it holds a `.git`, up to the filesystem root. The caller builds the error from
 * the folder that holds the `.git`, so each store keeps its own error type, code and fix text.
 */
export async function refuseInRepo(start: string, errorFor: (repoDir: string) => Error): Promise<void> {
  let here = path.resolve(start);
  for (;;) {
    if (await holdsGit(here)) throw errorFor(here);
    const up = path.dirname(here);
    if (up === here) return;
    here = up;
  }
}
