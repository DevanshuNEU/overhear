// Loose matching of a doctor's name, because a caller says "Doctor Nair" and the agent passes "Dr. Nair" while the
// clinic stores "Dr. Priya Nair". Pure, so it is tested on its own.

const TITLES = new Set(["dr", "doctor"]);

// Lowercase, drop apostrophes, turn other punctuation into spaces, collapse whitespace, then drop one leading title.
export function normalizeProviderName(name: string): string[] {
  const words = name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  return words.length > 0 && TITLES.has(words[0]) ? words.slice(1) : words;
}

// True when the query is the stored name's full name, its last name alone, or its first plus last name.
// A first name alone does not match, and neither does an empty query.
export function matchesProviderName(query: string, storedName: string): boolean {
  const q = normalizeProviderName(query);
  const s = normalizeProviderName(storedName);
  if (q.length === 0 || s.length === 0) return false;
  const last = s[s.length - 1];
  if (q.length === s.length && q.every((w, i) => w === s[i])) return true;
  if (q.length === 1) return q[0] === last;
  return q.length === 2 && q[0] === s[0] && q[1] === last;
}

// A deterministic sound-alike key for one name word, because speech-to-text writes "Osei" as "Ozay" or "Osay".
// First letter kept, vowels and h, w, y dropped after it, similar consonants folded together, repeats collapsed.
const FOLD: Record<string, string> = {
  s: "s", z: "s", x: "s", c: "k", k: "k", g: "k", q: "k", d: "t", t: "t", b: "p", p: "p", f: "f", v: "f",
  m: "m", n: "n", l: "l", r: "r", j: "j",
};
export function soundKey(word: string): string {
  const w = word
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .replace(/ph/g, "f")
    .replace(/ck/g, "k")
    .replace(/c(?=[eiy])/g, "s");
  if (!w) return "";
  let key = w[0];
  let last = FOLD[w[0]] ?? w[0];
  for (const ch of w.slice(1)) {
    const f = FOLD[ch];
    if (!f) { last = ""; continue; } // a dropped letter lets the same consonant count again after it
    if (f !== last) key += f;
    last = f;
  }
  return key;
}

export type ProviderMatch = { kind: "one"; name: string } | { kind: "many" } | { kind: "none" };

// Which of the clinic's providers a spoken name means. Exact (normalized) matches decide first; only when there are
// none do we try sound-alikes on the surname (and the first name too, when the caller gave one). Exactly one hit is
// used. Two or more is "many" and none is "none": the agent then asks the caller, never a guess.
export function resolveProvider(query: string, storedNames: string[]): ProviderMatch {
  const exact = storedNames.filter((n) => matchesProviderName(query, n));
  if (exact.length === 1) return { kind: "one", name: exact[0] };
  if (exact.length > 1) return { kind: "many" };
  const q = normalizeProviderName(query);
  if (q.length === 0) return { kind: "none" };
  const qLast = soundKey(q[q.length - 1]);
  if (qLast.length < 2) return { kind: "none" };
  const qFirst = q.length > 1 ? soundKey(q[0]) : null;
  const alike = storedNames.filter((n) => {
    const s = normalizeProviderName(n);
    if (s.length === 0 || soundKey(s[s.length - 1]) !== qLast) return false;
    return qFirst === null || soundKey(s[0]) === qFirst;
  });
  return alike.length === 1 ? { kind: "one", name: alike[0] } : alike.length > 1 ? { kind: "many" } : { kind: "none" };
}
