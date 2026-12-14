// The practice's providers as the local copy last read them, kept in `providers.json` in the checks folder of the private local
// store (store.ts): the same folder rules, the same 0600 file written through a temp file, the same refusal inside a repo.
// A file holds provider ids and the names a caller could hear (the practice's doctors, never a patient). Nothing here logs a name.
// - `readAtMs` is the last attempt, `result` what it gave. `good` is the last list that was read, kept when a refresh fails, and
//   `goodAtMs` is since when that list has been known: a refresh that reads the same list leaves it where it was, so a call that
//   settled while the list was known still sees it after the next refresh.
// - A file that is not valid (bad JSON, wrong shape, too big, not 0600) counts as never read. It is not repaired here.
// - `failures` counts failed attempts in a row.
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PrivateStoreError, readPrivateFile, removeTemps, tempNamePattern, writePrivateFile } from "@/local-store/private-dir";
import { ScheduleProvidersSchema, type ScheduleProviders } from "@/report/schema";
import { openFolder } from "./store";

const FILE = "providers.json";
/** A providers file over this many bytes is neither written nor read. */
export const MAX_PROVIDERS_BYTES = 256 * 1024;

export const StoredProvidersSchema = z.strictObject({
  v: z.literal(1),
  readAtMs: z.number().int().nonnegative(),
  result: ScheduleProvidersSchema,
  good: ScheduleProvidersSchema.optional(),
  goodAtMs: z.number().int().nonnegative().optional(),
  failures: z.number().int().nonnegative(),
});
export type StoredProviders = z.infer<typeof StoredProvidersSchema>;

/** What the tick, the second pass and the recheck need from the store. */
export interface ProvidersStore {
  load(): Promise<StoredProviders | null>;
  save(entry: StoredProviders): Promise<void>;
}

/**
 * The entry after one more attempt: `result` and `readAtMs` are the attempt, a read list becomes `good` (keeping its older
 * goodAtMs when it is the same list), and a failure keeps the last good list and counts.
 */
export function nextStored(prev: StoredProviders | null, result: ScheduleProviders, nowMs: number): StoredProviders {
  const failures = result.status === "could_not_read" ? (prev?.failures ?? 0) + 1 : 0;
  if (result.status === "read") {
    const same = prev?.good !== undefined && prev.goodAtMs !== undefined && JSON.stringify(prev.good) === JSON.stringify(result);
    return { v: 1, readAtMs: nowMs, result, good: result, goodAtMs: same ? prev.goodAtMs : nowMs, failures };
  }
  const kept = prev?.good !== undefined && prev.goodAtMs !== undefined ? { good: prev.good, goodAtMs: prev.goodAtMs } : {};
  return { v: 1, readAtMs: nowMs, result, ...kept, failures };
}

/** The stored providers, or null when there is none or the file cannot be used. Throws only for an unsafe folder or one in a repo. */
export async function loadProviders(): Promise<StoredProviders | null> {
  const dir = await openFolder("read");
  if (dir === null) return null;
  let text: string | null;
  try {
    text = await readPrivateFile(path.join(dir, FILE), { hint: "", maxBytes: MAX_PROVIDERS_BYTES });
  } catch (err) {
    if (err instanceof PrivateStoreError) return null;
    throw err;
  }
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = StoredProvidersSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Saves the entry, validated first. Throws when it is not valid, or when the folder is refused. */
export async function saveProviders(entry: StoredProviders): Promise<void> {
  const parsed = StoredProvidersSchema.parse(entry);
  const text = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_PROVIDERS_BYTES) throw new Error("The providers file is too big.");
  const dir = (await openFolder("write")) as string;
  await removeTemps(dir, tempNamePattern(FILE));
  await writePrivateFile(dir, FILE, text);
}

/** Removes the file and any temp file a crashed write left. Fine when there is none. Used when the keys are forgotten. */
export async function forgetProviders(): Promise<void> {
  const dir = await openFolder("read");
  if (dir === null) return;
  await fs.rm(path.join(dir, FILE), { force: true });
  await removeTemps(dir, tempNamePattern(FILE), { minAgeMs: 0 });
}

/** The store on this computer, under OVERHEAR_HOME. */
export const localProvidersStore: ProvidersStore = { load: loadProviders, save: saveProviders };
