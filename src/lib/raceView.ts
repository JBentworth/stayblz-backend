/**
 * One race's watch view: race details, the official video reference, and the full field.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseKey, indexedMeetings } from "./formFavIndex";
import { canonicalTrackKey } from "./raceVideoChannels";
import { findVideo, loadVideosForDates, type RaceVideoRef, type VideoRow } from "./raceVideoLookup";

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
  runners: RaceRunner[];
  /** Same runners, under the watch-view name the frontend asked for. */
  field: RaceRunner[];
  hasField: boolean;
  hasDetail: boolean;
  hasVideo: boolean;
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

function trackMatches(track: unknown, trackKey: string) {
  const raw = text(track);
  return !!raw && canonicalTrackKey(raw) === trackKey;
}

function moneyAmount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  const raw = text(value, 40);
  if (!raw) return null;
  const n = Number(raw.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

async function loadArchiveRace(parts: RaceIdParts): Promise<Record<string, unknown> | null> {
  const rows = ((await quiet(() =>
    supabase
      .from("results_archive_races")
      .select("race_date,track_slug,track_name,code,race_number,distance,surface,track_condition,race_class,purse,off_time,starters,finishing_order,scratches")
      .eq("race_date", parts.date)
      .eq("race_number", parts.raceNumber)
      .limit(80),
  )) ?? []) as Record<string, unknown>[];
  return (
    rows.find((row) => trackMatches(row.track_name, parts.trackKey) && (!row.code || row.code === parts.code || row.code === "greyhounds")) ??
    rows.find((row) => trackMatches(row.track_name, parts.trackKey) || trackMatches(row.track_slug, parts.trackKey)) ??
    null
  );
}

async function loadCareerStarts(parts: RaceIdParts): Promise<Record<string, unknown>[]> {
  const rows = ((await quiet(() =>
    supabase
      .from("horse_career_starts")
      .select("horse_key,horse_name,race_date,track_name,track_norm,race_number,race_type,distance,surface,finish_position,field_size,jockey,trainer,post_position")
      .eq("race_date", parts.date)
      .eq("race_number", parts.raceNumber)
      .limit(80),
  )) ?? []) as Record<string, unknown>[];
  return rows.filter((row) => trackMatches(row.track_name, parts.trackKey) || trackMatches(row.track_norm, parts.trackKey));
}

function indexedRace(parts: RaceIdParts): { code: "gallops" | "harness"; track: string | null; slug: string; race: { name: string | null; raceClass?: string | null; distance: string | null; startTime: string | null; purse?: number | null; runners: { name: string; jockey: string | null; trainer: string | null; number: number | null; position: number | null; scratched: boolean }[] } } | null {
  const meetings = indexedMeetings(parts.date) ?? [];
  for (const meeting of meetings) {
    if (meeting.code !== parts.code) continue;
    if (!trackMatches(meeting.track, parts.trackKey) && !trackMatches(meeting.slug, parts.trackKey)) continue;
    const race = meeting.races.find((row) => row.number === parts.raceNumber);
    if (!race) continue;
    return { code: meeting.code, track: meeting.track, slug: meeting.slug, race };
  }
  return null;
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
      .limit(500),
  )) ?? []) as Record<string, unknown>[];
  const race = races.find((row) => String(row.race_date).slice(0, 10) === parts!.date && canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey && (!row.code || row.code === parts!.code)) ?? null;

  const cards = ((await quiet(() =>
    supabase
      .from("formfav_cards")
      .select("code,race_date,slug,race_number,track,race_name,race_class,distance,condition,conditions,prize_money,start_time,field_size,details")
      .eq("race_date", parts!.date)
      .eq("race_number", parts!.raceNumber)
      .limit(500),
  )) ?? []) as Record<string, unknown>[];
  const card =
    cards.find((row) => canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey && (!row.code || row.code === parts!.code || row.code === "greyhounds")) ??
    cards.find((row) => canonicalTrackKey(String(row.track ?? "")) === parts!.trackKey) ??
    null;

  // Today's and yesterday's finished cards stay in the live FormFav index and the
  // results archive. formfav_races only receives a day after it is before yesterday.
  const archive = await loadArchiveRace(parts);
  const career = await loadCareerStarts(parts);
  const indexed = indexedRace(parts);
  const videos = await loadVideosForDates([parts.date]).catch(() => [] as VideoRow[]);
  const video = findVideo(videos, text(race?.track) ?? text(card?.track) ?? text(archive?.track_name) ?? parts.trackKey, parts.date, parts.raceNumber);

  if (!race && !card && !archive && !career.length && !indexed && !video) return null;

  const code = ((race?.code ?? card?.code ?? archive?.code ?? indexed?.code) === "harness" ? "harness" : parts.code) as "gallops" | "harness";
  const track = text(race?.track) ?? text(card?.track) ?? text(archive?.track_name) ?? text(indexed?.track) ?? text(career[0]?.track_name) ?? parts.trackKey;
  const raceId = makeRaceId(code, parts.date, track ?? parts.trackKey, parts.raceNumber);
  const slug = text(race?.slug) ?? text(card?.slug) ?? text(indexed?.slug) ?? text(archive?.track_slug);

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
  if (!runners.length && indexed?.race.runners.length) {
    for (const runner of indexed.race.runners) {
      const name = text(runner.name) ?? "";
      if (!name) continue;
      const key = horseKey(name, code);
      if (seen.has(key)) continue;
      seen.add(key);
      runners.push({
        postPosition: runner.number,
        program: runner.number != null ? String(runner.number) : null,
        horseName: name,
        horseId: key,
        horseKey: key,
        profilePath: profilePath(code, name),
        jockey: text(runner.jockey),
        trainer: text(runner.trainer),
        morningLine: null,
        scratched: runner.scratched === true,
        finish: runner.scratched === true ? null : runner.position && runner.position > 0 ? runner.position : null,
      });
    }
  }
  if (!runners.length && archive) {
    const order = Array.isArray(archive.finishing_order) ? archive.finishing_order : [];
    for (const item of order) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      const name = text(row.name ?? row.horse) ?? "";
      if (!name) continue;
      const key = horseKey(name, code);
      if (seen.has(key)) continue;
      seen.add(key);
      const finish = int(row.finish) ?? int(row.position);
      runners.push({
        postPosition: int(row.post) ?? int(row.barrier),
        program: text(row.program ?? row.number, 8),
        horseName: name,
        horseId: key,
        horseKey: key,
        profilePath: profilePath(code, name),
        jockey: text(row.jockey ?? row.jockey_name),
        trainer: text(row.trainer ?? row.trainer_name),
        morningLine: null,
        scratched: false,
        finish: finish && finish > 0 ? finish : null,
      });
    }
    const scratches = Array.isArray(archive.scratches) ? archive.scratches : [];
    for (const item of scratches) {
      const name = text(item) ?? "";
      if (!name) continue;
      const key = horseKey(name, code);
      if (seen.has(key)) continue;
      seen.add(key);
      runners.push({
        postPosition: null,
        program: null,
        horseName: name,
        horseId: key,
        horseKey: key,
        profilePath: profilePath(code, name),
        jockey: null,
        trainer: null,
        morningLine: null,
        scratched: true,
        finish: null,
      });
    }
  }
  if (!runners.length) {
    for (const start of career) {
      const name = text(start.horse_name) ?? "";
      if (!name) continue;
      const key = text(start.horse_key, 160) ?? horseKey(name, code);
      if (seen.has(key)) continue;
      seen.add(key);
      runners.push({
        postPosition: int(start.post_position),
        program: start.post_position != null ? String(start.post_position) : null,
        horseName: name,
        horseId: key,
        horseKey: key,
        profilePath: profilePath(code, name),
        jockey: text(start.jockey),
        trainer: text(start.trainer),
        morningLine: null,
        scratched: false,
        finish: int(start.finish_position),
      });
    }
  }
  runners.sort((a, b) => Number(a.scratched) - Number(b.scratched) || (Number(a.program) || 99) - (Number(b.program) || 99) || a.horseName.localeCompare(b.horseName));

  const purse =
    int(race?.purse_amount) ??
    moneyAmount(card?.prize_money) ??
    moneyAmount(archive?.purse) ??
    indexed?.race.purse ??
    null;
  const careerHint = career[0] ?? null;
  const hasDetail = !!(race || card || archive || indexed || career.length);
  return {
    raceId,
    racePath: racePathFor(raceId),
    code,
    track,
    date: parts.date,
    raceNumber: parts.raceNumber,
    postTime: text(race?.start_time, 40) ?? text(card?.start_time, 40) ?? text(archive?.off_time, 40) ?? text(indexed?.race.startTime, 40),
    raceType: text(race?.race_class, 160) ?? text(card?.race_class, 160) ?? text(card?.conditions, 160) ?? text(archive?.race_class, 160) ?? text(indexed?.race.raceClass, 160) ?? text(careerHint?.race_type, 160),
    raceName: text(race?.race_name, 160) ?? text(card?.race_name, 160) ?? text(indexed?.race.name, 160),
    distance: text(race?.distance, 40) ?? text(card?.distance, 40) ?? text(archive?.distance, 40) ?? text(indexed?.race.distance, 40) ?? text(careerHint?.distance, 40),
    surface: surfaceOf(card, race) ?? text(archive?.surface, 40) ?? text(careerHint?.surface, 40),
    purse: purse && purse > 0 ? purse : null,
    fieldSize: int(race?.field_size) ?? int(card?.field_size) ?? int(archive?.starters) ?? int(careerHint?.field_size) ?? (runners.length || null),
    video,
    runners,
    field: runners,
    hasField: runners.length > 0,
    hasDetail,
    hasVideo: !!video,
  };
}

export function raceSlotKey(date: string, track: string | null, raceNumber: number | null): string | null {
  if (!date || !track || !raceNumber) return null;
  const trackKey = canonicalTrackKey(track);
  if (!trackKey) return null;
  return `${date}|${trackKey}|${raceNumber}`;
}

/** Race slots the watch view can open from stored results, cards, archive, career starts, or a video row. */
export async function knownRaceSlots(dates: string[]): Promise<Set<string>> {
  const slots = new Set<string>();
  if (!dates.length) return slots;
  const add = (date: unknown, track: unknown, raceNumber: unknown) => {
    const key = raceSlotKey(String(date ?? "").slice(0, 10), text(track), int(raceNumber));
    if (key) slots.add(key);
  };
  const [races, cards, archive, career, videos] = await Promise.all([
    quiet(() => supabase.from("formfav_races").select("race_date,track,race_number").in("race_date", dates).limit(8000)),
    quiet(() => supabase.from("formfav_cards").select("race_date,track,race_number").in("race_date", dates).limit(8000)),
    quiet(() => supabase.from("results_archive_races").select("race_date,track_name,race_number").in("race_date", dates).limit(8000)),
    quiet(() => supabase.from("horse_career_starts").select("race_date,track_name,race_number").in("race_date", dates).limit(8000)),
    loadVideosForDates(dates).catch(() => [] as VideoRow[]),
  ]);
  for (const row of (races ?? []) as Record<string, unknown>[]) add(row.race_date, row.track, row.race_number);
  for (const row of (cards ?? []) as Record<string, unknown>[]) add(row.race_date, row.track, row.race_number);
  for (const row of (archive ?? []) as Record<string, unknown>[]) add(row.race_date, row.track_name, row.race_number);
  for (const row of (career ?? []) as Record<string, unknown>[]) add(row.race_date, row.track_name, row.race_number);
  for (const row of videos) add(row.race_date, row.track, row.race_number);
  for (const date of dates) {
    for (const meeting of indexedMeetings(date) ?? []) {
      for (const race of meeting.races) add(date, meeting.track, race.number);
    }
  }
  return slots;
}
