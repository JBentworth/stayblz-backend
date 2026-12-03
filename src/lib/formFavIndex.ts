/**
 * The A–Z index behind Stayblz Data → Horses and Stats (jockeys, trainers). FormFav has no "list everyone" endpoint,
 * so we read every US/Canada meeting in FormFav's window (New York days today−29 … today+2, thoroughbreds + harness;
 * FormFav has no North American greyhounds) with one `/results/meeting` call per meeting: past meetings come back
 * final with finishing positions, upcoming ones pending with their entries.
 *
 * Cost: a full build is ≈ 66 meeting lists + ≈ 430 meeting results ≈ 500 FormFav calls; a refresh only re-reads days
 * that aren't final yet (at most the last 3 days) plus yesterday … +2 (≈ 60 calls). Refreshes run 30 s after boot and every 30 min while the
 * server is awake (Render's free plan sleeps). Finished days older than yesterday are saved once to R2
 * (stayblz/formfav/days/<code>/<date>.json, never overwritten) and read back on the next boot instead of calling
 * FormFav — only in production or with FORMFAV_INDEX_PERSIST=on, so local development doesn't write to the shared
 * bucket. FORMFAV_INDEX=off stops the automatic refreshes.
 *
 * Breed (lib/formFavBreed.ts): meeting results have no sire, so the card of every flat race up to 1,010 yards is read
 * once as well (≈ 17 a day; ≈ 500 in a full build, and after a restart for saved days from before sires were kept).
 * An upcoming card is read again only when a new name is entered.
 *
 * Claiming prices: FormFav's class text, and for a few tracks their own entry sheets (lib/trackSheets.ts), which are kept
 * apart from the days (R2 stayblz/formfav/sheets/<track>/<date>.json) and matched to the races by the horses in them.
 * Days saved before 2026-11-28 have no class text: lib/formFavPastClasses.ts has it.
 */
import { FormFavError, bool, fetchJson, formFavKey, list, num, str } from "./formFav";
import { r2Storage, StorageError } from "./r2Storage";
import { LONG_YARDS, breedView, fieldBreeds, horseBreed, raceBreed, yards, type Breed, type BreedCall, type FlatBreed } from "./formFavBreed";
import { claimPrice, raceType, type ClaimPrice } from "./formFavConditions";
import { ensureRates, inUsd } from "./cadRate";
import { PAST_CLASSES } from "./formFavPastClasses";
import { loadSheets, readSheets, sheetRaceOf } from "./trackSheets";

const TZ = "America/New_York";
const BACK_DAYS = 29;
const AHEAD_DAYS = 2;
const SETTLE_DAYS = 3;
const PARALLEL = 4;
const EVERY_MS = 30 * 60_000;
const FIRST_RUN_MS = 30_000;
export const INDEX_CODES = ["gallops", "harness"] as const;
export type IndexCode = (typeof INDEX_CODES)[number];
const COUNTRIES = new Set(["us", "ca"]);

// ── stored shape ─────────────────────────────────────────────────────────────────────────────────────────────────────
interface Runner {
  name: string;
  jockey: string | null;
  trainer: string | null;
  number: number | null;
  position: number | null;
  scratched: boolean;
  /** From the race card, for flat races up to LONG_YARDS only: undefined = not read yet, null = FormFav has none. */
  sire?: string | null;
}
interface Race {
  number: number | null;
  name: string | null;
  distance: string | null;
  /** FormFav's class for the race ("Stakes", "G1", "Allowance" …); null in days saved before it was kept. */
  raceClass?: string | null;
  startTime: string | null;
  status: string | null;
  abandoned: boolean;
  runners: Runner[];
}
interface Meeting {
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
  meetings: Meeting[];
}

// ── persistence ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface IndexStore {
  /** The saved day, or null when there is none. */
  get(key: string): Promise<string | null>;
  /** Save a finished day (an existing copy is left as it is). */
  put(key: string, body: string): Promise<void>;
}
/** "gallops/2026-11-20" (a day) or "sheets/laurel-park/2026-11-20" (a track's entry sheet). */
const r2Key = (key: string) => `formfav/${key.startsWith("sheets/") ? "" : "days/"}${key}.json`;
const r2Store: IndexStore = {
  async get(key) {
    try {
      return (await r2Storage.get("private", r2Key(key))).body.toString("utf8");
    } catch (e) {
      if (e instanceof StorageError && e.code === "not_found") return null;
      throw e;
    }
  },
  async put(key, body) {
    try {
      await r2Storage.put("private", r2Key(key), Buffer.from(body), "application/json");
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
let lastRun: { startedAt: string; finishedAt: string | null; calls: number; daysRead: number; daysLoaded: number; failed: number } | null =
  null;
let clock: () => Date = () => new Date();

/** For tests: forget everything (and optionally pretend it's another moment). */
export function resetIndex(now?: () => Date) {
  days.clear();
  running = null;
  everRefreshed = false;
  updatedAt = null;
  lastRun = null;
  cardTries.clear();
  clock = now ?? (() => new Date());
  derived = emptyDerived();
}

const nyDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shift = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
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
function toRace(r: any, classes: Map<number, string>): Race {
  const number = num(r?.raceNumber);
  return {
    number,
    name: str(r?.raceName),
    distance: str(r?.distance),
    raceClass: str(r?.raceClass) ?? (number !== null ? (classes.get(number) ?? null) : null),
    startTime: str(r?.startTime),
    status: str(r?.resultStatus),
    abandoned: bool(r?.abandoned),
    runners: list(r?.placings, 40)
      .map((p) => ({
        name: str(p?.name) ?? "",
        jockey: str(p?.jockey),
        trainer: str(p?.trainer),
        number: num(p?.number),
        position: num(p?.position),
        scratched: bool(p?.scratched),
      }))
      .filter((p) => p.name),
  };
}
/** Cards that couldn't be read, so one that never comes isn't asked for at every refresh. */
const cardTries = new Map<string, number>();
const MAX_CARD_TRIES = 3;
/** Fills in the sires of a meeting's short races (see the top), from the copy read earlier when the names are the same. */
async function addSires(date: string, m: { slug: string; country: string }, races: Race[], earlier: Race[] | undefined, count: () => void) {
  let added = false;
  for (const r of races) {
    const y = yards(r.distance);
    if (r.number === null || r.abandoned || y === null || y > LONG_YARDS) continue;
    const seen = new Map((earlier?.find((e) => e.number === r.number)?.runners ?? []).map((x) => [fold(x.name), x.sire]));
    for (const x of r.runners) if (x.sire === undefined) x.sire = seen.get(fold(x.name));
    if (r.runners.every((x) => x.sire !== undefined)) continue;
    const key = `${date}|${m.slug}|${r.number}|${r.runners.length}`;
    const tries = cardTries.get(key) ?? 0;
    if (tries >= MAX_CARD_TRIES) continue;
    try {
      count();
      const card = await fetchJson("/form", { date, track: m.slug, race: r.number, race_code: "gallops", country: m.country, timezone: TZ });
      const sires = new Map(list(card?.runners, 40).map((x) => [fold(str(x?.name) ?? ""), str(x?.sire)]));
      for (const x of r.runners) if (x.sire === undefined) x.sire = sires.get(fold(x.name)) ?? null;
      added = true;
    } catch {
      cardTries.set(key, tries + 1); // the breed goes by the field or distance until it can be read
    }
  }
  return added;
}
const raceDone = (r: Race) => r.abandoned || r.status === "final" || r.status === "abandoned";

async function readDay(date: string, code: IndexCode, count: () => void, earlier?: Day): Promise<Day> {
  count();
  const listing = await fetchJson("/form/meetings", { date, race_code: code, timezone: TZ });
  const wanted = list(listing?.meetings, 300).filter((m) => COUNTRIES.has(str(m?.country) ?? "") && str(m?.slug));
  const meetings: Meeting[] = [];
  let complete = true;
  for (const m of wanted) {
    const slug = str(m.slug)!;
    const country = str(m.country)!;
    // The listing carries each race's class; the results call may not.
    const classes = new Map<number, string>();
    for (const lr of list(m?.races, 30)) {
      const n = num(lr?.raceNumber);
      const c = str(lr?.raceClass);
      if (n !== null && c) classes.set(n, c);
    }
    let races: Race[] = [];
    try {
      count();
      const body = await fetchJson("/results/meeting", { date, track: slug, country, race_code: code, timezone: TZ });
      races = list(body?.races, 30).map((r) => toRace(r, classes));
    } catch (e) {
      if (!(e instanceof FormFavError && e.status === 404)) throw e;
      complete = false; // nothing for this meeting yet
    }
    if (code === "gallops") await addSires(date, { slug, country }, races, earlier?.meetings.find((x) => x.slug === slug)?.races, count);
    if (!races.length || !races.every(raceDone)) complete = complete && bool(m.abandoned);
    meetings.push({ track: str(m.track), slug, country, races });
  }
  // Today and later can still change even when every race shows final. Some races never show final in FormFav
  // (a race taken off the card, a result that never arrives): days older than SETTLE_DAYS count as finished anyway,
  // so refreshes don't keep re-reading them.
  const { today } = span();
  if (date >= today) complete = false;
  else if (date < shift(today, -SETTLE_DAYS)) complete = true;
  return { v: 1, date, code, complete, meetings };
}

let pastClasses: Map<string, Map<number, string>> | null = null;
/** A race's class text from before saved days kept it (lib/formFavPastClasses.ts), or null. */
export function pastClass(code: string, date: string, slug: string, number: number | null): string | null {
  if (!pastClasses) {
    pastClasses = new Map();
    for (const line of PAST_CLASSES.split("\n")) {
      const [c, d, s, ...races] = line.split("|");
      if (races.length) pastClasses.set(`${c}|${d}|${s}`, new Map(races.map((r) => [Number(r.slice(0, r.indexOf("="))), r.slice(r.indexOf("=") + 1)])));
    }
  }
  return (number !== null && pastClasses.get(`${code}|${date}|${slug}`)?.get(number)) || null;
}

export function parseSaved(body: string, date: string, code: IndexCode): Day | null {
  try {
    const d = JSON.parse(body);
    if (d?.v !== 1 || d.date !== date || d.code !== code || !Array.isArray(d.meetings)) return null;
    return {
      v: 1,
      date,
      code,
      complete: true,
      meetings: list(d.meetings, 300).map((m) => ({
        track: str(m?.track),
        slug: str(m?.slug) ?? "",
        country: str(m?.country) ?? "",
        races: list(m?.races, 30).map((r) => ({
          number: num(r?.number),
          name: str(r?.name),
          distance: str(r?.distance),
          raceClass: str(r?.raceClass) ?? pastClass(code, date, str(m?.slug) ?? "", num(r?.number)),
          startTime: str(r?.startTime),
          status: str(r?.status),
          abandoned: bool(r?.abandoned),
          runners: list(r?.runners, 40)
            .map((p) => ({
              name: str(p?.name) ?? "",
              jockey: str(p?.jockey),
              trainer: str(p?.trainer),
              number: num(p?.number),
              position: num(p?.position),
              scratched: bool(p?.scratched),
              ...(p?.sire === undefined ? {} : { sire: str(p.sire) }),
            }))
            .filter((p) => p.name),
        })),
      })),
    };
  } catch {
    return null;
  }
}

/** Reads what's due (unfinished days, yesterday … +2, anything missing), keeping old data for days that fail. */
export function refreshIndex(): Promise<void> {
  if (running) return running;
  running = (async () => {
    void ensureRates();
    const run = { startedAt: clock().toISOString(), finishedAt: null as string | null, calls: 0, daysRead: 0, daysLoaded: 0, failed: 0 };
    lastRun = run;
    const all = windowDays();
    const keep = new Set(all.flatMap((d) => INDEX_CODES.map((c) => `${c}/${d}`)));
    for (const k of [...days.keys()]) if (!keep.has(k)) days.delete(k);
    const yesterday = shift(span().today, -1);
    const jobs = all.flatMap((date) => INDEX_CODES.map((code) => ({ date, code })));
    const saved = store();
    let next = 0;
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < jobs.length) {
          const { date, code } = jobs[next++];
          const key = `${code}/${date}`;
          const have = days.get(key);
          if (have?.complete && date < yesterday) continue;
          if (!have && saved && date < yesterday) {
            const body = await saved.get(key).catch(() => null);
            const day = body ? parseSaved(body, date, code) : null;
            if (day) {
              days.set(key, day);
              run.daysLoaded++;
              if (!everRefreshed) rebuild();
              continue;
            }
          }
          try {
            const day = await readDay(date, code, () => run.calls++, have);
            days.set(key, day);
            run.daysRead++;
            if (saved && day.complete && date < yesterday) await saved.put(key, JSON.stringify(day)).catch(() => undefined);
          } catch {
            run.failed++;
          }
          // The first build shows what it has so far; after that once at the end will do (≈ ½ s of CPU each).
          if (!everRefreshed) rebuild();
        }
      }),
    );
    await loadSheets(sheetDays(), saved); // those read before
    everRefreshed = true;
    updatedAt = clock().toISOString();
    rebuild();
    // The lists are ready; breeds get better once the sires of days saved without them are in (before the listeners,
    // which write the breed on linked horses).
    const cards = [...days.values()].filter((d) => d.code === "gallops").flatMap((d) => d.meetings.map((m) => ({ date: d.date, m })));
    let added = false;
    next = 0;
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < cards.length) {
          const { date, m } = cards[next++];
          if (await addSires(date, m, m.races, undefined, () => run.calls++)) added = true;
        }
      }),
    );
    if (added) rebuild();
    run.finishedAt = clock().toISOString();
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // a listener's problem never fails the refresh
      }
    }
    // New entry sheets from the tracks, slowly and on their own: nothing waits for them.
    sheetsRunning = readSheets(sheetDays(), span().today, saved).then(
      (added) => void (added && rebuild()),
      () => undefined,
    );
  })().finally(() => {
    running = null;
  });
  return running;
}

let sheetsRunning: Promise<void> = Promise.resolve();
/** For tests: wait for the entry sheets being read. */
export const sheetsSettled = () => sheetsRunning;
/** The flat racing days in the window, by track. */
function sheetDays() {
  const out = new Map<string, string[]>();
  for (const day of days.values()) if (day.code === "gallops") for (const m of day.meetings) if (m.races.length) out.set(m.slug, [...(out.get(m.slug) ?? []), day.date]);
  return out;
}
const sheetOf = (code: string, date: string, slug: string, r: Race) => (code === "gallops" ? sheetRaceOf(slug, date, r.runners.map((x) => x.name)) : null);
/** "CLAIMING" → "CLAIMING $12,500 – $10,000" when only the track's sheet has the price: the race history keeps this text. */
export function classWithPrice(code: string, date: string, slug: string, r: Race): string | null {
  const text = r.raceClass ?? null;
  const claim = sheetOf(code, date, slug, r)?.race.claim;
  if (!claim || claimPrice(text)) return text;
  const usd = (n: number) => `$${n.toLocaleString("en-US")}`;
  const priced = `${text ?? (claim.kind === "optional" ? "OPTIONAL CLAIMING" : "CLAIMING")} ${usd(claim.max)}${claim.min < claim.max ? ` – ${usd(claim.min)}` : ""}`;
  return claimPrice(priced) ? priced : text;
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
  if (!everRefreshed && !running && formFavKey() && process.env.FORMFAV_INDEX?.trim().toLowerCase() !== "off") void refreshIndex();
}

let scheduleOn = false;
export function startFormFavIndex(): boolean {
  if (scheduleOn || process.env.NODE_ENV === "test" || !formFavKey()) return false;
  if (process.env.FORMFAV_INDEX?.trim().toLowerCase() === "off") return false;
  scheduleOn = true;
  const tick = () => void refreshIndex().catch(() => undefined);
  setTimeout(tick, FIRST_RUN_MS).unref();
  setInterval(tick, EVERY_MS).unref();
  return true;
}

export function indexStatus() {
  const { from, to } = span();
  return { building: !everRefreshed, updatedAt, coverage: { from, to }, lastRun };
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
  raceClass: string | null;
  /** "Maiden claiming" … (lib/formFavConditions.ts). */
  raceType: string | null;
  /**
   * The claiming price: the horse's own where the track's entry sheet was read (null when it ran in the race without one),
   * else the race's from FormFav's class text. In the track's own currency, except in what getHorse and lastClaim return.
   */
  claim: ClaimPrice | null;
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
}
type Bucket = { rides: number; wins: number; places: number; upcoming: number; tracks: Set<string>; last: string | null };
interface HorseEntry {
  name: string;
  code: IndexCode;
  starts: Start[];
  /** Flat horses only (harness = Standardbred). */
  breed: BreedCall | null;
}
interface PersonEntry {
  kind: "jockey" | "trainer";
  name: string;
  sortKey: string;
  buckets: Map<string, Bucket>; // `${code}|${country}`
}
function emptyDerived() {
  return { horses: [] as HorseEntry[], horseByKey: new Map<string, HorseEntry>(), jockeys: [] as PersonEntry[], trainers: [] as PersonEntry[], raceBreeds: new Map<string, FlatBreed | "mixed">() };
}
let derived = emptyDerived();

const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
/** How a race-data horse is keyed everywhere outside this file (virtual_horses.formfav_key, follower counts). */
export const horseKey = (name: string, code: string) => `${code}|${fold(name)}`;
/** A person's name for comparing (FormFav writes "J. Acosta" one day and "J Acosta" the next). */
export const personKey = (name: string | null | undefined) => (name ? fold(name.replace(/\./g, " ")) : "");
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const SUFFIX = /^\(?(jr|jnr|sr|snr|ii|iii|iv)\.?\)?$/i;
/** "Joel Rosario" → "Rosario, Joel"; "Robert Medina Jr." / "Andres Adame (Jnr)" → "Medina, Robert Jr." (for sorting only). */
export function surnameKey(name: string) {
  const words = name.trim().split(/\s+/);
  let i = words.length - 1;
  while (i > 0 && SUFFIX.test(words[i])) i--;
  if (i <= 0) return name.trim();
  return `${words[i]}, ${[...words.slice(0, i), ...words.slice(i + 1)].join(" ")}`;
}
const isRide = (s: Start) => !s.scratched && s.status === "final";
const isUpcoming = (s: Start, today: string) => !s.scratched && s.status !== "final" && s.status !== "abandoned" && s.date >= today;

const raceKey = (code: string, date: string, slug: string, number: number | null) => `${code}|${date}|${slug}|${number}`;

function rebuild() {
  const horseByKey = new Map<string, HorseEntry>();
  const people = new Map<string, PersonEntry>();
  const { today } = span();
  const person = (kind: "jockey" | "trainer", name: string | null, s: Start) => {
    if (!name) return;
    const key = `${kind}|${fold(name)}`;
    let p = people.get(key);
    if (!p) people.set(key, (p = { kind, name, sortKey: surnameKey(name), buckets: new Map() }));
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
  // Names with a start over LONG_YARDS: what the breed of a short race's runners goes by after their sire.
  const ranLong = new Set<string>();
  for (const day of days.values())
    if (day.code === "gallops")
      for (const m of day.meetings)
        for (const r of m.races) if ((yards(r.distance) ?? 0) > LONG_YARDS) for (const p of r.runners) if (!p.scratched) ranLong.add(fold(p.name));
  const raceBreeds = new Map<string, FlatBreed | "mixed">();
  const callOf = new Map<Start, BreedCall | null>();
  const conditions = new Map<string, Pick<Start, "raceType" | "claim">>(); // few different texts, thousands of races
  for (const day of days.values())
    for (const m of day.meetings)
      for (const r of m.races) {
        const fieldSize = r.runners.filter((x) => !x.scratched).length || null;
        const calls = day.code === "gallops" ? fieldBreeds(r.distance, r.runners, (name) => ranLong.has(fold(name))) : [];
        const whole = raceBreed(calls);
        if (whole) raceBreeds.set(raceKey(day.code, day.date, m.slug, r.number), whole);
        const text = `${day.code}|${r.raceClass ?? ""}|${r.name ?? ""}`;
        let about = conditions.get(text);
        if (!about) conditions.set(text, (about = { raceType: raceType(r.raceClass, r.name, day.code), claim: claimPrice(r.raceClass, day.code) }));
        const sheet = sheetOf(day.code, day.date, m.slug, r);
        for (const [i, p] of r.runners.entries()) {
          const s: Start = {
            date: day.date,
            code: day.code,
            timezone: TZ,
            track: m.track,
            slug: m.slug,
            country: m.country,
            raceNumber: r.number,
            raceName: r.name,
            raceClass: r.raceClass ?? null,
            ...about,
            ...(sheet?.race.claim && { claim: ownClaim(sheet, p.name) }),
            distance: r.distance ?? null,
            startTime: r.startTime,
            status: r.abandoned ? "abandoned" : r.status,
            position: p.position,
            fieldSize,
            scratched: p.scratched,
            jockey: p.jockey,
            trainer: p.trainer,
          };
          const hk = `${fold(p.name)}|${day.code}`;
          let h = horseByKey.get(hk);
          if (!h) horseByKey.set(hk, (h = { name: p.name, code: day.code, starts: [], breed: null }));
          h.starts.push(s);
          callOf.set(s, calls[i] ?? null);
          if (!p.scratched) {
            person("jockey", p.jockey, s);
            person("trainer", p.trainer, s);
          }
        }
      }
  const byTime = (a: Start, b: Start) => (b.date + (b.startTime ?? "")).localeCompare(a.date + (a.startTime ?? ""));
  for (const h of horseByKey.values()) {
    h.starts.sort(byTime);
    const ran = h.starts.filter((s) => !s.scratched);
    h.breed = horseBreed((ran.length ? ran : h.starts).map((s) => callOf.get(s) ?? null));
  }
  const horses = [...horseByKey.values()].sort((a, b) => collator.compare(a.name, b.name) || a.code.localeCompare(b.code));
  const sortPeople = (kind: "jockey" | "trainer") =>
    [...people.values()].filter((p) => p.kind === kind).sort((a, b) => collator.compare(a.sortKey, b.sortKey) || collator.compare(a.name, b.name));
  derived = { horses, horseByKey, jockeys: sortPeople("jockey"), trainers: sortPeople("trainer"), raceBreeds };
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
    ...breedOf(h),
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
    },
    jockey: latest?.jockey ?? null,
    trainer: latest?.trainer ?? null,
  };
}

/** A horse's breed for the API: `breedSure` false = only likely. */
const breedOf = (h: HorseEntry): { breed: Breed | null; breedSure: boolean } =>
  h.code === "harness" ? { breed: "standardbred", breedSure: true } : breedView(h.breed);

/** What the horses in a flat race are ("mixed": both breeds), or null when the race isn't in the window. */
export const raceBreedAt = (code: string, date: string, slug: string, number: number | null) =>
  derived.raceBreeds.get(raceKey(code, date, slug, number)) ?? null;

/** The track's sheet for a race in the window (by the runners FormFav has for it), or null. */
export function sheetAt(code: string, date: string, slug: string, names: string[]) {
  return code === "gallops" ? sheetRaceOf(slug, date, names) : null;
}
/** What a horse itself ran for, by the sheet. A horse the sheet doesn't have goes by the race's price. */
export function ownClaim(sheet: NonNullable<ReturnType<typeof sheetRaceOf>>, name: string): ClaimPrice | null {
  const horse = sheet.horse(name);
  if (!horse) return sheet.race.claim;
  return horse.price ? { min: horse.price, max: horse.price, kind: "claiming" } : null;
}

export type LastClaim = ClaimPrice & { date: string; track: string | null };
/** The last claiming price known for a horse before a day, in the window (not every race has its price). US dollars. */
export function lastClaim(name: string, code: string, before: string): LastClaim | null {
  const s = derived.horseByKey.get(`${fold(name)}|${code}`)?.starts.find((x) => x.claim && !x.scratched && x.date < before);
  return s ? { ...inUsd(s.claim!, s.country, s.date), date: s.date, track: s.track } : null;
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
  const needle = fold(name);
  return (kind === "jockey" ? derived.jockeys : derived.trainers).some((p) => fold(p.name) === needle);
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
  return { ...horseSummary(h, span().today), history: h.starts.map((s) => (s.claim && s.country === "ca" ? { ...s, claim: inUsd(s.claim, s.country, s.date) } : s)) };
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
  const needle = q.q ? fold(q.q) : "";
  const wanted = (bk: string) => {
    const [code, country] = bk.split("|");
    return q.codes.includes(code) && q.countries.includes(country);
  };
  const rows: PersonRow[] = [];
  for (const p of kind === "jockey" ? derived.jockeys : derived.trainers) {
    if (needle && !fold(p.name).includes(needle)) continue;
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
  breed: Breed | "mixed" | null;
  startTime: string | null;
  /** Runners not scratched. */
  runners: number;
  stakes: boolean;
}
export interface OverviewResult extends OverviewRace {
  placings: { position: number; name: string; jockey: string | null; trainer: string | null }[];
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
          breed: day.code === "harness" ? "standardbred" : raceBreedAt(day.code, day.date, m.slug, r.number),
          startTime: r.startTime,
          runners: r.runners.filter((x) => !x.scratched).length,
          stakes,
        };
        if (ahead) {
          const at = r.startTime ? Date.parse(r.startTime) : NaN;
          if (Number.isNaN(at) || at >= now - LATE_MS || day.date > today) upcoming.push(base);
        } else if (final) {
          const placings = r.runners
            .filter((x) => !x.scratched && x.position !== null && x.position <= 3)
            .sort((a, b) => a.position! - b.position!)
            .map((x) => ({ position: x.position!, name: x.name, jockey: x.jockey, trainer: x.trainer }));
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
    breed: s.breed,
    breedSure: s.breedSure,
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
      .map((x) => ({ date: x.date, position: x.position, track: x.track, fieldSize: x.fieldSize })),
  };
}
