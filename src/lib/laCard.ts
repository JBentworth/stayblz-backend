/** Los Alamitos wagering-sheet text. Morning line, odds and Last 4 are ignored. */

export type EntryBreed = "thoroughbred" | "quarter_horse" | "harness";
export type DistanceUnit = "furlongs" | "yards" | "miles";

export interface ParsedRunner {
  program: string;
  horse: string;
  jockey: string;
  trainer: string;
  owner: string;
}

export interface ParsedRace {
  number: number;
  postTime: string;
  postLabel: string;
  breed: EntryBreed;
  distanceValue: number | null;
  distanceUnit: DistanceUnit;
  distanceLabel: string;
  raceType: string;
  surface: "dirt" | "turf" | "synthetic";
  runners: ParsedRunner[];
}

export interface ParsedCard {
  date: string;
  track: string;
  source: "larc_pdf" | "formfav";
  races: ParsedRace[];
}

const ORDINALS = [
  "First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth",
  "Eleventh", "Twelfth", "Thirteenth", "Fourteenth", "Fifteenth", "Sixteenth", "Seventeenth", "Eighteenth", "Nineteenth", "Twentieth",
];

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function clock24(hourText: string, minute: string, ap: string) {
  let hour = Number(hourText);
  const mark = ap.toLowerCase();
  if (mark === "p" && hour < 12) hour += 12;
  if (mark === "a" && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

function label12(postTime: string) {
  const [h, m] = postTime.split(":");
  const hour = Number(h);
  const ap = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 || 12;
  return `${h12}:${m} ${ap}`;
}

function raceTypeOf(line: string) {
  const word = line.split(/[.\s]/)[0]?.toLowerCase() ?? "";
  if (word === "claiming") return "claiming";
  if (word === "maiden") return "maiden";
  if (word === "allowance") return "allowance";
  if (word === "stakes" || line.toLowerCase().includes("stakes")) return "stakes";
  if (word === "handicap") return "handicap";
  if (word === "trial") return "trial";
  return "other";
}

function distanceOf(line: string): { value: number | null; unit: DistanceUnit; label: string } {
  const found = /(\d+(?:\s+\d\/\d)?)\s+(furlongs|yards|miles)/i.exec(line);
  if (!found) return { value: null, unit: "furlongs", label: "" };
  const raw = found[1];
  const frac = /(\d+)\s+(\d)\/(\d)/.exec(raw);
  const value = frac ? Number(frac[1]) + Number(frac[2]) / Number(frac[3]) : Number(raw);
  const unit = found[2].toLowerCase() as DistanceUnit;
  return { value, unit, label: `${raw} ${found[2].toLowerCase()}` };
}

function breedOf(line: string): EntryBreed | null {
  if (/quarter horse/i.test(line)) return "quarter_horse";
  if (/thoroughbred/i.test(line)) return "thoroughbred";
  if (/harness/i.test(line)) return "harness";
  return null;
}

const ODDS = /^\d{1,3}[-/]\d{1,2}$/;
const LAST4 = /^\d+(?:-\d+){1,8}$/;
const COLOR = /^(?:dk\b|ch\.|b\.|sor\.|gr\.|blk\.|br\.|bl\.)/i;

/** A trainer column that wrapped under the runner, not a new program number. */
function wrappedTrainer(line: string) {
  if (!/^\s{8,}\S/.test(line)) return "";
  const text = line.trim().split(/\s{2,}/)[0] ?? "";
  if (!text || /^\d/.test(text) || ODDS.test(text) || LAST4.test(text)) return "";
  return text;
}

function spaceGlued(value: string) {
  return value.replace(/([a-z.,])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim();
}

/**
 * pdftotext stacks an overlapping trainer column onto extra lines and drops spaces.
 * One clean wrap stays in order. The overlapping form "Marc / andE.Barton, / JungersJimmy"
 * is read back as first, middle, last, and the second person.
 */
function unwrapTrainer(fragments: string[]) {
  const tokens = fragments.flatMap((part) => spaceGlued(part).split(/\s+/)).filter(Boolean);
  const initialAt = tokens.findIndex((token) => /^[A-Z]\.$/.test(token));
  const andAt = tokens.findIndex((token) => token.toLowerCase() === "and");
  if (fragments.length > 1 && initialAt > 0 && andAt >= 0 && tokens[initialAt + 1]) {
    const skip = new Set([0, initialAt, initialAt + 1, andAt]);
    const rest = tokens.filter((_, index) => !skip.has(index)).map((token) => token.replace(/,$/, ""));
    const last = tokens[initialAt + 1].replace(/,$/, "");
    const second = rest.length === 2 && rest[0].length > rest[1].length ? `${rest[1]} ${rest[0]}` : rest.join(" ");
    return `${tokens[0]} ${tokens[initialAt]} ${last}${second ? ` and ${second}` : ""}`;
  }
  return fragments.map(spaceGlued).join(" ");
}

function person(value: string) {
  return /[A-Za-z]\s|[A-Za-z],/.test(value) && !value.startsWith("$") && !COLOR.test(value);
}

function runnerFrom(line: string): ParsedRunner | null {
  const parts = line.trim().split(/\s{2,}/).map((part) => part.trim()).filter(Boolean);
  if (!/^\d{1,2}[A-Z]?$/.test(parts[0] ?? "")) return null;
  const horse = (parts[1] ?? "").replace(/-\d{2,3}$/, "").trim();
  if (!horse) return null;
  const rest = parts.slice(2).filter((part) => !ODDS.test(part) && !LAST4.test(part) && !part.startsWith("$") && !COLOR.test(part) && !/^[A-Z]{1,2}$/.test(part));
  const jockeyAt = rest.findIndex(person);
  const jockey = jockeyAt >= 0 ? rest[jockeyAt] : "";
  const after = jockeyAt >= 0 ? rest.slice(jockeyAt + 1) : rest;
  let owner = "";
  let trainer = "";
  if (after[0] && /^\d{3}$/.test(after[0])) {
    owner = after[1] ?? "";
    trainer = after[2] ?? "";
  } else if (after[0] && /^\d{3}/.test(after[0])) {
    const split = /^(\d{3})»?\s+(.*)$/.exec(after[0]);
    owner = split?.[2]?.trim() ?? "";
    trainer = after[1] ?? "";
  } else {
    owner = after[0] ?? "";
    trainer = after[1] ?? "";
  }
  if (ODDS.test(trainer) || LAST4.test(trainer)) trainer = "";
  return { program: parts[0], horse: horse.slice(0, 40), jockey: jockey.slice(0, 80), trainer: trainer.slice(0, 80), owner: owner.slice(0, 80) };
}

/** One Los Alamitos wagering or recap sheet. */
export function parseLarcCard(text: string): ParsedCard {
  const dated = /(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})/i.exec(text);
  const month = dated ? MONTHS.indexOf(dated[0].split(/\s+/)[0].toLowerCase()) : -1;
  const date = dated && month >= 0
    ? `${dated[2]}-${String(month + 1).padStart(2, "0")}-${dated[1].padStart(2, "0")}`
    : "";
  const races: ParsedRace[] = [];
  const chunks = text.split(new RegExp(`(?=^(?:${ORDINALS.join("|")})\\s+Race\\b)`, "m"));
  ORDINALS.forEach((word, index) => {
    const chunk = chunks.find((part) => part.trimStart().startsWith(`${word} Race`));
    if (!chunk) return;
    const post = /Approx Post\s+(\d{1,2}):(\d{2})\s*([ap])m/i.exec(chunk);
    const info = chunk.split("\n").find((line) => breedOf(line));
    if (!post || !info) return;
    const breed = breedOf(info);
    if (!breed) return;
    const distance = distanceOf(info);
    const postTime = clock24(post[1], post[2], post[3]);
    const runners: ParsedRunner[] = [];
    let last: ParsedRunner | null = null;
    const wrapped: string[] = [];
    const flushWrap = () => {
      if (!last || !wrapped.length) return;
      if (!last.trainer) last.trainer = unwrapTrainer(wrapped).slice(0, 80);
      wrapped.length = 0;
    };
    for (const line of chunk.split("\n")) {
      if (/Approx Post|PURSE|Prg#|Exacta|Trifecta/i.test(line) && !/^\s*\d{1,2}\s+\S/.test(line)) continue;
      const extra = wrappedTrainer(line);
      if (extra && last && !last.trainer) {
        wrapped.push(extra);
        continue;
      }
      flushWrap();
      const runner = runnerFrom(line);
      if (runner) {
        runners.push(runner);
        last = runner;
      }
    }
    flushWrap();
    races.push({
      number: index + 1,
      postTime,
      postLabel: label12(postTime),
      breed,
      distanceValue: distance.value,
      distanceUnit: distance.unit,
      distanceLabel: distance.label,
      raceType: raceTypeOf(info),
      surface: /turf/i.test(info) ? "turf" : "dirt",
      runners,
    });
  });
  return { date, track: "Los Alamitos", source: "larc_pdf", races };
}

export interface FormFavMeeting {
  track: string | null;
  date: string;
  code: string;
  races: {
    number: number | null;
    name: string | null;
    distance: string | null;
    startTime: string | null;
    runners: { name: string; jockey: string | null; trainer: string | null; number: number | null }[];
  }[];
}

function clockFromInstant(value: string | null) {
  const found = /^(\d{2}):(\d{2})/.exec(value?.split("T")[1] ?? "");
  return found ? `${found[1]}:${found[2]}` : "";
}

/** A FormFav meeting already held in the A–Z index. Gallops are thoroughbred. Harness stays harness. */
export function cardFromFormFav(meeting: FormFavMeeting): ParsedCard | null {
  const breed: EntryBreed | null = meeting.code === "gallops" ? "thoroughbred" : meeting.code === "harness" ? "harness" : null;
  if (!breed || !meeting.track) return null;
  const races: ParsedRace[] = [];
  for (const race of meeting.races) {
    if (!race.number) continue;
    const postTime = clockFromInstant(race.startTime);
    races.push({
      number: race.number,
      postTime,
      postLabel: postTime ? label12(postTime) : "",
      breed,
      distanceValue: null,
      distanceUnit: "furlongs",
      distanceLabel: race.distance ?? "",
      raceType: "other",
      surface: "dirt",
      runners: race.runners.filter((runner) => runner.name).map((runner) => ({
        program: runner.number ? String(runner.number) : "1",
        horse: runner.name.slice(0, 40),
        jockey: (runner.jockey ?? "").slice(0, 80),
        trainer: (runner.trainer ?? "").slice(0, 80),
        owner: "",
      })),
    });
  }
  if (!races.length) return null;
  return { date: meeting.date, track: meeting.track, source: "formfav", races };
}
