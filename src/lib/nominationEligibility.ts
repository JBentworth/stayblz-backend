/**
 * Suggestions use facts already stored on the horse, plus a confirmed catalog hip when the horse
 * row is blank. A race is eligible only when every rule that is set was checked and passed.
 */

export const DISCLAIMER = "As published, verify with the track.";

export const SEXES = ["colt", "filly", "mare", "stallion", "gelding", "ridgling"] as const;
export type Breed = "quarter_horse" | "thoroughbred";

const STATE_NAMES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
  connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID",
  illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA",
  maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
  mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
  tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA",
  "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};
const STATE_CODES = new Set(Object.values(STATE_NAMES));

export type HorseFacts = {
  id: string;
  name: string;
  breed: Breed | "other" | null;
  sex: string;
  foaledYear: number | null;
  sire: string;
  dam: string;
  stateBred: string | null;
  stateConflict: boolean;
  inFoalTo: string | null;
  coverDate: string | null;
  inFoalConflict: boolean;
  coverConflict: boolean;
};

export type RaceRules = {
  year: number;
  eligibilityBreed: Breed | null;
  eligibilitySexes: string[];
  foalYearMin: number | null;
  foalYearMax: number | null;
  ageMin: number | null;
  ageMax: number | null;
  stateBred: string | null;
  requiredSire: string;
  requiresSireNomination: boolean;
  nominatesUnborn: boolean;
};

export type Reason = { text: string; field?: string; href?: string };
export type Bucket = "eligible" | "unknown" | "ineligible";

export function nameKey(value: string) {
  return value.replace(/\s*\([A-Za-z]{2,3}\)\s*$/, "").replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase();
}

export function namesMatch(a: string, b: string) {
  const left = nameKey(a);
  const right = nameKey(b);
  return !!left && left === right;
}

export function readBreed(value: string): Breed | "other" | null {
  const key = value.toLowerCase().replace(/[^a-z]/g, "");
  if (!key) return null;
  if (key === "qh" || key === "quarterhorse" || key === "americanquarterhorse" || key.includes("quarterhorse")) return "quarter_horse";
  if (key === "tb" || key === "thoroughbred" || key === "thoroughbreds") return "thoroughbred";
  return "other";
}

export function readSex(value: string) {
  const key = value.trim().toLowerCase();
  if ((SEXES as readonly string[]).includes(key)) return key;
  if (key === "c") return "colt";
  if (key === "f") return "filly";
  if (key === "m") return "mare";
  if (key === "g") return "gelding";
  if (key === "r") return "ridgling";
  if (key === "s" || key === "h" || key === "horse") return "stallion";
  return "";
}

/** A US state code, or null when the text is not one we can match. */
export function stateCode(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]{2}$/.test(trimmed) && STATE_CODES.has(trimmed.toUpperCase())) return trimmed.toUpperCase();
  const named = trimmed.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ");
  return STATE_NAMES[named] ?? null;
}

/** The display name for a two-letter code this list knows. */
export function stateName(code: string): string {
  const upper = code.trim().toUpperCase();
  for (const [name, value] of Object.entries(STATE_NAMES)) {
    if (value === upper) return name.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  }
  return upper;
}

export function daysUntil(today: string, dueOn: string) {
  const start = Date.parse(`${today}T12:00:00Z`);
  const end = Date.parse(`${dueOn}T12:00:00Z`);
  return Math.round((end - start) / 86_400_000);
}

export function deadlineReason(today: string, dueOn: string | null): Reason | null {
  if (!dueOn || dueOn < today) return null;
  const days = daysUntil(today, dueOn);
  const text = days === 0 ? "Open deadline today" : days === 1 ? "Open deadline in 1 day" : `Open deadline in ${days} days`;
  return { text };
}

export type ExpectedFoal = {
  label: string;
  damName: string;
  foalYear: number;
  coveringStallion: string;
  facts: HorseFacts;
};

/** Cover year plus one. No year is invented when the cover date is missing. */
export function expectedFoal(mare: HorseFacts): ExpectedFoal | null {
  if (mare.sex !== "mare" && mare.sex !== "filly") return null;
  if (mare.inFoalConflict || mare.coverConflict || !mare.inFoalTo || !mare.coverDate || !/^\d{4}-\d{2}-\d{2}$/.test(mare.coverDate)) return null;
  const foalYear = Number(mare.coverDate.slice(0, 4)) + 1;
  if (foalYear < 1980 || foalYear > 2100) return null;
  const label = `${mare.name} ${foalYear} foal`;
  return {
    label,
    damName: mare.name,
    foalYear,
    coveringStallion: mare.inFoalTo,
    facts: {
      id: mare.id,
      name: label,
      breed: mare.breed,
      sex: "",
      foaledYear: foalYear,
      sire: mare.inFoalTo,
      dam: mare.name,
      stateBred: null,
      stateConflict: false,
      inFoalTo: null,
      coverDate: null,
      inFoalConflict: false,
      coverConflict: false,
    },
  };
}

export function foalGaps(mare: HorseFacts, href: string): Reason[] {
  if (mare.sex !== "mare" && mare.sex !== "filly") return [];
  if (mare.inFoalConflict) {
    return [{ text: "In-foal records disagree, so foal-crop races stay off this list", field: "inFoal", href }];
  }
  if (mare.inFoalTo && mare.coverConflict) {
    return [{ text: "Cover dates disagree, so foal-crop races stay off this list", field: "coverDate", href }];
  }
  if (mare.inFoalTo && !mare.coverDate) {
    return [{ text: "Add a cover date to check the foal crop", field: "coverDate", href }];
  }
  if (!mare.inFoalTo) {
    return [{ text: "In-foal status is not on file, so foal-crop races stay off this list", field: "inFoal", href }];
  }
  return [];
}

const MATURE_SEX = new Set(["stallion", "mare", "gelding", "ridgling"]);

/** A futurity is a 2-year-old race unless the published row already gives an age or a foal year. */
export function isFuturityName(name: string) {
  return /\bfuturit/i.test(name);
}

export function isTwoYearOldRace(rules: RaceRules) {
  if (rules.ageMin === 2 && rules.ageMax === 2) return true;
  return (
    rules.foalYearMin != null &&
    rules.foalYearMin === rules.foalYearMax &&
    rules.year - rules.foalYearMin === 2
  );
}

/**
 * A futurity with no age and no foal year is judged as a 2-year-old race.
 * A race that nominates an unborn foal keeps its own rules. Explicit ages are not replaced.
 */
export function withFuturityAge(rules: RaceRules, raceName: string): RaceRules {
  if (!isFuturityName(raceName) || rules.nominatesUnborn) return rules;
  if (rules.ageMin != null || rules.ageMax != null || rules.foalYearMin != null || rules.foalYearMax != null) return rules;
  return { ...rules, ageMin: 2, ageMax: 2 };
}

function hasRules(rules: RaceRules) {
  return !!(
    rules.eligibilityBreed ||
    rules.eligibilitySexes.length ||
    rules.foalYearMin != null ||
    rules.foalYearMax != null ||
    rules.ageMin != null ||
    rules.ageMax != null ||
    rules.stateBred ||
    rules.requiredSire ||
    rules.requiresSireNomination
  );
}

function ageText(foaled: number, age: number) {
  if (age === 0) return `Foaled ${foaled} -> foal of that year`;
  if (age === 1) return `Foaled ${foaled} -> yearling race`;
  return `Foaled ${foaled} -> ${age}-year-old race`;
}

/**
 * Judge one subject against one race. `unborn` changes the wording when sex or foaling state is unknown.
 * `sireNominated` is true only when the viewer can already see a pointed nomination whose horse name matches the sire.
 */
export function judge(
  facts: HorseFacts,
  rules: RaceRules,
  href: string,
  sireNominated: boolean,
  unborn = false,
): { bucket: Bucket; reasons: Reason[] } {
  if (!hasRules(rules)) {
    return { bucket: "unknown", reasons: [{ text: "Eligibility is not on file for this race." }] };
  }
  const reasons: Reason[] = [];
  let failed = false;
  const miss = (text: string, field: string) => reasons.push({ text, field, href });
  const ok = (text: string) => reasons.push({ text });

  if (rules.eligibilityBreed) {
    if (!facts.breed) miss("Add breed to check eligibility", "breed");
    else if (facts.breed !== rules.eligibilityBreed) failed = true;
    else ok(rules.eligibilityBreed === "quarter_horse" ? "Breed is Quarter Horse" : "Breed is Thoroughbred");
  }
  if (!failed && rules.eligibilitySexes.length) {
    if (!facts.sex) miss(unborn ? "Sex is not known for this foal" : "Add sex to check eligibility", "sex");
    else if (!rules.eligibilitySexes.includes(facts.sex)) failed = true;
    else ok(`Sex is ${facts.sex}`);
  }
  if (!failed && (rules.foalYearMin != null || rules.foalYearMax != null)) {
    if (facts.foaledYear == null) miss(unborn ? "Foal year is not known for this foal" : "Add foaling year to check eligibility", "foaledYear");
    else if (
      (rules.foalYearMin != null && facts.foaledYear < rules.foalYearMin) ||
      (rules.foalYearMax != null && facts.foaledYear > rules.foalYearMax)
    ) failed = true;
    else {
      const crop = rules.foalYearMin != null && rules.foalYearMin === rules.foalYearMax
        ? String(rules.foalYearMin)
        : `${rules.foalYearMin ?? ""}${rules.foalYearMin != null && rules.foalYearMax != null ? "-" : ""}${rules.foalYearMax ?? ""}`;
      ok(`Foaled ${facts.foaledYear} -> ${crop} crop`);
    }
  }
  if (!failed && (rules.ageMin != null || rules.ageMax != null)) {
    if (facts.foaledYear == null) miss("Add foaling year to check eligibility", "foaledYear");
    else {
      const age = rules.year - facts.foaledYear;
      if (age < 0 || (rules.ageMin != null && age < rules.ageMin) || (rules.ageMax != null && age > rules.ageMax)) failed = true;
      else if (rules.ageMin != null && rules.ageMin === rules.ageMax) ok(ageText(facts.foaledYear, age));
      else ok(`Foaled ${facts.foaledYear} -> age ${age} is inside ${rules.ageMin ?? 0}-${rules.ageMax ?? ""}`);
    }
  }
  if (!failed && rules.stateBred) {
    if (facts.stateConflict) miss("Foaling state differs across linked records", "stateBred");
    else if (!facts.stateBred) miss(unborn ? "Add foaling state to check eligibility" : "Add foaling state to check eligibility", "stateBred");
    else if (facts.stateBred !== rules.stateBred) failed = true;
    else ok(`State-bred ${facts.stateBred}`);
  }
  if (!failed && rules.requiredSire) {
    if (!facts.sire) miss("Add the sire to check eligibility", "sire");
    else if (!namesMatch(facts.sire, rules.requiredSire)) failed = true;
    else ok(`By ${facts.sire}`);
  }
  if (!failed && isTwoYearOldRace(rules) && !rules.eligibilitySexes.length && MATURE_SEX.has(facts.sex)) {
    failed = true;
  }
  if (!failed && rules.requiresSireNomination) {
    if (!facts.sire) miss("Add the sire to check eligibility", "sire");
    else if (!sireNominated) miss("Sire nomination is not on file", "sireNomination");
    else ok("Sire is nominated");
  }
  if (failed) return { bucket: "ineligible", reasons: [] };
  if (reasons.some((reason) => reason.field)) return { bucket: "unknown", reasons };
  return { bucket: "eligible", reasons };
}

/** A race whose deadlines are for a crop, including one that nominates a foal before it is born. */
export function isFoalCrop(rules: RaceRules, deadlines: { appliesTo: string; foalCropYear: number | null }[]) {
  return rules.nominatesUnborn || rules.foalYearMin != null || rules.foalYearMax != null || deadlines.some((row) => row.appliesTo === "foal_crop" || row.foalCropYear != null);
}
