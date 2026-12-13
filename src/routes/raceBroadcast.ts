import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import { formFavDisplayed, laEntriesOn, runLaEntries } from "../lib/laEntries";
import { compactName } from "../lib/raceMatch";

const tv = Router();
const horses = Router();
const admin = Router();
admin.use(requireAuth, requireRole("admin"), featureGate("raceBroadcastLinks"));

const SURFACE: Record<string, "Dirt" | "Turf" | "Synthetic"> = {
  dirt: "Dirt",
  turf: "Turf",
  synthetic: "Synthetic",
  all_weather: "Synthetic",
};

function shown(source: string) {
  return source !== "formfav" || formFavDisplayed();
}

async function raceBundle(raceIds: string[]) {
  if (!raceIds.length) return [];
  const [{ data: races }, { data: runners }, { data: horses }, { data: people }, { data: segments }] = await Promise.all([
    supabase.from("racing_races").select("id,day_id,race_number,post_time,breed,distance_value,distance_unit,surface,source,name").in("id", raceIds),
    supabase.from("racing_runners").select("race_id,program_number,horse_id,jockey_id,trainer_id,owner_id,finish_position,suggestion_status,suggested_owner_horse_id").in("race_id", raceIds),
    supabase.from("racing_horses").select("id,name").limit(5000),
    supabase.from("racing_people").select("id,name").limit(5000),
    supabase.from("race_video_segments").select("race_id,youtube_video_id,start_sec,end_sec,method,confidence,status").in("race_id", raceIds),
  ]);
  const horseName = new Map((horses ?? []).map((row) => [row.id as string, row.name as string]));
  const personName = new Map((people ?? []).map((row) => [row.id as string, row.name as string]));
  const days = await supabase.from("racing_days").select("id,race_date,track_id,source").in("id", [...new Set((races ?? []).map((race) => race.day_id as string))]);
  const tracks = await supabase.from("racing_tracks").select("id,name,time_zone").in("id", [...new Set((days.data ?? []).map((day) => day.track_id as string))]);
  const dayOf = new Map((days.data ?? []).map((day) => [day.id as string, day]));
  const trackOf = new Map((tracks.data ?? []).map((track) => [track.id as string, track]));
  return (races ?? []).filter((race) => shown(race.source as string)).map((race) => {
    const day = dayOf.get(race.day_id as string);
    const track = day ? trackOf.get(day.track_id as string) : null;
    const segment = (segments ?? []).find((row) => row.race_id === race.id && row.status !== "hidden");
    const field = (runners ?? []).filter((row) => row.race_id === race.id);
    return { race, day, track, segment, field, horseName, personName };
  });
}

tv.get(
  "/races",
  requireAuth,
  featureGate("raceBroadcastLinks"),
  asyncRoute(async (req, res) => {
    const video = typeof req.query.video === "string" ? req.query.video : "";
    if (!/^[A-Za-z0-9_-]{11}$/.test(video)) return res.status(400).json({ error: "Say which broadcast." });
    const { data: segments } = await supabase.from("race_video_segments").select("race_id").eq("youtube_video_id", video).neq("status", "hidden");
    const rows = await raceBundle((segments ?? []).map((row) => row.race_id as string));
    res.json({
      videoId: video,
      races: rows
        .sort((a, b) => (a.race.race_number as number) - (b.race.race_number as number))
        .map(({ race, segment, field, horseName, personName }) => ({
          id: race.id,
          number: race.race_number,
          postTime: race.post_time,
          breed: race.breed,
          distance: race.distance_value ? `${race.distance_value} ${race.distance_unit}` : "",
          startSec: segment?.start_sec ?? null,
          endSec: segment?.end_sec ?? null,
          confidence: segment?.confidence ?? null,
          method: segment?.method ?? null,
          label: segment?.method === "post_offset" ? "Approx" : null,
          runners: field.map((runner) => ({
            program: runner.program_number,
            horse: horseName.get(runner.horse_id as string) ?? "",
            jockey: personName.get(runner.jockey_id as string) ?? "",
            trainer: personName.get(runner.trainer_id as string) ?? "",
            suggested: runner.suggestion_status === "suggested",
          })),
        })),
    });
  }),
);

tv.get(
  "/replays",
  requireAuth,
  featureGate("raceBroadcastLinks"),
  asyncRoute(async (_req, res) => {
    const { data: segments } = await supabase.from("race_video_segments").select("race_id,youtube_video_id,start_sec,status").neq("status", "hidden").limit(100);
    const rows = await raceBundle((segments ?? []).map((row) => row.race_id as string));
    res.json({
      replays: rows.map(({ race, day, track, segment, field, horseName, personName }) => ({
        id: race.id,
        title: `${track?.name ?? "Race"} Race ${race.race_number}`,
        track: (track?.name as string) ?? "",
        raceNumber: race.race_number,
        date: day?.race_date ? `${day.race_date}T00:00:00.000Z` : "",
        distance: race.distance_value ? `${race.distance_value} ${race.distance_unit}` : "",
        surface: SURFACE[race.surface as string] ?? "Dirt",
        videoUrl: segment ? `https://www.youtube.com/watch?v=${segment.youtube_video_id}${segment.start_sec ? `&t=${segment.start_sec}` : ""}` : null,
        runners: field.map((runner) => ({
          pos: runner.finish_position,
          horse: horseName.get(runner.horse_id as string) ?? "",
          post: Number(runner.program_number) || undefined,
          jockey: personName.get(runner.jockey_id as string) ?? undefined,
          trainer: personName.get(runner.trainer_id as string) ?? undefined,
        })),
      })),
    });
  }),
);

horses.get(
  "/:id/races",
  requireAuth,
  featureGate("raceBroadcastLinks"),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    const owner = await supabase.from("owner_horses").select("id,name").eq("id", req.params.id).maybeSingle();
    if (!owner.data) return res.status(404).json({ error: "That horse isn't available." });
    const { data: linked } = await supabase.from("racing_runners").select("race_id").eq("suggested_owner_horse_id", req.params.id).limit(100);
    const key = compactName(owner.data.name as string);
    const named = key
      ? await supabase.from("racing_horses").select("id,name").eq("country", "US").limit(5000)
      : { data: [] };
    const horseIds = (named.data ?? []).filter((row) => compactName(row.name as string) === key).map((row) => row.id as string);
    const byName = horseIds.length
      ? await supabase.from("racing_runners").select("race_id,suggestion_status").in("horse_id", horseIds).limit(100)
      : { data: [] };
    const raceIds = [...new Set([...(linked ?? []).map((row) => row.race_id as string), ...(byName.data ?? []).map((row) => row.race_id as string)])];
    const rows = await raceBundle(raceIds);
    res.json({
      horseId: req.params.id,
      races: rows.map(({ race, day, track, segment }) => ({
        id: race.id,
        date: day?.race_date ?? "",
        track: (track?.name as string) ?? "",
        number: race.race_number,
        postTime: race.post_time,
        breed: race.breed,
        suggested: true,
        watch: segment ? { videoId: segment.youtube_video_id, t: segment.start_sec } : null,
      })),
    });
  }),
);

export const laEntriesAdmin = Router();
laEntriesAdmin.use(requireAuth, requireRole("admin"), featureGate("raceBroadcastLinks"));
laEntriesAdmin.post(
  "/run",
  authLimit("la-entries", 6, 60_000),
  asyncRoute(async (_req, res) => {
    if (!laEntriesOn()) return res.status(409).json({ error: "Los Alamitos entries ingest is off." });
    const today = new Date().toISOString().slice(0, 10);
    const result = await runLaEntries([today]);
    res.status(202).json(result);
  }),
);

admin.post(
  "/:raceId/mark",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.raceId)) return res.status(404).json({ error: "That race isn't available." });
    const videoId = req.body?.videoId;
    const startSec = req.body?.startSec;
    if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId) || !Number.isInteger(startSec) || startSec < 0) {
      return res.status(400).json({ error: "Say which video and where the race starts." });
    }
    const race = await supabase.from("racing_races").select("id").eq("id", req.params.raceId).maybeSingle();
    if (!race.data) return res.status(404).json({ error: "That race isn't available." });
    const fields = {
      race_id: req.params.raceId,
      youtube_video_id: videoId,
      start_sec: startSec,
      method: "staff_mark",
      confidence: "high",
      status: "confirmed",
      marked_by: (req as AuthenticatedRequest).user.id,
    };
    const existing = await supabase.from("race_video_segments").select("id").eq("race_id", req.params.raceId).eq("youtube_video_id", videoId).maybeSingle();
    const saved = existing.data
      ? await supabase.from("race_video_segments").update(fields).eq("id", existing.data.id).select("id,status,method,start_sec").single()
      : await supabase.from("race_video_segments").insert(fields).select("id,status,method,start_sec").single();
    if (saved.error || !saved.data) return res.status(503).json({ error: "That mark couldn't be saved." });
    res.json({ segment: saved.data });
  }),
);

export const raceBroadcastTv = tv;
export const raceBroadcastHorses = horses;
export const raceBroadcastAdmin = admin;
