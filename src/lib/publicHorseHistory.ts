/**
 * Public race history for a race-data horse. Stored Stayblz rows supply purse,
 * claiming price, and Stayblz TV clips. Cached Sporting Life career starts fill
 * the rest of the horse's record. Videos are a single-race replay, or a
 * chapter-clipped segment of a race-day broadcast. An unclipped full-day stream
 * is never returned.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseKey } from "./formFavIndex";
import { channelIdsForTrack, foldTrackName, tvChannel } from "./tvChannels";
import { raceDayOf } from "./youtubeFeed";
import { clipWindow, decodeClipMeta, raceClipEmbedUrl } from "./youtubeRaceChapters";
import { historyVideoKey, videosForHistoryRaces } from "./raceVideoLookup";
import { horsePhotoRefreshing, loadPublicHorsePhoto, type PublicHorsePhoto } from "./publicHorsePhoto";
import { horseNameKey } from "./claimValueProfile";
import {
  ensureCareerHistory,
  normalizeTrackKey,
  type CachedCareerStart,
  type CareerLookupHints,
} from "./sportingLifeHistory";
import {
  canBackfillCareerWithWeb,
  geminiCareerTablesReady,
  publishedCareerRaceNumber,
  readGeminiCareerState,
} from "./geminiCareerHistory";
import { horseWebPriceCents } from "./horseWebBilling";
import { horsePageHistory1223On, searchUpcomingEntries1223On } from "./features";
import { ensureStayblzHorse } from "./searchUpcomingEntries";
import { formFavCareerRefreshing, horsePageSex, loadHorsePageDetail, type FormFavCareer, type HorsePageSex } from "./horsePageDetail";
import { chartFromHistoryRace, chartPath, type PublicRaceChart } from "./horsePageChart";
import { horseEarningsFromStored, loadStoredPublicHorseFacts, ratesFromRecord, type StoredPublicHorseFacts } from "./publicHorseFacts";
import { remember } from "./freshCache";
import { blankPublicHorseProfile, careerFromMergedStarts, lastKnownStartHint, loadPublicHorseProfile, type PublicHorseProfile } from "./publicHorseProfile";
import { usdCareerPrize } from "./horseProfileSources";
import { prefetchClaimScoreInputs, scoreHorseLikeClaimGame, type ClaimScorePrefetch, type EnrichableEntry } from "./claimPickEnrich";
import { entryClassDrop, peekCachedClaimPickCard } from "./claimGame";
import { stayblzPublicPayload } from "./claimPickScore";
import { utahToday } from "./appTime";
import { historyTrackName, peakFigureFromAbout } from "./historyTrack";
import { pickLifetimeRecord } from "./lifetimeRecord";
import { stayblzScoreFromPublicFacts } from "./publicHorseStayblzScore";
import { inferPublicBreed, namedBreed } from "./publicHorseBreed";
import { directoryBreedForParent, pedigreeLinksFor, peekStallionNameIndex, type PedigreeLinks } from "./stallionNameIndex";

export type RaceStatus = "finished" | "entered" | "scratched";
export type VideoKind = "race_replay" | "race_clip";

export type HistoryVideo = {
  youtubeId: string;
  embedUrl: string;
  thumbnailUrl: string;
  title: string;
  videoKind: VideoKind;
  label: string;
  startSeconds: number | null;
  endSeconds: number | null;
};

export type HistoryRace = {
  date: string;
  track: string | null;
  raceNumber: number | null;
  race: string | null;
  status: RaceStatus;
  finishPosition: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
  raceClass: string | null;
  jockey: string | null;
  trainer: string | null;
  purse: number | null;
  /** This horse's stored earnings for the race. Null when only the race purse is on file. */
  earnings: number | null;
  claimingPrice: number | null;
  finalTime: string | null;
  video: HistoryVideo | null;
  raceType: string | null;
  breed: string | null;
  condition: string | null;
  finish: number | null;
  odds: string | null;
  rating: number | null;
  speedFigure: number | null;
  winnerTime: string | null;
  chartUrl: string | null;
  replayUrl: string | null;
  source: string | null;
  weight: string | null;
  postPosition: number | null;
  chart?: PublicRaceChart | null;
  chartPath?: string | null;
};

export type CareerStats = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
  source: string;
};

export type PublicHorseHistory = {
  code: "gallops" | "harness";
  name: string;
  races: HistoryRace[];
  careerStats: CareerStats | null;
  videoCoverageNote: string | null;
  photo: PublicHorsePhoto | null;
  historyRefreshing: boolean;
  sources: string[];
  canBackfillWithWeb: boolean;
  webBackfillPriceCents: number;
  sex?: HorsePageSex | null;
  formfavCareer?: FormFavCareer | null;
  breed?: string | null;
  age?: number | null;
  foalYear?: number | null;
  color?: string | null;
  sire?: string | null;
  dam?: string | null;
  damSire?: string | null;
  trainer?: string | null;
  about?: string | null;
  winRate?: number | null;
  inTheMoneyPct?: number | null;
  facts?: StoredPublicHorseFacts;
  profile?: PublicHorseProfile | null;
  profileRefreshing?: boolean;
  stayblzScore?: number;
  overallScore?: number;
  overallGrade?: string;
  scoreTrack?: string;
  dataConfidence?: string;
  dataCoveragePct?: number;
  valueTier?: number;
  valueTierLabel?: string;
  valueTierPhrase?: string;
  scoreBreakdown?: unknown;
  /** Stored-first links for Sire, Dam, and Dam Sire. */
  pedigreeLinks?: PedigreeLinks;
  factorsAvailableCount?: number;
  factorsTotalCount?: number;
};

type Row = Record<string, unknown>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown): string | null {
  const raw = String(value ?? "").slice(0, 10);
  return DAY.test(raw) ? raw : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function money(value: unknown): number | null {
  if (typeof value === "string") {
    const digits = value.replace(/[^0-9.]/g, "");
    const n = Number(digits);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (!schemaMissing(error)) return null;
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function raceKey(row: Pick<HistoryRace, "date" | "track" | "raceNumber">) {
  return `${row.date}|${normalizeTrackKey(row.track) || foldTrackName(row.track ?? "")}|${row.raceNumber ?? ""}`;
}

function emptyRace(partial: Partial<HistoryRace> & Pick<HistoryRace, "date" | "status">): HistoryRace {
  const finishPosition = partial.finishPosition ?? partial.finish ?? null;
  return {
    date: partial.date,
    track: partial.track ?? null,
    raceNumber: partial.raceNumber ?? null,
    race: partial.race ?? partial.raceClass ?? partial.raceType ?? null,
    status: partial.status,
    finishPosition,
    fieldSize: partial.fieldSize ?? null,
    distance: partial.distance ?? null,
    surface: partial.surface ?? null,
    raceClass: partial.raceClass ?? partial.raceType ?? null,
    jockey: partial.jockey ?? null,
    trainer: partial.trainer ?? null,
    purse: partial.purse ?? null,
    earnings: partial.earnings ?? null,
    claimingPrice: partial.claimingPrice ?? null,
    finalTime: partial.finalTime ?? null,
    video: partial.video ?? null,
    raceType: partial.raceType ?? partial.raceClass ?? null,
    breed: partial.breed ?? null,
    condition: partial.condition ?? null,
    finish: finishPosition,
    odds: partial.odds ?? null,
    rating: partial.rating ?? partial.speedFigure ?? null,
    speedFigure: partial.speedFigure ?? partial.rating ?? null,
    winnerTime: partial.winnerTime ?? null,
    chartUrl: partial.chartUrl ?? null,
    replayUrl: partial.replayUrl ?? null,
    source: partial.source ?? null,
    weight: partial.weight ?? null,
    postPosition: partial.postPosition ?? null,
  };
}

function prefer<T>(primary: T | null | undefined, secondary: T | null | undefined): T | null {
  return primary ?? secondary ?? null;
}

function careerSource(source: string | null | undefined) {
  return source === "sporting_life" || source === "gemini_web";
}

export function mergeRace(into: HistoryRace, extra: HistoryRace): HistoryRace {
  const extraCareer = careerSource(extra.source);
  const intoCareer = careerSource(into.source);
  const sporting =
    extraCareer && !intoCareer
      ? extra
      : intoCareer && !extraCareer
        ? into
        : into.source === "sporting_life"
          ? into
          : extra.source === "sporting_life"
            ? extra
            : extra;
  const stored = sporting === extra ? into : extra;
  const finishPosition = prefer(stored.finishPosition, sporting.finishPosition);
  return {
    date: into.date,
    track: prefer(stored.track, sporting.track),
    raceNumber: prefer(stored.raceNumber, sporting.raceNumber),
    race: prefer(stored.race, sporting.race) ?? prefer(stored.raceClass, sporting.raceClass),
    status: into.status === "finished" || extra.status === "finished" ? "finished" : into.status === "scratched" || extra.status === "scratched" ? "scratched" : into.status,
    finishPosition,
    fieldSize: prefer(stored.fieldSize, sporting.fieldSize),
    distance: prefer(stored.distance, sporting.distance),
    surface: prefer(sporting.surface, stored.surface),
    raceClass: prefer(stored.raceClass, sporting.raceClass),
    jockey: prefer(stored.jockey, sporting.jockey),
    trainer: prefer(stored.trainer, sporting.trainer),
    purse: prefer(stored.purse, sporting.purse),
    earnings: prefer(stored.earnings, sporting.earnings),
    claimingPrice: prefer(stored.claimingPrice, sporting.claimingPrice),
    finalTime: prefer(sporting.finalTime, stored.finalTime),
    video: into.video ?? extra.video,
    raceType: prefer(sporting.raceType, stored.raceType) ?? prefer(stored.raceClass, sporting.raceClass),
    breed: prefer(stored.breed, sporting.breed),
    condition: prefer(sporting.condition, stored.condition),
    finish: finishPosition,
    odds: prefer(sporting.odds, stored.odds),
    rating: prefer(sporting.rating, stored.rating),
    speedFigure: prefer(sporting.speedFigure, stored.speedFigure) ?? prefer(sporting.rating, stored.rating),
    winnerTime: prefer(sporting.winnerTime, stored.winnerTime),
    chartUrl: prefer(sporting.chartUrl, stored.chartUrl),
    replayUrl: into.replayUrl ?? extra.replayUrl,
    source: stored.source && sporting.source && stored.source !== sporting.source ? stored.source : prefer(stored.source, sporting.source),
    weight: prefer(sporting.weight, stored.weight),
    postPosition: prefer(sporting.postPosition, stored.postPosition),
  };
}

function findMergeSlot(merged: Map<string, HistoryRace>, row: HistoryRace): string | null {
  const key = raceKey(row);
  if (merged.has(key)) return key;
  if (row.raceNumber != null) {
    const loose = `${row.date}|${normalizeTrackKey(row.track) || foldTrackName(row.track ?? "")}|`;
    if (merged.has(loose)) return loose;
    return null;
  }
  const track = normalizeTrackKey(row.track) || foldTrackName(row.track ?? "");
  const sameDay = [...merged.entries()].filter(([, race]) => race.date === row.date && (normalizeTrackKey(race.track) || foldTrackName(race.track ?? "")) === track);
  if (sameDay.length === 1) return sameDay[0][0];
  if (row.finishPosition != null) {
    const sameFinish = sameDay.filter(([, race]) => race.finishPosition === row.finishPosition);
    if (sameFinish.length === 1) return sameFinish[0][0];
  }
  return null;
}

export function mergeHistoryRows(rows: HistoryRace[]): HistoryRace[] {
  const merged = new Map<string, HistoryRace>();
  for (const row of rows) {
    const slot = findMergeSlot(merged, row);
    if (!slot) {
      merged.set(raceKey(row), row);
      continue;
    }
    const current = merged.get(slot)!;
    const next = mergeRace(current, row);
    merged.delete(slot);
    merged.set(raceKey(next), next);
  }
  return [...merged.values()];
}

export function careerStartToRace(start: CachedCareerStart, breed: string | null): HistoryRace {
  return emptyRace({
    date: start.raceDate,
    track: historyTrackName(start.trackName) ?? start.trackName,
    raceNumber: publishedCareerRaceNumber(start),
    race: start.raceType,
    status: "finished",
    finishPosition: start.finishPosition,
    fieldSize: start.fieldSize,
    distance: start.distance,
    surface: start.surface,
    raceClass: start.raceType,
    raceType: start.raceType,
    breed: start.breed ?? breed,
    condition: start.condition,
    jockey: start.jockey,
    trainer: start.trainer,
    odds: start.odds,
    rating: start.rating ?? start.speedFigure,
    speedFigure: start.speedFigure ?? start.rating,
    winnerTime: start.winnerTime,
    finalTime: start.finalTime,
    purse: start.purse,
    claimingPrice: start.claimingPrice,
    chartUrl: start.chartUrl,
    source: start.source,
    weight: start.weight,
    postPosition: start.postPosition,
  });
}

async function formfavHistory(code: string, name: string): Promise<HistoryRace[]> {
  const key = horseKey(name, code);
  const horses = await quiet<Row[]>(() => supabase.from("formfav_horses").select("id,horse_key,horse_name,code").eq("horse_key", key).limit(2));
  const horse = (horses ?? []).find((row) => fold(String(row.horse_name ?? "")) === fold(name)) ?? horses?.[0];
  if (!horse?.id) return [];
  const starts = await quiet<Row[]>(() =>
    supabase.from("formfav_starts").select("race_id,horse_id,position,jockey_id,trainer_id,claiming_price").eq("horse_id", horse.id).limit(500),
  );
  if (!starts?.length) return [];
  const raceIds = [...new Set(starts.map((row) => row.race_id).filter((id) => id != null))];
  const races = await quiet<Row[]>(() =>
    supabase
      .from("formfav_races")
      .select("id,race_date,code,slug,track,race_number,race_name,race_class,distance,field_size,purse_amount,claiming_price")
      .in("id", raceIds)
      .limit(500),
  );
  const raceById = new Map((races ?? []).map((row) => [row.id, row]));
  const personIds = [...new Set(starts.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id) => id != null))];
  const people = personIds.length
    ? await quiet<Row[]>(() => supabase.from("formfav_people").select("id,name").in("id", personIds).limit(500))
    : [];
  const personById = new Map((people ?? []).map((row) => [row.id, text(row.name)]));
  const out: HistoryRace[] = [];
  for (const start of starts) {
    const race = raceById.get(start.race_id);
    const date = day(race?.race_date);
    if (!race || !date || (race.code && race.code !== code)) continue;
    const position = int(start.position);
    out.push(
      emptyRace({
        date,
        track: historyTrackName(text(race.track), race.slug) ?? text(race.track) ?? text(race.slug),
        raceNumber: int(race.race_number),
        race: text(race.race_name, 80) ?? text(race.race_class, 80),
        status: "finished",
        finishPosition: position && position > 0 ? position : null,
        fieldSize: int(race.field_size),
        distance: text(race.distance, 40),
        raceClass: text(race.race_class, 80) ?? text(race.race_name, 80),
        jockey: personById.get(start.jockey_id) ?? null,
        trainer: personById.get(start.trainer_id) ?? null,
        purse: money(race.purse_amount),
        claimingPrice: money(start.claiming_price) ?? money(race.claiming_price),
        source: "formfav",
      }),
    );
  }
  return out;
}

async function formfavEntries(code: string, name: string): Promise<HistoryRace[]> {
  const key = horseKey(name, code);
  const entries = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_key,horse_name,jockey_name,trainer_name,scratched,position,details")
      .eq("horse_key", key)
      .limit(400),
  );
  if (!entries?.length) return [];
  const today = nyToday();
  const dates = [...new Set(entries.map((entry) => day(entry.race_date)).filter((value): value is string => !!value))];
  const cards = dates.length
    ? await quiet<Row[]>(() =>
        supabase
          .from("formfav_cards")
          .select("code,race_date,slug,race_number,track,race_name,race_class,distance,field_size,prize_money,claiming,condition")
          .eq("code", code)
          .in("race_date", dates)
          .limit(800),
      )
    : [];
  const cardByRace = new Map((cards ?? []).map((card) => [`${day(card.race_date)}|${card.slug}|${card.race_number}`, card]));
  const out: HistoryRace[] = [];
  for (const entry of entries) {
    if (entry.code && entry.code !== code) continue;
    if (entry.horse_name && fold(String(entry.horse_name)) !== fold(name)) continue;
    const date = day(entry.race_date);
    if (!date) continue;
    const card = cardByRace.get(`${date}|${entry.slug}|${entry.race_number}`);
    const scratched = entry.scratched === true;
    const position = int(entry.position);
    let status: RaceStatus | null = null;
    if (scratched) status = "scratched";
    else if (position && position > 0) status = "finished";
    else if (date >= today) status = "entered";
    if (!status) continue;
    if (status !== "finished" && date < today && !scratched) continue;
    out.push(
      emptyRace({
        date,
        track: historyTrackName(text(card?.track), entry.slug) ?? text(card?.track) ?? text(entry.slug),
        raceNumber: int(entry.race_number),
        race: text(card?.race_name, 80) ?? text(card?.race_class, 80),
        status,
        finishPosition: status === "finished" ? position : null,
        fieldSize: int(card?.field_size),
        distance: text(card?.distance, 40),
        surface: text(card?.condition, 40),
        raceClass: text(card?.race_class, 80) ?? text(card?.race_name, 80),
        earnings: horseEarningsFromStored({ details: entry.details }),
        jockey: text(entry.jockey_name),
        trainer: text(entry.trainer_name),
        purse: money(card?.prize_money),
        claimingPrice: money(card?.claiming),
        source: "formfav",
      }),
    );
  }
  return out;
}

async function loadEntriesAheadCards(): Promise<Row[]> {
  const today = nyToday();
  const until = new Date(Date.parse(`${today}T12:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  const cards = await remember(`entries-ahead-cards:${today}`, ENTRIES_AHEAD_CACHE, async () => {
    const rows = await quiet<Row[]>(() =>
      supabase
        .from("entries_ahead_cards")
        .select("race_date,code,track_name,races")
        .gte("race_date", today)
        .lte("race_date", until)
        .limit(ENTRIES_AHEAD_LIMIT),
    );
    return rows ?? [];
  });
  return cards ?? [];
}

async function entriesAheadHistory(code: string, name: string): Promise<HistoryRace[]> {
  if (!searchUpcomingEntries1223On()) return [];
  const cards = await loadEntriesAheadCards();
  const today = nyToday();
  const out: HistoryRace[] = [];
  let scanned = 0;
  for (const card of cards ?? []) {
    scanned += 1;
    if (scanned % 8 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (card.code && card.code !== code) continue;
    const date = day(card.race_date);
    if (!date) continue;
    const races = Array.isArray(card.races) ? card.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const raceRow = race as Row;
      const runners = Array.isArray(raceRow.runners) ? raceRow.runners : [];
      for (const runner of runners) {
        if (!runner || typeof runner !== "object") continue;
        const horse = runner as Row;
        if (!horse.name || fold(String(horse.name)) !== fold(name)) continue;
        const scratched = horse.scratched === true;
        const status: RaceStatus = scratched ? "scratched" : date >= today ? "entered" : "finished";
        if (status === "finished") continue;
        out.push(
          emptyRace({
            date,
            track: text(card.track_name),
            raceNumber: int(raceRow.number) ?? int(raceRow.raceNumber),
            race: text(raceRow.name, 80) ?? text(raceRow.raceClass, 80) ?? text(raceRow.race_class, 80),
            status,
            trainer: text(horse.trainer),
            postPosition: int(horse.barrier) ?? int(horse.number),
            distance: text(raceRow.distance, 40),
            surface: text(raceRow.surface, 40),
            raceClass: text(raceRow.raceClass, 80) ?? text(raceRow.race_class, 80) ?? text(raceRow.name, 80),
            raceType: text(raceRow.raceClass, 80) ?? text(raceRow.race_class, 80),
            condition: text(raceRow.conditions, 160) ?? text(raceRow.condition, 160),
            purse: money(raceRow.purse),
            claimingPrice: money(horse.claimingPrice) ?? money(horse.claiming_price) ?? money(raceRow.claimingPrice) ?? money(raceRow.claiming_price),
            source: "entries_ahead",
          }),
        );
      }
    }
  }
  return out;
}

async function racingHistory(name: string): Promise<{ races: HistoryRace[]; horse: Row | null }> {
  const horses = await quiet<Row[]>(() => supabase.from("racing_horses").select("id,name,breed,sex,foaled_year,sire,dam").ilike("name", name).limit(5));
  const matches = (horses ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name));
  if (matches.length !== 1) return { races: [], horse: matches[0] ?? null };
  const horse = matches[0];
  const history = await quiet<Row[]>(() =>
    supabase
      .from("racing_horse_history")
      .select("race_date,track_name,track_code,race_number,race_name,race_type,distance_value,distance_unit,surface,field_size,finish_position,rider")
      .eq("horse_id", horse.id)
      .limit(300),
  );
  const races = (history ?? []).flatMap((row) => {
    const date = day(row.race_date);
    if (!date) return [];
    const distance =
      row.distance_value != null && row.distance_unit
        ? `${row.distance_value} ${row.distance_unit}`
        : null;
    return [
      emptyRace({
        date,
        track: text(row.track_name) ?? text(row.track_code, 8),
        raceNumber: int(row.race_number),
        race: text(row.race_name, 80) ?? text(row.race_type, 60),
        status: "finished",
        finishPosition: int(row.finish_position),
        fieldSize: int(row.field_size),
        distance,
        surface: text(row.surface, 20),
        raceClass: text(row.race_type, 60) ?? text(row.race_name, 80),
        raceType: text(row.race_type, 60) ?? text(row.race_name, 80),
        jockey: text(row.rider),
        source: "racing",
      }),
    ];
  });
  return { races, horse };
}

function parseRecord(value: string | null): CareerStats | null {
  if (!value) return null;
  const match = value.match(/(\d+)\s*(?:sts?|starts?)\s*:?\s*(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/i);
  if (!match) return null;
  return {
    starts: Number(match[1]),
    wins: Number(match[2]),
    places: Number(match[3]),
    shows: Number(match[4]),
    earnings: null,
    source: "claim_value",
  };
}

async function claimRows(name: string): Promise<Row[]> {
  const key = horseNameKey(name);
  const columns = "horse_name,record_text,earnings_usd,layoff,race_date,track_name,race_number,jockey,trainer,claiming_price,purse_amount,distance_surface,race_conditions,sex,age,sire,dam,dam_sire,own_black_type_confirmed,own_black_type_text,first_dam,sales_history";
  const keyed = await quiet<Row[]>(() =>
    supabase.from("claim_game_value_entries").select(columns).eq("name_key", key).order("race_date", { ascending: false }).limit(20),
  );
  if (keyed) {
    return keyed
      .filter((row) => fold(String(row.horse_name ?? "")) === fold(name))
      .sort((left, right) => String(right.race_date ?? "").localeCompare(String(left.race_date ?? "")));
  }
  const all = await quiet<Row[]>(() =>
    supabase.from("claim_game_value_entries").select(columns).limit(2000),
  );
  return (all ?? [])
    .filter((row) => horseNameKey(String(row.horse_name ?? "")) === key)
    .sort((left, right) => String(right.race_date ?? "").localeCompare(String(left.race_date ?? "")));
}

function namesAgree(left: unknown, right: unknown) {
  const a = text(left);
  const b = text(right);
  if (!a || !b) return true;
  return fold(a) === fold(b);
}

function claimCompatible(row: Row, identity: { sire?: string | null; dam?: string | null }) {
  // Name-key rows are already the same horse. A stored racing sire/dam blocks a different horse with the same name.
  return namesAgree(row.sire, identity.sire) && namesAgree(row.dam, identity.dam);
}

function careerClaimRow(claims: Row[]) {
  return claims.find((row) => text(row.record_text, 200) || money(row.earnings_usd) != null || text(row.own_black_type_text, 500) || saleUsdFromClaim(row) != null) ?? claims[0] ?? null;
}

function upcomingClaimRow(claims: Row[], today: string) {
  return claims.find((row) => {
    const date = day(row.race_date);
    return !!date && date >= today && money(row.claiming_price) != null;
  }) ?? null;
}

function saleUsdFromClaim(row: Row | null | undefined) {
  const saleRaw = row?.sales_history && typeof row.sales_history === "object"
    ? (row.sales_history as { maxSalePriceUsd?: unknown; max_sale_price_usd?: unknown })
    : null;
  return typeof saleRaw?.maxSalePriceUsd === "number"
    ? saleRaw.maxSalePriceUsd
    : typeof saleRaw?.max_sale_price_usd === "number"
      ? saleRaw.max_sale_price_usd
      : null;
}

/** Upcoming tag from the current claim row, career facts from the newest row that actually has them. */
function mergedClaimHint(claims: Row[], body: { sire?: string | null; dam?: string | null; sex?: string | null }) {
  const compatible = claims.filter((row) => claimCompatible(row, body));
  if (!compatible.length) return null;
  const today = utahToday();
  const upcoming = upcomingClaimRow(compatible, today);
  const career = careerClaimRow(compatible);
  const base = { ...(career ?? compatible[0]) };
  if (upcoming) {
    base.claiming_price = upcoming.claiming_price;
    base.race_date = upcoming.race_date;
    base.track_name = upcoming.track_name ?? base.track_name;
    base.race_number = upcoming.race_number ?? base.race_number;
    base.purse_amount = upcoming.purse_amount ?? base.purse_amount;
    base.race_conditions = upcoming.race_conditions ?? base.race_conditions;
    if (!text(base.record_text, 200) && career) base.record_text = career.record_text;
    if (money(base.earnings_usd) == null && career) base.earnings_usd = career.earnings_usd;
    if (!text(base.own_black_type_text, 500) && career) {
      base.own_black_type_text = career.own_black_type_text;
      base.own_black_type_confirmed = career.own_black_type_confirmed;
    }
    if (!base.first_dam && career) base.first_dam = career.first_dam;
    if (saleUsdFromClaim(base) == null && career) base.sales_history = career.sales_history;
    if (!base.layoff && career) base.layoff = career.layoff;
    if (!text(base.sire) && career) base.sire = career.sire;
    if (!text(base.dam) && career) base.dam = career.dam;
    if (!text(base.dam_sire) && career) base.dam_sire = career.dam_sire;
    if (!text(base.sex, 20) && career) base.sex = career.sex;
    if (int(base.age) == null && career) base.age = career.age;
  }
  return base;
}

function fillUpcomingRaceFacts(body: PublicHorseHistory, claims: Row[], identity: { sire?: string | null; dam?: string | null }) {
  const today = utahToday();
  for (const race of body.races) {
    if (race.status !== "entered" || race.date < today) continue;
    const match = claims.find((row) => {
      if (day(row.race_date) !== race.date) return false;
      if (race.raceNumber != null && int(row.race_number) != null && int(row.race_number) !== race.raceNumber) return false;
      const track = text(row.track_name);
      if (track && race.track && fold(track) !== fold(race.track) && !fold(race.track).includes(fold(track)) && !fold(track).includes(fold(race.track))) return false;
      return claimCompatible(row, identity);
    });
    if (!match) continue;
    if (race.claimingPrice == null) race.claimingPrice = money(match.claiming_price);
    if (race.purse == null) race.purse = money(match.purse_amount);
    if (!race.raceClass) race.raceClass = text(match.race_conditions, 80);
  }
}

function fillIfEmpty<T>(current: T | null | undefined, next: T | null | undefined): T | null {
  if (current != null && current !== "") return current;
  return next ?? null;
}

function fillProfileGaps(
  body: PublicHorseHistory,
  claims: Row[],
  horseProfile: PublicHorseProfile | null,
  identity: { sire?: string | null; dam?: string | null },
) {
  const claim = mergedClaimHint(claims, identity);
  if (!body.profile && (body.sire || body.dam || body.sex || body.age != null || body.careerStats || claim)) {
    body.profile = horseProfile ?? blankPublicHorseProfile(body.code, body.name);
  }
  const profile = body.profile;
  if (!profile) return;
  profile.breed = fillIfEmpty(profile.breed, body.breed ?? null);
  profile.sex = fillIfEmpty(profile.sex, body.sex ?? text(claim?.sex, 40));
  profile.color = fillIfEmpty(profile.color, body.color ?? null);
  profile.age = fillIfEmpty(profile.age, body.age ?? int(claim?.age));
  profile.foalYear = fillIfEmpty(profile.foalYear, body.foalYear ?? null);
  profile.sire = fillIfEmpty(profile.sire, body.sire ?? text(claim?.sire));
  profile.dam = fillIfEmpty(profile.dam, body.dam ?? text(claim?.dam));
  profile.damSire = fillIfEmpty(profile.damSire, body.damSire ?? text(claim?.dam_sire));
  profile.trainer = fillIfEmpty(profile.trainer, body.trainer ?? text(claim?.trainer));
  if (!profile.sales) {
    const sale = saleUsdFromClaim(claim);
    const salesText = claim?.sales_history && typeof claim.sales_history === "object"
      ? text((claim.sales_history as { salesPq?: unknown; sales_pq?: unknown }).salesPq ?? (claim.sales_history as { sales_pq?: unknown }).sales_pq, 200)
      : null;
    profile.sales = salesText ?? (sale != null ? `$${Math.round(sale).toLocaleString("en-US")}` : null);
  }
  if (body.careerStats?.starts && (profile.career?.starts == null || profile.career.starts < body.careerStats.starts)) {
    profile.career = {
      year: "career",
      starts: body.careerStats.starts,
      wins: body.careerStats.wins,
      places: body.careerStats.places,
      shows: body.careerStats.shows ?? 0,
      earnings: body.careerStats.earnings ?? profile.career?.earnings ?? null,
      bestFigure: profile.career?.bestFigure ?? null,
    };
  }
  body.sire = body.sire || profile.sire;
  body.dam = body.dam || profile.dam;
  body.damSire = body.damSire || profile.damSire;
  if (horsePageHistory1223On()) body.sex = body.sex ?? horsePageSex(profile.sex);
  body.age = body.age ?? profile.age;
  body.trainer = body.trainer || profile.trainer;
}

function hrnRace(row: Row): HistoryRace | null {
  const layoff = row.layoff && typeof row.layoff === "object" ? (row.layoff as Row) : {};
  const line = text(layoff.last_start_line, 500);
  const date = day(layoff.last_start_date) ?? (line ? day(line.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1]) : null);
  if (!date || !line) return null;
  const track = text(row.track_name) && fold(line).includes(fold(String(row.track_name))) ? text(row.track_name) : null;
  if (!track) return null;
  const foundTrack = track;
  const finish = line.match(/\b(?:fin(?:ish(?:ed)?)?|placed?)\s*(\d{1,2})\b/i) ?? line.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/i);
  return emptyRace({
    date,
    track: foundTrack,
    raceNumber: int(row.race_number),
    status: "finished",
    finishPosition: finish ? Number(finish[1]) : null,
    jockey: text(row.jockey),
    trainer: text(row.trainer),
    claimingPrice: money(row.claiming_price),
    purse: money(row.purse_amount),
    distance: text(row.distance_surface, 80),
    source: "claim_value",
  });
}

function statsFromRaces(races: HistoryRace[]): CareerStats | null {
  const ran = races.filter((race) => race.status === "finished" && race.finishPosition);
  if (!ran.length) return null;
  return {
    starts: ran.length,
    wins: ran.filter((race) => race.finishPosition === 1).length,
    places: ran.filter((race) => race.finishPosition === 2).length,
    shows: ran.filter((race) => race.finishPosition === 3).length,
    earnings: null,
    source: "stored_starts",
  };
}

const FULL_DAY = /full\s*card|live\s*stream|\blive racing\b|day at the races|\b\d{1,2}\s+races?\b|second delay/i;
const SINGLE_RACE = /\brace\s*#?\s*\d{1,2}\b|\bR\d{1,2}\b/i;

function clipDay(clip: Row): string | null {
  const published = typeof clip.published_at === "string" ? clip.published_at : `${day(clip.work_date) ?? ""}T12:00:00Z`;
  return raceDayOf(String(clip.title ?? ""), published) ?? day(clip.work_date) ?? day(clip.published_at);
}

function clipCoversTrack(clip: Row, track: string): boolean {
  const channel = typeof clip.channel_id === "string" ? tvChannel(clip.channel_id) : undefined;
  if (channel && channelIdsForTrack(track).includes(channel.id)) return true;
  const clipTrack = foldTrackName(String(clip.track ?? ""));
  const wanted = foldTrackName(track);
  return !!clipTrack && !!wanted && (clipTrack === wanted || clipTrack.includes(wanted) || wanted.includes(clipTrack));
}

function titleNamesHorseOrStakes(title: string, horse: string, race: HistoryRace) {
  const hay = fold(title);
  if (fold(horse).length >= 3 && hay.includes(fold(horse))) return true;
  const stakes = fold(race.raceClass ?? "");
  if (stakes.length >= 5 && hay.includes(stakes)) return true;
  if (race.raceNumber && SINGLE_RACE.test(title) && new RegExp(`\\brace\\s*#?\\s*${race.raceNumber}\\b`, "i").test(title)) return true;
  return false;
}

function videoPayload(clip: Row, kind: VideoKind, label: string, startSeconds: number | null, endSeconds: number | null): HistoryVideo | null {
  const youtubeId = text(clip.youtube_id, 20) ?? text(clip.external_id, 20);
  if (!youtubeId || !/^[A-Za-z0-9_-]{11}$/.test(youtubeId)) return null;
  const embedUrl =
    kind === "race_clip" && startSeconds != null && endSeconds != null
      ? raceClipEmbedUrl(youtubeId, startSeconds, endSeconds)
      : `https://www.youtube-nocookie.com/embed/${youtubeId}`;
  return {
    youtubeId,
    embedUrl,
    thumbnailUrl: `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`,
    title: text(clip.title, 200) ?? label,
    videoKind: kind,
    label,
    startSeconds,
    endSeconds,
  };
}

let clipsCache: { at: number; rows: Row[] } | null = null;
const CLIPS_TTL_MS = 60_000;

async function loadClips(): Promise<Row[]> {
  if (clipsCache && Date.now() - clipsCache.at < CLIPS_TTL_MS && process.env.NODE_ENV !== "test") return clipsCache.rows;
  const rows =
    (await quiet<Row[]>(() =>
      supabase
        .from("workout_clips")
        .select("id,title,track,category,work_date,published_at,youtube_id,external_id,channel_id,hidden,owner_name,source")
        .eq("hidden", false)
        .eq("source", "youtube")
        .limit(2000),
    )) ?? [];
  clipsCache = { at: Date.now(), rows };
  return rows;
}

function matchVideo(race: HistoryRace, horse: string, clips: Row[]): HistoryVideo | null {
  if (!race.track || race.status === "entered") return null;
  const sameDay = clips.filter((clip) => clipDay(clip) === race.date && clipCoversTrack(clip, race.track!));
  const replay = sameDay.find((clip) => {
    const title = String(clip.title ?? "");
    if (FULL_DAY.test(title)) return false;
    return titleNamesHorseOrStakes(title, horse, race);
  });
  if (replay) return videoPayload(replay, "race_replay", text(replay.title, 200) ?? "Race replay", null, null);
  if (!race.raceNumber) return null;
  for (const clip of sameDay) {
    const meta = decodeClipMeta(typeof clip.owner_name === "string" ? clip.owner_name : "", String(clip.title ?? ""));
    const window = clipWindow(meta.chapters, race.raceNumber);
    if (!window) continue;
    return videoPayload(clip, "race_clip", `Race ${race.raceNumber} clip`, window.startSeconds, window.endSeconds);
  }
  return null;
}

function coverageNote(races: HistoryRace[], clips: Row[]): string | null {
  const notes: string[] = [];
  const tracks = [...new Set(races.filter((race) => race.status === "finished" && race.track).map((race) => race.track!))];
  for (const track of tracks) {
    const days = clips.filter((clip) => clipCoversTrack(clip, track)).map(clipDay).filter((value): value is string => !!value).sort();
    const oldest = days[0];
    const older = races.filter((race) => race.status === "finished" && race.track === track && (!oldest || race.date < oldest));
    if (!older.length) continue;
    notes.push(
      oldest
        ? `Some ${track} races are older than the earliest stored Stayblz TV clip (${oldest}).`
        : `No stored Stayblz TV clip is on file for ${track}.`,
    );
  }
  return notes.length ? notes.join(" ") : null;
}

const HISTORY_CACHE = { ttlMs: 60_000, staleMs: 10 * 60_000, timeoutMs: 6_000, keepLast: true };
const ENTRIES_AHEAD_CACHE = { ttlMs: 60_000, staleMs: 5 * 60_000, timeoutMs: 4_000, keepLast: true };
const ENTRIES_AHEAD_LIMIT = 80;

async function loadPublicHorseHistoryUncached(code: "gallops" | "harness", name: string): Promise<PublicHorseHistory | null> {
  const key = horseKey(name, code);
  if (searchUpcomingEntries1223On()) {
    void ensureStayblzHorse({ horseName: name, code, source: "horse_page" }).catch(() => undefined);
  }
  const pageHistory = horsePageHistory1223On();
  const scorePrefetch = peekCachedClaimPickCard({ name, code })
    ? undefined
    : prefetchClaimScoreInputs({ horseName: name, formfavCode: code });
  const [history, entries, ahead, racing, claims, clips, profile, detail] = await Promise.all([
    formfavHistory(code, name),
    formfavEntries(code, name),
    entriesAheadHistory(code, name),
    racingHistory(name),
    claimRows(name),
    loadClips(),
    quiet<Row>(() =>
      supabase.from("formfav_horse_profiles").select("career_prize,details,sex,horse_name,sire,dam").eq("horse_key", key).maybeSingle(),
    ),
    pageHistory ? loadHorsePageDetail(code, name, process.env.NODE_ENV === "test" ? undefined : 0).catch(() => null) : Promise.resolve(null),
  ]);
  const stored = mergeHistoryRows([...history, ...entries, ...ahead, ...racing.races]);
  for (const claim of claims) {
    const extra = hrnRace(claim);
    if (!extra) continue;
    if (!stored.some((row) => row.date === extra.date)) stored.push(extra);
  }
  const breed = text(racing.horse?.breed) ?? inferPublicBreed({ code, distances: stored.map((row) => row.distance), raceTexts: stored.flatMap((row) => [row.race, row.raceClass, row.raceType]) }) ?? (code === "harness" ? "Standardbred" : "Thoroughbred");
  const hints: CareerLookupHints = {
    name,
    trainer: stored.find((row) => row.trainer)?.trainer ?? text(claims[0]?.trainer),
    sire: text(profile?.sire) ?? text(racing.horse?.sire),
    dam: text(profile?.dam) ?? text(racing.horse?.dam),
    recentStarts: stored
      .filter((row) => row.status === "finished")
      .sort((a, b) => b.date.localeCompare(a.date) || (b.raceNumber ?? 0) - (a.raceNumber ?? 0))
      .slice(0, 6)
      .map((row) => ({ date: row.date, track: row.track, raceNumber: row.raceNumber })),
  };
  if (!hints.recentStarts?.length) hints.recentStarts = await lastKnownStartHint(code, name);
  const extras = Promise.all([
    loadPublicHorsePhoto({
      name,
      code,
      breed,
      sex: text(racing.horse?.sex, 20) ?? text(profile?.sex, 20),
      foalYear: int(racing.horse?.foaled_year),
    }),
    loadStoredPublicHorseFacts(code, name),
    geminiCareerTablesReady(),
  ]);
  const [career, horseProfile] = await Promise.all([
    ensureCareerHistory({
      horseKey: key,
      horseName: name,
      hints,
      breed: text(racing.horse?.breed),
      waitMs: process.env.NODE_ENV === "test" ? 1_500 : 0,
    }),
    loadPublicHorseProfile(code, name, hints).catch(() => null),
  ]);
  const careerRows = career.starts.map((start) => careerStartToRace(start, text(racing.horse?.breed)));
  const races = mergeHistoryRows([...stored, ...careerRows]).sort((a, b) => b.date.localeCompare(a.date) || (b.raceNumber ?? 0) - (a.raceNumber ?? 0));
  const sources = [...new Set([...stored.map((row) => row.source), ...career.starts.map((row) => row.source)].filter((value): value is string => !!value))];
  const newestKnownDate = races.find((row) => row.status === "finished")?.date ?? null;
  const sportingStarts = career.starts.filter((row) => row.source === "sporting_life").length;
  let webPrice = 10;
  try {
    webPrice = horseWebPriceCents();
  } catch {
    webPrice = 10;
  }
  await fillRacingHorseEarnings(name, races);
  const indexedVideos = await videosForHistoryRaces(races).catch(() => new Map());
  for (const race of races) {
    race.video = indexedVideos.get(historyVideoKey(race)) ?? matchVideo(race, name, clips);
    race.replayUrl = race.video?.embedUrl ?? null;
    race.finish = race.finishPosition;
    race.track = historyTrackName(race.track) ?? race.track;
    race.race = race.race ?? race.raceClass ?? race.raceType;
    race.raceType = race.raceType ?? race.raceClass;
    race.distance = race.distance ?? race.condition ?? null;
    race.surface = race.surface ?? race.condition ?? null;
    if (!race.breed) race.breed = text(racing.horse?.breed);
  }
  fillHistoryRaceGaps(races);
  const fromStarts = statsFromRaces(races);
  const storedStats = statsFromRaces(stored);
  const claim = claims[0];
  const fromClaim = parseRecord(text(claim?.record_text, 200));
  if (fromClaim && money(claim?.earnings_usd) != null) fromClaim.earnings = money(claim?.earnings_usd);
  const careerStats = fromStarts
    ? {
        ...fromStarts,
        source: career.starts.length > (storedStats?.starts ?? 0) ? "career_starts" : fromStarts.source,
        earnings: fromClaim?.earnings ?? storedEquibaseEarnings(profile?.details) ?? usdCareerPrize(profile?.career_prize) ?? sumStoredHorseEarnings(races),
      }
    : fromClaim
      ? fromClaim
      : null;
  const [photo, facts, geminiReady] = await extras;
  const geminiState = geminiReady ? await readGeminiCareerState(key) : null;
  const body: PublicHorseHistory = {
    code,
    name,
    races,
    careerStats,
    videoCoverageNote: coverageNote(races, clips),
    photo,
    historyRefreshing:
      career.refreshing ||
      formFavCareerRefreshing(code, name) ||
      horsePhotoRefreshing({ name, code, breed, sex: text(racing.horse?.sex, 20) ?? text(profile?.sex, 20), foalYear: int(racing.horse?.foaled_year) }),
    sources,
    canBackfillWithWeb: canBackfillCareerWithWeb({
      sportingStarts,
      sportingStatus: null,
      sportingRefreshing: career.refreshing,
      geminiState,
      newestKnownDate,
      tablesReady: geminiReady,
    }),
    webBackfillPriceCents: webPrice,
  };
  applyStoredPublicFacts(body, facts);
  applyLifetimeRecord(body);
  applyPeakFigure(body);
  const racingIdentity = { sire: facts.sire ?? text(racing.horse?.sire) ?? text(profile?.sire), dam: facts.dam ?? text(racing.horse?.dam) ?? text(profile?.dam) };
  applyInferredBreed(body, code, facts, racing.horse?.breed, horseProfile);
  if (horseProfile) {
    const figures = careerFromMergedStarts(
      races
        .filter((race) => race.status === "finished" && race.finishPosition)
        .map((race) => ({
          raceDate: race.date,
          finishPosition: race.finishPosition,
          rating: race.speedFigure,
          surface: race.surface,
          distance: race.distance,
          condition: race.condition,
        })),
    );
    if (figures && body.careerStats) {
      horseProfile.career = {
        year: "career",
        starts: body.careerStats.starts,
        wins: body.careerStats.wins,
        places: body.careerStats.places,
        shows: body.careerStats.shows ?? 0,
        earnings: body.careerStats.earnings ?? horseProfile.career?.earnings ?? null,
        bestFigure: figures.career.bestFigure ?? horseProfile.career?.bestFigure ?? null,
      };
      if (figures.yearStats.length) horseProfile.yearStats = figures.yearStats;
      horseProfile.family.summary = horseProfile.family.summary;
    }
    body.profile = horseProfile;
    body.profileRefreshing = horseProfile.refreshing;
  }
  if (!pageHistory) {
    const listed = statsFromRaces(body.races);
    if (listed) {
      body.careerStats = {
        starts: listed.starts,
        wins: listed.wins,
        places: listed.places,
        shows: listed.shows ?? 0,
        earnings: body.careerStats?.earnings ?? listed.earnings,
        source: body.careerStats?.source ?? listed.source,
      };
    }
    fillUpcomingRaceFacts(body, claims, racingIdentity);
    fillProfileGaps(body, claims, horseProfile, racingIdentity);
    alignProfileCareer(body);
    attachPedigreeLinks(body);
    await attachStayblzScore(body, { code, name, claims, horseProfile, identity: racingIdentity, prefetch: scorePrefetch });
    return body;
  }
  if (horseProfile) {
    body.sex = body.sex ?? horsePageSex(horseProfile.sex);
    body.color = body.color || horseProfile.color;
    body.age = body.age ?? horseProfile.age;
    body.foalYear = body.foalYear ?? horseProfile.foalYear;
    body.sire = body.sire || horseProfile.sire;
    body.dam = body.dam || horseProfile.dam;
    body.damSire = body.damSire || horseProfile.damSire;
    body.trainer = body.trainer || horseProfile.trainer;
    if (horseProfile.career?.starts && (!body.careerStats || horseProfile.career.starts > body.careerStats.starts)) {
      body.careerStats = {
        starts: horseProfile.career.starts,
        wins: horseProfile.career.wins ?? 0,
        places: horseProfile.career.places ?? 0,
        shows: horseProfile.career.shows ?? 0,
        earnings: horseProfile.career.earnings ?? body.careerStats?.earnings ?? null,
        source: horseProfile.sources[0] ?? "profile",
      };
    } else if (body.careerStats && body.careerStats.earnings == null && horseProfile.career?.earnings != null) {
      body.careerStats = { ...body.careerStats, earnings: horseProfile.career.earnings };
    }
  }
  body.sex = detail?.sex ?? horsePageSex(racing.horse?.sex) ?? horsePageSex(profile?.sex) ?? body.sex;
  body.formfavCareer = detail?.formfavCareer ?? null;
  if (detail?.formfavCareer?.starts && (!body.careerStats || detail.formfavCareer.starts > body.careerStats.starts)) {
    body.careerStats = {
      starts: detail.formfavCareer.starts,
      wins: detail.formfavCareer.wins ?? body.careerStats?.wins ?? 0,
      places: detail.formfavCareer.places ?? body.careerStats?.places ?? 0,
      shows: detail.formfavCareer.shows ?? body.careerStats?.shows ?? 0,
      earnings: body.careerStats?.earnings ?? null,
      source: "formfav",
    };
  }
  const listed = statsFromRaces(body.races);
  if (listed) {
    body.careerStats = {
      starts: listed.starts,
      wins: listed.wins,
      places: listed.places,
      shows: listed.shows ?? 0,
      earnings: body.careerStats?.earnings ?? listed.earnings,
      source: body.careerStats?.source ?? listed.source,
    };
  }
  if (detail?.formfavCareer && !body.sources.includes("formfav")) body.sources = [...body.sources, "formfav"];
  const rates = ratesFromRecord(body.careerStats?.starts, body.careerStats?.wins, body.careerStats?.places, body.careerStats?.shows);
  body.winRate = rates.winRate;
  body.inTheMoneyPct = rates.inTheMoneyPct;
  for (const race of body.races) {
    race.chart = chartFromHistoryRace(code, name, race);
    race.chartPath = chartPath(code, name, race);
  }
  fillUpcomingRaceFacts(body, claims, racingIdentity);
  fillProfileGaps(body, claims, horseProfile, racingIdentity);
  alignProfileCareer(body);
  attachPedigreeLinks(body);
  await attachStayblzScore(body, { code, name, claims, horseProfile, identity: racingIdentity, prefetch: scorePrefetch });
  return body;
}

/**
 * gallops holds Thoroughbreds and Quarter Horses. Replace the gallops default
 * with Quarter Horse only when stored evidence says so.
 */
function applyInferredBreed(
  body: PublicHorseHistory,
  code: "gallops" | "harness",
  facts: StoredPublicHorseFacts,
  racingBreed: unknown,
  horseProfile: PublicHorseProfile | null,
) {
  if (code === "harness") return;
  const directory = peekStallionNameIndex();
  const sire = body.sire || horseProfile?.sire || null;
  const damSire = body.damSire || horseProfile?.damSire || null;
  const storedBreed = namedBreed(racingBreed) ? text(racingBreed) : facts.breed && namedBreed(facts.breed) !== "Thoroughbred" ? facts.breed : null;
  const inferred = inferPublicBreed({
    code,
    storedBreed,
    raceTexts: body.races.flatMap((race) => [race.race, race.raceClass, race.raceType, race.condition]),
    distances: body.races.map((race) => race.distance),
    sireStallionBreed: directoryBreedForParent(sire, directory),
    damSireStallionBreed: directoryBreedForParent(damSire, directory),
  });
  if (!inferred) return;
  body.breed = inferred;
  if (body.facts) body.facts = { ...body.facts, breed: inferred };
  if (horseProfile && horseProfile.breed !== inferred) horseProfile.breed = inferred;
}

/**
 * profile.career is rebuilt from the finished rows in the merged race log.
 * When the stored career record (FormFav career, claim record) has more starts,
 * keep profile.career on that fuller record. yearStats stay counted from the
 * stored race rows only; no race rows are added.
 */
function fillHistoryRaceGaps(races: HistoryRace[]) {
  const byDay = new Map<string, HistoryRace>();
  for (const race of races) {
    const key = `${race.date}|${race.raceNumber ?? ""}`;
    const current = byDay.get(key);
    if (!current) {
      byDay.set(key, race);
      continue;
    }
    if (!current.race && race.race) current.race = race.race;
    if (!current.distance && race.distance) current.distance = race.distance;
    if (!current.surface && race.surface) current.surface = race.surface;
    if (!race.race && current.race) race.race = current.race;
    if (!race.distance && current.distance) race.distance = current.distance;
    if (!race.surface && current.surface) race.surface = current.surface;
  }
}

function applyLifetimeRecord(body: PublicHorseHistory) {
  const listed = statsFromRaces(body.races);
  const picked = pickLifetimeRecord([
    body.careerStats,
    body.profile?.career ? { ...body.profile.career, source: body.profile.sources?.[0] ?? "profile" } : null,
    listed,
  ]);
  if (!picked) return;
  body.careerStats = {
    starts: picked.starts,
    wins: picked.wins,
    places: picked.places,
    shows: picked.shows,
    earnings: picked.earnings ?? body.careerStats?.earnings ?? body.profile?.career?.earnings ?? null,
    source: picked.source ?? body.careerStats?.source ?? "career",
  };
  if (body.profile) {
    body.profile.career = {
      year: "career",
      starts: body.careerStats.starts,
      wins: body.careerStats.wins,
      places: body.careerStats.places,
      shows: body.careerStats.shows ?? 0,
      earnings: body.careerStats.earnings ?? body.profile.career?.earnings ?? null,
      bestFigure: body.profile.career?.bestFigure ?? null,
    };
  }
}

function applyPeakFigure(body: PublicHorseHistory) {
  const fromRaces = body.races.reduce<number | null>((best, race) => {
    const figure = race.speedFigure ?? race.rating;
    return figure != null ? Math.max(best ?? 0, figure) : best;
  }, null);
  const peak = body.profile?.career?.bestFigure ?? fromRaces ?? peakFigureFromAbout(body.about) ?? peakFigureFromAbout(body.facts?.about);
  if (peak == null) return;
  if (body.profile) {
    body.profile.career = {
      year: "career",
      starts: body.profile.career?.starts ?? body.careerStats?.starts ?? null,
      wins: body.profile.career?.wins ?? body.careerStats?.wins ?? null,
      places: body.profile.career?.places ?? body.careerStats?.places ?? null,
      shows: body.profile.career?.shows ?? body.careerStats?.shows ?? null,
      earnings: body.profile.career?.earnings ?? body.careerStats?.earnings ?? null,
      bestFigure: peak,
    };
  }
}

function alignProfileCareer(body: PublicHorseHistory) {
  applyLifetimeRecord(body);
  applyPeakFigure(body);
}

function attachPedigreeLinks(body: PublicHorseHistory) {
  const profile = body.profile ?? null;
  body.sire = body.sire || profile?.sire || null;
  body.dam = body.dam || profile?.dam || null;
  body.damSire = body.damSire || profile?.damSire || null;
  body.pedigreeLinks = pedigreeLinksFor({
    code: body.code,
    breed: body.breed,
    sire: body.sire,
    dam: body.dam,
    damSire: body.damSire,
  });
}

async function attachStayblzScore(
  body: PublicHorseHistory,
  input: { code: "gallops" | "harness"; name: string; claims: Row[]; horseProfile: PublicHorseProfile | null; identity: { sire?: string | null; dam?: string | null }; prefetch?: ClaimScorePrefetch },
) {
  const cached = peekCachedClaimPickCard({
    name: input.name,
    code: input.code,
    sire: input.identity.sire ?? body.sire,
    dam: input.identity.dam ?? body.dam,
  });
  if (cached) {
    Object.assign(body, stayblzPublicPayload(cached));
    return;
  }
  const claimHint = mergedClaimHint(input.claims, input.identity);
  const dam = claimHint?.first_dam && typeof claimHint.first_dam === "object" ? claimHint.first_dam as Row : null;
  const layoff = claimHint?.layoff && typeof claimHint.layoff === "object" ? claimHint.layoff as Row : null;
  const upcoming = body.races.find((race) => race.status === "entered" && race.date >= utahToday()) ?? null;
  const tag = upcoming?.claimingPrice ?? money(claimHint?.claiming_price);
  const saleUsd = saleUsdFromClaim(claimHint) ?? null;
  const ownText = text(claimHint?.own_black_type_text, 500);
  const damText = text(dam?.damBlackTypeText ?? dam?.dam_black_type_text, 500);
  const entry: EnrichableEntry = {
    horseName: input.name,
    sire: body.sire ?? text(claimHint?.sire) ?? input.horseProfile?.sire ?? null,
    dam: body.dam ?? text(claimHint?.dam) ?? input.horseProfile?.dam ?? null,
    sex: body.sex ?? input.horseProfile?.sex ?? text(claimHint?.sex, 20),
    age: body.age ?? input.horseProfile?.age ?? int(claimHint?.age),
    claimingPrice: tag,
    raceDate: upcoming?.date ?? day(claimHint?.race_date),
    classDrop: entryClassDrop({
      purse: upcoming?.purse ?? money(claimHint?.purse_amount),
      claimingPrice: tag,
      raceConditions: upcoming?.condition ?? text(claimHint?.race_conditions, 500),
      raceType: upcoming?.raceType ?? upcoming?.raceClass ?? null,
    }),
    ownBlackType: claimHint?.own_black_type_confirmed === true || !!ownText ? true : claimHint?.own_black_type_confirmed === false ? false : null,
    ownBlackTypeText: ownText,
    ownStakesWinner: claimHint?.own_black_type_confirmed === true ? (/\b(2nd|3rd|placed)\b/i.test(ownText ?? "") ? false : true) : claimHint?.own_black_type_confirmed === false ? false : null,
    ownStakesPlaced: claimHint?.own_black_type_confirmed === true ? true : claimHint?.own_black_type_confirmed === false ? false : null,
    damStakesWinner: damText ? (/\b(2nd|3rd|placed)\b/i.test(damText) ? false : true) : null,
    damStakesPlaced: damText ? true : null,
    damBlackTypeText: damText,
    firstDamText: damText,
    formfavCode: input.code,
    salesHistory: saleUsd != null ? { maxSalePriceUsd: saleUsd } : null,
    earningsUsd: money(claimHint?.earnings_usd) ?? body.careerStats?.earnings ?? null,
    value: {
      record: text(claimHint?.record_text, 200) ?? (body.careerStats ? `${body.careerStats.starts} sts: ${body.careerStats.wins}-${body.careerStats.places}-${body.careerStats.shows}` : null),
      earningsUsd: money(claimHint?.earnings_usd) ?? body.careerStats?.earnings ?? null,
      salesHistory: saleUsd != null ? { maxSalePriceUsd: saleUsd } : null,
      race: { claimingPrice: tag, date: upcoming?.date ?? day(claimHint?.race_date) },
      sex: text(claimHint?.sex, 20),
      age: int(claimHint?.age),
      firstDam: { damBlackTypeText: damText },
      layoff: {
        daysSinceLastStart: int(layoff?.daysSinceLastStart ?? layoff?.days_since_last_start),
        daysSinceLastStartForEntry: int(layoff?.daysSinceLastStartForEntry ?? layoff?.days_since_last_start_for_entry),
        lastStartDate: day(layoff?.lastStartDate ?? layoff?.last_start_date),
      },
    },
  };
  try {
    const card = await scoreHorseLikeClaimGame(entry, input.prefetch);
    Object.assign(body, stayblzPublicPayload(card));
  } catch {
    Object.assign(body, stayblzScoreFromPublicFacts({
      horseName: input.name,
      sex: entry.sex,
      age: entry.age,
      history: body,
      earningsUsd: entry.earningsUsd,
    }));
  }
}

export async function loadPublicHorseHistory(codeRaw: string, nameRaw: string): Promise<PublicHorseHistory | null> {
  const code = codeRaw.trim().toLowerCase();
  const name = nameRaw.trim().replace(/\s+/g, " ");
  if ((code !== "gallops" && code !== "harness") || name.length < 1 || name.length > 100) return null;
  const page = horsePageHistory1223On() ? ":page" : "";
  try {
    return await remember(`horse-history:${code}:${name.toLowerCase()}${page}`, HISTORY_CACHE, () => loadPublicHorseHistoryUncached(code, name));
  } catch (error) {
    const stored = await loadStoredHorseHistory(code, name).catch(() => null);
    if (stored) return stored;
    throw error;
  }
}

async function loadStoredHorseHistory(code: "gallops" | "harness", name: string): Promise<PublicHorseHistory | null> {
  const [history, entries, racing] = await Promise.all([
    formfavHistory(code, name),
    formfavEntries(code, name),
    racingHistory(name),
  ]);
  const races = mergeHistoryRows([...history, ...entries, ...racing.races]).sort((a, b) => b.date.localeCompare(a.date) || (b.raceNumber ?? 0) - (a.raceNumber ?? 0));
  for (const race of races) {
    race.track = historyTrackName(race.track) ?? race.track;
    race.race = race.race ?? race.raceClass ?? race.raceType;
  }
  fillHistoryRaceGaps(races);
  const listed = statsFromRaces(races);
  const body: PublicHorseHistory = {
    code,
    name,
    races,
    careerStats: listed,
    videoCoverageNote: coverageNote(races, []),
    photo: null,
    historyRefreshing: true,
    sources: [...new Set(races.map((row) => row.source).filter((value): value is string => !!value))],
    canBackfillWithWeb: false,
    webBackfillPriceCents: 10,
  };
  applyLifetimeRecord(body);
  applyPeakFigure(body);
  return body;
}

function storedEquibaseEarnings(details: unknown): number | null {
  if (!details || typeof details !== "object") return null;
  const stored = (details as { stayblzProfile?: { sources?: unknown; career?: { earnings?: unknown } } }).stayblzProfile;
  if (!stored || !Array.isArray(stored.sources) || !stored.sources.includes("equibase")) return null;
  return usdCareerPrize(stored.career?.earnings);
}

function sumStoredHorseEarnings(races: HistoryRace[]): number | null {
  const known = races.filter((race) => race.status === "finished" && race.earnings != null);
  if (!known.length) return null;
  return known.reduce((sum, race) => sum + (race.earnings ?? 0), 0);
}

async function fillRacingHorseEarnings(name: string, races: HistoryRace[]) {
  const horses = await quiet<Row[]>(() => supabase.from("racing_horses").select("id,name").ilike("name", name).limit(5));
  const match = (horses ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name));
  if (match.length !== 1 || !match[0].id) return;
  const runners = await quiet<Row[]>(() =>
    supabase.from("racing_runners").select("race_id,earnings,scratched,finish_position").eq("horse_id", match[0].id).limit(300),
  );
  if (!runners?.length) return;
  const raceIds = [...new Set(runners.map((row) => row.race_id).filter((id) => id != null))];
  const raceRows = raceIds.length
    ? await quiet<Row[]>(() => supabase.from("racing_races").select("id,day_id,race_number,status").in("id", raceIds).limit(300))
    : [];
  const dayIds = [...new Set((raceRows ?? []).map((row) => row.day_id).filter((id) => id != null))];
  const days = dayIds.length ? await quiet<Row[]>(() => supabase.from("racing_days").select("id,race_date,track_id,status,published_at").in("id", dayIds).limit(300)) : [];
  const trackIds = [...new Set((days ?? []).map((row) => row.track_id).filter((id) => id != null))];
  const tracks = trackIds.length ? await quiet<Row[]>(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(100)) : [];
  const dayById = new Map((days ?? []).map((row) => [row.id, row]));
  const trackById = new Map((tracks ?? []).map((row) => [row.id, text(row.name)]));
  const raceById = new Map((raceRows ?? []).map((row) => [row.id, row]));
  for (const runner of runners) {
    if (runner.scratched || runner.earnings == null) continue;
    const race = raceById.get(runner.race_id);
    if (!race || race.status !== "official") continue;
    const raceDay = dayById.get(race.day_id);
    if (!raceDay || raceDay.status !== "published" || !raceDay.published_at || Date.parse(String(raceDay.published_at)) > Date.now()) continue;
    const date = day(raceDay.race_date);
    if (!date) continue;
    const track = trackById.get(raceDay.track_id) ?? null;
    const raceNumber = int(race.race_number);
    const hit = races.find(
      (row) =>
        row.date === date &&
        (raceNumber == null || row.raceNumber == null || row.raceNumber === raceNumber) &&
        (!track || !row.track || fold(row.track) === fold(track) || fold(row.track).includes(fold(track)) || fold(track).includes(fold(row.track))),
    );
    if (hit && hit.earnings == null && typeof runner.earnings === "number" && Number.isFinite(runner.earnings) && runner.earnings >= 0) {
      hit.earnings = runner.earnings;
    }
  }
}

function applyStoredPublicFacts(body: PublicHorseHistory, facts: StoredPublicHorseFacts) {
  body.facts = facts;
  body.breed = facts.breed;
  if (horsePageHistory1223On()) body.sex = body.sex ?? horsePageSex(facts.sex);
  body.age = facts.age;
  body.foalYear = facts.foalYear;
  body.color = facts.color;
  body.sire = facts.sire;
  body.dam = facts.dam;
  // An empty stored dam sire does not erase one already on the response.
  body.damSire = facts.damSire ?? body.damSire ?? null;
  body.trainer = facts.trainer ?? body.races.find((race) => race.trainer)?.trainer ?? null;
  body.about = facts.about;
  const rates = ratesFromRecord(body.careerStats?.starts, body.careerStats?.wins, body.careerStats?.places, body.careerStats?.shows);
  body.winRate = rates.winRate;
  body.inTheMoneyPct = rates.inTheMoneyPct;
}

export async function careerStatsFor(code: string, name: string): Promise<CareerStats | null> {
  const history = await loadPublicHorseHistory(code, name);
  return history?.careerStats ?? null;
}
