/**
 * The A–Z index behind Stayblz Data → Horses and Stats (jockeys, trainers). FormFav has no "list everyone" endpoint,
 * so we read every US/Canada meeting in FormFav's window (New York days today−29 … today+2, thoroughbreds + harness;
 * FormFav has no North American greyhounds) with one `/results/meeting` call per meeting: past meetings come back
 * final with finishing positions, upcoming ones pending with their entries.
 *
 * Cost: a full build is ≈ 66 meeting lists + ≈ 430 meeting results ≈ 500 FormFav calls; a refresh only re-reads days
 * that aren't final yet (at most the last 3 days) plus yesterday … +2 (≈ 60 calls). Full refreshes start as soon as
 * the server is awake, then every 30 min. Today's and yesterday's still-open cards, plus any recent unfinished
 * day, are re-read every 3 minutes so finish alerts are not stuck behind a stale `/results/meeting` copy. Finished days older than yesterday are saved once to R2
 * (stayblz/formfav/days/<code>/<date>.json, never overwritten) and read back on the next boot instead of calling
 * FormFav — only in production or with FORMFAV_INDEX_PERSIST=on, so local development doesn't write to the shared
 * bucket. FORMFAV_INDEX=off stops the automatic refreshes.
 */
import { FormFavError, bool, fetchJson, formFavFailure, formFavKey, formFavMark, list, num, str } from "./formFav";
import { catalogIndexDay, savedReadsEnabled } from "./formFavSaved";
import { moneyAmount, presentRaceMoney, purseFromFormFav, resolveClaiming } from "./raceMoney";
import { sexRestrictionOf, type SexRestriction } from "./sexRestriction";
import { personGroup, richerPersonName } from "./personName";
import { r2Storage, StorageError } from "./r2Storage";
import { runAsBackground } from "./dbGate";

const TZ = "America/New_York";
const BACK_DAYS = 29;
const AHEAD_DAYS = 2;
const SETTLE_DAYS = 3;
const PARALLEL = 2;
const EVERY_MS = 30 * 60_000;
export const RACE_DAY_POLL_MS = 3 * 60_000;
const FIRST_RUN_MS = 0;
export const INDEX_CODES = ["gallops", "harness"] as const;
export type IndexCode = (typeof INDEX_CODES)[number];
const COUNTRIES = new Set(["us", "ca"]);

// ── stored shape ─────────────────────────────────────────────────────────────────────────────────────────────────────
export interface Runner {
  name: string;
  jockey: string | null;
  trainer: string | null;
  number: number | null;
  position: number | null;
  scratched: boolean;
  /** This runner's claiming tag, when the race is a claimer and the source published one. */
  claimingPrice?: number | null;
}
export interface RaceWps {
  program: number;
  horse: string | null;
  win: number | null;
  place: number | null;
  show: number | null;
}
export interface Race {
  number: number | null;
  name: string | null;
  distance: string | null;
  /** FormFav's class for the race ("Stakes", "G1", "Allowance" …); null in days saved before it was kept. */
  raceClass?: string | null;
  startTime: string | null;
  status: string | null;
  abandoned: boolean;
  runners: Runner[];
  /** Win, place, and show dividends when the results payload published them. */
  wps?: RaceWps[];
  purse?: number | null;
  purseCurrency?: string | null;
  purseFormatted?: string | null;
  claimingPrice?: number | null;
  claimingPriceMin?: number | null;
  claimingPriceMax?: number | null;
  sexRestriction?: SexRestriction | null;
}
export interface Meeting {
  track: string | null;
  slug: string;
  country: string;
  races: Race[];
}
export interface Day {
  v: 1;
  date: string;
  code: IndexCode;
  complete: boolean;
  /** True once prize money was read from a FormFav payload, including when FormFav published none. */
  money?: boolean;
  /** This day was read from a saved FormFav body because the live request failed. */
  fromSaved?: boolean;
  savedAt?: string | null;
  meetings: Meeting[];
}

// ── persistence ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface IndexStore {
  /** The saved day, or null when there is none. */
  get(key: string): Promise<string | null>;
  /** Save a finished day (an existing copy is left as it is). */
  put(key: string, body: string): Promise<void>;
}
const r2Store: IndexStore = {
  async get(key) {
    try {
      return (await r2Storage.get("private", `formfav/days/${key}.json`)).body.toString("utf8");
    } catch (e) {
      if (e instanceof StorageError && e.code === "not_found") return null;
      throw e;
    }
  },
  async put(key, body) {
    try {
      await r2Storage.put("private", `formfav/days/${key}.json`, Buffer.from(body), "application/json");
    } catch (e) {
      if (e instanceof StorageError && e.code === "exists") return;
      throw e;
    }
  },
};
let storeOverride: IndexStore | null | undefined;
/** For tests: an in-memory store (or null for none); undefined goes back to R2 rules. */
export function setIndexStore(s: IndexStore | null | undefined) {
  storeOverride = s;
}
function store(): IndexStore | null {
  if (storeOverride !== undefined) return storeOverride;
  const setting = process.env.FORMFAV_INDEX_PERSIST?.trim().toLowerCase();
  if (setting === "off") return null;
  if (process.env.NODE_ENV !== "production" && setting !== "on") return null;
  return r2Storage.isConfigured("private") ? r2Store : null;
}

// ── state ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const days = new Map<string, Day>(); // `${code}/${date}`
let running: Promise<void> | null = null;
let everRefreshed = false;
let updatedAt: string | null = null;
let refreshStartedAt = 0;
let loadError: string | null = null;
/** A first load that never finishes must not leave the dashboard on "building" forever. */
const BUILD_LIMIT_MS = 90_000;
let lastRun: { startedAt: string; finishedAt: string | null; calls: number; daysRead: number; daysLoaded: number; failed: number } | null =
  null;
let clock: () => Date = () => new Date();

/** For tests: forget everything (and optionally pretend it's another moment). */
export function resetIndex(now?: () => Date) {
  days.clear();
  running = null;
  everRefreshed = false;
  updatedAt = null;
  refreshStartedAt = 0;
  loadError = null;
  lastRun = null;
  clock = now ?? (() => new Date());
  derived = emptyDerived();
}

const nyDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shift = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Let dashboard reads run while a refresh parses cards or rebuilds the A–Z lists. */
const yieldLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
function span() {
  const today = nyDate(clock());
  return { today, from: shift(today, -BACK_DAYS), to: shift(today, AHEAD_DAYS) };
}
function windowDays() {
  const { from, to } = span();
  const out: string[] = [];
  for (let d = from; d <= to; d = shift(d, 1)) out.push(d);
  return out;
}

// ── reading FormFav ──────────────────────────────────────────────────────────────────────────────────────────────────
/** A claiming tag on a placing. FormFav's `claim` is an apprentice weight allowance and is not a price. */
function placingClaim(p: any): number | null {
  if (!p || typeof p !== "object") return null;
  for (const key of ["claimingPrice", "claimPrice", "claim_price", "claim_price_usd"]) {
    if (key in p) return moneyAmount(p[key]);
  }
  return null;
}

interface ListingFacts {
  classes: Map<number, string>;
  purses: Map<number, unknown>;
  names: Map<number, string>;
}

function listingFacts(listing: any): ListingFacts {
  const classes = new Map<number, string>();
  const purses = new Map<number, unknown>();
  const names = new Map<number, string>();
  for (const lr of list(listing?.races, 30)) {
    const n = num(lr?.raceNumber);
    if (n === null) continue;
    const c = str(lr?.raceClass);
    if (c) classes.set(n, c);
    if (lr && typeof lr === "object" && "prizeMoney" in lr) purses.set(n, lr.prizeMoney);
    const name = str(lr?.raceName);
    if (name) names.set(n, name);
  }
  return { classes, purses, names };
}

/** Win, place, and show pools matched to a program number. Other pools are left out. */
export function wpsFromDividends(dividends: unknown, runners: Array<{ name: string; number: number | null }>): RaceWps[] {
  const byProgram = new Map(runners.filter((runner) => runner.number != null).map((runner) => [runner.number as number, runner.name]));
  const payouts = new Map<number, RaceWps>();
  for (const row of list(dividends, 40)) {
    const pool = str(row?.pool)?.toLowerCase();
    if (pool !== "win" && pool !== "place" && pool !== "show") continue;
    const combo = Array.isArray(row?.combination) ? row.combination : [];
    const program = num(combo[0] ?? row?.number ?? row?.program);
    const amount = typeof row?.dividend === "number" ? row.dividend : num(row?.dividend);
    if (program == null || amount == null || amount <= 0) continue;
    const slot = payouts.get(program) ?? { program, horse: byProgram.get(program) ?? str(row?.horse) ?? str(row?.name), win: null, place: null, show: null };
    if (pool === "win") slot.win = amount;
    if (pool === "place") slot.place = amount;
    if (pool === "show") slot.show = amount;
    payouts.set(program, slot);
  }
  return [...payouts.values()];
}

function toRace(r: any, facts: ListingFacts, country: string): Race {
  const number = num(r?.raceNumber);
  const raceClass = str(r?.raceClass) ?? (number !== null ? (facts.classes.get(number) ?? null) : null);
  const name = str(r?.raceName) ?? (number !== null ? (facts.names.get(number) ?? null) : null);
  const prize = r && typeof r === "object" && "prizeMoney" in r ? r.prizeMoney : number !== null && facts.purses.has(number) ? facts.purses.get(number) : null;
  const raw = list(r?.placings, 40)
    .map((p) => ({
      name: str(p?.name) ?? "",
      jockey: str(p?.jockey),
      trainer: str(p?.trainer),
      number: num(p?.number),
      position: num(p?.position),
      scratched: bool(p?.scratched),
      claimTag: placingClaim(p),
    }))
    .filter((p) => p.name);
  const purse = purseFromFormFav(prize, country);
  const claiming = resolveClaiming({ texts: [raceClass, name], runnerPrices: raw.map((p) => p.claimTag) });
  const fields = presentRaceMoney({
    purse: purse.amount,
    purseCurrency: purse.currency,
    claimingPrice: claiming.race.price,
    claimingPriceMin: claiming.race.min,
    claimingPriceMax: claiming.race.max,
  });
  return {
    number,
    name,
    distance: str(r?.distance),
    raceClass,
    startTime: str(r?.startTime),
    status: str(r?.resultStatus),
    abandoned: bool(r?.abandoned),
    sexRestriction: sexRestrictionOf({ ...r, raceClass, name }),
    ...fields,
    runners: raw.map((p, index) => ({
      name: p.name,
      jockey: p.jockey,
      trainer: p.trainer,
      number: p.number,
      position: p.position,
      scratched: p.scratched,
      claimingPrice: claiming.perRunner[index] ?? null,
    })),
    wps: wpsFromDividends(r?.dividends, raw),
  };
}
const raceDone = (r: Race) => r.abandoned || r.status === "final" || r.status === "abandoned";

/**
 * FormFav leaves most US/Canada harness results (and a few others) on "interim" for good: 623 of 877 harness races from
 * 2026-11-16 to 12-15, against 48 of 2,551 gallops ones. Once a day has settled (older than SETTLE_DAYS), an interim race
 * whose first three are known (all of them in a smaller field) counts as final. Places FormFav never gave stay null.
 */
function settleRace(r: Race): Race {
  if (r.abandoned || r.status !== "interim") return r;
  const ran = r.runners.filter((x) => !x.scratched);
  const top = ran.filter((x) => x.position !== null && x.position >= 1 && x.position <= 3);
  if (!top.some((x) => x.position === 1) || top.length < Math.min(3, ran.length)) return r;
  return { ...r, status: "final" };
}
const settleMeeting = (m: Meeting): Meeting => ({ ...m, races: m.races.map(settleRace) });

/** A meeting from FormFav's listing (which has each race's class; the results call may not) and its results answer. */
function toMeeting(listing: any, results: any): Meeting {
  const country = str(listing?.country) ?? "";
  return {
    track: str(listing?.track),
    slug: str(listing?.slug) ?? "",
    country,
    races: list(results?.races, 30).map((r) => toRace(r, listingFacts(listing), country)),
  };
}

/** A settled day from kept FormFav answers (scripts/formfav-history-repair.cjs). */
export function dayFromAnswers(date: string, code: IndexCode, answers: { listing: unknown; results: unknown }[]): Day {
  const meetings = answers.map((a) => toMeeting(a.listing, a.results)).filter((m) => m.slug && COUNTRIES.has(m.country));
  return { v: 1, date, code, complete: true, money: true, meetings: meetings.map(settleMeeting) };
}

async function readDay(date: string, code: IndexCode, count: () => void): Promise<Day> {
  count();
  const listing = await fetchJson("/form/meetings", { date, race_code: code, timezone: TZ });
  const wanted = list(listing?.meetings, 300).filter((m) => COUNTRIES.has(str(m?.country) ?? "") && str(m?.slug));
  const meetings: Meeting[] = [];
  let complete = true;
  for (const m of wanted) {
    const slug = str(m.slug)!;
    const country = str(m.country)!;
    let body: any = null;
    try {
      count();
      body = await fetchJson("/results/meeting", { date, track: slug, country, race_code: code, timezone: TZ });
    } catch (e) {
      if (!(e instanceof FormFavError && e.status === 404)) throw e;
      complete = false; // nothing for this meeting yet
    }
    const meeting = toMeeting(m, body);
    if (!meeting.races.length || !meeting.races.every(raceDone)) complete = complete && bool(m.abandoned);
    meetings.push(meeting);
    await yieldLoop();
  }
  // Today and later can still change even when every race shows final. Some races never show final in FormFav
  // (a race taken off the card, a result that never arrives): days older than SETTLE_DAYS count as finished anyway,
  // so refreshes don't keep re-reading them. A day with 0 races is not closed while that window is still open.
  const { today } = span();
  if (date >= today) complete = false;
  const emptyOpen = meetings.some((meeting) => !meeting.races.length);
  if (emptyOpen && date >= shift(today, -SETTLE_DAYS)) complete = false;
  const mark = formFavMark("/form/meetings", { date, race_code: code, timezone: TZ });
  const saved = mark?.savedAt ? { fromSaved: true, savedAt: mark.savedAt } : { fromSaved: false, savedAt: null };
  if (date < shift(today, -SETTLE_DAYS) && !emptyOpen) return { v: 1, date, code, complete: true, money: true, meetings: meetings.map(settleMeeting), ...saved };
  return { v: 1, date, code, complete, money: true, meetings, ...saved };
}

export function parseSaved(body: string, date: string, code: IndexCode): Day | null {
  try {
    const d = JSON.parse(body);
    if (d?.v !== 1 || d.date !== date || d.code !== code || !Array.isArray(d.meetings)) return null;
    const money = d.money === true;
    return {
      v: 1,
      date,
      code,
      complete: true,
      money,
      // Only finished days are saved, so an interim race in one has settled.
      meetings: list(d.meetings, 300).map((m) => settleMeeting({
        track: str(m?.track),
        slug: str(m?.slug) ?? "",
        country: str(m?.country) ?? "",
        races: list(m?.races, 30).map((r) => ({
          number: num(r?.number),
          name: str(r?.name),
          distance: str(r?.distance),
          raceClass: str(r?.raceClass),
          startTime: str(r?.startTime),
          status: str(r?.status),
          abandoned: bool(r?.abandoned),
          purse: money ? moneyAmount(r?.purse) : null,
          purseCurrency: money && typeof r?.purseCurrency === "string" ? r.purseCurrency : null,
          purseFormatted: money && typeof r?.purseFormatted === "string" ? r.purseFormatted : null,
          claimingPrice: money ? moneyAmount(r?.claimingPrice) : null,
          claimingPriceMin: money ? moneyAmount(r?.claimingPriceMin) : null,
          claimingPriceMax: money ? moneyAmount(r?.claimingPriceMax) : null,
          conditions: str(r?.conditions),
          sexRestriction: sexRestrictionOf(r),
          runners: list(r?.runners, 40)
            .map((p) => ({
              name: str(p?.name) ?? "",
              jockey: str(p?.jockey),
              trainer: str(p?.trainer),
              number: num(p?.number),
              position: num(p?.position),
              scratched: bool(p?.scratched),
              claimingPrice: money ? moneyAmount(p?.claimingPrice) : null,
            }))
            .filter((p) => p.name),
          wps: Array.isArray(r?.wps)
            ? r.wps
                .map((row: any) => ({
                  program: num(row?.program) ?? 0,
                  horse: str(row?.horse),
                  win: num(row?.win),
                  place: num(row?.place),
                  show: num(row?.show),
                }))
                .filter((row: RaceWps) => row.program > 0 && (row.win != null || row.place != null || row.show != null))
            : undefined,
        })),
      })),
    };
  } catch {
    return null;
  }
}

/** Copies purse and claiming prices onto a saved day, matched by track and race number. Results already stored stay. */
function mergeMoney(saved: Day, live: Day): Day {
  const liveRace = new Map<string, Race>();
  for (const meeting of live.meetings) for (const race of meeting.races) if (race.number != null) liveRace.set(`${meeting.slug}|${race.number}`, race);
  return {
    ...saved,
    money: true,
    meetings: saved.meetings.map((meeting) => ({
      ...meeting,
      races: meeting.races.map((race) => {
        const fresh = race.number == null ? undefined : liveRace.get(`${meeting.slug}|${race.number}`);
        if (!fresh) return race;
        const tags = new Map(fresh.runners.map((runner) => [runner.number, runner.claimingPrice ?? null]));
        return {
          ...race,
          purse: fresh.purse ?? null,
          purseCurrency: fresh.purseCurrency ?? null,
          purseFormatted: fresh.purseFormatted ?? null,
          claimingPrice: fresh.claimingPrice ?? null,
          claimingPriceMin: fresh.claimingPriceMin ?? null,
          claimingPriceMax: fresh.claimingPriceMax ?? null,
          runners: race.runners.map((runner) => ({
            ...runner,
            claimingPrice: runner.number != null && tags.has(runner.number) ? (tags.get(runner.number) ?? null) : (runner.claimingPrice ?? null),
          })),
        };
      }),
    })),
  };
}

/** Reads what's due (unfinished days, yesterday … +2, anything missing), keeping old data for days that fail. */
export function refreshIndex(): Promise<void> {
  if (running) return running;
  refreshStartedAt = clock().getTime();
  running = import("./reliabilityGuards.js").then(({ recordPipelineRun }) =>
    recordPipelineRun("formfav", () => refreshIndexInner(), () => ({
      status: loadError ? "failed" : "ok",
      counts: lastRun
        ? { calls: lastRun.calls, daysRead: lastRun.daysRead, daysLoaded: lastRun.daysLoaded, failed: lastRun.failed }
        : { calls: null, daysRead: null, daysLoaded: null, failed: null },
      errorReason: loadError || "",
    })),
  ).then(() => undefined).finally(() => {
    running = null;
  });
  return running;
}

function refreshIndexInner(): Promise<void> {
  return runAsBackground(async () => {
    const run = { startedAt: clock().toISOString(), finishedAt: null as string | null, calls: 0, daysRead: 0, daysLoaded: 0, failed: 0 };
    lastRun = run;
    const all = windowDays();
    const keep = new Set(all.flatMap((d) => INDEX_CODES.map((c) => `${c}/${d}`)));
    for (const k of [...days.keys()]) if (!keep.has(k)) days.delete(k);
    const yesterday = shift(span().today, -1);
    const jobs = all.flatMap((date) => INDEX_CODES.map((code) => ({ date, code })));
    const saved = store();
    let next = 0;
    let sinceRebuild = 0;
    let rebuildingLists = false;
    const firstBuild = !everRefreshed;
    const rebuildIfDue = async () => {
      if (!firstBuild || rebuildingLists || sinceRebuild < 4) return;
      sinceRebuild = 0;
      rebuildingLists = true;
      try {
        await rebuild();
      } finally {
        rebuildingLists = false;
      }
    };
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < jobs.length) {
          const { date, code } = jobs[next++];
          const key = `${code}/${date}`;
          const have = days.get(key);
          if (have?.complete && date < yesterday) continue;
          if (!have && saved && date < yesterday) {
            const body = await saved.get(key).catch(() => null);
            let day = body ? parseSaved(body, date, code) : null;
            if (day && !day.money) {
              const side = await saved.get(`money/${key}`).catch(() => null);
              const overlay = side ? parseSaved(side, date, code) : null;
              if (overlay?.money) day = mergeMoney(day, overlay);
              else {
                try {
                  // Finished days stay as saved. Prices are copied on by race number, once, into a separate key.
                  const live = await readDay(date, code, () => run.calls++);
                  day = mergeMoney(day, live);
                  run.daysRead++;
                  await saved.put(`money/${key}`, JSON.stringify(day)).catch(() => undefined);
                } catch {
                  // The saved results stay. The next refresh tries the prices again.
                }
              }
            }
            if (day) {
              days.set(key, day);
              run.daysLoaded++;
              sinceRebuild++;
              await rebuildIfDue();
              await yieldLoop();
              continue;
            }
          }
          try {
            const day = await readDay(date, code, () => run.calls++);
            days.set(key, day);
            run.daysRead++;
            if (saved && day.complete && date < yesterday) await saved.put(key, JSON.stringify(day)).catch(() => undefined);
          } catch {
            run.failed++;
            if (!days.has(key) && savedReadsEnabled()) {
              const stored = await catalogIndexDay(date, code).catch(() => null);
              if (stored) {
                days.set(key, stored);
                run.daysLoaded++;
              }
            }
          }
          sinceRebuild++;
          await rebuildIfDue();
          await yieldLoop();
        }
      }),
    );
    loadError = run.failed > 0 && days.size === 0 ? "Race data couldn't be loaded." : null;
    everRefreshed = true;
    updatedAt = clock().toISOString();
    run.finishedAt = updatedAt;
    await rebuild();
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // a listener's problem never fails the refresh
      }
    }
  }).catch(() => {
    loadError = "Race data couldn't be loaded.";
    everRefreshed = true;
    updatedAt = clock().toISOString();
    if (lastRun && !lastRun.finishedAt) lastRun.finishedAt = updatedAt;
  }).then(() => undefined);
}

/** Today, yesterday, and any still-open day in the settle window. Bounded so race-day polling stays cheap. */
export function raceDayPollJobs(): Array<{ date: string; code: IndexCode }> {
  const { today } = span();
  const yesterday = shift(today, -1);
  const oldest = shift(today, -SETTLE_DAYS);
  const dates = new Set<string>([yesterday, today]);
  for (const day of days.values()) {
    if (day.date >= oldest && day.date <= today && !day.complete) dates.add(day.date);
  }
  return [...dates].sort().flatMap((date) => INDEX_CODES.map((code) => ({ date, code })));
}

/**
 * Re-reads only active race-day and recent unfinished cards. Shares the full-refresh lock so the
 * 3-minute poll never overlaps a 30-minute window rebuild.
 */
export function refreshRaceDay(): Promise<void> {
  if (running) return running;
  refreshStartedAt = clock().getTime();
  running = runAsBackground(async () => {
    const run = { startedAt: clock().toISOString(), finishedAt: null as string | null, calls: 0, daysRead: 0, daysLoaded: 0, failed: 0 };
    lastRun = run;
    const jobs = raceDayPollJobs();
    const saved = store();
    let next = 0;
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < jobs.length) {
          const { date, code } = jobs[next++];
          const key = `${code}/${date}`;
          try {
            const day = await readDay(date, code, () => run.calls++);
            days.set(key, day);
            run.daysRead++;
            const yesterday = shift(span().today, -1);
            if (saved && day.complete && date < yesterday) await saved.put(key, JSON.stringify(day)).catch(() => undefined);
          } catch {
            run.failed++;
          }
          await yieldLoop();
        }
      }),
    );
    everRefreshed = true;
    updatedAt = clock().toISOString();
    run.finishedAt = updatedAt;
    await rebuild();
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // a listener's problem never fails the refresh
      }
    }
  }).catch(() => {
    loadError = "Race data couldn't be loaded.";
    everRefreshed = true;
    updatedAt = clock().toISOString();
    if (lastRun && !lastRun.finishedAt) lastRun.finishedAt = updatedAt;
  }).finally(() => {
    running = null;
  });
  return running;
}

const listeners = new Set<() => void>();
/** Runs `fn` after every finished refresh (lib/formFavSync.ts). Returns a function that stops it. */
export function onIndexRefreshed(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** For tests and the CLI: wait for the refresh in progress, if any. */
export const indexSettled = () => running ?? Promise.resolve();

/** Starts a first refresh when a list is asked for before the schedule has run (or with the schedule off in dev). */
export function ensureIndex() {
  if (!everRefreshed && !running && process.env.FORMFAV_INDEX?.trim().toLowerCase() !== "off" && (formFavKey() || savedReadsEnabled())) void refreshIndex();
}

let scheduleOn = false;
export function startFormFavIndex(): boolean {
  if (scheduleOn || process.env.NODE_ENV === "test") return false;
  if (process.env.FORMFAV_INDEX?.trim().toLowerCase() === "off") return false;
  if (!formFavKey() && !savedReadsEnabled()) return false;
  scheduleOn = true;
  const tick = () => {
    void import("./bootQueue.js")
      .then(({ enqueueWarmJob }) => enqueueWarmJob("formfav-index", () => refreshIndex().then(() => undefined)))
      .catch(() => undefined);
  };
  const raceDayTick = () => void refreshRaceDay().catch(() => undefined);
  if (FIRST_RUN_MS <= 0) tick();
  else setTimeout(tick, FIRST_RUN_MS).unref();
  setInterval(tick, EVERY_MS).unref();
  setInterval(raceDayTick, RACE_DAY_POLL_MS).unref();
  return true;
}

export function hasIndexedDays() {
  return days.size > 0;
}

export function indexStatus() {
  const { from, to } = span();
  const stored = [...days.values()].filter((day) => day.fromSaved);
  const outage = !!formFavFailure() || (lastRun?.failed ?? 0) > 0;
  const saved = stored.length > 0 && outage;
  const savedAt = saved ? stored.map((day) => day.savedAt).filter((value): value is string => !!value).sort()[0] ?? null : null;
  const overdue = !everRefreshed && refreshStartedAt > 0 && clock().getTime() - refreshStartedAt > BUILD_LIMIT_MS;
  return { building: !everRefreshed && !overdue, updatedAt, coverage: { from, to }, lastRun, saved, stale: saved, savedAt, loadError: loadError ?? (overdue ? "Race data couldn't be loaded." : null) };
}

/**
 * A copy of one New York day's meetings as the index holds them, both codes (GET /api/public/racing/meetings). Read
 * only: it never calls FormFav and never starts a refresh, so public traffic can't spend the shared quota. null when
 * the index holds neither code for that day (outside the window, or every read of it failed); [] when it holds the day
 * and there was no racing.
 */
export function indexedMeetings(date: string): (Meeting & { code: IndexCode })[] | null {
  const held = INDEX_CODES.filter((code) => days.has(`${code}/${date}`));
  if (!held.length) return null;
  return held.flatMap((code) => days.get(`${code}/${date}`)!.meetings.map((m) => ({ ...structuredClone(m), code })));
}

// ── derived A–Z lists ────────────────────────────────────────────────────────────────────────────────────────────────
export interface Start {
  date: string;
  code: IndexCode;
  timezone: string;
  track: string | null;
  slug: string;
  country: string;
  raceNumber: number | null;
  raceName: string | null;
  /** As FormFav writes it, e.g. "1308m" (null in days saved before it was kept). */
  distance: string | null;
  startTime: string | null;
  status: string | null;
  position: number | null;
  /** Runners not scratched. */
  fieldSize: number | null;
  scratched: boolean;
  jockey: string | null;
  trainer: string | null;
  purse?: number | null;
  purseCurrency?: string | null;
  purseFormatted?: string | null;
  claimingPrice?: number | null;
  claimingPriceMin?: number | null;
  claimingPriceMax?: number | null;
}
type Bucket = { rides: number; wins: number; places: number; upcoming: number; tracks: Set<string>; last: string | null };
interface HorseEntry {
  name: string;
  code: IndexCode;
  starts: Start[];
}
interface PersonEntry {
  kind: "jockey" | "trainer";
  name: string;
  sortKey: string;
  buckets: Map<string, Bucket>; // `${code}|${country}`
}
function emptyDerived() {
  return { horses: [] as HorseEntry[], horseByKey: new Map<string, HorseEntry>(), jockeys: [] as PersonEntry[], trainers: [] as PersonEntry[] };
}
let derived = emptyDerived();

const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
/** How a race-data horse is keyed everywhere outside this file (virtual_horses.formfav_key, follower counts). */
export const horseKey = (name: string, code: string) => `${code}|${fold(name)}`;
/** A person's name for comparing (FormFav writes "J. Acosta" one day and "J Acosta" the next). */
export const personKey = (name: string | null | undefined) => (name ? fold(name.replace(/[.'’,]/g, " ")) : "");
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const SUFFIX = /^\(?(jr|jnr|sr|snr|ii|iii|iv)\.?\)?$/i;
/** "Joel Rosario" → "Rosario, Joel"; "Robert Medina Jr." / "Andres Adame (Jnr)" → "Medina, Robert Jr." (for sorting only). */
export function surnameKey(name: string) {
  const words = name.replace(/,/g, " ").trim().split(/\s+/).filter(Boolean);
  let i = words.length - 1;
  while (i > 0 && SUFFIX.test(words[i])) i--;
  if (i <= 0) return name.trim();
  return `${words[i]}, ${[...words.slice(0, i), ...words.slice(i + 1)].join(" ")}`;
}
const PLACEHOLDER_PERSON = /^(to announced|tba|tbd|n\/?a|unknown|none)$/i;
/** Entry cards use "To Announced" when the rider or trainer is not named yet. */
export function placeholderPerson(name: string | null | undefined) {
  return !name || PLACEHOLDER_PERSON.test(name.trim().replace(/\s+/g, " "));
}
const isRide = (s: Start) => !s.scratched && s.status === "final";
const isUpcoming = (s: Start, today: string) => !s.scratched && s.status !== "final" && s.status !== "abandoned" && s.date >= today;

async function rebuild() {
  const horseByKey = new Map<string, HorseEntry>();
  const people = new Map<string, PersonEntry>();
  const { today } = span();
  const person = (kind: "jockey" | "trainer", name: string | null, s: Start) => {
    if (!name || placeholderPerson(name)) return;
    // Punctuation, spacing, and a middle name are one person. Nothing on disk is renamed.
    const key = `${kind}|${personGroup(name)}`;
    let p = people.get(key);
    if (!p) people.set(key, (p = { kind, name, sortKey: surnameKey(name), buckets: new Map() }));
    else {
      const shown = richerPersonName(p.name, name);
      if (shown !== p.name) {
        p.name = shown;
        p.sortKey = surnameKey(shown);
      }
    }
    const bk = `${s.code}|${s.country}`;
    let b = p.buckets.get(bk);
    if (!b) p.buckets.set(bk, (b = { rides: 0, wins: 0, places: 0, upcoming: 0, tracks: new Set(), last: null }));
    if (isRide(s)) {
      b.rides++;
      if (s.position === 1) b.wins++;
      if (s.position !== null && s.position <= 3) b.places++;
      b.tracks.add(s.slug);
      if (!b.last || s.date > b.last) b.last = s.date;
    } else if (isUpcoming(s, today)) b.upcoming++;
  };
  for (const day of days.values()) {
    for (const m of day.meetings)
      for (const r of m.races) {
        const fieldSize = r.runners.filter((x) => !x.scratched).length || null;
        for (const p of r.runners) {
          const s: Start = {
            date: day.date,
            code: day.code,
            timezone: TZ,
            track: m.track,
            slug: m.slug,
            country: m.country,
            raceNumber: r.number,
            raceName: r.name,
            distance: r.distance ?? null,
            startTime: r.startTime,
            status: r.abandoned ? "abandoned" : r.status,
            position: p.position,
            fieldSize,
            scratched: p.scratched,
            jockey: p.jockey,
            trainer: p.trainer,
            purse: r.purse ?? null,
            purseCurrency: r.purseCurrency ?? null,
            purseFormatted: r.purseFormatted ?? null,
            claimingPrice: p.claimingPrice ?? null,
            claimingPriceMin: r.claimingPriceMin ?? null,
            claimingPriceMax: r.claimingPriceMax ?? null,
          };
          const hk = `${fold(p.name)}|${day.code}`;
          let h = horseByKey.get(hk);
          if (!h) horseByKey.set(hk, (h = { name: p.name, code: day.code, starts: [] }));
          h.starts.push(s);
          if (!p.scratched) {
            person("jockey", p.jockey, s);
            person("trainer", p.trainer, s);
          }
        }
      }
    await yieldLoop();
  }
  const byTime = (a: Start, b: Start) => (b.date + (b.startTime ?? "")).localeCompare(a.date + (a.startTime ?? ""));
  let sorted = 0;
  for (const h of horseByKey.values()) {
    h.starts.sort(byTime);
    if (++sorted % 400 === 0) await yieldLoop();
  }
  await yieldLoop();
  const horses = [...horseByKey.values()].sort((a, b) => collator.compare(a.name, b.name) || a.code.localeCompare(b.code));
  await yieldLoop();
  const sortPeople = (kind: "jockey" | "trainer") =>
    [...people.values()].filter((p) => p.kind === kind).sort((a, b) => collator.compare(a.sortKey, b.sortKey) || collator.compare(a.name, b.name));
  const jockeys = sortPeople("jockey");
  await yieldLoop();
  const trainers = sortPeople("trainer");
  derived = { horses, horseByKey, jockeys, trainers };
}

// ── queries ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface ListQuery {
  offset: number;
  limit: number;
  q?: string;
  codes: IndexCode[];
  countries: string[];
}
function page<T>(rows: T[], offset: number, limit: number) {
  return { records: rows.slice(offset, offset + limit), nextOffset: offset + limit < rows.length ? offset + limit : null, total: rows.length };
}

function horseSummary(h: HorseEntry, today: string) {
  const rides = h.starts.filter(isRide);
  const last = rides[0] ?? null;
  const next = [...h.starts].reverse().find((s) => isUpcoming(s, today)) ?? null;
  const latest = h.starts.find((s) => !s.scratched) ?? h.starts[0];
  return {
    name: h.name,
    code: h.code,
    countries: [...new Set(h.starts.map((s) => s.country))].sort(),
    starts: rides.length,
    wins: rides.filter((s) => s.position === 1).length,
    places: rides.filter((s) => s.position !== null && s.position <= 3).length,
    lastStart: last && {
      date: last.date,
      track: last.track,
      slug: last.slug,
      position: last.position,
      raceNumber: last.raceNumber,
      code: last.code,
      country: last.country,
      timezone: last.timezone,
      fieldSize: last.fieldSize,
      purse: last.purse ?? null,
      purseCurrency: last.purseCurrency ?? null,
      purseFormatted: last.purseFormatted ?? null,
      claimingPrice: last.claimingPrice ?? null,
      claimingPriceMin: last.claimingPriceMin ?? null,
      claimingPriceMax: last.claimingPriceMax ?? null,
    },
    nextEntry: next && {
      date: next.date,
      track: next.track,
      slug: next.slug,
      country: next.country,
      code: next.code,
      timezone: next.timezone,
      raceNumber: next.raceNumber,
      startTime: next.startTime,
      purse: next.purse ?? null,
      purseCurrency: next.purseCurrency ?? null,
      purseFormatted: next.purseFormatted ?? null,
      claimingPrice: next.claimingPrice ?? null,
      claimingPriceMin: next.claimingPriceMin ?? null,
      claimingPriceMax: next.claimingPriceMax ?? null,
    },
    jockey: latest?.jockey ?? null,
    trainer: latest?.trainer ?? null,
  };
}

/**
 * Horses A–Z (Stayblz Data), or with `rank` (follower counts by horseKey) the most followed first, then A–Z
 * (Virtual Stayblz → Racing horses). `only` keeps just those keys. Records carry `followers` when ranked.
 */
export function listHorses(q: ListQuery, opts: { rank?: Map<string, number>; only?: Set<string> } = {}) {
  const { today } = span();
  const needle = q.q ? fold(q.q) : "";
  let rows = derived.horses.filter(
    (h) =>
      q.codes.includes(h.code) &&
      h.starts.some((s) => q.countries.includes(s.country)) &&
      (!needle || fold(h.name).includes(needle)) &&
      (!opts.only || opts.only.has(horseKey(h.name, h.code))),
  );
  const rank = opts.rank;
  if (rank) {
    // Followed horses (few) by count, the rest keep their A–Z order; ties stay A–Z (stable sort).
    const followed = rows.filter((h) => (rank.get(horseKey(h.name, h.code)) ?? 0) > 0);
    followed.sort((a, b) => (rank.get(horseKey(b.name, b.code)) ?? 0) - (rank.get(horseKey(a.name, a.code)) ?? 0));
    rows = [...followed, ...rows.filter((h) => !((rank.get(horseKey(h.name, h.code)) ?? 0) > 0))];
  }
  const p = page(rows, q.offset, q.limit);
  return {
    ...p,
    records: p.records.map((h) => ({
      ...horseSummary(h, today),
      ...(rank ? { followers: rank.get(horseKey(h.name, h.code)) ?? 0 } : {}),
    })),
    ...indexStatus(),
    lastRun: undefined,
  };
}

/** Did this jockey/driver or trainer ride or train in the US/Canada window? (Their FormFav stats are shown only then.) */
export function knownPerson(kind: "jockey" | "trainer", name: string) {
  if (placeholderPerson(name)) return false;
  const needle = personGroup(name);
  return (kind === "jockey" ? derived.jockeys : derived.trainers).some((p) => personGroup(p.name) === needle);
}

/** Window rides and upcoming mounts for one merged person, matching the A–Z card. */
export function personWindow(kind: "jockey" | "trainer", name: string) {
  if (placeholderPerson(name)) return null;
  const needle = personGroup(name);
  const row = personRows(kind, { codes: INDEX_CODES, countries: ["us", "ca"] }).find((p) => personGroup(p.name) === needle);
  return row ? { name: row.name, rides: row.rides, wins: row.wins, places: row.places, upcoming: row.upcoming } : null;
}
/** Is this a US/Canada track in the window (by FormFav slug)? */
export function knownTrack(slug: string) {
  for (const day of days.values()) if (day.meetings.some((m) => m.slug === slug)) return true;
  return false;
}

/** New York "today" as the index sees it (its clock can be moved in tests). */
export const indexToday = () => span().today;
/** The first day of the window (New York). */
export const windowStart = () => span().from;
/** YYYY-MM-DD `n` days from `iso`. */
export const shiftDay = shift;
/** Finished days in memory that won't change any more (complete and before yesterday): what the history keeps. */
export function finishedDays(): Day[] {
  const yesterday = shift(span().today, -1);
  return [...days.values()].filter((d) => d.complete && d.date < yesterday).sort((a, b) => a.date.localeCompare(b.date));
}
/** Where finished days are saved (R2 in production), or null. */
export const savedDayStore = () => store();

export function getHorse(name: string, code: IndexCode) {
  const h = derived.horseByKey.get(`${fold(name)}|${code}`);
  if (!h) return null;
  return { ...horseSummary(h, span().today), history: h.starts };
}

const HORSE_SUFFIX = /\s*\([a-z]{2,3}\)\s*$/i;
/** Folded name without a trailing state or country suffix such as `(KY)` or `(IRE)`. */
export function bareHorseName(name: string) {
  return fold(name).replace(HORSE_SUFFIX, "").trim();
}

/**
 * Window horse whose name matches after a trailing `(KY)` / `(IRE)` suffix.
 * Used only after an exact `getHorse` miss. Two different suffixed names stay unmatched.
 */
export function getHorseByBareName(name: string, code: IndexCode) {
  const exact = getHorse(name, code);
  if (exact) return exact;
  const bare = bareHorseName(name);
  if (!bare) return null;
  const matches = derived.horses.filter((h) => h.code === code && bareHorseName(h.name) === bare);
  if (matches.length !== 1) return null;
  const only = matches[0];
  if (fold(name) !== bare && fold(only.name) !== bare && fold(only.name) !== fold(name)) return null;
  return { ...horseSummary(only, span().today), history: only.starts };
}

type PersonRow = {
  kind: "jockey" | "trainer";
  name: string;
  rides: number;
  wins: number;
  places: number;
  winRate: number | null;
  upcoming: number;
  tracks: number;
  lastRide: string | null;
};
/** Jockeys/drivers or trainers with rides or entries for these codes and countries, A–Z. */
function personRows(kind: "jockey" | "trainer", q: { q?: string; codes: readonly string[]; countries: readonly string[] }): PersonRow[] {
  const needle = q.q ? personKey(q.q) : "";
  const wanted = (bk: string) => {
    const [code, country] = bk.split("|");
    return q.codes.includes(code) && q.countries.includes(country);
  };
  const rows: PersonRow[] = [];
  for (const p of kind === "jockey" ? derived.jockeys : derived.trainers) {
    if (needle && !personKey(p.name).includes(needle)) continue;
    const picked = [...p.buckets.entries()].filter(([bk]) => wanted(bk)).map(([, b]) => b);
    if (!picked.length) continue;
    const rides = picked.reduce((n, b) => n + b.rides, 0);
    const upcoming = picked.reduce((n, b) => n + b.upcoming, 0);
    if (!rides && !upcoming) continue;
    const wins = picked.reduce((n, b) => n + b.wins, 0);
    rows.push({
      kind,
      name: p.name,
      rides,
      wins,
      places: picked.reduce((n, b) => n + b.places, 0),
      winRate: rides ? wins / rides : null,
      upcoming,
      tracks: new Set(picked.flatMap((b) => [...b.tracks])).size,
      lastRide: picked.reduce<string | null>((d, b) => (b.last && (!d || b.last > d) ? b.last : d), null),
    });
  }
  return rows;
}

export function listPeople(kind: "jockey" | "trainer", q: ListQuery) {
  return { ...page(personRows(kind, q), q.offset, q.limit), ...indexStatus(), lastRun: undefined };
}

// ── dashboard overview ───────────────────────────────────────────────────────────────────────────────────────────────
const STAKES_CLASS = /stake|grade|^\s*g\s*[1-3]\s*$|listed/i;
const STAKES_NAME = /stakes|\(g[1-3]\)|\bgrade\b|\bderby\b|\boaks\b|futurity|invitational|breeders'? cup/i;
/** A stakes (or graded / listed) race, by FormFav's class or, failing that, by its name. */
export function isStakes(r: { raceClass?: string | null; name?: string | null }) {
  return (!!r.raceClass && STAKES_CLASS.test(r.raceClass)) || (!!r.name && STAKES_NAME.test(r.name));
}

export interface OverviewQuery {
  codes: IndexCode[];
  countries: string[];
  /** A track slug: only its races in upcoming / results / stakes. */
  track?: string;
}
export interface OverviewRace {
  date: string;
  code: IndexCode;
  timezone: string;
  track: string | null;
  slug: string;
  country: string;
  raceNumber: number | null;
  raceName: string | null;
  raceClass: string | null;
  distance: string | null;
  startTime: string | null;
  /** Runners not scratched. */
  runners: number;
  stakes: boolean;
  purse: number | null;
  purseCurrency: string | null;
  purseFormatted: string | null;
  claimingPrice: number | null;
  claimingPriceMin: number | null;
  claimingPriceMax: number | null;
  sexRestriction: SexRestriction | null;
}
export interface OverviewResult extends OverviewRace {
  placings: { position: number; name: string; jockey: string | null; trainer: string | null; claimingPrice: number | null }[];
}

const UPCOMING_MAX = 40;
const RESULTS_MAX = 40;
const STAKES_MAX = 20;
const LEADERS_MAX = 10;
/** A race whose start time passed this long ago with no result still counts as "next up" (results lag). */
const LATE_MS = 20 * 60_000;

/**
 * What the dashboard shows, from the index only (no FormFav calls): today's tracks, the next races, the latest
 * results, stakes races, leaders by wins and horses in form over the window.
 */
export function overview(q: OverviewQuery) {
  const { today } = span();
  const now = clock().getTime();
  const upcoming: OverviewRace[] = [];
  const results: OverviewResult[] = [];
  const tracks = new Map<string, { slug: string; name: string | null; country: string; codes: IndexCode[] }>();
  let meetingsToday = 0;
  let racesToday = 0;
  let resultsToday = 0;
  let stakesAhead = 0;
  for (const day of days.values()) {
    if (!q.codes.includes(day.code)) continue;
    for (const m of day.meetings) {
      if (!q.countries.includes(m.country)) continue;
      if (day.date === today && m.races.length) {
        meetingsToday++;
        const t = tracks.get(m.slug);
        if (t) t.codes.includes(day.code) || t.codes.push(day.code);
        else tracks.set(m.slug, { slug: m.slug, name: m.track, country: m.country, codes: [day.code] });
      }
      for (const r of m.races) {
        const final = r.status === "final" && !r.abandoned;
        const stakes = isStakes(r);
        const ahead = !r.abandoned && r.status !== "final" && r.status !== "abandoned" && day.date >= today;
        if (day.date === today && !r.abandoned) racesToday++;
        if (day.date === today && final) resultsToday++;
        if (ahead && stakes) stakesAhead++;
        if (q.track && m.slug !== q.track) continue;
        const base: OverviewRace = {
          date: day.date,
          code: day.code,
          timezone: TZ,
          track: m.track,
          slug: m.slug,
          country: m.country,
          raceNumber: r.number,
          raceName: r.name,
          raceClass: r.raceClass ?? null,
          distance: r.distance ?? null,
          startTime: r.startTime,
          runners: r.runners.filter((x) => !x.scratched).length,
          stakes,
          purse: r.purse ?? null,
          purseCurrency: r.purseCurrency ?? null,
          purseFormatted: r.purseFormatted ?? null,
          claimingPrice: r.claimingPrice ?? null,
          claimingPriceMin: r.claimingPriceMin ?? null,
          claimingPriceMax: r.claimingPriceMax ?? null,
          sexRestriction: r.sexRestriction ?? sexRestrictionOf(r),
        };
        if (ahead) {
          const at = r.startTime ? Date.parse(r.startTime) : NaN;
          if (Number.isNaN(at) || at >= now - LATE_MS || day.date > today) upcoming.push(base);
        } else if (final) {
          const placings = r.runners
            .filter((x) => !x.scratched && x.position !== null && x.position <= 3)
            .sort((a, b) => a.position! - b.position!)
            .map((x) => ({ position: x.position!, name: x.name, jockey: x.jockey, trainer: x.trainer, claimingPrice: x.claimingPrice ?? null }));
          if (placings.length) results.push({ ...base, placings });
        }
      }
    }
  }
  const when = (r: OverviewRace) => r.date + (r.startTime ?? "~") + String(r.raceNumber ?? 0).padStart(2, "0");
  upcoming.sort((a, b) => when(a).localeCompare(when(b)) || (a.track ?? "").localeCompare(b.track ?? ""));
  results.sort((a, b) => when(b).localeCompare(when(a)) || (a.track ?? "").localeCompare(b.track ?? ""));

  // Horses for these codes/countries with their runs there.
  const horseRows = derived.horses
    .filter((h) => q.codes.includes(h.code) && h.starts.some((s) => q.countries.includes(s.country)))
    .map((h) => {
      const rides = h.starts.filter((s) => isRide(s) && q.countries.includes(s.country));
      const wins = rides.filter((s) => s.position === 1).length;
      return { h, rides, wins, places: rides.filter((s) => s.position !== null && s.position <= 3).length };
    })
    .filter((x) => x.rides.length > 0);
  const rate = (wins: number, starts: number) => (starts ? wins / starts : 0);
  /** Ties go to the horse that ran most recently (rides are newest first). */
  const latest = (x: (typeof horseRows)[number]) => (x.rides[0] ? x.rides[0].date + (x.rides[0].startTime ?? "") : "");
  const horseOut = (x: (typeof horseRows)[number]) => ({
    ...horseSummary(x.h, today),
    winRate: rate(x.wins, x.rides.length),
    form: x.rides
      .slice(0, 5)
      .map((s) => (s.position === null ? "-" : s.position > 9 ? "0" : String(s.position)))
      .join("-"),
  });
  const topHorses = [...horseRows]
    .sort(
      (a, b) =>
        b.wins - a.wins ||
        rate(b.wins, b.rides.length) - rate(a.wins, a.rides.length) ||
        b.rides.length - a.rides.length ||
        latest(b).localeCompare(latest(a)) ||
        collator.compare(a.h.name, b.h.name),
    )
    .slice(0, LEADERS_MAX)
    .map(horseOut);
  const inForm = horseRows
    .filter((x) => x.rides.length >= 2 && x.places > 0)
    .sort(
      (a, b) =>
        b.wins - a.wins ||
        rate(b.wins, b.rides.length) - rate(a.wins, a.rides.length) ||
        rate(b.places, b.rides.length) - rate(a.places, a.rides.length) ||
        latest(b).localeCompare(latest(a)) ||
        collator.compare(a.h.name, b.h.name),
    )
    .slice(0, LEADERS_MAX)
    .map(horseOut);
  const topPeople = (kind: "jockey" | "trainer") =>
    personRows(kind, q)
      .filter((p) => p.rides > 0)
      .sort((a, b) => b.wins - a.wins || (b.winRate ?? 0) - (a.winRate ?? 0) || b.rides - a.rides || collator.compare(a.name, b.name))
      .slice(0, LEADERS_MAX);

  return {
    today,
    tracks: [...tracks.values()].sort((a, b) => collator.compare(a.name ?? a.slug, b.name ?? b.slug)),
    counts: { meetingsToday, racesToday, resultsToday, stakesAhead },
    upcoming: upcoming.slice(0, UPCOMING_MAX),
    results: results.slice(0, RESULTS_MAX),
    stakes: {
      upcoming: upcoming.filter((r) => r.stakes).slice(0, STAKES_MAX),
      results: results.filter((r) => r.stakes).slice(0, STAKES_MAX),
    },
    leaders: { horses: topHorses, jockeys: topPeople("jockey"), trainers: topPeople("trainer") },
    inForm,
    ...indexStatus(),
    lastRun: undefined,
  };
}

/** A linked horse's numbers for the dashboard: the summary plus its last 3 finishes (null outside the window). */
export function raceStatus(name: string, code: string) {
  if (!(INDEX_CODES as readonly string[]).includes(code)) return null;
  const h = derived.horseByKey.get(`${fold(name)}|${code}`);
  if (!h) return null;
  const s = horseSummary(h, span().today);
  return {
    starts: s.starts,
    wins: s.wins,
    places: s.places,
    lastStart: s.lastStart,
    nextEntry: s.nextEntry,
    trainer: s.trainer,
    jockey: s.jockey,
    recent: h.starts
      .filter(isRide)
      .slice(0, 3)
      .map((x) => ({
        date: x.date,
        position: x.position,
        track: x.track,
        fieldSize: x.fieldSize,
        purse: x.purse ?? null,
        purseCurrency: x.purseCurrency ?? null,
        purseFormatted: x.purseFormatted ?? null,
        claimingPrice: x.claimingPrice ?? null,
        claimingPriceMin: x.claimingPriceMin ?? null,
        claimingPriceMax: x.claimingPriceMax ?? null,
      })),
  };
}
