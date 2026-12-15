// The Open Dental developer and customer keys, kept on this computer in `opendental.json` in the Overhear folder
// (OVERHEAR_HOME, default ~/.overhear). Folder and file rules (0700 folder, 0600 file, no symlinks, atomic write) come
// from src/local-store/private-dir.ts.
//
// Nothing here puts a key in an error, a log or a return value other than readOpenDentalKeys. Errors carry fixed text.
import fs from "node:fs/promises";
import path from "node:path";
import { overhearHome } from "@/local-store/home";
import { guardHomeNotInRepo } from "@/local-store/repo-guard";
import { checkDirIdentity, ensurePrivateHome, PrivateStoreError, readPrivateFile, removeTemps, tempNamePattern, writePrivateFile } from "@/local-store/private-dir";

export const KEYS_FILE = "opendental.json";
const MAX_BYTES = 4096;
const TEMP_FILE = tempNamePattern(KEYS_FILE);

export type OpenDentalKeys = { developerKey: string; customerKey: string };

export type OpenDentalKeysErrorCode = "keys_missing" | "keys_unsafe" | "keys_invalid";

/** The same {code, message, fix} the rest of the repo uses. Never holds a key. */
export class OpenDentalKeysError extends Error {
  constructor(
    readonly code: OpenDentalKeysErrorCode,
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = "OpenDentalKeysError";
  }
}

export function openDentalKeysPath(env: Record<string, string | undefined> = process.env): string {
  return path.join(overhearHome(env), KEYS_FILE);
}

/** Printable ASCII with no spaces and no "/" (the two keys are joined with one), 1 to 256 characters. */
export function isOpenDentalKeyShaped(key: unknown): key is string {
  return typeof key === "string" && /^[\x21-\x2e\x30-\x7e]{1,256}$/.test(key);
}

const INVALID_FIX = `Write the file again with writeOpenDentalKeys, or remove ${KEYS_FILE} and set the keys again.`;

/** `checkedAtMs`: when the pair last passed a read against Open Dental. Kept beside the keys; readOpenDentalKeys ignores it. */
export async function writeOpenDentalKeys(keys: OpenDentalKeys, env: Record<string, string | undefined> = process.env, options: { checkedAtMs?: number } = {}): Promise<void> {
  if (!isOpenDentalKeyShaped(keys.developerKey) || !isOpenDentalKeyShaped(keys.customerKey)) {
    throw new OpenDentalKeysError("keys_invalid", "Those are not Open Dental keys: each must be 1 to 256 printable characters with no spaces or slashes.", "Copy the developer key and the customer key again.");
  }
  const dir = overhearHome(env);
  try {
    await guardHomeNotInRepo(
      dir,
      () => new OpenDentalKeysError("keys_unsafe", "The Overhear folder is inside a git repository, so the Open Dental keys are not kept in it.", "Set OVERHEAR_HOME to a folder outside any git repository."),
      () => ensurePrivateHome(dir),
    );
    await removeTemps(dir, TEMP_FILE, { minAgeMs: 0 });
    const body: OpenDentalKeys & { checkedAtMs?: number } = { developerKey: keys.developerKey, customerKey: keys.customerKey };
    if (typeof options.checkedAtMs === "number" && Number.isFinite(options.checkedAtMs)) body.checkedAtMs = Math.round(options.checkedAtMs);
    await writePrivateFile(dir, KEYS_FILE, JSON.stringify(body) + "\n");
  } catch (err) {
    if (err instanceof PrivateStoreError) throw new OpenDentalKeysError("keys_unsafe", err.message, "Fix the folder as the message says, or set OVERHEAR_HOME to a directory of your own.");
    throw err;
  }
}

/**
 * Whether keys are stored, and when they last passed a check (epoch ms, null when unknown). Never returns a key.
 * Throws OpenDentalKeysError (unsafe or invalid file) like readOpenDentalKeys; a missing file is `stored: false`.
 */
export async function readOpenDentalKeysStatus(env: Record<string, string | undefined> = process.env): Promise<{ stored: boolean; checkedAtMs: number | null }> {
  try {
    await readOpenDentalKeys(env);
  } catch (err) {
    if (err instanceof OpenDentalKeysError && err.code === "keys_missing") return { stored: false, checkedAtMs: null };
    throw err;
  }
  // readOpenDentalKeys has already proved the file is safe and valid JSON, so this second read only picks the stamp.
  const text = await readPrivateFile(openDentalKeysPath(env), { hint: "", maxBytes: MAX_BYTES }).catch(() => null);
  try {
    const at = (JSON.parse(text ?? "{}") as { checkedAtMs?: unknown }).checkedAtMs;
    return { stored: true, checkedAtMs: typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null };
  } catch {
    return { stored: true, checkedAtMs: null };
  }
}

/**
 * A short stamp of the stored keys file (its change time and file number), or null when there is none. Anything kept because of
 * one pair of keys, such as the practice's provider list, carries it, and is not trusted once the stamp differs. It is made from
 * the file's metadata only: no key, and no hash of a key, is ever read into it. Never throws.
 */
export async function readOpenDentalKeysStamp(env: Record<string, string | undefined> = process.env): Promise<string | null> {
  try {
    const st = await fs.lstat(openDentalKeysPath(env));
    return st.isFile() ? `${Math.round(st.mtimeMs)}.${st.ino}` : null;
  } catch {
    return null;
  }
}

/**
 * Forgets the keys: removes the file and any temp file a crashed write left behind. Fine when there is none, or no folder. Checks the
 * folder first, so a symlinked OVERHEAR_HOME cannot point the removal at another folder.
 */
export async function forgetOpenDentalKeys(env: Record<string, string | undefined> = process.env): Promise<void> {
  const dir = overhearHome(env);
  try {
    await checkDirIdentity(dir);
  } catch (err) {
    const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    if (err instanceof PrivateStoreError) throw new OpenDentalKeysError("keys_unsafe", err.message, "Fix the folder as the message says, or set OVERHEAR_HOME to a directory of your own.");
    throw err;
  }
  await fs.rm(path.join(dir, KEYS_FILE), { force: true });
  await removeTemps(dir, TEMP_FILE, { minAgeMs: 0 });
}

/** The stored keys. Throws OpenDentalKeysError (missing, unsafe or invalid) with a fix; the message never holds a key. */
export async function readOpenDentalKeys(env: Record<string, string | undefined> = process.env): Promise<OpenDentalKeys> {
  const file = openDentalKeysPath(env);
  let text: string | null;
  try {
    text = await readPrivateFile(file, { hint: `Run chmod 600 on it, or write it again.`, maxBytes: MAX_BYTES });
  } catch (err) {
    if (err instanceof PrivateStoreError) throw new OpenDentalKeysError("keys_unsafe", err.message, `Run chmod 600 on ${KEYS_FILE} and chmod 700 on its folder, or write the keys again.`);
    throw err;
  }
  if (text === null) {
    throw new OpenDentalKeysError("keys_missing", `No Open Dental keys are stored (${KEYS_FILE} in the Overhear folder).`, `Save the developer key and customer key to ${KEYS_FILE} in the Overhear folder (writeOpenDentalKeys).`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new OpenDentalKeysError("keys_invalid", `${KEYS_FILE} is not valid JSON.`, INVALID_FIX);
  }
  const o = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (!isOpenDentalKeyShaped(o.developerKey) || !isOpenDentalKeyShaped(o.customerKey)) {
    throw new OpenDentalKeysError("keys_invalid", `${KEYS_FILE} must hold a developerKey and a customerKey.`, INVALID_FIX);
  }
  return { developerKey: o.developerKey, customerKey: o.customerKey };
}
