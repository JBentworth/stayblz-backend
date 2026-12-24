/**
 * Same person, different spelling, at read time. Stored rows are not rewritten.
 * "J. D. Acosta" and "J D Acosta" share a key. "Jeffrey Alderson" and "Jeffrey Ian Alderson"
 * share a key when there is no id, or when the ids match. Two different ids do not collapse
 * a middle name (that can be two people). Punctuation still collapses when the tokens match.
 */

const SUFFIX = /^(jr|jnr|sr|snr|ii|iii|iv)$/i;

export function personTokens(name: string): string[] {
  const words = name
    .replace(/[.'’,]/g, " ")
    .replace(/[()]/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
  while (words.length > 1 && SUFFIX.test(words[words.length - 1]!)) words.pop();
  return words;
}

/** First and last token, so a middle name or initial does not make a second person. */
export function personGroup(name: string): string {
  const words = personTokens(name);
  if (words.length < 2) return words.join(" ");
  return `${words[0]} ${words[words.length - 1]}`;
}

/** True when two spellings are the same person. Different ids block a middle-name merge. */
export function samePerson(a: { name: string; id?: string | null }, b: { name: string; id?: string | null }): boolean {
  if (a.id && b.id && a.id === b.id) return true;
  if (personGroup(a.name) !== personGroup(b.name)) return false;
  const middle = personTokens(a.name).length !== personTokens(b.name).length;
  if (middle && a.id && b.id && a.id !== b.id) return false;
  return true;
}

/** Keep the spelling that carries the middle name, otherwise the longer written form. */
export function richerPersonName(current: string, incoming: string): string {
  const gap = personTokens(incoming).length - personTokens(current).length;
  if (gap !== 0) return gap > 0 ? incoming : current;
  return incoming.length > current.length ? incoming : current;
}
