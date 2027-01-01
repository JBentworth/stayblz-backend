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
  trials_text?: unknown;
  finals_text?: unknown;
  trialsText?: unknown;
  finalsText?: unknown;
};

const MONTH_INDEX: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function isoDay(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
  return utc.toISOString().slice(0, 10);
}

/** Dates written in published trials/finals text, including "Sunday July 18, 2026" and "2026-08-22". */
export function announcedDays(value: unknown): string[] {
  const text = typeof value === "string" ? value : "";
  if (!text.trim()) return [];
  const found: string[] = [];
  for (const match of text.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)) {
    if (calendarDay(match[1])) found.push(match[1]);
  }
  const named = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*(?:and\/or|and|&|-)\s*(\d{1,2})(?:st|nd|rd|th)?)?,?\s+(20\d{2})\b/gi;
  for (const match of text.matchAll(named)) {
    const month = MONTH_INDEX[match[1].toLowerCase()];
    const year = Number(match[4]);
    const first = isoDay(year, month, Number(match[2]));
    if (first) found.push(first);
    if (match[3]) {
      const second = isoDay(year, month, Number(match[3]));
      if (second) found.push(second);
    }
  }
  return [...new Set(found)].sort();
}

export function lastAnnouncedDay(value: unknown): string | null {
  const days = announcedDays(value);
  return days.length ? days[days.length - 1] : null;
}

/** Stored weekday text can be wrong. Keep the published date and write the real weekday. */
export function correctAnnouncedWeekday(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  return text.replace(
    /\b(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\s+((?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+20\d{2}|\d{1,2}\/\d{1,2}\/20\d{2}|20\d{2}-\d{2}-\d{2})/gi,
    (_all, _weekday, dateText: string) => {
      const day = lastAnnouncedDay(dateText) ?? calendarDay(dateText);
      if (!day) return _all;
      const weekday = WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
      const comma = /,\s*$/.test(_weekday) || _all.includes(",") ? ", " : " ";
      return `${weekday}${comma}${dateText}`;
    },
  );
}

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
  const finalsText = lastAnnouncedDay(race.finals_text ?? race.finalsText);
  if (finalsText) return finalsText;
  const trials = events
    .filter((row) => {
      const kind = String(row.kind ?? "");
      return kind === "trial" || kind === "stakes_day";
    })
    .map(eventDay)
    .filter((day): day is string => !!day)
    .sort();
  if (trials.length) return trials[trials.length - 1];
  return lastAnnouncedDay(race.trials_text ?? race.trialsText);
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
