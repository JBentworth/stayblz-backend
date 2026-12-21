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
  name?: string;
  note?: string;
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

export type SexRule = "open" | "female" | "filly" | "mare" | "male" | "colt" | "gelding" | "two_division";

/** What a race asks for. Structured age, sex, breed, and state win. The name and conditions fill the gaps. */
export type DescribedRace = {
  breed: Breed | null;
  ageMin: number | null;
  ageMax: number | null;
  sex: SexRule;
  state: string | null;
  stateUnspecified: boolean;
  summary: string;
};

export type Reason = { text: string; field?: string; href?: string };
export type Bucket = "eligible" | "unknown" | "ineligible";

export function nameKey(value: string) {
  let end = value.length;
  while (end > 0 && /\s/.test(value[end - 1]!)) end--;
  let cut = value;
  if (end > 0 && value[end - 1] === ")") {
    let i = end - 2;
    let letters = 0;
    while (i >= 0 && /[A-Za-z]/.test(value[i]!)) {
      letters++;
      i--;
    }
    if (letters >= 2 && letters <= 3 && i >= 0 && value[i] === "(") {
      while (i > 0 && /\s/.test(value[i - 1]!)) i--;
      cut = value.slice(0, i);
    }
  }
  let out = "";
  let pendingSpace = false;
  for (const ch of cut) {
    if (/[A-Za-z0-9]/.test(ch)) {
      if (pendingSpace && out) out += " ";
      pendingSpace = false;
      out += ch.toLowerCase();
    } else {
      pendingSpace = true;
    }
  }
  return out;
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

const STATE_CHECK = "Check state-bred eligibility";

function parseAge(text: string): { min: number; max: number | null } | null {
  const t = text.toLowerCase();
  if (/\b4\s*(?:&|and)\s*up\b|\b4[\s-]*year[\s-]*olds?\s+(?:and|&)\s*up\b/.test(t)) return { min: 4, max: null };
  if (/\b3\s*(?:&|and)\s*up\b|\b3[\s-]*year[\s-]*olds?\s+(?:and|&)\s*up\b|\b3yo\s*(?:&|and)\s*up\b/.test(t)) return { min: 3, max: null };
  if (/\b2\s*(?:&|and)\s*up\b|\b2yo\s*(?:&|and)\s*up\b/.test(t)) return { min: 2, max: null };
  if (/\bmaturity\b/.test(t)) return { min: 4, max: null };
  if (/\boaks\b/.test(t)) return { min: 3, max: 3 };
  if (/\bfuturity\b|\bjuvenile\b|\b2yo\b|\b2[\s-]*year[\s-]*olds?\b/.test(t)) return { min: 2, max: 2 };
  if (/\bderby\b|\b3yo\b|\b3[\s-]*year[\s-]*olds?\b/.test(t)) return { min: 3, max: 3 };
  const exact = t.match(/\b([2-9])[\s-]*year[\s-]*olds?\b/);
  if (exact) return { min: Number(exact[1]), max: Number(exact[1]) };
  return null;
}

function parseSex(text: string): SexRule {
  const t = text.toLowerCase();
  if (/\/\s*fillies?\b/.test(t)) return "two_division";
  if (/\bfillies?\s*(?:&|and)\s*mares?\b|\bf\s*&\s*m\b|\bf&m\b/.test(t)) return "female";
  if (/\bcolts?\s*(?:&|and)\s*geldings?\b|\bc\s*&\s*g\b|\bc&g\b/.test(t)) return "male";
  if (/\boaks\b/.test(t) || (/\bfillies?\b/.test(t) && !/\bmares?\b/.test(t))) return "filly";
  if (/\bmares?\b/.test(t)) return "mare";
  if (/\bgeldings?\b/.test(t)) return "gelding";
  if (/\bcolts?\b/.test(t)) return "colt";
  return "open";
}

function sexesFromFields(sexes: string[]): SexRule | null {
  if (!sexes.length) return null;
  const set = new Set(sexes.map((sex) => sex.toLowerCase()));
  const female = set.has("filly") || set.has("mare");
  const male = set.has("colt") || set.has("gelding") || set.has("stallion") || set.has("horse") || set.has("ridgling");
  if (female && male) return "open";
  if (set.has("filly") && set.has("mare")) return "female";
  if (set.has("filly")) return "filly";
  if (set.has("mare")) return "mare";
  if (set.has("colt") && set.has("gelding")) return "male";
  if (set.has("gelding")) return "gelding";
  if (male) return "male";
  return "open";
}

function parseState(text: string): { state: string | null; unspecified: boolean } {
  const t = text.toLowerCase();
  if (/\blqhba\b|\blouisiana[\s-]*bred\b/.test(t)) return { state: "LA", unspecified: false };
  if (/\boqhra\b|\boklahoma[\s-]*bred\b/.test(t)) return { state: "OK", unspecified: false };
  if (/\bpcqhra\b|\bcqhra\b|\bcalifornia[\s-]*bred\b/.test(t)) return { state: "CA", unspecified: false };
  if (/\btexas[\s-]*bred\b/.test(t)) return { state: "TX", unspecified: false };
  if (/\bstate[\s-]*bred\b|\baccredited\b/.test(t)) return { state: null, unspecified: true };
  return { state: null, unspecified: false };
}

function agePhrase(min: number | null, max: number | null) {
  if (min == null && max == null) return "";
  if (min != null && max != null && min === max) return min === 2 ? "2-year-olds" : min === 3 ? "3-year-olds" : `${min}-year-olds`;
  if (min != null && max == null) return `${min} & up`;
  if (min != null && max != null) return `${min} to ${max}`;
  return max != null ? `up to ${max}` : "";
}

function sexPhrase(sex: SexRule) {
  if (sex === "filly") return "Fillies";
  if (sex === "mare") return "Mares";
  if (sex === "female") return "Fillies & Mares";
  if (sex === "male") return "Colts & Geldings";
  if (sex === "gelding") return "Geldings";
  if (sex === "colt") return "Colts";
  if (sex === "two_division") return "Open and Fillies";
  return "";
}

/** Racing age is race year minus foal year. Horses age on January 1 of the race year. */
export function racingAge(raceYear: number, foaledYear: number | null) {
  return foaledYear == null ? null : raceYear - foaledYear;
}

export function describeRace(rules: RaceRules): DescribedRace {
  const blob = `${rules.name ?? ""} ${rules.note ?? ""}`;
  let ageMin = rules.ageMin;
  let ageMax = rules.ageMax;
  if (ageMin == null && ageMax == null && (rules.foalYearMin != null || rules.foalYearMax != null)) {
    if (rules.foalYearMax != null) ageMin = rules.year - rules.foalYearMax;
    if (rules.foalYearMin != null) ageMax = rules.year - rules.foalYearMin;
  }
  if (ageMin == null && ageMax == null) {
    const parsed = parseAge(blob);
    if (parsed) {
      ageMin = parsed.min;
      ageMax = parsed.max;
    }
  }
  const sex = sexesFromFields(rules.eligibilitySexes) ?? parseSex(blob);
  let state = rules.stateBred;
  let stateUnspecified = false;
  if (!state) {
    const parsed = parseState(blob);
    state = parsed.state;
    stateUnspecified = parsed.unspecified;
  }
  const summary = [agePhrase(ageMin, ageMax), sexPhrase(sex)].filter(Boolean).join(" · ") || "Open";
  return { breed: rules.eligibilityBreed, ageMin, ageMax, sex, state, stateUnspecified, summary };
}

function female(sex: string) {
  return sex === "filly" || sex === "mare";
}

function intactMale(sex: string) {
  return sex === "colt" || sex === "stallion" || sex === "horse" || sex === "ridgling";
}

function sexFits(rule: SexRule, stored: string, age: number | null): "yes" | "no" | "missing" {
  if (rule === "open" || rule === "two_division") return stored ? "yes" : rule === "open" ? "yes" : "missing";
  if (!stored) return "missing";
  if (rule === "gelding") return stored === "gelding" ? "yes" : "no";
  if (rule === "female" || rule === "filly" || rule === "mare") {
    if (!female(stored)) return "no";
    if (rule === "female") return "yes";
    if (age == null) return "missing";
    if (rule === "filly") return age <= 4 ? "yes" : "no";
    return age >= 5 ? "yes" : "no";
  }
  if (stored === "gelding") return rule === "male" ? "yes" : "no";
  if (!intactMale(stored)) return "no";
  if (rule === "male") return "yes";
  if (age == null) return "missing";
  if (rule === "colt") return age <= 4 ? "yes" : "no";
  return "no";
}

/**
 * Judge one subject against one race. `unborn` changes the wording when sex or foaling state is unknown.
 * `sireNominated` is true only when the viewer can already see a pointed nomination whose horse name matches the sire.
 * `checkState` is a race the horse may run if the state-bred fact checks out. It is not a plain eligible.
 */
export function judge(
  facts: HorseFacts,
  rules: RaceRules,
  href: string,
  sireNominated: boolean,
  unborn = false,
): { bucket: Bucket; reasons: Reason[]; checkState: boolean; summary: string } {
  const described = describeRace(rules);
  const summary = described.summary;
  if (!described.breed) return { bucket: "ineligible", reasons: [], checkState: false, summary };
  const reasons: Reason[] = [];
  let failed = false;
  const miss = (text: string, field: string) => reasons.push({ text, field, href });
  const ok = (text: string) => reasons.push({ text });
  const age = racingAge(rules.year, facts.foaledYear);
  const ageRestricted = described.ageMin != null || described.ageMax != null;

  if (!facts.breed || facts.breed === "other") {
    return { bucket: "unknown", reasons: [{ text: "Set breed to see races", field: "breed", href }], checkState: false, summary };
  }
  if (facts.breed !== described.breed) return { bucket: "ineligible", reasons: [], checkState: false, summary };
  ok(described.breed === "quarter_horse" ? "Breed is Quarter Horse" : "Breed is Thoroughbred");

  if (!failed && ageRestricted) {
    if (age == null) miss(unborn ? "Foal year is not known for this foal" : "Add foaling year to see age-restricted races", "foaledYear");
    else if (age < 0 || (described.ageMin != null && age < described.ageMin) || (described.ageMax != null && age > described.ageMax)) failed = true;
    else if (described.ageMin != null && described.ageMin === described.ageMax) ok(ageText(facts.foaledYear as number, age));
    else ok(`Foaled ${facts.foaledYear} -> age ${age} is inside ${described.ageMin ?? 0}-${described.ageMax ?? ""}`);
  }
  if (!failed) {
    const sex = sexFits(described.sex, facts.sex, age);
    if (sex === "missing") miss(unborn ? "Sex is not known for this foal" : "Add sex to see sex-restricted races", "sex");
    else if (sex === "no") failed = true;
    else if (described.sex !== "open") ok(`Sex is ${facts.sex || "open"}`);
  }
  let checkState = false;
  if (!failed && (described.state || described.stateUnspecified)) {
    if (facts.stateConflict) miss("Foaling state differs across linked records", "stateBred");
    else if (described.state && facts.stateBred && facts.stateBred !== described.state) failed = true;
    else if (!facts.stateBred || described.stateUnspecified) checkState = true;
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
  if (failed) return { bucket: "ineligible", reasons: [], checkState: false, summary };
  if (checkState && !reasons.some((reason) => reason.field)) reasons.push({ text: STATE_CHECK, field: "stateBred", href });
  if (reasons.some((reason) => reason.field)) return { bucket: "unknown", reasons, checkState, summary };
  return { bucket: "eligible", reasons, checkState: false, summary };
}

/** A race whose deadlines are for a crop, including one that nominates a foal before it is born. */
export function isFoalCrop(rules: RaceRules, deadlines: { appliesTo: string; foalCropYear: number | null }[]) {
  return rules.nominatesUnborn || rules.foalYearMin != null || rules.foalYearMax != null || deadlines.some((row) => row.appliesTo === "foal_crop" || row.foalCropYear != null);
}
