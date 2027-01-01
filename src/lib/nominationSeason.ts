/**
 * A stakes season is the year the race runs, then the published race year, then the
 * year of its last deadline when neither date nor year was published. A 2027 race whose
 * last nomination deadline falls in 2026 stays in the 2027 season. Nothing here invents
 * a 2027 date, fee, or payee.
 */

import { correctAnnouncedWeekday, lastAnnouncedDay } from "./nominationStakeStatus";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type SeasonDeadline = { due_on?: unknown; id?: unknown; label?: unknown; amount_cents?: unknown };

export type SeasonRace = {
  id?: unknown;
  name?: unknown;
  year?: unknown;
  race_date_start?: unknown;
  race_date_end?: unknown;
  trials_text?: unknown;
  finals_text?: unknown;
  form_url?: unknown;
  purse_added_cents?: unknown;
  purse_estimated_cents?: unknown;
  deadlines?: SeasonDeadline[];
};

export type RaceTiming = {
  seasonYear: number | null;
  ranOn: string | null;
  finalDueOn: string | null;
  nominationsClosed: boolean;
  seasonClosed: boolean;
  payable: boolean;
  closedLabel: string;
};

export function calendarDay(value: unknown): string | null {
  if (value == null || value === "") return null;
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function yearOf(day: string | null): number | null {
  if (!day) return null;
  const year = Number(day.slice(0, 4));
  return Number.isInteger(year) ? year : null;
}

export function stakesNameKey(name: string) {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function raceTiming(race: SeasonRace, deadlines: SeasonDeadline[], today: string, seasonIsPast = false): RaceTiming {
  const start = calendarDay(race.race_date_start);
  const end = calendarDay(race.race_date_end);
  const announced = lastAnnouncedDay(race.finals_text) ?? lastAnnouncedDay(race.trials_text);
  const ranOn = end && end < today ? end : start && start < today ? start : announced && announced < today ? announced : null;
  const dues = deadlines.map((row) => calendarDay(row.due_on)).filter((day): day is string => !!day).sort();
  const finalDueOn = dues.length ? dues[dues.length - 1] : null;
  const yearNumber = Number(race.year);
  const publishedYear = Number.isInteger(yearNumber) && yearNumber >= 2000 && yearNumber <= 2100 ? yearNumber : null;
  const seasonYear = yearOf(start) ?? yearOf(end) ?? publishedYear ?? yearOf(finalDueOn);
  const openDue = dues.some((day) => day >= today);
  const nominationsClosed = !ranOn && !!finalDueOn && finalDueOn < today;
  const seasonClosed = !!ranOn || (seasonIsPast && !openDue);
  const payable = !ranOn && openDue;
  let closedLabel = "";
  if (ranOn) closedLabel = `Ran ${MONTHS[Number(ranOn.slice(5, 7)) - 1]} ${ranOn.slice(0, 4)}`;
  else if (seasonClosed) closedLabel = "Season closed";
  else if (nominationsClosed) closedLabel = "Nominations closed";
  else if (!openDue && seasonYear != null) closedLabel = `${seasonYear} dates not announced yet`;
  return { seasonYear, ranOn, finalDueOn, nominationsClosed, seasonClosed, payable, closedLabel };
}

export type PaymentBlock = { message: string; code: "race_ran" | "deadline_passed" | "nominations_closed" } | null;

/** Why a payment, checkout, or mailed check must be refused. Null when it can still be paid. */
export function paymentBlock(race: SeasonRace, deadlines: SeasonDeadline[], deadlineDue: string | null, today: string): PaymentBlock {
  const timing = raceTiming(race, deadlines, today);
  if (timing.ranOn) {
    return { message: `This race ran in ${MONTHS[Number(timing.ranOn.slice(5, 7)) - 1]} ${timing.ranOn.slice(0, 4)}. Payment is closed.`, code: "race_ran" };
  }
  if (deadlineDue && deadlineDue < today) return { message: "This nomination deadline has passed.", code: "deadline_passed" };
  if (timing.nominationsClosed || (deadlines.length > 0 && !timing.payable)) {
    return { message: "Nominations for this race are closed.", code: "nominations_closed" };
  }
  return null;
}

export type SeasonStake = {
  id: string;
  name: string;
  placeholder: boolean;
  sourceRaceId: string;
  formUrl: string | null;
  payable: boolean;
  nominationsClosed: boolean;
  seasonClosed: boolean;
  ranOn: string | null;
  closedLabel: string;
  notice: string;
  estimate: { cents: number; basisYear: number; estimated: boolean } | null;
  trialsText: string | null;
  finalsText: string | null;
  deadlines: { id: string; label: string; dueOn: string | null; amountCents: number | null }[];
};

export type TrackSeason = { year: number; closed: boolean; stakes: SeasonStake[] };

function httpsUrl(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.startsWith("https://") ? text : null;
}

function announcedText(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text : null;
}

function presentedDeadline(row: SeasonDeadline) {
  const cents = row.amount_cents == null || row.amount_cents === "" ? null : Number(row.amount_cents);
  return {
    id: String(row.id ?? ""),
    label: String(row.label ?? ""),
    dueOn: calendarDay(row.due_on),
    amountCents: Number.isInteger(cents) ? cents : null,
  };
}

function estimateFrom(race: SeasonRace, basisYear: number): SeasonStake["estimate"] {
  const added = race.purse_added_cents == null ? null : Number(race.purse_added_cents);
  const estimated = race.purse_estimated_cents == null ? null : Number(race.purse_estimated_cents);
  if (Number.isInteger(added) && added! > 0) return { cents: added!, basisYear, estimated: false };
  if (Number.isInteger(estimated) && estimated! > 0) return { cents: estimated!, basisYear, estimated: true };
  return null;
}

/** Real seasons, plus one placeholder per prior stakes name when the upcoming year has no official row. */
export function trackSeasons(races: SeasonRace[], today: string): { defaultYear: number; seasons: TrackSeason[] } {
  const todayYear = Number(today.slice(0, 4));
  const timed = races.map((race) => {
    const deadlines = race.deadlines ?? [];
    return { race, deadlines, timing: raceTiming(race, deadlines, today) };
  });
  const years = [...new Set(timed.map((row) => row.timing.seasonYear).filter((year): year is number => year != null))].sort((a, b) => a - b);
  const openYear = years.find((year) => timed.some((row) => row.timing.seasonYear === year && row.timing.payable));
  const latest = years.length ? years[years.length - 1] : todayYear;
  const defaultYear = openYear ?? latest + 1;
  const withPast = timed.map((row) => {
    const past = row.timing.seasonYear != null && row.timing.seasonYear < defaultYear;
    const timing = raceTiming(row.race, row.deadlines, today, past);
    return { ...row, timing };
  });
  const byYear = new Map<number, SeasonStake[]>();
  for (const row of withPast) {
    const year = row.timing.seasonYear;
    if (year == null) continue;
    const list = byYear.get(year) ?? [];
    list.push({
      id: String(row.race.id ?? ""),
      name: String(row.race.name ?? ""),
      placeholder: false,
      sourceRaceId: String(row.race.id ?? ""),
      formUrl: httpsUrl(row.race.form_url),
      payable: row.timing.payable,
      nominationsClosed: row.timing.nominationsClosed,
      seasonClosed: row.timing.seasonClosed,
      ranOn: row.timing.ranOn,
      closedLabel: row.timing.closedLabel,
      notice: "",
      estimate: null,
      trialsText: announcedText(correctAnnouncedWeekday(row.race.trials_text)),
      finalsText: announcedText(correctAnnouncedWeekday(row.race.finals_text)),
      deadlines: row.deadlines.map(presentedDeadline),
    });
    byYear.set(year, list);
  }
  const upcoming = byYear.get(defaultYear) ?? [];
  const have = new Set(upcoming.map((stake) => stakesNameKey(stake.name)));
  const priorYear = defaultYear - 1;
  const prior = (byYear.get(priorYear) ?? []).filter((stake) => !stake.placeholder);
  for (const stake of prior) {
    if (have.has(stakesNameKey(stake.name))) continue;
    const source = withPast.find((row) => String(row.race.id) === stake.sourceRaceId);
    upcoming.push({
      id: `prior:${stake.sourceRaceId}`,
      name: stake.name,
      placeholder: true,
      sourceRaceId: stake.sourceRaceId,
      formUrl: null,
      payable: false,
      nominationsClosed: false,
      seasonClosed: false,
      ranOn: null,
      closedLabel: "",
      notice: `${defaultYear} dates not announced yet`,
      estimate: source ? estimateFrom(source.race, priorYear) : null,
      trialsText: null,
      finalsText: null,
      deadlines: [],
    });
    have.add(stakesNameKey(stake.name));
  }
  if (upcoming.length) byYear.set(defaultYear, upcoming);
  const ordered = [...byYear.keys()].sort((a, b) => (a === defaultYear ? -1 : b === defaultYear ? 1 : b - a));
  const seasons = ordered.map((year) => {
    const stakes = (byYear.get(year) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    const closed = stakes.length > 0 && stakes.every((stake) => stake.placeholder ? false : !stake.payable);
    return { year, closed, stakes };
  });
  return { defaultYear, seasons };
}
