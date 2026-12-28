/**
 * Upcoming vs past stakes for Nominations / Stakes.
 * A race day is the published final, else the race end/start, else trials.
 * Nothing here invents a date, a late-pay window, or a result.
 */
import { calendarDay, stakesNameKey } from "./nominationSeason";
import { eventDate } from "./nominationEvents";

export const LATE_PAY_KINDS = new Set(["late_nomination", "late_payment", "double_late", "supplement"]);
const NOMINATION_KINDS = new Set(["original_nomination", "new_nomination"]);

export type StakeBucket = "upcoming" | "past";

export type StakeDeadline = {
  kind?: unknown;
  due_on?: unknown;
  dueOn?: unknown;
  late_option_note?: unknown;
  lateOptionNote?: unknown;
};

export type StakeEvent = {
  kind?: unknown;
  event_date?: unknown;
  date?: unknown;
};

export type StakeRace = {
  race_date_start?: unknown;
  race_date_end?: unknown;
  raceDateStart?: unknown;
  raceDateEnd?: unknown;
};

export type StakeStatus = {
  statusBucket: StakeBucket;
  latePayAvailable: boolean;
  nextPaymentDeadline: string | null;
  latePayDeadline: string | null;
  raceOn: string | null;
};

function dueOf(row: StakeDeadline): string | null {
  return calendarDay(row.due_on ?? row.dueOn);
}

function kindOf(row: StakeDeadline): string {
  return typeof row.kind === "string" ? row.kind.trim() : "";
}

function lateNoteOf(row: StakeDeadline): string {
  const note = row.late_option_note ?? row.lateOptionNote;
  return typeof note === "string" ? note.trim() : "";
}

function eventDay(row: StakeEvent): string | null {
  return eventDate(row.event_date) ?? calendarDay(row.date);
}

/** Finals date, else the published race date, else the last trial or stakes day. */
export function stakeRaceOn(race: StakeRace, events: StakeEvent[] = []): string | null {
  const finals = events
    .filter((row) => String(row.kind ?? "") === "final")
    .map(eventDay)
    .filter((day): day is string => !!day)
    .sort();
  if (finals.length) return finals[finals.length - 1];
  const end = calendarDay(race.race_date_end ?? race.raceDateEnd);
  if (end) return end;
  const start = calendarDay(race.race_date_start ?? race.raceDateStart);
  if (start) return start;
  const trials = events
    .filter((row) => {
      const kind = String(row.kind ?? "");
      return kind === "trial" || kind === "stakes_day";
    })
    .map(eventDay)
    .filter((day): day is string => !!day)
    .sort();
  return trials.length ? trials[trials.length - 1] : null;
}

function soonestOnOrAfter(days: (string | null)[], today: string): string | null {
  const open = days.filter((day): day is string => !!day && day >= today).sort();
  return open[0] ?? null;
}

function initialNominationPassed(deadlines: StakeDeadline[], today: string): boolean {
  const nominationDays = deadlines
    .filter((row) => NOMINATION_KINDS.has(kindOf(row)))
    .map(dueOf)
    .filter((day): day is string => !!day)
    .sort();
  if (nominationDays.length) return nominationDays[0] < today;
  const anyDays = deadlines.map(dueOf).filter((day): day is string => !!day).sort();
  return anyDays.length > 0 && anyDays[0] < today;
}

function isLatePayRow(row: StakeDeadline): boolean {
  return LATE_PAY_KINDS.has(kindOf(row)) || !!lateNoteOf(row);
}

/**
 * Upcoming: the race has not run, and a payment is still ahead, late pay is open,
 * or a future race day remains. Past: the race ran, or every window is closed
 * and no future race day remains.
 */
export function stakeStatus(race: StakeRace, deadlines: StakeDeadline[], events: StakeEvent[], today: string): StakeStatus {
  const raceOn = stakeRaceOn(race, events);
  const raceRan = !!raceOn && raceOn < today;
  const nextPaymentDeadline = soonestOnOrAfter(deadlines.map(dueOf), today);
  const lateRows = deadlines.filter(isLatePayRow);
  const latePayDeadline = soonestOnOrAfter(lateRows.map(dueOf), today);
  const undatedLate = lateRows.some((row) => !dueOf(row));
  const notedLate = initialNominationPassed(deadlines, today) && deadlines.some((row) => !!lateNoteOf(row));
  const latePayAvailable = !raceRan && (!!latePayDeadline || undatedLate || notedLate);
  const futureRace = !!raceOn && raceOn >= today;
  const upcoming = !raceRan && (!!nextPaymentDeadline || latePayAvailable || futureRace);
  return {
    statusBucket: upcoming ? "upcoming" : "past",
    latePayAvailable,
    nextPaymentDeadline,
    latePayDeadline,
    raceOn,
  };
}

export function parseStakeStatusFilter(raw: string): { status: StakeBucket | "all" | ""; error: string } {
  if (!raw) return { status: "", error: "" };
  if (raw === "upcoming" || raw === "past" || raw === "all") return { status: raw, error: "" };
  return { status: "", error: "Status is upcoming, past, or all." };
}

const GENERIC_NAMES = new Set(["derby", "futurity", "oaks", "handicap", "stakes", "championship", "classic", "cup"]);

/** Conservative stakes title: drop year and grade words, keep the rest. */
export function stakeMatchName(name: unknown): string {
  return stakesNameKey(typeof name === "string" ? name : "")
    .replace(/\b20\d{2}\b/g, " ")
    .replace(/\b(?:g|grade|group)\s*(?:1|2|3|i{1,3})\b/g, " ")
    .replace(/\blisted\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stakeNamesMatch(stakeName: unknown, resultName: unknown): boolean {
  const stake = stakeMatchName(stakeName);
  const result = stakeMatchName(resultName);
  if (!stake || !result) return false;
  if (stake === result) return true;
  if (GENERIC_NAMES.has(stake) || stake.length < 8) return false;
  const stakeTokens = stake.split(" ");
  const resultTokens = new Set(result.split(" "));
  return stakeTokens.length >= 2 && stakeTokens.every((token) => resultTokens.has(token));
}

export function trackNamesMatch(left: unknown, right: unknown): boolean {
  const a = stakesNameKey(typeof left === "string" ? left : "").replace(/\b(race course|racetrack|downs|park)\b/g, " ").replace(/\s+/g, " ").trim();
  const b = stakesNameKey(typeof right === "string" ? right : "").replace(/\b(race course|racetrack|downs|park)\b/g, " ").replace(/\s+/g, " ").trim();
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}
