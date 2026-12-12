import { mediaStore, supabaseFiles } from "./mediaStore";
import { supabase } from "./supabase";
import { notify } from "./notify";
import { featureOn } from "./features";
import {
  LA_CREDIT,
  LA_USER_AGENT,
  parseLosAlamitosVideos,
  recentWorkDates,
  robotsAllowsWorkouts,
  workVideosUrl,
  type LaClip,
} from "./losAlamitos";
import { chooseMatch, namesFromTitle, type MatchHorse } from "./workoutMatch";
import { transcodeWorkout, type TranscodeResult } from "./workoutTranscode";
import { embedStillThere, oembedUrl, parsePlaylistItems, uploadsPlaylistId } from "./youtubeWorkouts";
import { youtubeKey } from "./youtubeLive";

export const workoutStorage = mediaStore("workouts", supabaseFiles("community-media"));

const GAP_MS = 2000;

export type IngestDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  transcode: (source: Buffer) => Promise<TranscodeResult>;
  upload: (path: string, body: Buffer, type: string) => Promise<void>;
  now: Date;
};

const realDeps = (): IngestDeps => ({
  fetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  transcode: (source) => transcodeWorkout(source),
  upload: (path, body, type) => workoutStorage.upload(path, body, type),
  now: new Date(),
});

async function loadHorses(): Promise<MatchHorse[]> {
  const [{ data: owned }, { data: racing }] = await Promise.all([
    supabase.from("owner_horses").select("id,name,sire,dam,trainer,location").limit(2000),
    supabase.from("racing_horses").select("id,name,sire,dam").limit(5000),
  ]);
  return [
    ...(owned ?? []).map((row) => ({ id: row.id as string, kind: "owner" as const, name: row.name as string, sire: row.sire as string, dam: row.dam as string, trainer: row.trainer as string, location: row.location as string })),
    ...(racing ?? []).map((row) => ({ id: row.id as string, kind: "racing" as const, name: row.name as string, sire: row.sire as string, dam: row.dam as string })),
  ];
}

async function followersOf(horse: { kind: "owner" | "racing"; id: string; name: string }) {
  if (horse.kind === "owner") {
    const { data } = await supabase.from("owner_horses").select("owner_id").eq("id", horse.id).maybeSingle();
    const { data: follows } = await supabase.from("racing_follows").select("user_id,horse_id").eq("kind", "horse");
    const names = await supabase.from("racing_horses").select("id,name").ilike("name", horse.name).limit(5);
    const racingIds = new Set((names.data ?? []).filter((row) => row.name.toLowerCase() === horse.name.toLowerCase()).map((row) => row.id));
    const followed = (follows ?? []).filter((row) => racingIds.has(row.horse_id as string)).map((row) => row.user_id as string);
    return [...new Set([data?.owner_id, ...followed].filter(Boolean))] as string[];
  }
  const { data } = await supabase.from("racing_follows").select("user_id").eq("kind", "horse").eq("horse_id", horse.id);
  return (data ?? []).map((row) => row.user_id as string);
}

function withinWeek(workDate: string, now: Date) {
  const then = Date.parse(`${workDate}T00:00:00Z`);
  return Number.isFinite(then) && now.getTime() - then <= 7 * 86400000;
}

/** Store one Los Alamitos clip and link both horses on a two-horse set. */
export async function storeLosAlamitosClip(clip: LaClip, horses: MatchHorse[], deps: IngestDeps) {
  const externalId = /(\d{8}-\d+)\.(?:mov|wmv)/i.exec(clip.movUrl)?.[1] ?? "";
  if (!externalId) return null;
  const existing = await supabase.from("workout_clips").select("id").eq("source", "losalamitos").eq("external_id", externalId).maybeSingle();
  if (existing.data) return existing.data.id as string;
  const source = await deps.fetch(clip.movUrl, { headers: { "User-Agent": LA_USER_AGENT } });
  if (!source.ok) return null;
  const raw = Buffer.from(await source.arrayBuffer());
  const coded = await deps.transcode(raw);
  const base = `losalamitos/${externalId}`;
  await deps.upload(`${base}.mp4`, coded.mp4, "video/mp4");
  await deps.upload(`${base}.jpg`, coded.poster, "image/jpeg");
  const { data, error } = await supabase
    .from("workout_clips")
    .insert({
      source: "losalamitos",
      external_id: externalId,
      title: clip.horses.map((horse) => horse.name).join(" & "),
      track: "Los Alamitos",
      breed: "Quarter Horse",
      category: "workouts",
      work_date: clip.workDate || null,
      set_number: clip.setNumber,
      time_text: clip.horses.map((horse) => horse.time).filter(Boolean).join(" / "),
      trainer: clip.horses.map((horse) => horse.trainer).filter(Boolean).join(" / "),
      owner_name: clip.horses.map((horse) => horse.owner).filter(Boolean).join(" / "),
      source_url: clip.movUrl,
      page_url: clip.pageUrl,
      credit: LA_CREDIT,
      storage_path: `${base}.mp4`,
      poster_path: `${base}.jpg`,
      bytes: coded.mp4.length,
    })
    .select("id")
    .single();
  if (error || !data) return null;
  for (const horse of clip.horses) {
    const match = chooseMatch({ name: horse.name, sire: horse.sire, dam: horse.dam, trainer: horse.trainer, track: "los alamitos" }, horses);
    await supabase.from("workout_clip_horses").insert({
      clip_id: data.id,
      horse_name: horse.name,
      gate: horse.gate ?? "",
      sire: horse.sire,
      dam: horse.dam,
      owner_horse_id: match.horse?.kind === "owner" ? match.horse.id : null,
      racing_horse_id: match.horse?.kind === "racing" ? match.horse.id : null,
      match_status: match.status,
      confidence: match.confidence,
      second_key: match.secondKey,
    });
    if (match.horse && match.status === "suggested" && clip.workDate && withinWeek(clip.workDate, deps.now)) {
      const people = await followersOf(match.horse);
      if (people.length) {
        notify({
          kind: "workout",
          to: people,
          title: `Workout video for ${horse.name}`,
          body: `Los Alamitos posted a workout that may be ${horse.name}. It is a suggestion until you confirm it. ${LA_CREDIT}.`,
          link: `/tv/workouts/${data.id}`,
          ref: `workout:${data.id}:${match.horse.id}`,
        });
      }
    }
  }
  return data.id as string;
}

export async function ingestLosAlamitos(deps: IngestDeps = realDeps(), dates?: string[]) {
  if (!featureOn("workoutVideos")) return { skipped: "flag" as const, saved: 0 };
  const robots = await deps.fetch("https://www.losalamitos.com/robots.txt", { headers: { "User-Agent": LA_USER_AGENT } });
  const body = robots.ok || robots.status === 404 ? await robots.text() : null;
  if (!robotsAllowsWorkouts(body, robots.status)) return { skipped: "robots" as const, saved: 0 };
  const state = await supabase.from("workout_ingest_state").select("backfill_done").eq("source", "losalamitos").maybeSingle();
  const list = dates ?? recentWorkDates(state.data?.backfill_done ? 2 : 90, deps.now);
  const horses = await loadHorses();
  let saved = 0;
  for (const wdate of list) {
    await deps.sleep(GAP_MS);
    const pageUrl = workVideosUrl(wdate);
    const page = await deps.fetch(pageUrl, { headers: { "User-Agent": LA_USER_AGENT } });
    if (!page.ok) continue;
    const clips = parseLosAlamitosVideos(await page.text(), pageUrl);
    for (const clip of clips) {
      await deps.sleep(GAP_MS);
      const id = await storeLosAlamitosClip(clip, horses, deps);
      if (id) saved += 1;
    }
  }
  const stamp = { source: "losalamitos", backfill_done: true, last_run_at: deps.now.toISOString() };
  if (state.data) await supabase.from("workout_ingest_state").update(stamp).eq("source", "losalamitos");
  else await supabase.from("workout_ingest_state").insert(stamp);
  return { skipped: null, saved };
}

export async function syncYoutubeChannels(deps: Pick<IngestDeps, "fetch" | "now"> = realDeps()) {
  if (!featureOn("workoutVideos")) return { skipped: "flag" as const, saved: 0 };
  const key = youtubeKey();
  if (!key) return { skipped: "no_key" as const, saved: 0 };
  const { data: channels } = await supabase.from("youtube_channels").select("channel_id,name,category,uploads_playlist_id,enabled").eq("enabled", true);
  const horses = await loadHorses();
  let saved = 0;
  for (const channel of channels ?? []) {
    const playlist = channel.uploads_playlist_id || uploadsPlaylistId(channel.channel_id);
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=15&playlistId=${playlist}&key=${key}`;
    const response = await deps.fetch(url);
    if (!response.ok) continue;
    for (const video of parsePlaylistItems(await response.json())) {
      const probe = await deps.fetch(oembedUrl(video.videoId));
      if (!embedStillThere(probe.status)) {
        await supabase.from("workout_clips").update({ hidden: true, checked_at: deps.now.toISOString() }).eq("source", "youtube").eq("external_id", video.videoId);
        continue;
      }
      const existing = await supabase.from("workout_clips").select("id,checked_at").eq("source", "youtube").eq("external_id", video.videoId).maybeSingle();
      if (existing.data) {
        const checked = existing.data.checked_at ? Date.parse(existing.data.checked_at) : 0;
        if (deps.now.getTime() - checked > 30 * 86400000) {
          await supabase.from("workout_clips").update({ checked_at: deps.now.toISOString() }).eq("id", existing.data.id);
        }
        continue;
      }
      const { data } = await supabase
        .from("workout_clips")
        .insert({
          source: "youtube",
          external_id: video.videoId,
          title: video.title,
          track: channel.name,
          breed: "",
          category: channel.category,
          source_url: `https://www.youtube.com/watch?v=${video.videoId}`,
          page_url: `https://www.youtube.com/channel/${channel.channel_id}`,
          credit: `Video: ${channel.name}`,
          youtube_id: video.videoId,
          channel_id: channel.channel_id,
          published_at: video.published,
          work_date: video.published.slice(0, 10),
          checked_at: deps.now.toISOString(),
        })
        .select("id")
        .single();
      if (!data) continue;
      saved += 1;
      for (const name of namesFromTitle(video.title)) {
        const match = chooseMatch({ name, track: channel.name }, horses);
        await supabase.from("workout_clip_horses").insert({
          clip_id: data.id,
          horse_name: name,
          gate: "",
          owner_horse_id: match.horse?.kind === "owner" ? match.horse.id : null,
          racing_horse_id: match.horse?.kind === "racing" ? match.horse.id : null,
          match_status: match.status,
          confidence: match.confidence,
          second_key: match.secondKey,
        });
      }
    }
  }
  return { skipped: null, saved };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startWorkoutIngest() {
  if (timer || process.env.NODE_ENV === "test" || process.env.WORKOUT_INGEST === "off" || !featureOn("workoutVideos")) return false;
  const run = () => {
    ingestLosAlamitos().catch(() => undefined);
    syncYoutubeChannels().catch(() => undefined);
  };
  setTimeout(run, 120_000).unref?.();
  timer = setInterval(run, 24 * 60 * 60_000);
  timer.unref?.();
  return true;
}
