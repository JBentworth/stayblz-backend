/**
 * Claim Game board polish: horse and sire keys, Windows-1252 text, race lines,
 * and a stable sex/age label. Nothing here talks to the database.
 */
import { horseNameKey, stripHorseNameSuffixes } from "./entriesEnrich";

const WIN1252: Record<number, string> = {
  0x80: "€",
  0x82: "‚",
  0x83: "ƒ",
  0x84: "„",
  0x85: "…",
  0x86: "†",
  0x87: "‡",
  0x88: "ˆ",
  0x89: "‰",
  0x8a: "Š",
  0x8b: "‹",
  0x8c: "Œ",
  0x8e: "Ž",
  0x91: "‘",
  0x92: "’",
  0x93: "“",
  0x94: "”",
  0x95: "•",
  0x96: "–",
  0x97: "—",
  0x98: "˜",
  0x99: "™",
  0x9a: "š",
  0x9b: "›",
  0x9c: "œ",
  0x9e: "ž",
  0x9f: "Ÿ",
};

const MOJIBAKE: Array<[RegExp, string]> = [
  [/â‚¬/g, "€"],
  [/Ã©/g, "é"],
  [/Ã¨/g, "è"],
  [/Ã /g, "à"],
  [/Ã¡/g, "á"],
  [/Ã¢/g, "â"],
  [/Ãª/g, "ê"],
  [/Ã«/g, "ë"],
  [/Ã®/g, "î"],
  [/Ã¯/g, "ï"],
  [/Ã´/g, "ô"],
  [/Ã¶/g, "ö"],
  [/Ã¹/g, "ù"],
  [/Ã»/g, "û"],
  [/Ã¼/g, "ü"],
  [/Ã§/g, "ç"],
  [/Ã±/g, "ñ"],
  [/â€™/g, "’"],
  [/â€˜/g, "‘"],
  [/â€œ/g, "“"],
  [/â€\u009d/g, "”"],
  [/â€“/g, "–"],
  [/â€”/g, "—"],
];

/** Decode Windows-1252 C1 bytes and common UTF-8 mojibake. Blank stays blank. */
export function sanitizeClaimText(value: unknown): string | null {
  if (value == null) return null;
  let text = String(value);
  if (!text) return null;
  text = text.replace(/[\u0080-\u009f]/g, (char) => WIN1252[char.charCodeAt(0)] ?? "");
  for (const [pattern, replacement] of MOJIBAKE) text = text.replace(pattern, replacement);
  text = text.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim();
  return text || null;
}

export function claimHorseToken(name: string) {
  return horseNameKey(sanitizeClaimText(name) ?? name);
}

export function displayHorseName(name: string) {
  const clean = sanitizeClaimText(name) ?? name.trim();
  return stripHorseNameSuffixes(clean) || clean;
}

export function sireNameKey(name: string) {
  return horseNameKey(sanitizeClaimText(name) ?? name);
}

function sireDisplayScore(name: string) {
  const clean = sanitizeClaimText(name) ?? name.trim();
  const stripped = stripHorseNameSuffixes(clean);
  let score = 0;
  if (stripped === clean) score += 4;
  if (/['’]/.test(stripped)) score += 2;
  score += Math.min(stripped.length, 40) / 100;
  return score;
}

/** One display spelling for a sire, preferring the form without a country suffix. */
export function canonicalSireName(names: string[]) {
  const cleaned = names.map((name) => sanitizeClaimText(name) ?? name.trim()).filter(Boolean);
  if (!cleaned.length) return "";
  return cleaned.slice().sort((left, right) => sireDisplayScore(right) - sireDisplayScore(left) || left.localeCompare(right))[0]!;
}

function foldRacePart(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Drop repeated race-type or condition phrases such as CLAIMING / CLAIMING. */
export function collapseRaceText(value: unknown): string | null {
  const text = sanitizeClaimText(value);
  if (!text) return null;
  const parts = text.split(/\s*(?:\/|\||;|\u00b7)\s*/).map((part) => part.trim()).filter(Boolean);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const part of parts.length ? parts : [text]) {
    const key = foldRacePart(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(part);
  }
  let joined = kept.join(" / ");
  const words = joined.split(/\s+/);
  if (words.length >= 4 && words.length % 2 === 0) {
    const half = words.length / 2;
    const left = words.slice(0, half).join(" ");
    const right = words.slice(half).join(" ");
    if (foldRacePart(left) && foldRacePart(left) === foldRacePart(right)) joined = left;
  }
  const doubled = joined.match(/^(.{8,}?)\s+\1$/i);
  if (doubled) joined = doubled[1]!;
  return joined || null;
}

export function distinctRaceConditions(raceType: string | null, raceConditions: string | null) {
  const type = collapseRaceText(raceType);
  const conditions = collapseRaceText(raceConditions);
  if (!conditions) return { raceType: type, raceConditions: type };
  if (!type) return { raceType: conditions, raceConditions: conditions };
  if (foldRacePart(type) === foldRacePart(conditions)) return { raceType: type, raceConditions: type };
  if (foldRacePart(conditions).includes(foldRacePart(type))) return { raceType: type, raceConditions: conditions };
  if (foldRacePart(type).includes(foldRacePart(conditions))) return { raceType: type, raceConditions: type };
  return { raceType: type, raceConditions: conditions };
}

function sexKind(sex: string | null | undefined) {
  const value = String(sex ?? "").trim().toLowerCase();
  if (!value) return null;
  if (/\bgelding\b/.test(value) || value === "g") return "gelding";
  if (/\bridgling\b/.test(value) || value === "r") return "ridgling";
  if (/\bfilly\b/.test(value) || value === "f") return "female";
  if (/\bmare\b/.test(value) || value === "m") return "female";
  if (/\bcolt\b/.test(value) || value === "c") return "male";
  if (/\bhorse\b/.test(value) || /\bentire\b/.test(value) || value === "h") return "male";
  return null;
}

/** Filly/colt through age 4, mare/horse from age 5. Geldings and ridglings stay put. */
export function stableHorseSex(sex: string | null | undefined, age: number | null | undefined) {
  const kind = sexKind(sex);
  if (!kind) return sex?.trim() || null;
  if (kind === "gelding") return "gelding";
  if (kind === "ridgling") return "ridgling";
  const years = age != null && Number.isInteger(age) && age >= 1 && age <= 30 ? age : null;
  if (kind === "female") {
    if (years != null && years >= 5) return "mare";
    if (years != null && years <= 4) return "filly";
    return /\bmare\b/.test(String(sex ?? "").toLowerCase()) ? "mare" : "filly";
  }
  if (years != null && years >= 5) return "horse";
  if (years != null && years <= 4) return "colt";
  return /\bcolt\b/.test(String(sex ?? "").toLowerCase()) ? "colt" : "horse";
}

export function horseSexLabel(sex: string | null | undefined, age: number | null | undefined) {
  const stable = stableHorseSex(sex, age);
  if (!stable) return null;
  if (stable === "gelding") return "Gelding";
  if (stable === "ridgling") return "Ridgling";
  if (stable === "filly") return "Filly";
  if (stable === "mare") return "Mare";
  if (stable === "colt") return "Colt";
  if (stable === "horse") return "Horse";
  return stable;
}

export function horseSexAgeLabel(sex: string | null | undefined, age: number | null | undefined) {
  const label = horseSexLabel(sex, age);
  if (!label) return age != null ? `${age}yo` : null;
  if (age == null) return label;
  return `${label} — ${age}yo`;
}

export function entryRichness(entry: {
  sire?: string | null;
  dam?: string | null;
  damSire?: string | null;
  sex?: string | null;
  age?: number | null;
  trainer?: string | null;
  jockey?: string | null;
  owner?: string | null;
  claimingPrice?: number | null;
  purse?: number | null;
  ownBlackTypeText?: string | null;
  damBlackTypeText?: string | null;
  raceType?: string | null;
  raceConditions?: string | null;
  postTime?: string | null;
  pedigree?: string | null;
}) {
  const fields = [
    entry.sire,
    entry.dam,
    entry.damSire,
    entry.sex,
    entry.age,
    entry.trainer,
    entry.jockey,
    entry.owner,
    entry.claimingPrice,
    entry.purse,
    entry.ownBlackTypeText,
    entry.damBlackTypeText,
    entry.raceType,
    entry.raceConditions,
    entry.postTime,
    entry.pedigree,
  ];
  return fields.filter((value) => value != null && value !== "").length;
}
