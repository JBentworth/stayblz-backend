/**
 * Merge race-card trainer spellings that are the same person.
 * Stored rows stay unchanged. Two full first names stay apart, and a middle
 * initial that disagrees stays apart (Jose L Jimenez and Jose M Jimenez).
 * An initial matches a full name only when that full name is the only fit.
 */

const SUFFIX: Record<string, string> = {
  jr: "jr",
  jnr: "jr",
  sr: "sr",
  snr: "sr",
  ii: "ii",
  iii: "iii",
  iv: "iv",
};

const PARTICLES = new Set([
  "de", "del", "dela", "da", "das", "do", "dos", "la", "las", "le", "los",
  "van", "von", "der", "den", "di", "du", "st", "saint", "y",
]);

export type ParsedTrainerName = {
  raw: string;
  given: string[];
  surname: string[];
  suffix: string | null;
  reversed: boolean;
  misplacedSuffix: boolean;
};

const foldToken = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

function splitTokens(name: string) {
  return name
    .replace(/[.'’]/g, " ")
    .replace(/[(),]/g, " ")
    .replace(/-/g, " ")
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .filter(Boolean);
}

function suffixOf(token: string) {
  return SUFFIX[foldToken(token)] ?? null;
}

function isParticle(token: string) {
  return PARTICLES.has(foldToken(token));
}

function takeSuffix(tokens: string[]) {
  const kept: string[] = [];
  let suffix: string | null = null;
  let misplaced = false;
  for (let i = 0; i < tokens.length; i++) {
    const found = suffixOf(tokens[i]!);
    if (!found) {
      kept.push(tokens[i]!);
      continue;
    }
    suffix = found;
    if (i !== tokens.length - 1) misplaced = true;
  }
  return { tokens: kept, suffix, misplaced };
}

function surnameStart(tokens: string[]) {
  for (let i = 1; i < tokens.length; i++) {
    if (isParticle(tokens[i]!)) return i;
  }
  return Math.max(tokens.length - 1, 0);
}

function parseOrdered(tokens: string[], raw: string, suffix: string | null, misplacedSuffix: boolean, reversed: boolean): ParsedTrainerName {
  if (tokens.length < 2) {
    return { raw, given: tokens.map(foldToken).filter(Boolean), surname: [], suffix, reversed, misplacedSuffix };
  }
  const start = surnameStart(tokens);
  return {
    raw,
    given: tokens.slice(0, start).map(foldToken).filter(Boolean),
    surname: tokens.slice(start).map(foldToken).filter(Boolean),
    suffix,
    reversed,
    misplacedSuffix,
  };
}

function unreverse(tokens: string[]) {
  if (tokens.length < 3 || !isParticle(tokens[tokens.length - 1]!)) return null;
  const trailing: string[] = [];
  const rest = [...tokens];
  while (rest.length && isParticle(rest[rest.length - 1]!)) trailing.unshift(rest.pop()!);
  if (rest.length < 2 || !trailing.length) return null;
  const last = foldToken(rest[rest.length - 1]!);
  const givenCount = last.length === 1 && rest.length >= 3 ? 2 : 1;
  if (rest.length - givenCount < 1) return null;
  const given = rest.slice(rest.length - givenCount);
  const surname = [...trailing, ...rest.slice(0, rest.length - givenCount)];
  return [...given, ...surname];
}

export function parseTrainerName(name: string): ParsedTrainerName {
  const split = takeSuffix(splitTokens(name));
  const rotated = unreverse(split.tokens);
  if (rotated) return parseOrdered(rotated, name, split.suffix, split.misplaced, true);
  return parseOrdered(split.tokens, name, split.suffix, split.misplaced, false);
}

function tokenFits(left: string, right: string) {
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length === 1 && right.startsWith(left)) return true;
  if (right.length === 1 && left.startsWith(right)) return true;
  return false;
}

function listFits(left: string[], right: string[]) {
  if (!left.length || !right.length) return left.length === right.length;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  let i = 0;
  for (const token of longer) {
    if (i < shorter.length && tokenFits(shorter[i]!, token)) i++;
  }
  return i === shorter.length;
}

function surnameKey(parts: string[]) {
  return parts.join("");
}

function suffixFits(left: string | null, right: string | null) {
  return !left || !right || left === right;
}

function givenFits(left: string[], right: string[]) {
  if (!left.length || !right.length) return false;
  if (!tokenFits(left[0]!, right[0]!)) return false;
  if (left.length === 1 || right.length === 1) return true;
  return listFits(left.slice(1), right.slice(1));
}

export function trainerNamesCompatible(left: ParsedTrainerName, right: ParsedTrainerName) {
  if (!left.surname.length || !right.surname.length) {
    return foldToken(left.raw) === foldToken(right.raw);
  }
  if (surnameKey(left.surname) !== surnameKey(right.surname)) return false;
  if (!suffixFits(left.suffix, right.suffix)) return false;
  return givenFits(left.given, right.given);
}

function fullFirst(parsed: ParsedTrainerName) {
  return (parsed.given[0]?.length ?? 0) > 1;
}

function displayScore(parsed: ParsedTrainerName) {
  let score = 0;
  if (!parsed.reversed) score += 200;
  if (!parsed.misplacedSuffix) score += 40;
  if (fullFirst(parsed)) score += 80;
  score += parsed.given.filter((token) => token.length > 1).length * 20;
  score += parsed.given.length * 10;
  if (parsed.surname.length > 1) score += 8;
  if (parsed.suffix) score += 12;
  if (/\(jnr\)|\(jr\)/i.test(parsed.raw)) score -= 6;
  if (/,/.test(parsed.raw)) score -= 2;
  score += Math.min(parsed.raw.length, 80) / 100;
  return score;
}

function titleToken(token: string) {
  if (!token) return token;
  if (/^(ii|iii|iv)$/i.test(token)) return token.toUpperCase();
  if (/^(jr|jnr|sr|snr)$/i.test(token)) return token.toLowerCase() === "jnr" || token.toLowerCase() === "jr" ? "Jr" : "Sr";
  return token.charAt(0).toUpperCase() + token.slice(1);
}

function orderedDisplay(parsed: ParsedTrainerName) {
  if (!parsed.reversed && !parsed.misplacedSuffix) return parsed.raw;
  const parts = [...parsed.given, ...parsed.surname];
  if (parsed.suffix) parts.push(parsed.suffix === "jr" ? "Jr" : parsed.suffix === "sr" ? "Sr" : parsed.suffix.toUpperCase());
  return parts.map(titleToken).join(" ");
}

function pickDisplay(group: ParsedTrainerName[]) {
  const ranked = [...group].sort((a, b) => displayScore(b) - displayScore(a) || a.raw.localeCompare(b.raw));
  const winner = ranked[0]!;
  if (!winner.reversed && !winner.misplacedSuffix) return winner.raw;
  const proper = ranked.find((row) => !row.reversed && !row.misplacedSuffix);
  return proper ? proper.raw : orderedDisplay(winner);
}

export type TrainerMergeGroup = {
  name: string;
  variants: string[];
};

export function mergeTrainerNameGroups(names: string[]): TrainerMergeGroup[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const trimmed = name.replace(/\s+/g, " ").trim();
    if (trimmed.length < 2) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }
  const parsed = unique.map(parseTrainerName);
  const parent = parsed.map((_, index) => index);
  const find = (index: number): number => (parent[index] === index ? index : (parent[index] = find(parent[index]!)));
  const union = (left: number, right: number) => {
    parent[find(left)] = find(right);
  };

  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      if (fullFirst(parsed[i]!) !== fullFirst(parsed[j]!)) continue;
      if (trainerNamesCompatible(parsed[i]!, parsed[j]!)) union(i, j);
    }
  }

  const attachments: [number, number][] = [];
  for (let i = 0; i < parsed.length; i++) {
    if (fullFirst(parsed[i]!)) continue;
    const own = find(i);
    const clusters = new Set<number>();
    for (let j = 0; j < parsed.length; j++) {
      if (i === j || !trainerNamesCompatible(parsed[i]!, parsed[j]!)) continue;
      const root = find(j);
      if (root !== own) clusters.add(root);
    }
    if (clusters.size === 1) attachments.push([i, [...clusters][0]!]);
  }
  for (const [from, to] of attachments) union(from, to);

  const groups = new Map<number, ParsedTrainerName[]>();
  for (let i = 0; i < parsed.length; i++) {
    const root = find(i);
    const list = groups.get(root) ?? [];
    list.push(parsed[i]!);
    groups.set(root, list);
  }

  return [...groups.values()]
    .map((group) => ({
      name: pickDisplay(group),
      variants: group.map((row) => row.raw).sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function mergeTrainerNames(names: string[]) {
  return mergeTrainerNameGroups(names).map((group) => group.name);
}
