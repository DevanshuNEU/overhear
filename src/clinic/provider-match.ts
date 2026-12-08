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
