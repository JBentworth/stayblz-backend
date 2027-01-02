/**
 * Durable index of official race-replay references.
 * Reads channel RSS for free, and playlistItems when YOUTUBE_API_KEY is set.
 * Never downloads, clips, or re-hosts video. Search is not used.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { youtubeKey } from "./youtubeLive";
import { VIDEO_ID, parseFeed, type YouTubeVideo } from "./youtubeFeed";
import { parsePlaylistItems, playlistNextPageToken, uploadsPlaylistId } from "./youtubeWorkouts";
import { horseKey } from "./formFavIndex";
import { raceVideoChannels, canonicalTrackKey, type RaceVideoChannel } from "./raceVideoChannels";
import { parseRaceUploads, preferMatch, foldStakes, resolveRaceDate, type ChannelUpload, type ParsedRaceVideo } from "./raceVideoMatch";
import { cardSessionOfRace, matchBroadcastUploads, type BroadcastRace } from "./raceVideoBroadcast";
import { storeLibraryUploads } from "./raceVideoLibrary";

const RSS_PARALLEL = 4;
const PLAYLIST_PAGE = 50;
const DEFAULT_LOOKBACK_DAYS = 180;
const DEFAULT_QUOTA_BUDGET = 1500;
const DAILY_MS = 6 * 60 * 60_000;
const FIRST_RUN_MS = 90_000;

export type IndexRunResult = {
  skipped: string | null;
  videosSeen: number;
  matchesStored: number;
  unmatchedUploads: number;
  quotaUnits: number;
  lookbackDays: number;
  channels: number;
};

type StoredRace = {
  id: number;
  race_date: string;
  track: string | null;
  race_number: number | null;
  race_name: string | null;
  code: string;
  start_time: string | null;
  distance: string | null;
};

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let sourceOverride: ((channel: RaceVideoChannel, lookbackDays: number) => Promise<ChannelUpload[]>) | null = null;

/** Tests inject uploads so the suite never calls YouTube. */
export function setRaceVideoSource(source: typeof sourceOverride) {
  sourceOverride = source;
}

export function raceVideoIndexBusy() {
  return running;
}

function lookbackDays(given?: number) {
  const raw = given ?? Number(process.env.RACE_VIDEO_BACKFILL_DAYS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 730 ? raw : DEFAULT_LOOKBACK_DAYS;
}

function quotaBudget() {
  const raw = Number(process.env.RACE_VIDEO_QUOTA_BUDGET);
  return Number.isInteger(raw) && raw >= 50 && raw <= 8000 ? raw : DEFAULT_QUOTA_BUDGET;
}

function cutoffDay(days: number, now = Date.now()) {
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

async function fetchRss(channelId: string): Promise<ChannelUpload[]> {
  const response = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
    signal: AbortSignal.timeout(8000),
    headers: { Accept: "application/atom+xml, application/xml;q=0.9" },
  });
  if (!response.ok) throw new Error(`YouTube feed ${response.status}`);
  const parsed = parseFeed(await response.text());
  return parsed.videos.map(fromFeed);
}

function fromFeed(video: YouTubeVideo): ChannelUpload {
  return {
    videoId: video.id,
    channelId: video.channelId,
    title: video.title,
    description: video.description,
    publishedAt: video.publishedAt,
    durationSec: video.durationSec,
  };
}

async function fetchPlaylistPage(channelId: string, key: string, pageToken?: string | null) {
  const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("maxResults", String(PLAYLIST_PAGE));
  url.searchParams.set("playlistId", uploadsPlaylistId(channelId));
  url.searchParams.set("key", key);
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  const response = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`YouTube playlist ${response.status}`);
  const body = await response.json();
  return { videos: parsePlaylistItems(body), next: playlistNextPageToken(body) };
}

async function fillDescriptions(uploads: ChannelUpload[], key: string, budget: { used: number; max: number }) {
  const need = uploads.filter((upload) => !upload.description || upload.durationSec == null || upload.actualStartTime == null);
  for (let i = 0; i < need.length; i += 50) {
    if (budget.used >= budget.max) break;
    const batch = need.slice(i, i + 50);
    const params = new URLSearchParams({
      part: "snippet,contentDetails,liveStreamingDetails,status",
      id: batch.map((upload) => upload.videoId).join(","),
      fields: "items(id,snippet(description),contentDetails(duration),liveStreamingDetails(actualStartTime,actualEndTime),status(embeddable))",
      key,
    });
    const response = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params}`, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json" },
    });
    budget.used += 1;
    if (!response.ok) continue;
    const json = (await response.json()) as {
      items?: {
        id?: string;
        snippet?: { description?: string };
        contentDetails?: { duration?: string };
        liveStreamingDetails?: { actualStartTime?: string; actualEndTime?: string };
        status?: { embeddable?: boolean };
      }[];
    };
    const byId = new Map((json.items ?? []).map((item) => [item.id, item]));
    for (const upload of batch) {
      const item = byId.get(upload.videoId);
      if (!item) continue;
      if (typeof item.snippet?.description === "string") upload.description = item.snippet.description.slice(0, 8000);
      const duration = item.contentDetails?.duration;
      if (typeof duration === "string") {
        const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
        if (m) upload.durationSec = Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
      }
      if (typeof item.liveStreamingDetails?.actualStartTime === "string") upload.actualStartTime = item.liveStreamingDetails.actualStartTime;
      if (typeof item.liveStreamingDetails?.actualEndTime === "string") upload.actualEndTime = item.liveStreamingDetails.actualEndTime;
      if (typeof item.status?.embeddable === "boolean") upload.embeddable = item.status.embeddable;
    }
  }
}

async function loadChannelUploads(channel: RaceVideoChannel, days: number, budget: { used: number; max: number }, key: string | null): Promise<ChannelUpload[]> {
  if (sourceOverride) return sourceOverride(channel, days);
  const seen = new Map<string, ChannelUpload>();
  try {
    for (const upload of await fetchRss(channel.id)) seen.set(upload.videoId, upload);
  } catch {
    // Playlist walk can still fill the channel when RSS fails.
  }
  if (!key) return [...seen.values()];
  const cutoff = cutoffDay(days);
  let pageToken: string | null = null;
  for (let page = 0; page < 20; page++) {
    if (budget.used >= budget.max) break;
    const { videos, next } = await fetchPlaylistPage(channel.id, key, pageToken);
    budget.used += 1;
    let older = false;
    for (const video of videos) {
      if (!VIDEO_ID.test(video.videoId)) continue;
      if (video.published.slice(0, 10) < cutoff) {
        older = true;
        continue;
      }
      if (!seen.has(video.videoId)) {
        seen.set(video.videoId, {
          videoId: video.videoId,
          channelId: video.channelId || channel.id,
          title: video.title,
          description: video.description,
          publishedAt: video.published,
          durationSec: null,
        });
      } else if (video.description) {
        const current = seen.get(video.videoId)!;
        if (!current.description) current.description = video.description;
      }
    }
    if (older || !next || !videos.length) break;
    pageToken = next;
  }
  const uploads = [...seen.values()];
  await fillDescriptions(uploads, key, budget);
  return uploads;
}

async function loadStoredRaces(dates: string[]): Promise<StoredRace[]> {
  if (!dates.length) return [];
  const { data, error } = await supabase
    .from("formfav_races")
    .select("id,race_date,track,race_number,race_name,code,start_time,distance")
    .in("race_date", dates)
    .limit(8000);
  if (error) {
    if (schemaMissing(error)) return [];
    throw error;
  }
  return ((data ?? []) as StoredRace[]).map((row) => ({
    ...row,
    race_date: String(row.race_date).slice(0, 10),
    start_time: row.start_time ? String(row.start_time) : null,
    distance: row.distance ? String(row.distance) : null,
  }));
}

async function loadOffTimes(dates: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!dates.length) return out;
  const { data, error } = await supabase
    .from("results_archive_races")
    .select("race_date,track_name,race_number,off_time")
    .in("race_date", dates)
    .limit(8000);
  if (error) {
    if (schemaMissing(error)) return out;
    throw error;
  }
  for (const row of data ?? []) {
    const off = typeof row.off_time === "string" ? row.off_time.trim() : "";
    if (!off || !row.race_number) continue;
    out.set(`${canonicalTrackKey(String(row.track_name ?? ""))}|${String(row.race_date).slice(0, 10)}|${row.race_number}`, off);
  }
  return out;
}

function asBroadcastRaces(races: StoredRace[], offTimes: Map<string, string>): BroadcastRace[] {
  return races.map((race) => ({
    raceDate: race.race_date,
    track: race.track,
    raceNumber: race.race_number,
    startTime: race.start_time,
    offTime: offTimes.get(`${canonicalTrackKey(race.track ?? "")}|${race.race_date}|${race.race_number}`) ?? null,
    distance: race.distance,
    code: race.code,
  }));
}

function resolveStakes(parsed: ParsedRaceVideo, races: StoredRace[]): ParsedRaceVideo | null {
  if (parsed.raceNumber) return parsed;
  if (!parsed.stakesName) return null;
  const want = foldStakes(parsed.stakesName);
  if (want.length < 4) return null;
  const hits = races.filter((race) => {
    if (race.race_date !== parsed.raceDate || !race.race_number) return false;
    if (canonicalTrackKey(race.track ?? "") !== parsed.trackKey) return false;
    const name = foldStakes(race.race_name ?? "");
    return !!name && (name.includes(want) || want.includes(name));
  });
  if (hits.length !== 1) return null;
  return {
    ...parsed,
    raceNumber: hits[0].race_number,
    code: hits[0].code === "harness" ? "harness" : "gallops",
    matchReason: `${parsed.matchReason}; unique stakes name on that card`,
  } as ParsedRaceVideo & { code?: string };
}

async function linkRunners(raceVideoId: string, raceDate: string, trackKey: string, raceNumber: number, session = "") {
  const { data: races } = await supabase
    .from("formfav_races")
    .select("id,track,code,race_number,start_time")
    .eq("race_date", raceDate)
    .eq("race_number", raceNumber)
    .limit(40);
  const race = (races ?? []).find((row) => {
    if (canonicalTrackKey(String(row.track ?? "")) !== trackKey) return false;
    if (!session) return true;
    return cardSessionOfRace(String(row.track ?? ""), row.start_time ? String(row.start_time) : null) === session;
  });
  if (!race) return;
  const { data: starts } = await supabase.from("formfav_starts").select("horse_id,position").eq("race_id", race.id).limit(40);
  const horseIds = [...new Set((starts ?? []).map((row) => row.horse_id).filter((id) => Number.isInteger(id)))];
  if (!horseIds.length) return;
  const { data: horses } = await supabase.from("formfav_horses").select("id,horse_key,horse_name,code").in("id", horseIds).limit(40);
  const byId = new Map((horses ?? []).map((horse) => [horse.id, horse]));
  const rows = (starts ?? [])
    .map((start) => {
      const horse = byId.get(start.horse_id);
      if (!horse) return null;
      return {
        race_video_id: raceVideoId,
        horse_key: horse.horse_key || horseKey(horse.horse_name, horse.code),
        horse_name: horse.horse_name,
        code: horse.code,
        finish_position: start.position ?? null,
      };
    })
    .filter((row): row is NonNullable<typeof row> => !!row);
  if (!rows.length) return;
  await supabase.from("race_video_runners").upsert(rows, { onConflict: "race_video_id,horse_key" });
}

async function storeMatch(match: ParsedRaceVideo & { raceNumber: number }) {
  const row = {
    track: match.track,
    track_key: match.trackKey,
    race_date: match.raceDate,
    race_number: match.raceNumber,
    code: match.trackKey === "mohawk" || match.trackKey === "meadowlands" || match.trackKey === "red shores" || match.trackKey === "truro" ? "harness" : "gallops",
    channel_id: match.channelId,
    video_id: match.videoId,
    start_sec: match.startSec,
    end_sec: match.endSec,
    parade_start_sec: match.paradeStartSec,
    parade_end_sec: match.paradeEndSec,
    segments: match.segments,
    source_type: match.sourceType,
    confidence: match.confidence,
    match_reason: match.matchReason.slice(0, 240),
    title: match.title,
    published_at: match.publishedAt,
    duration_sec: match.durationSec,
    session: match.session ?? "",
    updated_at: new Date().toISOString(),
  };
  const existing = await supabase
    .from("race_videos")
    .select("id,source_type,confidence")
    .eq("track_key", match.trackKey)
    .eq("race_date", match.raceDate)
    .eq("race_number", match.raceNumber)
    .eq("session", match.session ?? "")
    .maybeSingle();
  if (existing.error && schemaMissing(existing.error)) throw existing.error;
  if (existing.data) {
    const keep =
      existing.data.source_type === "per_race_replay" && match.sourceType !== "per_race_replay"
        ? true
        : Number(existing.data.confidence) > match.confidence;
    if (keep) {
      await linkRunners(existing.data.id, match.raceDate, match.trackKey, match.raceNumber, match.session ?? "");
      return existing.data.id as string;
    }
    const updated = await supabase.from("race_videos").update(row).eq("id", existing.data.id).select("id").maybeSingle();
    if (updated.error) throw updated.error;
    const id = (updated.data?.id ?? existing.data.id) as string;
    await linkRunners(id, match.raceDate, match.trackKey, match.raceNumber, match.session ?? "");
    return id;
  }
  const inserted = await supabase.from("race_videos").insert(row).select("id").maybeSingle();
  if (inserted.error) throw inserted.error;
  const id = inserted.data?.id as string;
  if (id) await linkRunners(id, match.raceDate, match.trackKey, match.raceNumber, match.session ?? "");
  return id;
}

async function stampState(patch: Record<string, unknown>) {
  const { error } = await supabase.from("race_video_index_state").upsert({ id: "default", ...patch, updated_at: new Date().toISOString() });
  if (error && !schemaMissing(error)) throw error;
}

export async function runRaceVideoIndex(opts: { lookbackDays?: number; now?: number } = {}): Promise<IndexRunResult> {
  const days = lookbackDays(opts.lookbackDays);
  const channels = raceVideoChannels();
  const key = youtubeKey();
  const budget = { used: 0, max: quotaBudget() };
  const empty: IndexRunResult = { skipped: null, videosSeen: 0, matchesStored: 0, unmatchedUploads: 0, quotaUnits: 0, lookbackDays: days, channels: channels.length };
  if (process.env.RACE_VIDEO_INDEX?.trim().toLowerCase() === "off") return { ...empty, skipped: "off" };

  const probe = await supabase.from("race_videos").select("id").limit(1);
  if (probe.error && schemaMissing(probe.error)) {
    warnOnce("race-videos-schema", "Race video index tables are missing. Apply migrations/202701090023_race_videos.sql.");
    return { ...empty, skipped: "schema_pending" };
  }

  const uploads: ChannelUpload[] = [];
  for (let i = 0; i < channels.length; i += RSS_PARALLEL) {
    const batch = channels.slice(i, i + RSS_PARALLEL);
    const loaded = await Promise.all(batch.map((channel) => loadChannelUploads(channel, days, budget, key).catch(() => [] as ChannelUpload[])));
    uploads.push(...loaded.flat());
  }

  const usable = uploads.filter((upload) => upload.embeddable !== false);
  await storeLibraryUploads(usable).catch(() => 0);

  const parsed = parseRaceUploads(usable, channels);
  const dates = [...new Set([
    ...parsed.map((row) => row.raceDate),
    ...usable.map((upload) => resolveRaceDate(upload.title, upload.description, upload.actualStartTime || upload.publishedAt)?.date).filter((day): day is string => !!day),
  ])];
  const races = await loadStoredRaces(dates);
  const offTimes = await loadOffTimes(dates).catch(() => new Map<string, string>());
  const timed = matchBroadcastUploads(usable, channels, asBroadcastRaces(races, offTimes));
  const chosen = new Map<string, ParsedRaceVideo & { raceNumber: number }>();
  let unmatched = 0;
  for (const row of [...parsed, ...timed]) {
    const resolved = resolveStakes(row, races);
    if (!resolved?.raceNumber) {
      unmatched += 1;
      continue;
    }
    const ready = resolved as ParsedRaceVideo & { raceNumber: number };
    const slot = `${ready.trackKey}|${ready.raceDate}|${ready.raceNumber}|${ready.session ?? ""}`;
    const prev = chosen.get(slot);
    chosen.set(slot, prev ? (preferMatch(prev, ready) as ParsedRaceVideo & { raceNumber: number }) : ready);
  }

  let stored = 0;
  for (const match of chosen.values()) {
    await storeMatch(match);
    stored += 1;
  }

  const result: IndexRunResult = {
    skipped: null,
    videosSeen: uploads.length,
    matchesStored: stored,
    unmatchedUploads: unmatched,
    quotaUnits: budget.used,
    lookbackDays: days,
    channels: channels.length,
  };
  await stampState({
    last_run_at: new Date(opts.now ?? Date.now()).toISOString(),
    last_error: null,
    last_quota_units: budget.used,
    backfill_done: !!key,
    videos_seen: uploads.length,
    matches_stored: stored,
  }).catch(() => undefined);
  return result;
}

export async function startRaceVideoIndexJob() {
  if (running) return false;
  running = true;
  try {
    await runRaceVideoIndex();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    await stampState({ last_error: message.slice(0, 240), last_run_at: new Date().toISOString() }).catch(() => undefined);
    console.error("[race-video-index]", message);
    return false;
  } finally {
    running = false;
  }
}

/** Daily index plus a startup backfill. One pm2 fork; skipped in tests. */
export function startRaceVideoIndex() {
  if (timer || process.env.NODE_ENV === "test" || process.env.RACE_VIDEO_INDEX?.trim().toLowerCase() === "off") return false;
  const run = () => {
    if (running) return;
    void startRaceVideoIndexJob();
  };
  setTimeout(run, FIRST_RUN_MS).unref?.();
  timer = setInterval(run, DAILY_MS);
  timer.unref?.();
  return true;
}
