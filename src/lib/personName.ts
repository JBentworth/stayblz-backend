/**
 * Same person, different spelling, at read time. Stored rows are not rewritten.
 * A comma before Jr/Sr/II/III is spacing, and the suffix stays on the name, so
 * "Oscar Andrade, Jr." and "Oscar Andrade Jr" are one person and "Alfredo" is not "Alfredo Jr".
 * "Jose Arriola-Serrano" and "Serrano Arriola" share the surname tokens.
 * A middle name merges when there is no id, or when the ids match.
 */

const SUFFIX = /^(jr|jnr|sr|snr|ii|iii|iv)$/i;

export function nameParts(name: string): { tokens: string[]; suffix: string } {
  const words = name
    .replace(/[.'’]/g, " ")
    .replace(/[()]/g, " ")
    .replace(/,/g, " ")
    .replace(/-/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
  const suffix: string[] = [];
  while (words.length > 1 && SUFFIX.test(words[words.length - 1]!)) suffix.unshift(words.pop()!);
  return { tokens: words, suffix: suffix.join(" ") };
}

/** Name tokens with the suffix removed. "Oscar Andrade, Jr." is oscar, andrade. */
export function personTokens(name: string): string[] {
  return nameParts(name).tokens;
}

/**
 * First token, last token, and the suffix. The suffix stays on the key so a Jr is not
 * folded into the same person without one, and a lone "Alfredo Jr" is not just "Alfredo".
 */
export function personGroup(name: string): string {
  const { tokens, suffix } = nameParts(name);
  const core = tokens.length < 2 ? tokens.join(" ") : `${tokens[0]} ${tokens[tokens.length - 1]}`;
  return suffix ? `${core} ${suffix}` : core;
}

function sameTokenSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const other = new Set(b);
  return a.every((token) => other.has(token)) && other.size === a.length;
}

/** Hyphenated or reversed surnames, and a comma before a suffix. Suffixes must match. */
export function equivalentNames(a: string, b: string): boolean {
  if (personGroup(a) === personGroup(b)) return true;
  const left = nameParts(a);
  const right = nameParts(b);
  if (left.suffix !== right.suffix) return false;
  if (left.tokens.length < 2 || right.tokens.length < 2) return false;
  if (sameTokenSet(left.tokens, right.tokens)) return true;
  const [small, big] = left.tokens.length <= right.tokens.length ? [left, right] : [right, left];
  const extra = big.tokens.length - small.tokens.length;
  if (extra < 1) return false;
  return sameTokenSet(big.tokens.slice(extra), small.tokens);
}

/** True when two spellings are the same person. Different ids block a middle-name or surname-order merge. */
export function samePerson(a: { name: string; id?: string | null }, b: { name: string; id?: string | null }): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (!equivalentNames(a.name, b.name)) return false;
  const middle = personTokens(a.name).length !== personTokens(b.name).length;
  if (middle && a.id && b.id && a.id !== b.id) return false;
  return true;
}

function commaBeforeSuffix(name: string): boolean {
  return /,\s*(jr|jnr|sr|snr|ii|iii|iv)\b/i.test(name);
}

/** Keep the spelling that carries the middle name or the full surname, without a comma before Jr. */
export function richerPersonName(current: string, incoming: string): string {
  const gap = personTokens(incoming).length - personTokens(current).length;
  if (gap !== 0) return gap > 0 ? incoming : current;
  const currentComma = commaBeforeSuffix(current);
  const incomingComma = commaBeforeSuffix(incoming);
  if (currentComma !== incomingComma) return currentComma ? incoming : current;
  return incoming.length > current.length ? incoming : current;
}
