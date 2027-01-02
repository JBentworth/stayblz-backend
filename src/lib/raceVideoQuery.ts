/**
 * Read stored past races and attach an official video reference when the index has one.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseKey } from "./formFavIndex";
import { historyHorse, historySearch } from "./formFavHistory";
import { loadPublicHorseHistory } from "./publicHorseHistory";
import { publicHorseRaceRef } from "./horseShare";
import { canonicalTrackKey } from "./raceVideoChannels";
import { findVideo, loadVideosForDates, type RaceVideoRef, type VideoRow } from "./raceVideoLookup";
import { siteWatchForTrack } from "./raceVideoSiteWatch";
import { makeRaceId, racePathFor } from "./raceView";

export type { RaceVideoRef };

export type PastRace = {
  date: string;
  track: string | null;
  raceNumber: number | null;
  race: string | null;
  finish: number | null;
  fieldSize: number | null;
  jockey: string | null;
  trainer: string | null;
  purse: number | null;
  raceId: string | null;
  racePath: string | null;
  video: RaceVideoRef | null;
  siteWatch: { label: string; url: string; provider: string; kind: string } | null;
};

function watchLink(track: string | null) {
  const site = siteWatchForTrack(track);
  return site ? { label: site.label, url: site.url, provider: site.provider, kind: site.kind } : null;
}

export function resolveHorseQuery(input: { id?: string; code?: string; name?: string }): { code: "gallops" | "harness"; name: string } | null {
  if (input.id) {
    const ref = publicHorseRaceRef(input.id);
    if (ref) return ref;
  }
  const code = input.code === "harness" ? "harness" : input.code === "gallops" ? "gallops" : null;
  const name = (input.name ?? "").trim();
  if (!code || name.length < 1 || name.length > 100) return null;
  return { code, name };
}

export async function horsePastRaces(input: {
  id?: string;
  code?: string;
  name?: string;
  limit?: number;
  offset?: number;
}): Promise<{ horse: { code: "gallops" | "harness"; name: string; horseKey: string; profilePath: string }; total: number; limit: number; offset: number; hasMore: boolean; races: PastRace[] } | null> {
  const horse = resolveHorseQuery(input);
  if (!horse) return null;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const offset = Math.max(input.offset ?? 0, 0);
  const history = await loadPublicHorseHistory(horse.code, horse.name);
  const stored = history?.races.filter((race) => race.status === "finished") ?? [];
  const fallback = stored.length ? null : await historyHorse(horseKey(horse.name, horse.code), null);
  if (!history && !fallback) return null;
  const races = stored.length
    ? stored
    : (fallback?.starts ?? []).map((start) => ({
        date: start.date,
        track: start.track,
        raceNumber: start.raceNumber,
        race: start.raceName,
        finishPosition: start.position,
        fieldSize: start.fieldSize,
        jockey: start.jockey,
        trainer: start.trainer,
        purse: start.purse ?? null,
      }));
  const videos = await loadVideosForDates([...new Set(races.map((race) => race.date))]).catch(() => [] as VideoRow[]);
  const page = races.slice(offset, offset + limit).map((race) => ({
    date: race.date,
    track: race.track,
    raceNumber: race.raceNumber,
    race: race.race ?? null,
    finish: race.finishPosition ?? null,
    fieldSize: race.fieldSize ?? null,
    jockey: race.jockey ?? null,
    trainer: race.trainer ?? null,
    purse: race.purse ?? null,
    raceId: race.track && race.raceNumber ? makeRaceId(horse.code, race.date, race.track, race.raceNumber) : null,
    racePath: race.track && race.raceNumber ? racePathFor(makeRaceId(horse.code, race.date, race.track, race.raceNumber)) : null,
    video: findVideo(videos, race.track, race.date, race.raceNumber),
    siteWatch: watchLink(race.track),
  }));
  return {
    horse: {
      code: horse.code,
      name: history?.name ?? fallback?.name ?? horse.name,
      horseKey: horseKey(horse.name, horse.code),
      profilePath: `/h/${horse.code}|${encodeURIComponent(horse.name)}`,
    },
    total: races.length,
    limit,
    offset,
    hasMore: offset + page.length < races.length,
    races: page,
  };
}

type RaceRow = {
  id: number;
  race_date: string;
  track: string | null;
  race_number: number | null;
  race_name: string | null;
  code: string;
  field_size: number | null;
  purse_amount: number | null;
};

export async function searchPastRaces(input: {
  q?: string;
  horse?: string;
  track?: string;
  date?: string;
  race?: number;
  limit?: number;
  offset?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const offset = Math.max(input.offset ?? 0, 0);
  const q = (input.q ?? input.horse ?? "").trim();
  const track = (input.track ?? "").trim();
  const date = (input.date ?? "").trim();
  const raceNumber = input.race;
  if (q.length < 2 && !track && !date) return { error: "Type a horse name, track, or date." };

  const horses = q.length >= 2 ? await historySearch("horse", q, ["gallops", "harness"], 20) : [];
  const trackKey = track ? canonicalTrackKey(track) : "";

  if (q.length >= 2) {
    const horseHits = horses.filter((hit) => hit.kind === "horse");
    const keys = horseHits.map((hit) => hit.key);
    const { data: horseRows } = keys.length
      ? await supabase.from("formfav_horses").select("id,horse_key,horse_name,code").in("horse_key", keys).limit(40)
      : { data: [] as { id: number; horse_key: string; horse_name: string; code: string }[] };
    const horseIds = (horseRows ?? []).map((row) => row.id);
    const { data: starts } = horseIds.length
      ? await supabase.from("formfav_starts").select("race_id,horse_id,position").in("horse_id", horseIds).limit(800)
      : { data: [] as { race_id: number; horse_id: number; position: number | null }[] };
    const raceIds = [...new Set((starts ?? []).map((row) => row.race_id))];
    const { data: raceRows } = raceIds.length
      ? await supabase.from("formfav_races").select("id,race_date,track,race_number,race_name,code,field_size,purse_amount").in("id", raceIds).limit(800)
      : { data: [] as RaceRow[] };
    const races = ((raceRows ?? []) as RaceRow[])
      .map((row) => ({ ...row, race_date: String(row.race_date).slice(0, 10) }))
      .filter((row) => !trackKey || canonicalTrackKey(row.track ?? "") === trackKey)
      .filter((row) => !date || row.race_date === date)
      .filter((row) => !raceNumber || row.race_number === raceNumber)
      .sort((a, b) => b.race_date.localeCompare(a.race_date) || (b.race_number ?? 0) - (a.race_number ?? 0));
    const videos = await loadVideosForDates([...new Set(races.map((row) => row.race_date))]).catch(() => [] as VideoRow[]);
    const horseById = new Map((horseRows ?? []).map((row) => [row.id, row]));
    const startsByRace = new Map<number, { horse_id: number; position: number | null }[]>();
    for (const start of starts ?? []) {
      const list = startsByRace.get(start.race_id) ?? [];
      list.push(start);
      startsByRace.set(start.race_id, list);
    }
    const results = races.slice(offset, offset + limit).map((row) => {
      const start = (startsByRace.get(row.id) ?? [])[0];
      const matched = start ? horseById.get(start.horse_id) : null;
      return {
        date: row.race_date,
        track: row.track,
        raceNumber: row.race_number,
        race: row.race_name,
        code: row.code,
        horseName: matched?.horse_name ?? null,
        horseKey: matched?.horse_key ?? null,
        finish: start?.position ?? null,
        fieldSize: row.field_size,
        purse: row.purse_amount,
        raceId: row.track && row.race_number ? makeRaceId(row.code, row.race_date, row.track, row.race_number) : null,
        racePath: row.track && row.race_number ? racePathFor(makeRaceId(row.code, row.race_date, row.track, row.race_number)) : null,
        video: findVideo(videos, row.track, row.race_date, row.race_number),
        siteWatch: watchLink(row.track),
      };
    });
    return {
      query: q,
      track: track || null,
      date: date || null,
      race: raceNumber ?? null,
      limit,
      offset,
      total: races.length,
      hasMore: offset + results.length < races.length,
      horses: horseHits.map((hit) => ({
        name: hit.name,
        code: hit.code,
        horseKey: hit.key,
        lastDate: hit.lastDate,
        starts: hit.starts,
        wins: hit.wins,
        profilePath: `/h/${hit.code}|${encodeURIComponent(hit.name)}`,
      })),
      results,
    };
  }

  let raceQuery = supabase
    .from("formfav_races")
    .select("id,race_date,track,race_number,race_name,code,field_size,purse_amount")
    .order("race_date", { ascending: false })
    .limit(400);
  if (date) raceQuery = raceQuery.eq("race_date", date);
  if (raceNumber) raceQuery = raceQuery.eq("race_number", raceNumber);
  const { data: raceRows, error } = await raceQuery;
  if (error && !schemaMissing(error)) throw error;
  const races = ((raceRows ?? []) as RaceRow[])
    .map((row) => ({ ...row, race_date: String(row.race_date).slice(0, 10) }))
    .filter((row) => !trackKey || canonicalTrackKey(row.track ?? "") === trackKey);
  const videos = await loadVideosForDates([...new Set(races.map((row) => row.race_date))]).catch(() => [] as VideoRow[]);
  const results = races.slice(offset, offset + limit).map((row) => ({
    date: row.race_date,
    track: row.track,
    raceNumber: row.race_number,
    race: row.race_name,
    code: row.code,
    horseName: null,
    horseKey: null,
    finish: null,
    fieldSize: row.field_size,
    purse: row.purse_amount,
    raceId: row.track && row.race_number ? makeRaceId(row.code, row.race_date, row.track, row.race_number) : null,
    racePath: row.track && row.race_number ? racePathFor(makeRaceId(row.code, row.race_date, row.track, row.race_number)) : null,
    video: findVideo(videos, row.track, row.race_date, row.race_number),
    siteWatch: watchLink(row.track),
  }));
  return {
    query: q || null,
    track: track || null,
    date: date || null,
    race: raceNumber ?? null,
    limit,
    offset,
    total: races.length,
    hasMore: offset + results.length < races.length,
    horses: [],
    results,
  };
}
