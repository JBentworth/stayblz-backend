import { Router, type Request, type Response } from "express";
import { optionalAuth, requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import { startIngestJob, workoutStorage } from "../lib/workoutIngest";
import { sourceLive } from "../lib/workoutSources";
import { youtubeEmbedUrl, YOUTUBE_CATEGORIES } from "../lib/youtubeWorkouts";
import { uploadsPlaylistId } from "../lib/youtubeWorkouts";

const me = (req: Request) => (req as AuthenticatedRequest).user;

async function liveSources() {
  const { data } = await supabase.from("workout_sources").select("key,enabled");
  const live = new Set<string>();
  for (const row of data ?? []) if (sourceLive(row.key as string, row.enabled === true)) live.add(row.key as string);
  return live;
}

type ClipRow = {
  id: string;
  source: string;
  title: string;
  track: string;
  breed: string;
  category: string;
  work_date: string | null;
  time_text: string;
  trainer: string;
  credit: string;
  source_url: string;
  page_url: string;
  youtube_id: string | null;
  storage_path: string | null;
  poster_path: string | null;
  hidden: boolean;
  created_at: string;
};

function playback(clip: ClipRow) {
  if (clip.youtube_id) return { kind: "youtube" as const, videoId: clip.youtube_id, embedUrl: youtubeEmbedUrl(clip.youtube_id) };
  if (clip.storage_path) return { kind: "file" as const, mediaPath: `/api/tv/workouts/${clip.id}/media`, posterPath: `/api/tv/workouts/${clip.id}/poster` };
  return { kind: "link" as const, url: clip.source_url };
}

async function horsesFor(ids: string[]) {
  const map = new Map<string, HorseLink[]>();
  if (!ids.length) return map;
  const { data } = await supabase.from("workout_clip_horses").select("id,clip_id,horse_name,gate,sire,dam,owner_horse_id,racing_horse_id,match_status,confidence,second_key").in("clip_id", ids);
  for (const row of data ?? []) {
    const list = map.get(row.clip_id as string) ?? [];
    list.push(row as HorseLink);
    map.set(row.clip_id as string, list);
  }
  return map;
}

async function present(clips: ClipRow[], viewer: string | null) {
  const links = await horsesFor(clips.map((clip) => clip.id));
  const ownerHorseIds = [...new Set([...links.values()].flat().map((link) => link.owner_horse_id).filter((id): id is string => !!id))];
  const owners = new Map<string, string>();
  if (ownerHorseIds.length) {
    const { data } = await supabase.from("owner_horses").select("id,owner_id").in("id", ownerHorseIds);
    for (const row of data ?? []) owners.set(row.id as string, row.owner_id as string);
  }
  const followed = new Set<string>();
  if (viewer) {
    const { data } = await supabase.from("community_follows").select("followee_id").eq("follower_id", viewer);
    for (const row of data ?? []) followed.add(row.followee_id as string);
  }
  return clips.map((clip) => {
    const horse = pickHorse(links.get(clip.id) ?? [], viewer);
    const ownerId = horse?.owner_horse_id ? owners.get(horse.owner_horse_id) ?? null : null;
    return view(clip, links.get(clip.id) ?? [], viewer, ownerId, !!ownerId && followed.has(ownerId));
  });
}

type HorseLink = {
  id: string;
  horse_name: string;
  gate: string;
  sire: string;
  dam: string;
  owner_horse_id: string | null;
  racing_horse_id: string | null;
  match_status: string;
  confidence: number | string;
  second_key: string;
};

function sourceName(credit: string) {
  return credit.replace(/^Video:\s*/i, "").trim();
}

function describe(clip: ClipRow, horse: HorseLink | undefined) {
  const name = horse?.horse_name || clip.title;
  const bits = [name];
  if (clip.time_text) bits.push(clip.time_text);
  if (horse?.gate) bits.push(`${horse.gate} gate`);
  if (clip.trainer) bits.push(`Trainer ${clip.trainer}`);
  if (clip.track) bits.push(clip.track);
  return bits.filter(Boolean).join(". ");
}

function pickHorse(links: HorseLink[], viewer: string | null) {
  const mine = viewer ? links.filter((link) => link.owner_horse_id) : [];
  return (
    mine.find((link) => link.match_status === "confirmed") ??
    mine.find((link) => link.match_status === "suggested") ??
    links.find((link) => link.match_status === "confirmed") ??
    links.find((link) => link.match_status === "suggested") ??
    links[0]
  );
}

function view(clip: ClipRow, links: HorseLink[], viewer: string | null, ownerId: string | null, following: boolean) {
  const horse = pickHorse(links, viewer);
  const horseId = horse?.owner_horse_id ?? horse?.racing_horse_id ?? null;
  const suggested = !!horse && horse.match_status === "suggested" && !!horse.owner_horse_id && ownerId === viewer;
  return {
    id: clip.id,
    title: clip.title,
    description: describe(clip, horse),
    posterUrl: clip.youtube_id ? `https://i.ytimg.com/vi/${clip.youtube_id}/hqdefault.jpg` : "",
    youtubeId: clip.youtube_id ?? "",
    sourceName: sourceName(clip.credit),
    sourceUrl: clip.page_url || clip.source_url,
    track: clip.track,
    breed: clip.breed,
    date: clip.work_date ?? "",
    time: clip.time_text || null,
    gate: horse?.gate || null,
    trainer: clip.trainer || null,
    sire: horse?.sire || null,
    dam: horse?.dam || null,
    horseId,
    horseName: horse?.horse_name ?? "",
    ownerId,
    following,
    suggested,
    verified: false,
    credit: clip.credit,
    playback: playback(clip),
    horses: links.map((link) => ({
      id: link.id,
      name: link.horse_name,
      gate: link.gate || null,
      match: {
        status: link.match_status,
        confidence: Number(link.confidence),
        secondKey: link.second_key,
        horseId: link.owner_horse_id ?? link.racing_horse_id ?? null,
        verified: false,
      },
    })),
  };
}

async function listClips(query: { track?: string; date?: string; breed?: string; category?: string; followed?: boolean; viewer?: string; limit?: number }) {
  const live = await liveSources();
  let request = supabase.from("workout_clips").select("*").eq("hidden", false).order("created_at", { ascending: false }).limit(query.limit ?? 20);
  if (query.track) request = request.ilike("track", `%${query.track}%`);
  if (query.date) request = request.eq("work_date", query.date);
  if (query.breed) request = request.ilike("breed", `%${query.breed}%`);
  if (query.category) request = request.eq("category", query.category);
  const { data } = await request;
  let clips = ((data ?? []) as ClipRow[]).filter((clip) => live.has(clip.source));
  if (query.followed && query.viewer) {
    const links = await horsesFor(clips.map((clip) => clip.id));
    const owned = await supabase.from("owner_horses").select("id").eq("owner_id", query.viewer);
    const follows = await supabase.from("racing_follows").select("horse_id").eq("user_id", query.viewer).eq("kind", "horse");
    const ids = new Set([...(owned.data ?? []).map((row) => row.id), ...(follows.data ?? []).map((row) => row.horse_id)]);
    clips = clips.filter((clip) => (links.get(clip.id) ?? []).some((link) => {
      const horseId = link.owner_horse_id ?? link.racing_horse_id;
      return !!horseId && ids.has(horseId);
    }));
  }
  return present(clips, query.viewer ?? null);
}

async function oneWorkout(id: string, viewer: string | null) {
  const live = await liveSources();
  const { data } = await supabase.from("workout_clips").select("*").eq("id", id).eq("hidden", false).maybeSingle();
  const clip = data as ClipRow | null;
  if (!clip || !live.has(clip.source)) return null;
  const [workout] = await present([clip], viewer);
  return workout ?? null;
}

/** Public share card. Facebook's crawler has no session. */
export const workoutShare = Router();
workoutShare.get(
  "/workouts/:id",
  featureGate("workoutVideos"),
  optionalAuth,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That workout isn't available." });
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? null;
    const workout = await oneWorkout(req.params.id, viewer);
    if (!workout) return res.status(404).json({ error: "That workout isn't available." });
    res.json({ workout });
  }),
);

export const workoutVideos = Router();
workoutVideos.use(requireAuth, featureGate("workoutVideos"));

workoutVideos.get(
  "/workouts",
  asyncRoute(async (req, res) => {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const workouts = await listClips({
      track: typeof req.query.track === "string" ? req.query.track : undefined,
      date: typeof req.query.date === "string" ? req.query.date : undefined,
      breed: typeof req.query.breed === "string" ? req.query.breed : undefined,
      followed: req.query.followed === "true",
      viewer: me(req).id,
      limit,
    });
    res.json({ workouts });
  }),
);

workoutVideos.get(
  "/rows",
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const today = new Date().toISOString().slice(0, 10);
    const [yours, los, day, sales, shows] = await Promise.all([
      listClips({ followed: true, viewer, limit: 8 }),
      listClips({ track: "Los Alamitos", category: "workouts", limit: 8 }),
      listClips({ category: "workouts", date: today, limit: 8 }),
      listClips({ category: "sales", limit: 8 }),
      listClips({ category: "shows", limit: 8 }),
    ]);
    res.json({
      rows: [
        { id: "your-horses", key: "your-horses", title: "Your horses", workouts: yours },
        { id: "los-alamitos", key: "los-alamitos", title: "Los Alamitos morning works", workouts: los },
        { id: "workouts-of-the-day", key: "workouts-of-the-day", title: "Workouts of the day", workouts: day },
        { id: "sales", key: "sales", title: "Sales under tack", workouts: sales },
        { id: "shows", key: "shows", title: "Shows", workouts: shows },
      ],
    });
  }),
);

async function sendStored(res: Response, id: string, which: "storage_path" | "poster_path", type: string) {
  if (!isUuid(id)) return res.status(404).json({ error: "That workout isn't available." });
  const live = await liveSources();
  const { data } = await supabase.from("workout_clips").select("*").eq("id", id).eq("hidden", false).maybeSingle();
  const clip = data as ClipRow | null;
  if (!clip || !live.has(clip.source) || !clip[which]) return res.status(404).json({ error: "That workout isn't available." });
  try {
    const body = await workoutStorage.download(clip[which] as string);
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", "private, no-store");
    res.end(body);
  } catch {
    res.status(503).json({ error: "That workout couldn't be opened just now." });
  }
}

workoutVideos.get("/workouts/:id/media", asyncRoute(async (req, res) => sendStored(res, req.params.id, "storage_path", "video/mp4")));
workoutVideos.get("/workouts/:id/poster", asyncRoute(async (req, res) => sendStored(res, req.params.id, "poster_path", "image/jpeg")));

workoutVideos.post(
  "/workouts/:id/confirm",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That workout isn't available." });
    const horseId = req.body?.horseId;
    if (!isUuid(horseId) || typeof req.body?.accept !== "boolean") return res.status(400).json({ error: "Say which horse, and whether this clip is that horse." });
    const horse = await supabase.from("owner_horses").select("id,owner_id").eq("id", horseId).maybeSingle();
    if (!horse.data || horse.data.owner_id !== me(req).id) return res.status(404).json({ error: "That workout isn't available." });
    const link = await supabase.from("workout_clip_horses").select("id,match_status").eq("clip_id", req.params.id).eq("owner_horse_id", horseId).maybeSingle();
    if (!link.data) return res.status(404).json({ error: "That workout isn't available." });
    if (req.body.accept) {
      await supabase.from("workout_clip_horses").update({ match_status: "confirmed" }).eq("id", link.data.id);
    } else {
      await supabase.from("workout_clip_horses").update({ match_status: "unmatched", owner_horse_id: null, racing_horse_id: null }).eq("id", link.data.id);
    }
    const workout = await oneWorkout(req.params.id, me(req).id);
    if (!workout) return res.status(404).json({ error: "That workout isn't available." });
    res.json({ workout });
  }),
);

workoutVideos.put(
  "/workouts/:clip/matches/:match",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.clip) || !isUuid(req.params.match)) return res.status(404).json({ error: "That workout isn't available." });
    if (req.body?.status !== "confirmed") return res.status(400).json({ error: "Confirm the suggestion, or leave it." });
    const { data } = await supabase.from("workout_clip_horses").select("id,owner_horse_id,match_status").eq("id", req.params.match).eq("clip_id", req.params.clip).maybeSingle();
    if (!data?.owner_horse_id) return res.status(404).json({ error: "That workout isn't available." });
    const horse = await supabase.from("owner_horses").select("owner_id").eq("id", data.owner_horse_id).maybeSingle();
    if (horse.data?.owner_id !== me(req).id) return res.status(404).json({ error: "That workout isn't available." });
    await supabase.from("workout_clip_horses").update({ match_status: "confirmed" }).eq("id", data.id);
    res.json({ id: data.id, match: { status: "confirmed", verified: false } });
  }),
);

export const horseWorkouts = Router();
horseWorkouts.use(requireAuth, featureGate("workoutVideos"));
horseWorkouts.get(
  "/:id/workouts",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    const [ownedLinks, racingLinks] = await Promise.all([
      supabase.from("workout_clip_horses").select("clip_id").eq("owner_horse_id", req.params.id),
      supabase.from("workout_clip_horses").select("clip_id").eq("racing_horse_id", req.params.id),
    ]);
    const ids = [...new Set([...(ownedLinks.data ?? []), ...(racingLinks.data ?? [])].map((row) => row.clip_id as string))];
    if (!ids.length) return res.json({ workouts: [] });
    const live = await liveSources();
    const { data } = await supabase.from("workout_clips").select("*").in("id", ids).eq("hidden", false);
    const clips = ((data ?? []) as ClipRow[]).filter((clip) => live.has(clip.source));
    res.json({ workouts: await present(clips, me(req).id) });
  }),
);

const ingestLimit = authLimit("workout-ingest", 8, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

export const workoutIngestAdmin = Router();
workoutIngestAdmin.use(requireAuth, requireRole("admin"), featureGate("workoutVideos"));
workoutIngestAdmin.post(
  "/ingest",
  ingestLimit,
  asyncRoute(async (_req, res) => {
    if (!startIngestJob()) return res.status(409).json({ error: "A workout ingest is already running." });
    res.status(202).json({ started: true });
  }),
);

export const workoutAdmin = Router();
workoutAdmin.use(requireAuth, requireRole("admin"), featureGate("workoutVideos"));

workoutAdmin.patch(
  "/sources/:key",
  asyncRoute(async (req, res) => {
    if (req.params.key !== "losalamitos" && req.params.key !== "youtube") return res.status(404).json({ error: "That source isn't available." });
    if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ error: "Say whether the source is on." });
    const { data, error } = await supabase.from("workout_sources").update({ enabled: req.body.enabled }).eq("key", req.params.key).select("key,enabled").single();
    if (error || !data) return res.status(503).json({ error: "That source couldn't be updated." });
    res.json({ source: data.key, enabled: data.enabled, live: sourceLive(data.key, data.enabled) });
  }),
);

workoutAdmin.patch(
  "/clips/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || typeof req.body?.hidden !== "boolean") return res.status(400).json({ error: "Say whether to hide this video." });
    const { data, error } = await supabase.from("workout_clips").update({ hidden: req.body.hidden }).eq("id", req.params.id).select("id,hidden").single();
    if (error || !data) return res.status(404).json({ error: "That workout isn't available." });
    res.json({ id: data.id, hidden: data.hidden });
  }),
);

workoutAdmin.get(
  "/channels",
  asyncRoute(async (_req, res) => {
    const { data } = await supabase.from("youtube_channels").select("channel_id,name,category,enabled,embed_ok").order("name");
    res.json({ channels: data ?? [] });
  }),
);

workoutAdmin.post(
  "/channels",
  asyncRoute(async (req, res) => {
    const channelId = req.body?.channelId;
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    const category = req.body?.category;
    if (typeof channelId !== "string" || !/^UC[A-Za-z0-9_-]{22}$/.test(channelId) || !name || !YOUTUBE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: "A channel needs an id, a name, and a category." });
    }
    const { data, error } = await supabase
      .from("youtube_channels")
      .insert({ channel_id: channelId, name, category, uploads_playlist_id: uploadsPlaylistId(channelId), enabled: true, embed_ok: false })
      .select("channel_id,name,category")
      .single();
    if (error || !data) return res.status(409).json({ error: "That channel is already on the list." });
    res.status(201).json({ channel: data });
  }),
);
