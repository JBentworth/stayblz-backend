import { mediaStore, supabaseFiles } from "./mediaStore";
import { supabase } from "./supabase";
import { notify } from "./notify";
import { featureOn } from "./features";
import {
  LA_BACKFILL_DAYS,
  LA_CREDIT,
  LA_USER_AGENT,
  laDailyLookbackDays,
  parseLosAlamitosVideos,
  recentWorkDates,
  robotsAllowsWorkouts,
  workVideosUrl,
  type LaClip,
  type LaHorse,
} from "./losAlamitos";
import { matchWorkoutProfile, type MatchHorse, type WorkoutIndexAlias } from "./workoutMatch";
import { cleanHorseLabel, compactKey, rememberWorkoutHorse } from "./workoutIndex";
import { resolveFfmpeg, runCommand, transcodeWorkout, type TranscodeResult } from "./workoutTranscode";
import { embedStillThere, oembedUrl, parsePlaylistItems, playlistNextPageToken, uploadsPlaylistId } from "./youtubeWorkouts";
import { youtubeKey } from "./youtubeLive";
import { encodeClipMeta } from "./youtubeRaceChapters";
import { raceDayOf } from "./youtubeFeed";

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

export async function loadWorkoutIndexAliases(): Promise<WorkoutIndexAlias[]> {
  const { data } = await supabase.from("workout_index_horses").select("id,name,name_key,aliases,redirect_horse_id").limit(5000);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    nameKey: row.name_key as string,
    aliases: (row.aliases as string[] | null) ?? [],
    redirectHorseId: (row.redirect_horse_id as string | null) ?? null,
  }));
}

function linkFields(match: ReturnType<typeof matchWorkoutProfile>) {
  return {
    owner_horse_id: match.horse?.kind === "owner" ? match.horse.id : null,
    racing_horse_id: match.horse?.kind === "racing" ? match.horse.id : null,
    match_status: match.status,
    confidence: match.confidence,
    second_key: match.secondKey,
    workout_index_horse_id: match.stubId,
  };
}

/** Re-check Los Alamitos clip horses that are not already confirmed. */
export async function rematchUnmatchedWorkoutHorses(horses: MatchHorse[], stubs: WorkoutIndexAlias[]) {
  const { data: clips } = await supabase.from("workout_clips").select("id").eq("source", "losalamitos").limit(5000);
  const clipIds = (clips ?? []).map((row) => row.id as string);
  if (!clipIds.length) return 0;
  const { data: links } = await supabase
    .from("workout_clip_horses")
    .select("id,clip_id,horse_name,match_status")
    .in("clip_id", clipIds)
    .neq("match_status", "confirmed")
    .limit(5000);
  let updated = 0;
  for (const link of links ?? []) {
    const cleaned = cleanHorseLabel(String(link.horse_name ?? ""));
    const match = matchWorkoutProfile(cleaned.name || String(link.horse_name ?? ""), horses, stubs);
    if (match.status === "unmatched" && !match.stubId) continue;
    const { data } = await supabase
      .from("workout_clip_horses")
      .update(linkFields(match))
      .eq("id", link.id)
      .neq("match_status", "confirmed")
      .select("id")
      .maybeSingle();
    if (!data?.id) continue;
    updated += 1;
    if (match.status === "confirmed" && match.horse?.kind === "owner") {
      await rememberWorkoutHorse({
        linkId: data.id as string,
        name: cleaned.name || String(link.horse_name ?? ""),
        source: "losalamitos",
        clipBreed: cleaned.breed ?? "Quarter Horse",
      });
    }
  }
  return updated;
}

function withinWeek(workDate: string, now: Date) {
  const then = Date.parse(`${workDate}T00:00:00Z`);
  return Number.isFinite(then) && now.getTime() - then <= 7 * 86400000;
}

/** Daily-run clips with a recent work date and a confirmed horse match may notify. Backfill never does. */
export function shouldNotifyNewWorkout(input: { isBackfill: boolean; matchStatus: string; workDate: string; now: Date }) {
  return !input.isBackfill && input.matchStatus === "confirmed" && !!input.workDate && withinWeek(input.workDate, input.now);
}

/** Stayblz users who own or follow the matched horse, minus anyone who muted that horse. */
export async function workoutNoticePeople(input: { horse: MatchHorse | null; horseName: string; stubId: string | null }) {
  const people = new Set<string>();
  const muted = new Set<string>();
  const horse = input.horse;
  if (horse?.kind === "owner") {
    const { data: owned } = await supabase.from("owner_horses").select("owner_id").eq("id", horse.id).maybeSingle();
    if (owned?.owner_id) people.add(owned.owner_id as string);
    const { data: coowners } = await supabase.from("owner_horse_members").select("account_id").eq("horse_id", horse.id).eq("status", "accepted");
    for (const row of coowners ?? []) if (row.account_id) people.add(row.account_id as string);
    const { data: barns } = await supabase.from("member_horses").select("stable_id").eq("owner_horse_id", horse.id);
    const stableIds = [...new Set((barns ?? []).map((row) => row.stable_id as string).filter(Boolean))];
    if (stableIds.length) {
      const { data: members } = await supabase.from("stable_memberships").select("user_id").in("stable_id", stableIds);
      for (const row of members ?? []) if (row.user_id) people.add(row.user_id as string);
    }
  }
  if (horse?.kind === "racing") {
    const { data: follows } = await supabase.from("racing_follows").select("user_id").eq("kind", "horse").eq("horse_id", horse.id);
    for (const row of follows ?? []) if (row.user_id) people.add(row.user_id as string);
  } else if (horse?.kind === "owner") {
    const { data: racing } = await supabase.from("racing_horses").select("id,name").ilike("name", horse.name).limit(5);
    const racingIds = (racing ?? []).filter((row) => String(row.name).toLowerCase() === horse.name.toLowerCase()).map((row) => row.id as string);
    if (racingIds.length) {
      const { data: follows } = await supabase.from("racing_follows").select("user_id").eq("kind", "horse").in("horse_id", racingIds);
      for (const row of follows ?? []) if (row.user_id) people.add(row.user_id as string);
    }
  }
  let virtualQuery = supabase.from("virtual_horses").select("id");
  if (horse?.kind === "owner") virtualQuery = virtualQuery.eq("community_horse_id", horse.id);
  else if (horse?.kind === "racing") virtualQuery = virtualQuery.eq("racing_horse_id", horse.id);
  else virtualQuery = virtualQuery.ilike("name", input.horseName).limit(20);
  const { data: virtual } = horse ? await virtualQuery : { data: [] };
  const virtualIds = (virtual ?? []).map((row) => row.id as string);
  if (virtualIds.length) {
    const { data: followers } = await supabase.from("virtual_horse_followers").select("user_id,virtual_horse_id").in("virtual_horse_id", virtualIds);
    for (const row of followers ?? []) if (row.user_id) people.add(row.user_id as string);
    const { data: mutes } = await supabase.from("virtual_horse_mutes").select("user_id").in("horse_id", virtualIds);
    for (const row of mutes ?? []) if (row.user_id) muted.add(row.user_id as string);
  }
  let stubId = input.stubId;
  if (!stubId && input.horseName) {
    const { data: stub } = await supabase.from("workout_index_horses").select("id").eq("name_key", compactKey(input.horseName)).maybeSingle();
    stubId = (stub?.id as string | undefined) ?? null;
  }
  if (stubId) {
    const { data: follows } = await supabase.from("workout_index_follows").select("user_id").eq("horse_id", stubId);
    for (const row of follows ?? []) if (row.user_id) people.add(row.user_id as string);
  }
  return [...people].filter((id) => !muted.has(id));
}

async function notifyConfirmedWorkout(input: {
  clipId: string;
  horseName: string;
  track: string;
  horse: MatchHorse;
  stubId: string | null;
  workDate: string;
  isBackfill: boolean;
  now: Date;
}) {
  if (!shouldNotifyNewWorkout({ isBackfill: input.isBackfill, matchStatus: "confirmed", workDate: input.workDate, now: input.now })) return;
  const people = await workoutNoticePeople({ horse: input.horse, horseName: input.horseName, stubId: input.stubId });
  if (!people.length) return;
  notify({
    kind: "workout",
    to: people,
    title: `New workout video for ${input.horseName} at ${input.track}`,
    body: `New workout video for ${input.horseName} at ${input.track}.`,
    link: input.horse.kind === "owner" ? `/community/horses/${input.horse.id}` : `/tv/workouts/${input.clipId}`,
    ref: `workout:${input.clipId}`,
  });
}

function storedHorse(horse: LaHorse): LaHorse {
  const cleaned = cleanHorseLabel(horse.name);
  return {
    ...horse,
    name: cleaned.name || horse.name,
    breed: cleaned.breed ?? horse.breed,
  };
}

/** Store one Los Alamitos clip and link both horses on a two-horse set. */
export async function storeLosAlamitosClip(clip: LaClip, horses: MatchHorse[], deps: IngestDeps, stubs: WorkoutIndexAlias[] = [], isBackfill = false) {
  const externalId = /(\d{8}-\d+)\.(?:mov|wmv)/i.exec(clip.movUrl)?.[1] ?? "";
  if (!externalId) return null;
  const existing = await supabase.from("workout_clips").select("id").eq("source", "losalamitos").eq("external_id", externalId).maybeSingle();
  if (existing.data) return existing.data.id as string;
  const source = await fetchWithTimeout(deps.fetch, clip.movUrl, deps.fileTimeoutMs ?? FILE_DOWNLOAD_MS, { headers: { "User-Agent": LA_USER_AGENT } });
  if (source.status === 404) {
    console.log(`[workout-ingest] losalamitos ${clip.movUrl}: 404, skipped`);
    return null;
  }
  if (!source.ok) throw new Error(`download HTTP ${source.status}`);
  const raw = Buffer.from(await source.arrayBuffer());
  const coded = await deps.transcode(raw);
  const listed = clip.horses.map(storedHorse);
  const names = listed.map((horse) => horse.name);
  const base = `losalamitos/${externalId}`;
  await deps.upload(`${base}.mp4`, coded.mp4, "video/mp4");
  await deps.upload(`${base}.jpg`, coded.poster, "image/jpeg");
  const { data, error } = await supabase
    .from("workout_clips")
    .insert({
      source: "losalamitos",
      external_id: externalId,
      title: names.join(" & "),
      horse_name: names.join(" & ").slice(0, 200),
      track: "Los Alamitos",
      breed: "Quarter Horse",
      category: "workouts",
      work_date: clip.workDate || null,
      set_number: clip.setNumber,
      time_text: listed.map((horse) => horse.time).filter(Boolean).join(" / "),
      trainer: listed.map((horse) => horse.trainer).filter(Boolean).join(" / "),
      owner_name: listed.map((horse) => horse.owner).filter(Boolean).join(" / "),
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
  for (const horse of listed) {
    const match = matchWorkoutProfile(horse.name, horses, stubs);
    const linked = await supabase.from("workout_clip_horses").insert({
      clip_id: data.id,
      horse_name: horse.name,
      gate: horse.gate ?? "",
      sire: horse.sire,
      dam: horse.dam,
      ...linkFields(match),
    }).select("id").single();
    if (linked.data?.id) {
      await rememberWorkoutHorse({
        linkId: linked.data.id as string,
        name: horse.name,
        source: "losalamitos",
        clipBreed: horse.breed ?? "Quarter Horse",
        alreadyLinked: match.status === "suggested" && !!match.horse,
      });
    }
    if (match.horse && match.status === "confirmed" && clip.workDate) {
      await notifyConfirmedWorkout({
        clipId: data.id as string,
        horseName: horse.name,
        track: "Los Alamitos",
        horse: match.horse,
        stubId: match.stubId,
        workDate: clip.workDate,
        isBackfill,
        now: deps.now,
      });
    }
  }
  return data.id as string;
}

export async function ingestLosAlamitos(deps: IngestDeps = realDeps(), dates?: string[], opts?: { isBackfill?: boolean }) {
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
  const isBackfill = opts?.isBackfill ?? (!dates && !state.data?.backfill_done);
  const list = dates ?? recentWorkDates(state.data?.backfill_done ? laDailyLookbackDays() : LA_BACKFILL_DAYS, deps.now);
  const horses = await loadHorses();
  const stubs = await loadWorkoutIndexAliases();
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
        const id = await storeLosAlamitosClip(clip, horses, deps, stubs, isBackfill);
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
  await rematchUnmatchedWorkoutHorses(horses, await loadWorkoutIndexAliases());
  // A failed clip is not stored, so the 90-day walk runs again. A 404 is skipped and does not keep the walk open.
  await stampSource("losalamitos", { backfill_done: lastError === null, last_error: lastError }, deps.now);
  return { skipped: null, saved };
}

type YoutubeChannelRow = { channel_id: string; name: string; category: string; uploads_playlist_id: string | null };

function playlistUrl(playlist: string, key: string, maxResults: number, pageToken?: string | null) {
  const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("maxResults", String(maxResults));
  url.searchParams.set("playlistId", playlist);
  url.searchParams.set("key", key);
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  return url.toString();
}

function backfillLookbackDays(given?: number) {
  const raw = given ?? Number(process.env.YOUTUBE_BACKFILL_LOOKBACK_DAYS);
  return Number.isInteger(raw) && raw >= 1 && raw <= 730 ? raw : 90;
}

function backfillMaxPages(given?: number) {
  const raw = given ?? Number(process.env.YOUTUBE_BACKFILL_MAX_PAGES);
  return Number.isInteger(raw) && raw >= 1 && raw <= 40 ? raw : 6;
}

async function saveYoutubeVideo(
  channel: YoutubeChannelRow,
  video: { videoId: string; title: string; published: string; description: string },
  deps: Pick<IngestDeps, "fetch" | "now"> & Partial<Pick<IngestDeps, "pageTimeoutMs">>,
): Promise<"saved" | "updated" | "hidden" | "skipped"> {
  const pageMs = deps.pageTimeoutMs ?? PAGE_FETCH_MS;
  const watchUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
  const probe = await fetchWithTimeout(deps.fetch, oembedUrl(video.videoId), pageMs);
  if (!embedStillThere(probe.status)) {
    await supabase.from("workout_clips").update({ hidden: true, checked_at: deps.now.toISOString() }).eq("source", "youtube").eq("external_id", video.videoId);
    return "hidden";
  }
  const meta = encodeClipMeta(video.description);
  const raceDay = raceDayOf(video.title, video.published) ?? video.published.slice(0, 10);
  const existing = await supabase.from("workout_clips").select("id,checked_at,owner_name").eq("source", "youtube").eq("external_id", video.videoId).maybeSingle();
  if (existing.data) {
    const patch: Record<string, string> = {};
    const checked = existing.data.checked_at ? Date.parse(existing.data.checked_at) : 0;
    if (deps.now.getTime() - checked > 30 * 86400000) patch.checked_at = deps.now.toISOString();
    if (meta && existing.data.owner_name !== meta) patch.owner_name = meta;
    if (Object.keys(patch).length) await supabase.from("workout_clips").update(patch).eq("id", existing.data.id);
    return Object.keys(patch).length ? "updated" : "skipped";
  }
  const { data } = await supabase
    .from("workout_clips")
    .insert({
      source: "youtube",
      external_id: video.videoId,
      title: video.title,
      horse_name: "",
      track: channel.name,
      breed: "",
      category: channel.category,
      source_url: watchUrl,
      page_url: `https://www.youtube.com/channel/${channel.channel_id}`,
      credit: `Video: ${channel.name}`,
      youtube_id: video.videoId,
      channel_id: channel.channel_id,
      published_at: video.published,
      work_date: raceDay,
      owner_name: meta,
      checked_at: deps.now.toISOString(),
    })
    .select("id")
    .single();
  return data ? "saved" : "skipped";
}

/** Refresh stored YouTube titles and dates, and delete API rows older than 30 days. */
export async function refreshStoredYoutubeClips(
  deps: Pick<IngestDeps, "fetch" | "now"> & Partial<Pick<IngestDeps, "pageTimeoutMs">> = realDeps(),
) {
  const key = youtubeKey();
  const cutoff = new Date(deps.now.getTime() - 30 * 86400000).toISOString();
  if (!key) {
    await supabase.from("workout_clips").delete().eq("source", "youtube").lt("checked_at", cutoff);
    return { refreshed: 0, deleted: 0 };
  }
  const { data } = await supabase
    .from("workout_clips")
    .select("id,external_id,youtube_id,checked_at")
    .eq("source", "youtube")
    .or(`checked_at.is.null,checked_at.lt.${cutoff}`)
    .limit(200);
  const rows = data ?? [];
  let refreshed = 0;
  let deleted = 0;
  for (let index = 0; index < rows.length; index += 50) {
    const batch = rows.slice(index, index + 50);
    const ids = batch.map((row) => String(row.youtube_id || row.external_id)).filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id));
    if (!ids.length) continue;
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "snippet");
    url.searchParams.set("id", ids.join(","));
    url.searchParams.set("key", key);
    const response = await fetchWithTimeout(deps.fetch, url.toString(), deps.pageTimeoutMs ?? PAGE_FETCH_MS);
    if (!response.ok) continue;
    const body = await response.json() as { items?: { id?: string; snippet?: { title?: string; description?: string; publishedAt?: string } }[] };
    const found = new Map((body.items ?? []).map((item) => [item.id, item.snippet]));
    for (const row of batch) {
      const id = String(row.youtube_id || row.external_id);
      const snippet = found.get(id);
      if (!snippet?.title || !snippet.publishedAt) {
        await supabase.from("workout_clips").delete().eq("id", row.id);
        deleted += 1;
        continue;
      }
      await supabase.from("workout_clips").update({
        title: snippet.title,
        published_at: snippet.publishedAt,
        work_date: raceDayOf(snippet.title, snippet.publishedAt) ?? snippet.publishedAt.slice(0, 10),
        owner_name: encodeClipMeta(snippet.description ?? ""),
        checked_at: deps.now.toISOString(),
      }).eq("id", row.id);
      refreshed += 1;
    }
  }
  await supabase.from("workout_clips").delete().eq("source", "youtube").lt("checked_at", cutoff);
  return { refreshed, deleted };
}

export async function syncYoutubeChannels(deps: Pick<IngestDeps, "fetch" | "now"> & Partial<Pick<IngestDeps, "pageTimeoutMs" | "sleep">> = realDeps()) {
  if (!featureOn("workoutVideos")) return { skipped: "flag" as const, saved: 0 };
  const key = youtubeKey();
  if (!key) {
    const line = failureLine("youtube", null, new Error("YOUTUBE_API_KEY is not set"));
    await stampSource("youtube", { last_error: line }, deps.now);
    return { skipped: "no_key" as const, saved: 0 };
  }
  const { data: channels } = await supabase.from("youtube_channels").select("channel_id,name,category,uploads_playlist_id,enabled").eq("enabled", true);
  let saved = 0;
  let lastError: string | null = null;
  const pageMs = deps.pageTimeoutMs ?? PAGE_FETCH_MS;
  for (const channel of (channels ?? []) as YoutubeChannelRow[]) {
    const playlist = channel.uploads_playlist_id || uploadsPlaylistId(channel.channel_id);
    const url = playlistUrl(playlist, key, 15);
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
      try {
        const result = await saveYoutubeVideo(channel, video, deps);
        if (result === "saved") saved += 1;
      } catch (error) {
        lastError = failureLine("youtube", `https://www.youtube.com/watch?v=${video.videoId}`, error);
      }
    }
  }
  await stampSource("youtube", { last_error: lastError }, deps.now);
  return { skipped: null, saved };
}

/** Older uploads playlist pages. Metadata only. Bounded by lookback days and page count. */
export async function backfillYoutubeClips(
  opts: { lookbackDays?: number; maxPages?: number; channelId?: string } = {},
  deps: Pick<IngestDeps, "fetch" | "now"> & Partial<Pick<IngestDeps, "pageTimeoutMs" | "sleep">> = realDeps(),
) {
  if (!featureOn("workoutVideos")) return { skipped: "flag" as const, saved: 0, updated: 0, pages: 0 };
  const key = youtubeKey();
  if (!key) {
    const line = failureLine("youtube", null, new Error("YOUTUBE_API_KEY is not set"));
    await stampSource("youtube", { last_error: line }, deps.now);
    return { skipped: "no_key" as const, saved: 0, updated: 0, pages: 0 };
  }
  const lookbackDays = backfillLookbackDays(opts.lookbackDays);
  const maxPages = backfillMaxPages(opts.maxPages);
  const cutoff = new Date(deps.now.getTime() - lookbackDays * 86400000).toISOString().slice(0, 10);
  let query = supabase.from("youtube_channels").select("channel_id,name,category,uploads_playlist_id,enabled").eq("enabled", true);
  if (opts.channelId) query = query.eq("channel_id", opts.channelId);
  const { data: channels } = await query;
  let saved = 0;
  let updated = 0;
  let pages = 0;
  let lastError: string | null = null;
  const pageMs = deps.pageTimeoutMs ?? PAGE_FETCH_MS;
  for (const channel of (channels ?? []) as YoutubeChannelRow[]) {
    const playlist = channel.uploads_playlist_id || uploadsPlaylistId(channel.channel_id);
    let pageToken: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      if (pages) await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(400);
      let response: Response;
      try {
        response = await fetchWithTimeout(deps.fetch, playlistUrl(playlist, key, 50, pageToken), pageMs);
      } catch (error) {
        lastError = failureLine("youtube", `playlist ${playlist}`, error);
        break;
      }
      pages += 1;
      if (!response.ok) {
        lastError = failureLine("youtube", `playlist ${playlist}`, new Error(`playlist HTTP ${response.status}`));
        break;
      }
      const body = await response.json();
      const videos = parsePlaylistItems(body);
      let olderThanCutoff = false;
      for (const video of videos) {
        const publishedDay = video.published.slice(0, 10);
        if (publishedDay < cutoff) {
          olderThanCutoff = true;
          continue;
        }
        try {
          const result = await saveYoutubeVideo(channel, video, deps);
          if (result === "saved") saved += 1;
          if (result === "updated") updated += 1;
        } catch (error) {
          lastError = failureLine("youtube", `https://www.youtube.com/watch?v=${video.videoId}`, error);
        }
      }
      pageToken = playlistNextPageToken(body);
      if (!pageToken || olderThanCutoff || !videos.length) break;
    }
  }
  await stampSource("youtube", { last_error: lastError }, deps.now);
  return { skipped: null, saved, updated, pages, lookbackDays, maxPages };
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
    syncYoutubeChannels()
      .then(() => backfillYoutubeClips({ lookbackDays: 45, maxPages: 3 }))
      .then(() => refreshStoredYoutubeClips())
      .then(() => ((process.env.FEATURE_HORSE_PROFILE ?? "").trim() === "on" ? backfillYoutubeClips({ lookbackDays: 730, maxPages: 40 }) : null))
      .catch(async (error) => {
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

/** Admin-triggered older-clip backfill. Shares the ingest lock so two YouTube walks do not overlap. */
export function startYoutubeBackfill(opts: { lookbackDays?: number; maxPages?: number; channelId?: string } = {}) {
  if (running) return false;
  running = true;
  idle = backfillYoutubeClips(opts)
    .catch((error) => {
      failureLine("youtube-backfill", null, error);
    })
    .then(() => undefined)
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
