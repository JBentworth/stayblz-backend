/**
 * Copies FormFav answers into Stayblz tables. The API key is read from FORMFAV_API_KEY and is never logged.
 * Bookmaker prices and odds are dropped before anything is saved.
 */
import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { formfavIngestOn } from "./features";

const API = "https://api.formfav.com/v1";
const PRICE_KEYS = new Set([
  "prices", "startingPrice", "odds", "bookmaker", "bookmakers", "market", "movements",
  "winProb", "placeProb", "fair", "fairProbability", "edge", "consensus", "best", "bestBookmakers",
  "overrounds", "deductions", "lastPrice",
]);

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
type Sleeper = (ms: number) => Promise<void>;

let sleeper: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let fetcher: Fetcher | null = null;

export function setFormfavIngestWait(fn: Sleeper | null) {
  sleeper = fn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

export function setFormfavIngestFetch(fn: Fetcher | null) {
  fetcher = fn;
}

export function stripPrices(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripPrices);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (PRICE_KEYS.has(key)) continue;
    out[key] = stripPrices(item);
  }
  return out;
}

function text(value: unknown, max = 120): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function day(value: unknown): string | null {
  const found = text(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(found) ? found : null;
}

export function horseIdOf(runner: Record<string, unknown>, country = ""): string {
  const runnerId = num(runner.runnerId);
  if (runnerId != null) return `runner:${runnerId}`;
  const name = text(runner.name).toLowerCase();
  const year = num(runner.foalYear) ?? num(runner.year) ?? "";
  return `name:${text(country, 8).toLowerCase()}:${year}:${name}`.slice(0, 200);
}

function breedOf(raceCode: string): string {
  if (raceCode === "harness") return "harness";
  if (raceCode === "greyhounds") return "greyhound";
  return "TB";
}

function earningsOf(career: unknown): number | null {
  if (!career || typeof career !== "object") return null;
  const overall = (career as { overall?: Record<string, unknown> }).overall ?? (career as Record<string, unknown>);
  const money = num(overall.prizeMoney) ?? num(overall.earnings) ?? num(overall.stake);
  return money != null && money >= 0 ? money : null;
}

function careerOf(runner: Record<string, unknown>): Record<string, unknown> {
  const career = runner.career ?? runner.stats ?? runner.overall;
  const clean = stripPrices(career);
  return clean && typeof clean === "object" && !Array.isArray(clean) ? clean as Record<string, unknown> : {};
}

export function payloadId(resource: string): string {
  return createHash("sha256").update(resource).digest("hex").slice(0, 40);
}

/** One FormFav GET. A 429 waits for Retry-After, then tries again. The key stays in the header only. */
export async function formfavGet(path: string, params: Record<string, string | number | undefined> = {}): Promise<unknown> {
  const key = process.env.FORMFAV_API_KEY?.trim();
  if (!key) throw new Error("formfav_unavailable");
  const qs = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== "") qs.set(name, String(value));
  const query = qs.toString();
  const url = `${API}${path}${query ? `?${query}` : ""}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await (fetcher ?? fetch)(url, { headers: { "X-API-Key": key, Accept: "application/json" } });
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after"));
      const seconds = Number.isFinite(retry) && retry > 0 ? Math.min(retry, 120) : 10;
      await sleeper(seconds * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`formfav_${res.status}`);
    return stripPrices(await res.json());
  }
  throw new Error("formfav_429");
}

type HorseRow = {
  formfav_id: string;
  name: string;
  breed: string;
  sex: string;
  foal_year: number | null;
  sire: string;
  dam: string;
  country: string;
  starts: number | null;
  wins: number | null;
  places: number | null;
  earnings: number | null;
  career: Record<string, unknown>;
  source: "formfav";
  fetched_at: string;
};

type StartRow = {
  formfav_id: string;
  horse_id: string;
  raced_on: string | null;
  track: string;
  race_no: number | null;
  race_name: string;
  distance: string;
  surface: string;
  finish: number | null;
  margin: string;
  jockey: string;
  trainer: string;
  prize: string;
  source: "formfav";
  fetched_at: string;
};

function horseRow(runner: Record<string, unknown>, breed: string, country: string, fetchedAt: string, raceYear: number | null): HorseRow | null {
  const name = text(runner.name);
  if (!name) return null;
  const age = num(runner.age);
  const foal = num(runner.foalYear) ?? (age != null && raceYear != null ? raceYear - age : null);
  const career = careerOf(runner);
  const overall = (career.overall && typeof career.overall === "object" ? career.overall : career) as Record<string, unknown>;
  return {
    formfav_id: horseIdOf(runner, country || text(runner.country, 8)),
    name,
    breed,
    sex: text(runner.sex, 20),
    foal_year: foal != null && foal >= 1900 && foal <= 2100 ? foal : null,
    sire: text(runner.sire),
    dam: text(runner.dam),
    country: (country || text(runner.country, 8)).slice(0, 8),
    starts: num(overall.starts) ?? num(runner.totalStarts),
    wins: num(overall.wins) ?? num(runner.wins),
    places: num(overall.places) ?? num(runner.places),
    earnings: earningsOf(career),
    career,
    source: "formfav",
    fetched_at: fetchedAt,
  };
}

function startRow(horseId: string, start: Record<string, unknown>, fetchedAt: string): StartRow | null {
  const raced = day(start.date);
  const track = text(start.track);
  if (!raced && !track) return null;
  const raceNo = num(start.raceNumber) ?? num(start.race);
  const id = `${horseId}|${raced ?? ""}|${track.toLowerCase()}|${raceNo ?? ""}`.slice(0, 240);
  return {
    formfav_id: id,
    horse_id: horseId,
    raced_on: raced,
    track,
    race_no: raceNo,
    race_name: text(start.raceName, 160),
    distance: text(start.distance, 40),
    surface: text(start.condition ?? start.surface, 40),
    finish: num(start.position) ?? num(start.finish),
    margin: text(start.margin, 40),
    jockey: text(start.jockey),
    trainer: text(start.trainer),
    prize: text(start.prize ?? start.prizeMoney, 40),
    source: "formfav",
    fetched_at: fetchedAt,
  };
}

async function saveRows(table: string, rows: Record<string, unknown>[]) {
  for (const row of rows) {
    const saved = await supabase.from(table).upsert(row, { onConflict: "formfav_id" });
    if (saved.error) throw new Error(table);
  }
}

async function saveHorses(horses: HorseRow[], starts: StartRow[]) {
  await saveRows("formfav_horse_copy", horses);
  await saveRows("formfav_line_copy", starts);
}

function raceYear(body: Record<string, unknown>): number | null {
  const date = day(body.date);
  return date ? Number(date.slice(0, 4)) : null;
}

/** Saves a FormFav body Stayblz already received. Does nothing while FEATURE_FORMFAV_INGEST is not exactly on. */
export async function persistFormFav(resource: string, body: unknown, fetchedAt = new Date().toISOString()): Promise<void> {
  if (!formfavIngestOn()) return;
  if (/\/prices(?:\?|$)/.test(resource)) return;
  const clean = stripPrices(body);
  const payload = await supabase.from("formfav_payload_copy").upsert({
    formfav_id: payloadId(resource),
    resource: resource.slice(0, 80),
    payload: clean ?? {},
    source: "formfav",
    fetched_at: fetchedAt,
  }, { onConflict: "formfav_id" });
  if (payload.error) throw new Error("formfav_payload_copy");
  if (!clean || typeof clean !== "object") return;
  const record = clean as Record<string, unknown>;
  const breed = breedOf(text(record.raceType ?? record.race_code, 20));
  const country = text(record.country, 8);
  const year = raceYear(record);
  const horses: HorseRow[] = [];
  const starts: StartRow[] = [];
  const runners = [...(Array.isArray(record.runners) ? record.runners : []), ...(Array.isArray(record.placings) ? record.placings : [])];
  for (const item of runners) {
    if (!item || typeof item !== "object") continue;
    const runner = item as Record<string, unknown>;
    const horse = horseRow(runner, breed, country, fetchedAt, year);
    if (!horse) continue;
    horses.push(horse);
    const recent = Array.isArray(runner.recentStarts) ? runner.recentStarts : [];
    for (const line of recent) {
      if (!line || typeof line !== "object") continue;
      const start = startRow(horse.formfav_id, line as Record<string, unknown>, fetchedAt);
      if (start) starts.push(start);
    }
    if (record.date && (runner.position != null || runner.finish != null)) {
      const line = startRow(horse.formfav_id, { ...runner, date: record.date, track: record.track, raceNumber: record.raceNumber, distance: record.distance, condition: record.condition }, fetchedAt);
      if (line) starts.push(line);
    }
  }
  await saveHorses(horses, starts);
  if (record.date && record.track && (record.raceNumber != null || record.resultStatus)) {
    const id = `result:${day(record.date)}|${country}|${text(record.track).toLowerCase()}|${num(record.raceNumber) ?? ""}`.slice(0, 240);
    const saved = await supabase.from("formfav_result_copy").upsert({
      formfav_id: id,
      raced_on: day(record.date),
      track: text(record.track),
      race_no: num(record.raceNumber),
      distance: text(record.distance, 40),
      surface: text(record.condition ?? record.surface, 40),
      result_status: text(record.resultStatus, 20),
      prize: text(record.prizeMoney ?? record.prize, 40),
      placings: Array.isArray(record.placings) ? record.placings : [],
      source: "formfav",
      fetched_at: fetchedAt,
    }, { onConflict: "formfav_id" });
    if (saved.error) throw new Error("formfav_result_copy");
  }
}

export function logIngestFailure(error: unknown) {
  const raw = error instanceof Error ? error.message : "save failed";
  const key = process.env.FORMFAV_API_KEY?.trim();
  const safe = key && raw.includes(key) ? raw.split(key).join("[redacted]") : raw;
  console.error("[formfav-ingest] save failed:", safe.slice(0, 180));
}
