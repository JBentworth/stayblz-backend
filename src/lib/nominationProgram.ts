/**
 * Official program facts that fill blank nomination fields. A stored value is left as it is.
 * The Turf Paradise AZQRA rows are the time-of-entry stakes on the AZQRA 2026/27 schedule.
 */
import program from "../data/azqraTurfParadiseProgram.json";
import { describeRace, judge, racingAge, type HorseFacts, type RaceRules } from "./nominationEligibility";

type ProgramRace = {
  name: string;
  year: number;
  raceDateStart?: string;
  trialsText?: string;
  finalsText?: string;
  distance?: string;
  purseAddedCents?: number;
  eligibilityBreed?: string;
  ageMin?: number;
  ageMax?: number;
  stateBred?: string;
  eligibilitySexes?: string[];
  eligibilityNote?: string;
};

const SOURCE = program.sourceUrl;
const SLUGS = new Set(program.trackSlugs);

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function blank(value: unknown) {
  return value == null || value === "" || (Array.isArray(value) && value.length === 0);
}

function matchRace(name: string, year: number | null) {
  const folded = fold(name);
  return (program.races as ProgramRace[]).find((row) => {
    if (year != null && row.year !== year) return false;
    const official = fold(row.name);
    return folded === official || folded.includes(official) || official.includes(folded);
  });
}

export function programUrlFor(track: { slug?: string; name?: string } | null | undefined) {
  if (!track) return null;
  const slug = String(track.slug ?? "");
  const name = fold(String(track.name ?? ""));
  if (SLUGS.has(slug) || (name.includes("turf paradise") && name.includes("azqra"))) return SOURCE;
  return null;
}

/** Copy the race and fill only fields the catalog left empty. */
export function applyProgram(track: { slug?: string; name?: string } | null | undefined, race: Record<string, unknown>) {
  const source = programUrlFor(track);
  if (!source) return { race, programUrl: null as string | null };
  const next: Record<string, unknown> = { ...race };
  const year = typeof race.year === "number" ? race.year : null;
  const hit = matchRace(String(race.name ?? ""), year);
  if (!hit) return { race: next, programUrl: source };
  const fill: Record<string, unknown> = {
    race_date_start: hit.raceDateStart,
    trials_text: hit.trialsText,
    finals_text: hit.finalsText,
    distance: hit.distance,
    purse_added_cents: hit.purseAddedCents,
    eligibility_breed: hit.eligibilityBreed,
    age_min: hit.ageMin,
    age_max: hit.ageMax,
    state_bred: hit.stateBred,
    eligibility_sexes: hit.eligibilitySexes,
    eligibility_note: hit.eligibilityNote,
  };
  for (const [key, value] of Object.entries(fill)) {
    if (blank(value) || !blank(next[key])) continue;
    next[key] = value;
  }
  return { race: next, programUrl: source };
}

function ageBand(described: { ageMin: number | null; ageMax: number | null }) {
  if (described.ageMin != null && described.ageMin === described.ageMax) return `${described.ageMin}-year-olds`;
  if (described.ageMin != null && described.ageMax == null) return `${described.ageMin} and up`;
  if (described.ageMin != null && described.ageMax != null) return `${described.ageMin} to ${described.ageMax}`;
  return "this age";
}

function ineligibleReason(facts: HorseFacts, rules: RaceRules) {
  const described = describeRace(rules);
  if (described.breed && facts.breed && facts.breed !== described.breed) {
    return described.breed === "quarter_horse" ? "breed is not Quarter Horse" : "breed is not Thoroughbred";
  }
  const age = racingAge(rules.year, facts.foaledYear);
  if ((described.ageMin != null || described.ageMax != null) && age != null) {
    if (age < (described.ageMin ?? 0) || (described.ageMax != null && age > described.ageMax)) {
      return `age ${age}, race is for ${ageBand(described)}`;
    }
  }
  const sex = facts.sex;
  const female = sex === "filly" || sex === "mare";
  const male = sex === "colt" || sex === "gelding" || sex === "stallion" || sex === "horse" || sex === "ridgling";
  if (described.sex === "female" && !female) return "not a filly or mare";
  if (described.sex === "filly" && sex !== "filly") return "not a filly";
  if (described.sex === "mare" && sex !== "mare") return "not a mare";
  if (described.sex === "male" && !male) return "not a colt or gelding";
  if (described.sex === "gelding" && sex !== "gelding") return "not a gelding";
  if (described.sex === "colt" && sex !== "colt") return "not a colt";
  if (described.state && facts.stateBred && facts.stateBred !== described.state) return `not ${described.state}-bred`;
  return "";
}

/** Eligible, a reason, or Check eligibility when a rule or a horse fact is missing. */
export function horseEligibilityLine(facts: HorseFacts, rules: RaceRules) {
  const described = describeRace(rules);
  if (!described.breed) return "Check eligibility";
  const judged = judge(facts, rules, "", false, false);
  if (judged.bucket === "eligible") return "Eligible";
  if (judged.bucket === "unknown") return "Check eligibility";
  const reason = ineligibleReason(facts, rules);
  return reason ? `Not eligible: ${reason}` : "Not eligible";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function written(iso: string) {
  const [year, month, day] = iso.split("-").map(Number);
  const name = MONTHS[month - 1];
  return name && day ? `${name} ${day}, ${year}` : iso;
}

/** Paid labels, then the next unpaid installment. Missing dates stay off the line. */
export function horsePaymentLine(rows: { id: string; label: string; dueOn: string | null }[], paid: ReadonlySet<string>) {
  const ordered = [...rows].sort((a, b) => (a.dueOn ?? "9999-99-99").localeCompare(b.dueOn ?? "9999-99-99"));
  const paidLabels = ordered.filter((row) => paid.has(row.id) && row.label).map((row) => row.label);
  const paidText = paidLabels.length ? `Paid: ${paidLabels.join(", ")}` : "Nothing paid yet";
  const next = ordered.find((row) => !paid.has(row.id));
  if (!next) return paidText;
  const label = next.label || "Next payment";
  return next.dueOn ? `${paidText}. Next: ${label} due ${written(next.dueOn)}` : `${paidText}. Next: ${label}`;
}
