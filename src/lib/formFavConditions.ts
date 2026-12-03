/**
 * What a race's conditions are, read from FormFav's class text and the horses entered (Stayblz Data → a race).
 *
 * FormFav has no fields for a claiming price, ages or sex. Its class text carries them for some US/Canada races
 * (checked on 30 days, 2026-12-03):
 *   "CLAIMING $5,000" · "CLAIMING $10,000 – $8,000" · "MAIDEN CLAIMING $25,000" (most claiming races until
 *   2026-11-20, none since 2026-11-23) · "3YO+ CLM FM" · "2YO MDN CLM F" · "2YO CLM CG" (finished races
 *   only, at some tracks; CG = colts and geldings, 3 races in 30 days).
 * Harness racing has codes of its own ("NW2500L4", "15000CLNW2"), shown as they are. Only a clear price is read from them
 * (4 to 6 digits right before CL: 114 of 285 claiming races in 30 days; "WO1-4/22CL" isn't clear), and who the race is
 * for from FormFav's race name ("Western Fair F&M Claiming Pace Ms", "E&G" = entires and geldings).
 * Prices are in the track's own currency here; lib/cadRate.ts turns Canadian dollars into US dollars for the API.
 * Where a track's entry sheet was read (lib/trackSheets.ts), its price, purse, sex and ages win: it is the original.
 * A runner's `claim` in FormFav is the apprentice jockey's weight allowance, NOT a claiming price: never use it here.
 */

export interface Money {
  min: number;
  max: number;
  /** Set by lib/cadRate.ts. original: what it is in Canadian dollars. currency: not converted (there was no rate). */
  original?: { min: number; max: number };
  currency?: "CAD";
}
export interface ClaimPrice extends Money {
  /** claiming: every horse in the race runs for a price in this range. optional: only horses entered for the tag. */
  kind: "claiming" | "optional";
}
export interface RaceConditions {
  /** "Maiden claiming", "Allowance optional claiming", "Grade 1 stakes" …, or null when FormFav gives no class. */
  type: string | null;
  /** Horses can be claimed (bought) out of this race: all of them, or with "optional" only those entered for a price. */
  claiming: "all" | "optional" | null;
  claim: ClaimPrice | null;
  /** Who says the price: FormFav's class text, or the track's entry sheet. */
  priceFrom: "formfav" | "track" | null;
  purse: Money | null;
  /** A starter allowance's limit ("has started for $5,000 or less"): who may enter, not a price to buy a horse. */
  starterLimit: Money | null;
  /** listed: in FormFav's text or the track's sheet. entries: read from the horses entered. */
  ages: { label: string; from: "listed" | "entries" } | null;
  /**
   * Who it's for. listed: in FormFav's text. entries: every horse entered is female, which in practice means a race for
   * fillies and mares (41 of 41 checked). field: only describes who is entered (the race may be open to others).
   */
  sex: { label: string; from: "listed" | "entries" | "field" } | null;
}

const MONEY = /\$\s*(\d[\d,]*)(?:\s*[-–—]\s*\$?\s*(\d[\d,]*))?/;
const AGES = /\b(\d{1,2})(?:\s*-\s*(\d{1,2}))?\s*YO(\s*\+)?/i;
const SEX = /\s(FM|F&M|F|CG|C&G)$/i;
const SEX_NAMES: Record<string, string> = { F: "Fillies", FM: "Fillies & mares", CG: "Colts & geldings" };
const amount = (s: string) => Number(s.replace(/,/g, ""));

/** FormFav's short class words. */
const WORDS: Record<string, string> = {
  MDN: "maiden",
  MCL: "maiden claiming",
  MSW: "maiden special weight",
  CLM: "claiming",
  OCLM: "optional claiming",
  ALLOW: "allowance",
  ALW: "allowance",
  HCP: "handicap",
  COND: "conditions",
  LR: "listed stakes",
  G1: "grade 1 stakes",
  G2: "grade 2 stakes",
  G3: "grade 3 stakes",
};
/** Words of a plain race type; any other word makes it a race's name ("Clark", "New Mexico Classic Derby"). */
const PLAIN = new Set(
  "maiden claiming optional allowance starter special weight handicap conditions ratings open trials futurity derby listed grade 1 2 3 stakes stake".split(" "),
);
const sentence = (s: string) => s.replace(/^./, (c) => c.toUpperCase());

/** The class text without its price, ages and sex, in plain words. */
function typeOf(text: string): string | null {
  const bare = text
    .replace(MONEY, " ")
    .replace(AGES, " ")
    .replace(/[,\s]+$/, "")
    .replace(SEX, "")
    .replace(/[,\s]+/g, " ")
    .trim();
  if (!bare) return null;
  const words = bare
    .replace(/\bS\. (?=STAKES?$)/i, "")
    .split(" ")
    .map((w) => WORDS[w.toUpperCase()] ?? w.toLowerCase())
    .join(" ");
  return words.split(" ").every((w) => PLAIN.has(w)) ? sentence(words) : words.replace(/(^|[\s/-])\p{L}/gu, (m) => m.toUpperCase());
}

const HARNESS_PRICE = /(?<!\d)(\d{4,6})CL/;
const HARNESS_CLAIMING = /\bclaiming\b/i;
/** The claiming price in a class text, or null (also for a starter allowance, whose amount isn't a price). */
export function claimPrice(raceClass: string | null | undefined, code = "gallops"): ClaimPrice | null {
  const text = raceClass ?? "";
  if (code === "harness") {
    const price = Number(HARNESS_PRICE.exec(text)?.[1] ?? 0);
    return price > 0 ? { min: price, max: price, kind: "claiming" } : null;
  }
  const kind = claimingKind(text);
  const m = kind && MONEY.exec(text);
  if (!m) return null;
  const a = amount(m[1]);
  const b = m[2] ? amount(m[2]) : a;
  if (!(a > 0) || !(b > 0)) return null;
  return { min: Math.min(a, b), max: Math.max(a, b), kind: kind === "all" ? "claiming" : "optional" };
}
function claimingKind(text: string): RaceConditions["claiming"] {
  if (/optional\s+claim|\bO\s?CLM\b/i.test(text)) return "optional";
  return /\bclaim|\bCLM\b|\bMCL\b/i.test(text) ? "all" : null;
}
/** "Claiming pace" from "Western Fair E&G Claiming Pace Ms". */
const HARNESS_KIND = /\b((?:(?:claiming|open|preferred|handicap|allowance)\s+)*(?:pace|trot))\b/i;
/** Harness codes that only say who it's for or the price, which are shown on their own. */
const HARNESS_SAID = /^(?:\d*YO )?(?:G|FM)?$|^(?:FM)?\d{4,6}CLM?$/;
/** "Claiming", "Maiden claiming" … for a race in a list (its class, else its name). Other harness codes stay as they are. */
export function raceType(raceClass: string | null | undefined, raceName?: string | null, code = "gallops"): string | null {
  const [text, name] = [(raceClass ?? "").trim(), (raceName ?? "").trim()];
  if (code === "gallops") return typeOf(text) || name || null;
  const kind = HARNESS_SAID.test(text) ? HARNESS_KIND.exec(name)?.[1] : null;
  return kind ? sentence(kind.toLowerCase()) : text || name || null;
}

export interface Entrant {
  sex?: string | null;
  age?: number | null;
}
const isFemale = (s: string) => /^(filly|mare|f|m)$/i.test(s.trim());
const MALES: [RegExp, string][] = [
  [/^(colt|c)$/i, "colts"],
  [/^(gelding|g)$/i, "geldings"],
  [/^(horse|stallion|h)$/i, "horses"],
  [/^(ridgling|rig|r)$/i, "ridglings"],
];
const joined = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} & ${words.at(-1)}`);

function sexOf(text: string, field: Entrant[]): RaceConditions["sex"] {
  const listed = SEX.exec(text.replace(MONEY, " ").replace(/[,\s]+$/, ""));
  if (listed) return { label: SEX_NAMES[listed[1].toUpperCase().replace("&", "")], from: "listed" };
  const sexes = field.map((r) => r.sex ?? "");
  // Not enough to go on: someone's sex is missing, or hardly any horses are entered yet.
  if (sexes.length < 3 || sexes.some((s) => !s)) return null;
  const females = sexes.filter(isFemale).length;
  if (females === sexes.length) return { label: "Fillies & mares", from: "entries" };
  if (females) return { label: `Mixed field: ${females} female, ${sexes.length - females} male`, from: "field" };
  const kinds = MALES.filter(([re]) => sexes.some((s) => re.test(s.trim()))).map(([, word]) => word);
  return kinds.length ? { label: `${sentence(joined(kinds))} entered`, from: "field" } : null;
}

function agesOf(text: string, field: Entrant[]): RaceConditions["ages"] {
  const m = AGES.exec(text);
  if (m) return { label: m[3] ? `${m[1]} & up` : m[2] ? `${m[1]} to ${m[2]}` : `${m[1]}-year-olds`, from: "listed" };
  const ages = field.map((r) => r.age).filter((a): a is number => typeof a === "number" && a > 0);
  if (ages.length < 3 || ages.length < field.length) return null;
  const [lo, hi] = [Math.min(...ages), Math.max(...ages)];
  return { label: lo === hi ? `${lo}-year-olds entered` : `${lo} to ${hi} entered`, from: "entries" };
}

/** What lib/trackSheets.ts read for the race. */
export interface SheetConditions {
  claim: ClaimPrice | null;
  purse: number | null;
  sex: string | null;
  ages: string | null;
}
const one = (n: number): Money => ({ min: n, max: n });

/** `field`: every horse on the card (scratched ones too: they were entered under the same conditions). */
export function raceConditions(
  race: { raceClass?: string | null; raceName?: string | null },
  field: Entrant[] = [],
  code = "gallops",
  sheet: SheetConditions | null = null,
): RaceConditions {
  if (code === "harness") return harnessConditions(race, field);
  const text = code === "gallops" ? (race.raceClass ?? "").trim() || (race.raceName ?? "").trim() : "";
  const listed = claimingKind(text);
  const money = MONEY.exec(text);
  const claim = sheet?.claim ?? claimPrice(text);
  return {
    type: raceType(race.raceClass, race.raceName, code),
    claiming: listed ?? (claim ? (claim.kind === "optional" ? "optional" : "all") : null),
    claim,
    priceFrom: claim && (sheet?.claim ? "track" : "formfav"),
    purse: sheet?.purse ? one(sheet.purse) : null,
    starterLimit: !listed && /\bstarter\b/i.test(text) && money ? one(amount(money[1])) : null,
    ages: sheet?.ages ? { label: sheet.ages, from: "listed" } : agesOf(text, field),
    sex: sheet?.sex ? { label: sheet.sex, from: "listed" } : sexOf(text, field),
  };
}
const HARNESS_SEX: [RegExp, string][] = [
  [/\bF&M\b|^FM/, "Fillies & mares"],
  [/\bE&G\b/, "Colts, horses & geldings"], // entires and geldings
  [/\bH&G\b/, "Horses & geldings"],
  [/\bC&G\b/, "Colts & geldings"],
  [/\bfillies\b/i, "Fillies"],
];
function harnessConditions(race: { raceClass?: string | null; raceName?: string | null }, field: Entrant[]): RaceConditions {
  const [text, name] = [(race.raceClass ?? "").trim(), (race.raceName ?? "").trim()];
  const claim = claimPrice(text, "harness");
  const sex = HARNESS_SEX.find(([re]) => re.test(name) || re.test(text))?.[1];
  return {
    type: raceType(text, name, "harness"),
    claiming: claim || HARNESS_CLAIMING.test(name) ? "all" : null,
    claim,
    priceFrom: claim && "formfav",
    purse: null,
    starterLimit: null,
    ages: AGES.test(name) ? agesOf(name, []) : agesOf(text, []),
    sex: sex ? { label: sex, from: "listed" } : sexOf("", field),
  };
}
