/**
 * One race's watch view: race details, the official video reference, and the full field.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseKey } from "./formFavIndex";
import { canonicalTrackKey } from "./raceVideoChannels";
import { findVideo, loadVideosForDates, type RaceVideoRef, type VideoRow } from "./raceVideoLookup";
import { siteWatchForTrack } from "./raceVideoSiteWatch";

export type RaceIdParts = {
  code: "gallops" | "harness";
  date: string;
  trackKey: string;
  raceNumber: number;
};

export type RaceRunner = {
  postPosition: number | null;
  program: string | null;
  horseName: string;
  horseId: string;
  horseKey: string;
  profilePath: string;
  jockey: string | null;
  trainer: string | null;
  morningLine: string | null;
  scratched: boolean;
  finish: number | null;
};

export type RaceView = {
  raceId: string;
  racePath: string;
  code: "gallops" | "harness";
  track: string | null;
  date: string;
  raceNumber: number;
  postTime: string | null;
  raceType: string | null;
  raceName: string | null;
  distance: string | null;
  surface: string | null;
  purse: number | null;
  fieldSize: number | null;
  video: RaceVideoRef | null;
  siteWatch: { label: string; url: string; provider: string; kind: string } | null;
  runners: RaceRunner[];
};

const RACE_ID = /^(gallops|harness):(\d{4}-\d{2}-\d{2}):([a-z0-9]+(?:-[a-z0-9]+)*):(\d{1,2})$/;

export function makeRaceId(code: string, date: string, track: string, raceNumber: number): string {
  const kind = code === "harness" ? "harness" : "gallops";
  const trackKey = canonicalTrackKey(track).replace(/\s+/g, "-");
  return `${kind}:${date}:${trackKey}:${raceNumber}`;
}

export function racePathFor(raceId: string) {
  return `/api/public/racing-horses/races/${encodeURIComponent(raceId)}`;
}

export function parseRaceId(raw: string): RaceIdParts | null {
  const decoded = decodeURIComponent(raw.trim());
  const m = RACE_ID.exec(decoded);
  if (!m) return null;
  const raceNumber = Number(m[4]);
  if (!Number.isInteger(raceNumber) || raceNumber < 1 || raceNumber > 20) return null;
  return { code: m[1] as "gallops" | "harness", date: m[2], trackKey: m[3].replace(/-/g, " "), raceNumber };
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(n) ? n : null;
}

function morningLine(details: unknown): string | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const row = details as Record<string, unknown>;
  const raw = text(row.mlOdds ?? row.ml_odds ?? row.morningLine ?? row.morning_line ?? row.ml, 12);
  return raw && /^\d{1,3}([/-])\d{1,2}$/.test(raw) ? raw.replace("/", "-") : raw;
}

function surfaceOf(card: Record<string, unknown> | null, race: Record<string, unknown> | null): string | null {
  const details = card?.details && typeof card.details === "object" && !Array.isArray(card.details) ? (card.details as Record<string, unknown>) : {};
  return text(details.surface, 40) ?? text(card?.condition, 40);
}

function profilePath(code: string, name: string) {
  return `/h/${code}|${encodeURIComponent(name)}`;
}

async function quiet<T>(work: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  const { data, error } = await work();
  if (error) {
    if (schemaMissing(error)) return null;
    throw error;
  }
  return data;
}

export async function loadRaceView(input: { raceId?: string; track?: string; date?: string; race?: number; code?: string }): Promise<RaceView | null> {
  let parts = input.raceId ? parseRaceId(input.raceId) : null;
  if (!parts) {
    const date = (input.date ?? "").trim();
    const track = (input.track ?? "").trim();
    const raceNumber = input.race;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !track || !Number.isInteger(raceNumber) || !raceNumber) return null;
    parts = {
      code: input.code === "harness" ? "harness" : "gallops",
      date,
      trackKey: canonicalTrackKey(track),
      raceNumber,
    };
  }
  if (!parts.trackKey) return null;

  const races = ((await quiet(() =>
    supabase
      .from("formfav_races")
      .select("id,race_date,code,slug,track,race_number,race_name,race_class,distance,start_time,field_size,purse_amount")
      .eq("race_date", parts!.date)
      .eq("race_number", parts!.raceNumber)
      .limit(40),
  )) ?? []) as Record<string, unknown>[];
  const named = races.filter((row) => String(row.race_date).slice(0, 10) === parts!.date && canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey && (!row.code || row.code === parts!.code));
  const race =
    named.find((row) => input.track && String(row.track ?? "").toLowerCase() === input.track.trim().toLowerCase()) ??
    named[0] ??
    null;

  const cards = ((await quiet(() =>
    supabase
      .from("formfav_cards")
      .select("code,race_date,slug,race_number,track,race_name,race_class,distance,condition,conditions,prize_money,start_time,field_size,details")
      .eq("race_date", parts!.date)
      .eq("race_number", parts!.raceNumber)
      .limit(40),
  )) ?? []) as Record<string, unknown>[];
  const card =
    cards.find((row) => canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey && (!row.code || row.code === parts!.code || row.code === "greyhounds")) ??
    cards.find((row) => canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey) ??
    null;

  if (!race && !card) return null;

  const code = ((race?.code ?? card?.code) === "harness" ? "harness" : "gallops") as "gallops" | "harness";
  const track = text(race?.track) ?? text(card?.track);
  const raceId = makeRaceId(code, parts.date, track ?? parts.trackKey, parts.raceNumber);
  const slug = text(race?.slug) ?? text(card?.slug);

  const entries = slug
    ? (((await quiet(() =>
        supabase
          .from("formfav_entries")
          .select("horse_key,horse_name,program,barrier,jockey_name,trainer_name,scratched,position,details,code,slug")
          .eq("race_date", parts!.date)
          .eq("race_number", parts!.raceNumber)
          .eq("slug", slug)
          .limit(40),
      )) ?? []) as Record<string, unknown>[])
    : [];

  const starts = race?.id
    ? (((await quiet(() => supabase.from("formfav_starts").select("horse_id,position,jockey_id,trainer_id").eq("race_id", race.id).limit(40))) ?? []) as Record<string, unknown>[])
    : [];
  const horseIds = [...new Set(starts.map((row) => row.horse_id).filter((id) => Number.isInteger(id)))];
  const horses = horseIds.length
    ? (((await quiet(() => supabase.from("formfav_horses").select("id,horse_key,horse_name,code").in("id", horseIds).limit(40))) ?? []) as Record<string, unknown>[])
    : [];
  const peopleIds = [...new Set(starts.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id) => Number.isInteger(id)))];
  const people = peopleIds.length
    ? (((await quiet(() => supabase.from("formfav_people").select("id,name").in("id", peopleIds).limit(80))) ?? []) as Record<string, unknown>[])
    : [];
  const horseById = new Map(horses.map((row) => [row.id, row]));
  const personById = new Map(people.map((row) => [row.id, text(row.name)]));
  const startByKey = new Map<string, Record<string, unknown>>();
  for (const start of starts) {
    const horse = horseById.get(start.horse_id);
    if (!horse) continue;
    startByKey.set(String(horse.horse_key), { ...start, horse });
  }

  const runners: RaceRunner[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.code && entry.code !== code && entry.code !== "greyhounds") continue;
    const name = text(entry.horse_name) ?? "";
    if (!name) continue;
    const key = text(entry.horse_key, 160) ?? horseKey(name, code);
    seen.add(key);
    const start = startByKey.get(key);
    const finish = int(start?.position) ?? int(entry.position);
    runners.push({
      postPosition: int(entry.barrier) ?? int(entry.program),
      program: entry.program != null ? String(entry.program) : null,
      horseName: name,
      horseId: key,
      horseKey: key,
      profilePath: profilePath(code, name),
      jockey: text(entry.jockey_name) ?? (start ? personById.get(start.jockey_id) ?? null : null),
      trainer: text(entry.trainer_name) ?? (start ? personById.get(start.trainer_id) ?? null : null),
      morningLine: morningLine(entry.details),
      scratched: entry.scratched === true,
      finish: entry.scratched === true ? null : finish && finish > 0 ? finish : null,
    });
  }
  for (const [key, start] of startByKey) {
    if (seen.has(key)) continue;
    const horse = start.horse as Record<string, unknown>;
    const name = text(horse.horse_name) ?? "";
    if (!name) continue;
    runners.push({
      postPosition: null,
      program: null,
      horseName: name,
      horseId: key,
      horseKey: key,
      profilePath: profilePath(code, name),
      jockey: personById.get(start.jockey_id) ?? null,
      trainer: personById.get(start.trainer_id) ?? null,
      morningLine: null,
      scratched: false,
      finish: int(start.position),
    });
  }
  runners.sort((a, b) => Number(a.scratched) - Number(b.scratched) || (Number(a.program) || 99) - (Number(b.program) || 99) || a.horseName.localeCompare(b.horseName));

  const videos = await loadVideosForDates([parts.date]).catch(() => [] as VideoRow[]);
  const purse = int(race?.purse_amount) ?? (text(card?.prize_money) ? Number(String(card?.prize_money).replace(/[^0-9.]/g, "")) || null : null);
  return {
    raceId,
    racePath: racePathFor(raceId),
    code,
    track,
    date: parts.date,
    raceNumber: parts.raceNumber,
    postTime: text(race?.start_time, 40) ?? text(card?.start_time, 40),
    raceType: text(race?.race_class, 160) ?? text(card?.race_class, 160) ?? text(card?.conditions, 160),
    raceName: text(race?.race_name, 160) ?? text(card?.race_name, 160),
    distance: text(race?.distance, 40) ?? text(card?.distance, 40),
    surface: surfaceOf(card, race),
    purse: purse && purse > 0 ? purse : null,
    fieldSize: int(race?.field_size) ?? int(card?.field_size) ?? (runners.length || null),
    video: findVideo(videos, track, parts.date, parts.raceNumber, text(race?.start_time, 40) ?? text(card?.start_time, 40)),
    siteWatch: videoWatch(track),
    runners,
  };
}

function videoWatch(track: string | null) {
  const site = siteWatchForTrack(track);
  return site ? { label: site.label, url: site.url, provider: site.provider, kind: site.kind } : null;
}
