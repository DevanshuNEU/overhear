// Which calls the local shell links to, worked out on the server: just the Retell key, just session report files, both,
// or neither yet. Every local page asks this, so the nav says the same thing everywhere and matches /settings.
import { hasFiles } from "@/files/store";
import { hasKey } from "@/pull/key-store";
import type { NavView } from "./ProductNav";

export async function navView(): Promise<NavView> {
  let key = false;
  try {
    key = await hasKey();
  } catch {
    // A key store that will not open is explained on `/`: until then there is no key to link to.
  }
  const files = hasFiles();
  if (key) return files ? "both" : "retell";
  return files ? "files" : "none";
}
