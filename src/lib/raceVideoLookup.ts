/** Stored official race-video references. Kept separate so horse history can read them without a cycle. */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { canonicalTrackKey } from "./raceVideoChannels";
import { cardSessionOfRace } from "./raceVideoBroadcast";
import { raceClipEmbedUrl } from "./youtubeRaceChapters";
import type { HistoryRace, HistoryVideo } from "./publicHorseHistory";

export type RaceVideoRef = {
  videoId: string;
  startSec: number | null;
  endSec: number | null;
  paradeStartSec: number | null;
  paradeEndSec: number | null;
  segments: { type: "parade" | "race"; startSec: number | null; endSec: number | null }[];
  sourceType: "per_race_replay" | "broadcast_timestamp";
  confidence: number;
  embedUrl: string;
  watchUrl: string;
  title: string | null;
  matchReason: string | null;
  session: "" | "day" | "night";
};

export type VideoRow = {
  id: string;
  track: string;
  track_key: string;
  race_date: string;
  race_number: number;
  video_id: string;
  start_sec: number | null;
  end_sec: number | null;
  parade_start_sec: number | null;
  parade_end_sec: number | null;
  segments: unknown;
  source_type: "per_race_replay" | "broadcast_timestamp";
  confidence: number;
  title: string | null;
  match_reason: string | null;
  session?: string | null;
};

function readSegments(row: VideoRow): RaceVideoRef["segments"] {
  if (Array.isArray(row.segments)) {
    return row.segments
      .filter((item): item is { type: "parade" | "race"; startSec: number | null; endSec: number | null } => {
        if (!item || typeof item !== "object") return false;
        const type = (item as { type?: unknown }).type;
        return type === "parade" || type === "race";
      })
      .map((item) => ({
        type: item.type,
        startSec: typeof item.startSec === "number" ? item.startSec : null,
        endSec: typeof item.endSec === "number" ? item.endSec : null,
      }));
  }
  const segments: RaceVideoRef["segments"] = [];
  if (row.parade_start_sec != null && row.parade_end_sec != null) {
    segments.push({ type: "parade", startSec: row.parade_start_sec, endSec: row.parade_end_sec });
  }
  segments.push({ type: "race", startSec: row.start_sec, endSec: row.end_sec });
  return segments;
}

export function videoRef(row: VideoRow): RaceVideoRef {
  const embedUrl =
    row.source_type === "broadcast_timestamp" && row.start_sec != null && row.end_sec != null
      ? raceClipEmbedUrl(row.video_id, row.start_sec, row.end_sec)
      : `https://www.youtube-nocookie.com/embed/${row.video_id}`;
  return {
    videoId: row.video_id,
    startSec: row.start_sec,
    endSec: row.end_sec,
    paradeStartSec: row.parade_start_sec ?? null,
    paradeEndSec: row.parade_end_sec ?? null,
    segments: readSegments(row),
    sourceType: row.source_type,
    confidence: Number(row.confidence),
    embedUrl,
    watchUrl: `https://www.youtube.com/watch?v=${row.video_id}`,
    title: row.title,
    matchReason: row.match_reason,
    session: row.session === "day" || row.session === "night" ? row.session : "",
  };
}

export function historyVideoFromRef(ref: RaceVideoRef): HistoryVideo {
  return {
    youtubeId: ref.videoId,
    embedUrl: ref.embedUrl,
    thumbnailUrl: `https://i.ytimg.com/vi/${ref.videoId}/hqdefault.jpg`,
    title: ref.title ?? "Race replay",
    videoKind: ref.sourceType === "broadcast_timestamp" ? "race_clip" : "race_replay",
    label: ref.sourceType === "broadcast_timestamp" ? "Race clip" : "Race replay",
    startSeconds: ref.startSec,
    endSeconds: ref.endSec,
  };
}

function dateOnly(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

export async function loadVideosForDates(dates: string[]): Promise<VideoRow[]> {
  if (!dates.length) return [];
  const columns =
    "id,track,track_key,race_date,race_number,video_id,start_sec,end_sec,parade_start_sec,parade_end_sec,segments,source_type,confidence,title,match_reason,session";
  let { data, error } = await supabase.from("race_videos").select(columns).in("race_date", dates).limit(4000);
  if (error && schemaMissing(error)) {
    const fallback = await supabase
      .from("race_videos")
      .select("id,track,track_key,race_date,race_number,video_id,start_sec,end_sec,parade_start_sec,parade_end_sec,segments,source_type,confidence,title,match_reason")
      .in("race_date", dates)
      .limit(4000);
    data = (fallback.data ?? []).map((row) => ({ ...row, session: "" }));
    error = fallback.error;
  }
  if (error) {
    if (schemaMissing(error)) return [];
    throw error;
  }
  return ((data ?? []) as VideoRow[]).map((row) => ({ ...row, race_date: dateOnly(row.race_date) }));
}

export function findVideo(
  rows: VideoRow[],
  track: string | null,
  date: string,
  raceNumber: number | null,
  startTime?: string | null,
): RaceVideoRef | null {
  if (!track || !raceNumber) return null;
  const key = canonicalTrackKey(track);
  const day = dateOnly(date);
  const session = cardSessionOfRace(track, startTime ?? null);
  const hits = rows.filter((row) => dateOnly(row.race_date) === day && row.race_number === raceNumber && (row.track_key === key || canonicalTrackKey(row.track) === key));
  if (!hits.length) return null;
  if (session) {
    const timed = hits.find((row) => (row.session ?? "") === session);
    if (timed) return videoRef(timed);
    if (hits.some((row) => row.session === "day" || row.session === "night")) return null;
  }
  if (hits.length > 1 && hits.some((row) => row.session === "day" || row.session === "night")) return null;
  return videoRef(hits[0]);
}

export function historyVideoKey(race: Pick<HistoryRace, "date" | "raceNumber" | "track"> & { startTime?: string | null }) {
  const session = cardSessionOfRace(race.track, race.startTime ?? null);
  return `${race.date}|${race.raceNumber}|${canonicalTrackKey(race.track ?? "")}|${session}`;
}

export async function videosForHistoryRaces(races: HistoryRace[]): Promise<Map<string, HistoryVideo>> {
  const dates = [...new Set(races.filter((race) => race.status === "finished" && race.date).map((race) => race.date))];
  const rows = await loadVideosForDates(dates).catch(() => [] as VideoRow[]);
  const starts = await loadRaceStarts(dates).catch(() => new Map<string, string>());
  const out = new Map<string, HistoryVideo>();
  for (const race of races) {
    const base = `${race.date}|${race.raceNumber}|${canonicalTrackKey(race.track ?? "")}`;
    const startTime = starts.get(base) ?? null;
    const ref = findVideo(rows, race.track, race.date, race.raceNumber, startTime);
    if (!ref) continue;
    const video = historyVideoFromRef(ref);
    out.set(historyVideoKey({ ...race, startTime }), video);
    if (![...rows].some((row) => row.race_number === race.raceNumber && (row.session === "day" || row.session === "night") && row.session !== ref.session && canonicalTrackKey(row.track) === canonicalTrackKey(race.track ?? ""))) {
      out.set(`${base}|`, video);
    }
  }
  return out;
}

async function loadRaceStarts(dates: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!dates.length) return out;
  const { data, error } = await supabase.from("formfav_races").select("race_date,track,race_number,start_time").in("race_date", dates).limit(8000);
  if (error) {
    if (schemaMissing(error)) return out;
    throw error;
  }
  for (const row of data ?? []) {
    if (!row.start_time || !row.race_number) continue;
    const key = `${String(row.race_date).slice(0, 10)}|${row.race_number}|${canonicalTrackKey(String(row.track ?? ""))}|${cardSessionOfRace(String(row.track ?? ""), String(row.start_time))}`;
    out.set(`${String(row.race_date).slice(0, 10)}|${row.race_number}|${canonicalTrackKey(String(row.track ?? ""))}`, String(row.start_time));
    out.set(key, String(row.start_time));
  }
  return out;
}
