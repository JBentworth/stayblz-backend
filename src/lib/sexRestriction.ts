/**
 * Canonical race sex restriction for Entries & Results cards.
 * Reads fields already on the race row. Nothing here is guessed from the runners.
 *
 * "Open" is returned only when the race data itself shows an unrestricted field
 * (an explicit open code, or conditions/restrictions text with no female or male
 * limit). A row with no sex or conditions data stays null.
 */

export const SEX_RESTRICTIONS = [
  "Fillies & Mares",
  "Fillies",
  "Mares",
  "Colts & Geldings",
  "Colts",
  "Open",
] as const;

export type SexRestriction = (typeof SEX_RESTRICTIONS)[number];

const CANONICAL = new Set<string>(SEX_RESTRICTIONS);

const DEDICATED_KEYS = [
  "sexRestriction",
  "sex_restriction",
  "sexRest",
  "sex_rest",
  "ageSexRestriction",
  "age_sex_restriction",
  "restrictions",
  "eligibility",
] as const;

const CONDITION_KEYS = ["conditions", "raceConditions", "race_conditions", "conditionBook"] as const;

const TEXT_KEYS = ["raceClass", "race_class", "name", "raceName", "race_name", "type", "raceType", "race_type"] as const;

const MAX_TEXT = 400;

function textOf(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).slice(0, MAX_TEXT).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
}

function compactCode(value: string) {
  return value.toUpperCase().replace(/[^A-Z0-9&/]/g, "");
}

/** Whole-field Equibase / PP codes. Single letters are codes only when the field is that letter. */
function fromCode(raw: string): SexRestriction | null {
  const compact = compactCode(raw);
  if (!compact) return null;
  if (compact === "F&M" || compact === "FM" || compact === "F/M" || compact === "FANDM" || compact === "FILLIES&MARES" || compact === "FILLIESANDMARES") {
    return "Fillies & Mares";
  }
  if (compact === "C&G" || compact === "CG" || compact === "C/G" || compact === "CANDG" || compact === "COLTS&GELDINGS" || compact === "COLTSANDGELDINGS") {
    return "Colts & Geldings";
  }
  if (compact === "F" || compact === "FILLY" || compact === "FILLIES") return "Fillies";
  if (compact === "M" || compact === "MARE" || compact === "MARES") return "Mares";
  if (compact === "C" || compact === "COLT" || compact === "COLTS") return "Colts";
  if (compact === "O" || compact === "OPEN" || compact === "UNRESTRICTED") return "Open";
  return null;
}

function fromText(raw: string): SexRestriction | null {
  const t = raw.toLowerCase();
  if (/\/\s*fillies?\b/.test(t) && /\bopen\b/.test(t)) return null;
  if (/\bfillies?\s*(?:&|and)\s*mares?\b|\bf\s*&\s*m\b|\bf\s*\/\s*m\b|\bf&m\b/.test(t)) return "Fillies & Mares";
  if (/\bcolts?\s*(?:&|and)\s*geldings?\b|\bc\s*&\s*g\b|\bc\s*\/\s*g\b|\bc&g\b/.test(t)) return "Colts & Geldings";
  if (/\boaks\b/.test(t) || (/\bfillies?\b/.test(t) && !/\bmares?\b/.test(t))) return "Fillies";
  if (/\b[2-9]\s*(?:yo|y\.o\.)\+?\s+f\b/.test(t) && !/\bm\b/.test(t)) return "Fillies";
  if (/\bmares?\b/.test(t) && !/\b(?:colts?|geldings?|fillies?|horses)\b/.test(t)) return "Mares";
  if (/\b[2-9]\s*(?:yo|y\.o\.)\+?\s+m\b/.test(t) && !/\bf\b/.test(t)) return "Mares";
  if (/\bcolts?\b/.test(t) && !/\bgeldings?\b/.test(t)) return "Colts";
  if (/\b[2-9]\s*(?:yo|y\.o\.)\+?\s+c\b/.test(t) && !/\bg\b/.test(t)) return "Colts";
  if (/\bopen\b|\bunrestricted\b|\bno sex restriction\b/.test(t)) return "Open";
  return null;
}

function fromValue(raw: string): SexRestriction | null {
  return fromCode(raw) ?? fromText(raw);
}

function readKeys(race: Record<string, unknown>, keys: readonly string[]) {
  const found: string[] = [];
  for (const key of keys) {
    const raw = textOf(race[key]);
    if (raw) found.push(raw);
  }
  return found;
}

/**
 * Canonical sex restriction for one race-list item.
 * Dedicated restriction fields win, then conditions text, then a restriction named
 * in the class or race name. Class or name alone never becomes "Open".
 */
export function sexRestrictionOf(race: unknown): SexRestriction | null {
  if (!race || typeof race !== "object") return null;
  const row = race as Record<string, unknown>;
  if (typeof row.sexRestriction === "string" && CANONICAL.has(row.sexRestriction)) return row.sexRestriction as SexRestriction;

  for (const raw of readKeys(row, DEDICATED_KEYS)) {
    const found = fromValue(raw);
    if (found) return found;
    return "Open";
  }

  const conditions = readKeys(row, CONDITION_KEYS);
  for (const raw of conditions) {
    const found = fromValue(raw);
    if (found) return found;
  }
  if (conditions.length) return "Open";

  for (const raw of readKeys(row, TEXT_KEYS)) {
    const found = fromText(raw);
    if (found && found !== "Open") return found;
  }
  return null;
}

/** Copy a race-list item and set the canonical `sexRestriction` field. Existing fields stay. */
export function withSexRestriction<T extends Record<string, unknown>>(race: T): T & { sexRestriction: SexRestriction | null } {
  return { ...race, sexRestriction: sexRestrictionOf(race) };
}

/** Stamp `sexRestriction` on every race of every meeting. */
export function stampMeetingSexRestrictions<T extends { races?: unknown }>(meetings: T[]): T[] {
  return meetings.map((meeting) => {
    if (!Array.isArray(meeting.races)) return meeting;
    return {
      ...meeting,
      races: meeting.races.map((race) => (race && typeof race === "object" ? withSexRestriction(race as Record<string, unknown>) : race)),
    };
  });
}
