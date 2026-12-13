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
import { rememberWorkoutHorse } from "./workoutIndex";
import { resolveFfmpeg, runCommand, transcodeWorkout, type TranscodeResult } from "./workoutTranscode";
import { embedStillThere, oembedUrl, parsePlaylistItems, uploadsPlaylistId } from "./youtubeWorkouts";
import { youtubeKey } from "./youtubeLive";

export const workoutStorage = mediaStore("workouts", supabaseFiles("community-media"));

const GAP_MS = 2000;
const PAGE_FETCH_MS = 20_000;
const FILE_DOWNLOAD_MS = 120_000;

export type IngestDeps = {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  transcode: (source: Buffer) => Promise<TranscodeResult>;
  upload: (path: string, body: Buffer, type: string) => Promise<void>;
  now: Date;
  ffmpegOk?: () => Promise<boolean>;
  fileTimeoutMs?: number;
  pageTimeoutMs?: number;
};

/** The same binary the encoder will spawn. A missing file used to die inside the first clip. */
export async function ffmpegAvailable() {
  try {
    await runCommand(resolveFfmpeg().path, ["-version"], 15_000);
    return true;
  } catch {
    return false;
  }
}

const realDeps = (): IngestDeps => ({
  fetch,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  transcode: (source) => transcodeWorkout(source),
  upload: (path, body, type) => workoutStorage.upload(path, body, type),
  now: new Date(),
  ffmpegOk: ffmpegAvailable,
});

export function ingestFailureDetail(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (code === "ENOENT") return "ffmpeg is not available";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "download timed out";
    return error.message.replace(/key=[^&\s]+/gi, "key=redacted").replace(/\s+/g, " ").slice(0, 240);
  }
  return "unknown error";
}

function failureLine(source: string, url: string | null, error: unknown) {
  const line = (url ? `${source} ${url}: ${ingestFailureDetail(error)}` : `${source}: ${ingestFailureDetail(error)}`).slice(0, 500);
  console.error(`[workout-ingest] ${line}`);
  return line;
}

function missingFfmpeg(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : "";
  return code === "ENOENT" || ingestFailureDetail(error).includes("ffmpeg is not available");
}

/** Bound one request. A stalled body used to sit in `arrayBuffer()` until the process was restarted. */
export function fetchWithTimeout(fetchFn: typeof fetch, url: string, ms: number, init: RequestInit = {}) {
  const timeout = AbortSignal.timeout(ms);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetchFn(url, { ...init, signal });
}

async function stampSource(
  source: "losalamitos" | "youtube",
  patch: { backfill_done?: boolean; last_error: string | null },
  now: Date,
) {
  const existing = await supabase.from("workout_ingest_state").select("source").eq("source", source).maybeSingle();
  const row: Record<string, unknown> = { source, last_run_at: now.toISOString(), last_error: patch.last_error };
  if (patch.backfill_done !== undefined) row.backfill_done = patch.backfill_done;
  if (existing.data) await supabase.from("workout_ingest_state").update(row).eq("source", source);
  else await supabase.from("workout_ingest_state").insert({ backfill_done: false, ...row });
}

export async function loadHorses(): Promise<MatchHorse[]> {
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
  const source = await fetchWithTimeout(deps.fetch, clip.movUrl, deps.fileTimeoutMs ?? FILE_DOWNLOAD_MS, { headers: { "User-Agent": LA_USER_AGENT } });
  if (!source.ok) throw new Error(`download HTTP ${source.status}`);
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
      horse_name: clip.horses.map((horse) => horse.name).join(" & ").slice(0, 200),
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
    const linked = await supabase.from("workout_clip_horses").insert({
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
    }).select("id").single();
    if (linked.data?.id) {
      await rememberWorkoutHorse({
        linkId: linked.data.id as string,
        name: horse.name,
        source: "losalamitos",
        clipBreed: "Quarter Horse",
        alreadyLinked: match.status !== "unmatched" && !!match.horse,
      });
    }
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
  const ffmpegOk = await (deps.ffmpegOk ?? ffmpegAvailable)();
  if (!ffmpegOk) {
    const line = failureLine("losalamitos", null, new Error("ffmpeg is not available"));
    await stampSource("losalamitos", { last_error: line }, deps.now);
    return { skipped: "no_ffmpeg" as const, saved: 0 };
  }
  const pageMs = deps.pageTimeoutMs ?? PAGE_FETCH_MS;
  const robots = await fetchWithTimeout(deps.fetch, "https://www.losalamitos.com/robots.txt", pageMs, { headers: { "User-Agent": LA_USER_AGENT } });
  const body = robots.ok || robots.status === 404 ? await robots.text() : null;
  if (!robotsAllowsWorkouts(body, robots.status)) {
    const line = failureLine("losalamitos", "https://www.losalamitos.com/robots.txt", new Error("robots.txt disallows workout pages"));
    await stampSource("losalamitos", { last_error: line }, deps.now);
    return { skipped: "robots" as const, saved: 0 };
  }
  const state = await supabase.from("workout_ingest_state").select("backfill_done").eq("source", "losalamitos").maybeSingle();
  const list = dates ?? recentWorkDates(state.data?.backfill_done ? 2 : 90, deps.now);
  const horses = await loadHorses();
  let saved = 0;
  let lastError: string | null = null;
  let stop = false;
  for (const wdate of list) {
    if (stop) break;
    await deps.sleep(GAP_MS);
    const pageUrl = workVideosUrl(wdate);
    let page: Response;
    try {
      page = await fetchWithTimeout(deps.fetch, pageUrl, pageMs, { headers: { "User-Agent": LA_USER_AGENT } });
    } catch (error) {
      lastError = failureLine("losalamitos", pageUrl, error);
      continue;
    }
    if (!page.ok) continue;
    const clips = parseLosAlamitosVideos(await page.text(), pageUrl);
    for (const clip of clips) {
      await deps.sleep(GAP_MS);
      try {
        const id = await storeLosAlamitosClip(clip, horses, deps);
        if (id) saved += 1;
      } catch (error) {
        lastError = failureLine("losalamitos", clip.movUrl, error);
        if (missingFfmpeg(error)) {
          stop = true;
          break;
        }
      }
    }
  }
  // A failed clip is not stored, so the 90-day walk runs again. Clips already stored are skipped by external id.
  await stampSource("losalamitos", { backfill_done: lastError === null, last_error: lastError }, deps.now);
  return { skipped: null, saved };
}

export async function syncYoutubeChannels(deps: Pick<IngestDeps, "fetch" | "now" | "pageTimeoutMs"> = realDeps()) {
  if (!featureOn("workoutVideos")) return { skipped: "flag" as const, saved: 0 };
  const key = youtubeKey();
  if (!key) {
    const line = failureLine("youtube", null, new Error("YOUTUBE_API_KEY is not set"));
    await stampSource("youtube", { last_error: line }, deps.now);
    return { skipped: "no_key" as const, saved: 0 };
  }
  const { data: channels } = await supabase.from("youtube_channels").select("channel_id,name,category,uploads_playlist_id,enabled").eq("enabled", true);
  const horses = await loadHorses();
  let saved = 0;
  let lastError: string | null = null;
  const pageMs = deps.pageTimeoutMs ?? PAGE_FETCH_MS;
  for (const channel of channels ?? []) {
    const playlist = channel.uploads_playlist_id || uploadsPlaylistId(channel.channel_id);
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=15&playlistId=${playlist}&key=${key}`;
    let response: Response;
    try {
      response = await fetchWithTimeout(deps.fetch, url, pageMs);
    } catch (error) {
      lastError = failureLine("youtube", `playlist ${playlist}`, error);
      continue;
    }
    if (!response.ok) {
      lastError = failureLine("youtube", `playlist ${playlist}`, new Error(`playlist HTTP ${response.status}`));
      continue;
    }
    for (const video of parsePlaylistItems(await response.json())) {
      const watchUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
      let probe: Response;
      try {
        probe = await fetchWithTimeout(deps.fetch, oembedUrl(video.videoId), pageMs);
      } catch (error) {
        lastError = failureLine("youtube", watchUrl, error);
        continue;
      }
      if (!embedStillThere(probe.status)) {
        await supabase.from("workout_clips").update({ hidden: true, checked_at: deps.now.toISOString() }).eq("source", "youtube").eq("external_id", video.videoId);
        continue;
      }
      try {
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
            horse_name: namesFromTitle(video.title).join(" & ").slice(0, 200),
            track: channel.name,
            breed: "",
            category: channel.category,
            source_url: watchUrl,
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
          const linked = await supabase.from("workout_clip_horses").insert({
            clip_id: data.id,
            horse_name: name,
            gate: "",
            owner_horse_id: match.horse?.kind === "owner" ? match.horse.id : null,
            racing_horse_id: match.horse?.kind === "racing" ? match.horse.id : null,
            match_status: match.status,
            confidence: match.confidence,
            second_key: match.secondKey,
          }).select("id").single();
          if (linked.data?.id) {
            await rememberWorkoutHorse({
              linkId: linked.data.id as string,
              name,
              source: "youtube",
              clipBreed: "",
              alreadyLinked: match.status !== "unmatched" && !!match.horse,
            });
          }
        }
      } catch (error) {
        lastError = failureLine("youtube", watchUrl, error);
      }
    }
  }
  await stampSource("youtube", { last_error: lastError }, deps.now);
  return { skipped: null, saved };
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let idle: Promise<void> = Promise.resolve();
type IngestJob = () => Promise<void>;

async function runBothSources() {
  await Promise.all([
    ingestLosAlamitos().catch(async (error) => {
      const line = failureLine("losalamitos", null, error);
      await stampSource("losalamitos", { last_error: line }, new Date()).catch((stampError) => {
        console.error(`[workout-ingest] could not record losalamitos: ${ingestFailureDetail(stampError)}`);
      });
    }),
    syncYoutubeChannels().catch(async (error) => {
      const line = failureLine("youtube", null, error);
      await stampSource("youtube", { last_error: line }, new Date()).catch((stampError) => {
        console.error(`[workout-ingest] could not record youtube: ${ingestFailureDetail(stampError)}`);
      });
    }),
  ]);
}

let job: IngestJob = runBothSources;

export function workoutIngestBusy() {
  return running;
}

export function whenWorkoutIngestIdle() {
  return idle;
}

/** Tests replace the body of a run. Production always uses the real ingest. */
export function useWorkoutIngestJob(next: IngestJob) {
  if (process.env.NODE_ENV !== "test") return;
  job = next;
}

export function resetWorkoutIngestJob() {
  job = runBothSources;
}

/** Starts one ingest if none is running. The daily timer and the staff route both use this. */
export function startIngestJob() {
  if (running) return false;
  running = true;
  const current = job;
  idle = current()
    .catch((error) => {
      failureLine("ingest", null, error);
    })
    .finally(() => {
      running = false;
    });
  return true;
}

export function startWorkoutIngest() {
  if (timer || process.env.NODE_ENV === "test" || process.env.WORKOUT_INGEST === "off" || !featureOn("workoutVideos")) return false;
  const run = () => {
    if (!startIngestJob()) console.error("[workout-ingest] skipped; a run is already going");
  };
  setTimeout(run, 120_000).unref?.();
  timer = setInterval(run, 24 * 60 * 60_000);
  timer.unref?.();
  return true;
}
