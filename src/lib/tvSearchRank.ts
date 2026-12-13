/** Letters and digits only, so "Golden War Fighter" and "Golden Warfighter" share a key. */
export function searchKey(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function trigrams(key: string) {
  const pad = `  ${key} `;
  const out = new Set<string>();
  for (let i = 0; i <= pad.length - 3; i += 1) out.add(pad.slice(i, i + 3));
  return out;
}

/** Jaccard similarity of character trigrams. Used for stream titles, which are not in the name index. */
export function trigramSimilarity(left: string, right: string) {
  const a = trigrams(searchKey(left));
  const b = trigrams(searchKey(right));
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Case, punctuation, and spaces are ignored. A close trigram match still counts. */
export function textMatches(query: string, value: string | null | undefined) {
  const q = searchKey(query);
  const v = searchKey(value ?? "");
  if (q.length < 2 || v.length < 2) return false;
  if (v.includes(q) || q.includes(v)) return true;
  return trigramSimilarity(query, value ?? "") >= 0.4;
}
