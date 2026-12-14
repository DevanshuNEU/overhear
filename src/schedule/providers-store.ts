// The practice's providers as the local copy last read them, kept in `providers.json` in the checks folder of the private local
// store (store.ts): the same folder rules, the same 0600 file written through a temp file, the same refusal inside a repo.
// A file holds provider ids and the names a caller could hear (the practice's doctors, never a patient). Nothing here logs a name.
// - `readAtMs` is the last attempt, `result` what it gave. `good` is the last list that was read, kept when a refresh fails, and
//   `goodAtMs` is since when that list has been known (a refresh that reads the same list leaves it where it was).
// - `keysStamp` ties the file to the stored Open Dental keys (see readOpenDentalKeysStamp): a file made under other keys is not used.
// - On disk, `result` is left out when it is the same list as `good`, and the JSON is compact. A bad file (bad JSON, wrong shape,
//   too big, not 0600) counts as never read. It is not repaired here.
// - A call's verdict never depends on this file once the call has settled: the list is copied into each check when it stops being
//   checked (check-file.ts providersAtSettle).
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PrivateStoreError, readPrivateFile, removeTemps, tempNamePattern, writePrivateFile } from "@/local-store/private-dir";
import { ScheduleProvidersSchema, type ScheduleProviders } from "@/report/schema";
import { openFolder } from "./store";

const FILE = "providers.json";
/** A providers file over this many bytes is neither written nor read. */
export const MAX_PROVIDERS_BYTES = 256 * 1024;

const Stamp = z.string().max(64).nullable().optional();
const Common = {
  v: z.literal(1),
  readAtMs: z.number().int().nonnegative(),
  good: ScheduleProvidersSchema.optional(),
  goodAtMs: z.number().int().nonnegative().optional(),
  keysStamp: Stamp,
  failures: z.number().int().nonnegative(),
};
export const StoredProvidersSchema = z.strictObject({ ...Common, result: ScheduleProvidersSchema });
export type StoredProviders = z.infer<typeof StoredProvidersSchema>;
/** The file: `result` may be left out when it is the same list as `good`. */
const OnDiskSchema = z.strictObject({ ...Common, result: ScheduleProvidersSchema.optional() }).refine((f) => f.result !== undefined || f.good !== undefined, "no list");

/** What the tick, the second pass and the recheck need from the store. */
export interface ProvidersStore {
  load(): Promise<StoredProviders | null>;
  save(entry: StoredProviders): Promise<void>;
}

/** Two answers hold the same list: compared by provider id, so a reorder is not a change. */
export function sameProviders(a: ScheduleProviders, b: ScheduleProviders): boolean {
  if (a.status !== "read" || b.status !== "read") return a.status === b.status && JSON.stringify(a) === JSON.stringify(b);
  const canon = (p: typeof a) => JSON.stringify([...p.list].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)));
  return canon(a) === canon(b);
}

/**
 * The entry after one more attempt: `result` and `readAtMs` are the attempt, a read list becomes `good` (keeping its older
 * goodAtMs when it is the same list), and a failure keeps the last good list and counts. `prev` must be an entry for the same keys.
 */
export function nextStored(prev: StoredProviders | null, result: ScheduleProviders, nowMs: number, keysStamp: string | null = null): StoredProviders {
  const failures = result.status === "could_not_read" ? (prev?.failures ?? 0) + 1 : 0;
  if (result.status === "read") {
    const same = prev?.good !== undefined && prev.goodAtMs !== undefined && sameProviders(prev.good, result);
    return { v: 1, readAtMs: nowMs, result, good: result, goodAtMs: same ? prev.goodAtMs : nowMs, keysStamp, failures };
  }
  const kept = prev?.good !== undefined && prev.goodAtMs !== undefined ? { good: prev.good, goodAtMs: prev.goodAtMs } : {};
  return { v: 1, readAtMs: nowMs, result, ...kept, keysStamp, failures };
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
  const parsed = OnDiskSchema.safeParse(raw);
  if (!parsed.success) return null;
  const result = parsed.data.result ?? (parsed.data.good as ScheduleProviders);
  return { ...parsed.data, result };
}

/** Saves the entry, validated first. Throws when it is not valid, or when the folder is refused. */
export async function saveProviders(entry: StoredProviders): Promise<void> {
  const parsed = StoredProvidersSchema.parse(entry);
  const { result, ...rest } = parsed;
  const onDisk = parsed.good !== undefined && sameProviders(result, parsed.good) ? rest : parsed;
  const text = `${JSON.stringify(onDisk)}\n`;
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
