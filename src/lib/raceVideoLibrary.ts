/**
 * Track replay library: official YouTube uploads browsable by track and date,
 * including videos that are not yet matched to a race or horse.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { canonicalTrackKey, raceVideoChannel, trackNamedInText } from "./raceVideoChannels";
import { isFullDayBroadcast } from "./raceVideoBroadcast";
import { raceNumberOf, resolveRaceDate, type ChannelUpload } from "./raceVideoMatch";

export type LibraryKind = "per_race" | "full_day" | "other";

export type LibraryRow = {
  videoId: string;
  channelId: string;
  track: string;
  trackKey: string;
  raceDate: string | null;
  title: string;
  kind: LibraryKind;
  raceNumber: number | null;
  durationSec: number | null;
  embeddable: boolean | null;
  publishedAt: string | null;
  watchUrl: string;
  embedUrl: string;
};

function kindOf(upload: ChannelUpload): LibraryKind {
  if (raceNumberOf(upload.title, upload.description) && !isFullDayBroadcast(upload.title, upload.durationSec)) return "per_race";
  if (isFullDayBroadcast(upload.title, upload.durationSec)) return "full_day";
  return "other";
}

export function libraryRowFromUpload(upload: ChannelUpload): LibraryRow | null {
  if (upload.embeddable === false) return null;
  const channel = raceVideoChannel(upload.channelId);
  if (!channel) return null;
  const track = trackNamedInText(channel, `${upload.title} ${upload.description}`) ?? channel.track.split(/[·,|/]/)[0].trim();
  const trackKey = canonicalTrackKey(track);
  if (!trackKey) return null;
  const date = resolveRaceDate(upload.title, upload.description, upload.actualStartTime || upload.publishedAt);
  return {
    videoId: upload.videoId,
    channelId: upload.channelId,
    track,
    trackKey,
    raceDate: date?.date ?? null,
    title: upload.title.slice(0, 200),
    kind: kindOf(upload),
    raceNumber: raceNumberOf(upload.title, upload.description),
    durationSec: upload.durationSec ?? null,
    embeddable: upload.embeddable ?? null,
    publishedAt: upload.publishedAt,
    watchUrl: `https://www.youtube.com/watch?v=${upload.videoId}`,
    embedUrl: `https://www.youtube-nocookie.com/embed/${upload.videoId}`,
  };
}

export async function storeLibraryUploads(uploads: ChannelUpload[]): Promise<number> {
  const rows = uploads.map(libraryRowFromUpload).filter((row): row is LibraryRow => !!row);
  if (!rows.length) return 0;
  const { error } = await supabase.from("race_video_library").upsert(
    rows.map((row) => ({
      video_id: row.videoId,
      channel_id: row.channelId,
      track: row.track,
      track_key: row.trackKey,
      race_date: row.raceDate,
      title: row.title,
      kind: row.kind,
      race_number: row.raceNumber,
      duration_sec: row.durationSec,
      embeddable: row.embeddable,
      published_at: row.publishedAt,
      watch_url: row.watchUrl,
      embed_url: row.embedUrl,
      updated_at: new Date().toISOString(),
    })),
    { onConflict: "video_id" },
  );
  if (error) {
    if (schemaMissing(error)) return 0;
    throw error;
  }
  return rows.length;
}

export async function searchRaceVideoLibrary(input: { track?: string; date?: string; q?: string; limit?: number; offset?: number }) {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
  const offset = Math.max(input.offset ?? 0, 0);
  const track = (input.track ?? "").trim();
  const date = (input.date ?? "").trim();
  const q = (input.q ?? "").trim();
  if (!track && !date && q.length < 2) return { error: "Choose a track, a date, or type a title." };

  let query = supabase
    .from("race_video_library")
    .select("video_id,channel_id,track,track_key,race_date,title,kind,race_number,duration_sec,embeddable,published_at,watch_url,embed_url")
    .order("race_date", { ascending: false })
    .order("published_at", { ascending: false })
    .limit(400);
  if (date) query = query.eq("race_date", date);
  const { data, error } = await query;
  if (error) {
    if (schemaMissing(error)) return { track: track || null, date: date || null, query: q || null, limit, offset, total: 0, hasMore: false, results: [] };
    throw error;
  }
  const trackKey = track ? canonicalTrackKey(track) : "";
  const needle = q.toLowerCase();
  const rows = ((data ?? []) as Record<string, unknown>[])
    .filter((row) => !trackKey || row.track_key === trackKey || canonicalTrackKey(String(row.track ?? "")) === trackKey)
    .filter((row) => !needle || String(row.title ?? "").toLowerCase().includes(needle) || String(row.track ?? "").toLowerCase().includes(needle))
    .map((row) => ({
      videoId: row.video_id,
      channelId: row.channel_id,
      track: row.track,
      date: row.race_date ? String(row.race_date).slice(0, 10) : null,
      title: row.title,
      kind: row.kind,
      raceNumber: row.race_number ?? null,
      durationSec: row.duration_sec ?? null,
      embeddable: row.embeddable ?? null,
      publishedAt: row.published_at ?? null,
      watchUrl: row.watch_url,
      embedUrl: row.embed_url,
    }));
  return {
    track: track || null,
    date: date || null,
    query: q || null,
    limit,
    offset,
    total: rows.length,
    hasMore: offset + limit < rows.length,
    results: rows.slice(offset, offset + limit),
  };
}
