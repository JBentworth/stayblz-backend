import { Router, type Request } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import { confirmIndexHorse } from "../lib/workoutIndex";
import { SUGGESTED_LABEL } from "../lib/workoutMatch";
import { youtubeEmbedUrl } from "../lib/youtubeWorkouts";

const me = (req: Request) => (req as AuthenticatedRequest).user;

type HorseClip = {
  id: string;
  title: string;
  credit: string;
  date: string | null;
  time: string;
  horse_name: string | null;
  storage_path: string | null;
  poster_path: string | null;
  youtube_id: string | null;
  source_url: string;
  match_status: string;
  owner_horse_id: string | null;
};

/** Same addresses the workout player already uses, so the horse page can play without a second request. */
function clipView(clip: HorseClip) {
  const posterPath = clip.poster_path ? `/api/tv/workouts/${clip.id}/poster` : null;
  const posterUrl = clip.youtube_id ? `https://i.ytimg.com/vi/${clip.youtube_id}/hqdefault.jpg` : posterPath ?? "";
  const playback = clip.youtube_id
    ? { kind: "youtube" as const, videoId: clip.youtube_id, embedUrl: youtubeEmbedUrl(clip.youtube_id), posterPath }
    : clip.storage_path
      ? { kind: "file" as const, mediaPath: `/api/tv/workouts/${clip.id}/media`, posterPath: posterPath ?? `/api/tv/workouts/${clip.id}/poster` }
      : { kind: "link" as const, url: clip.source_url };
  return {
    id: clip.id,
    title: clip.title,
    credit: clip.credit,
    date: clip.date,
    time: clip.time || "",
    horse_name: clip.horse_name,
    horseName: clip.horse_name,
    matchLabel: clip.match_status === "suggested" ? SUGGESTED_LABEL : null,
    matchedHorseId: clip.match_status === "suggested" ? clip.owner_horse_id : null,
    posterUrl,
    playback,
  };
}

export const workoutIndexRoutes = Router();
workoutIndexRoutes.use(requireAuth, featureGate("workoutHorseIndex"));

workoutIndexRoutes.get(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    const { data: page, error } = await supabase.rpc("workout_horse_page", {
      p_horse: req.params.id,
      p_viewer: me(req).id,
    });
    if (error || !page) return res.status(404).json({ error: "That horse isn't available." });
    if (page.status === "retired" && page.redirect_horse_id) {
      return res.json({ redirect: { horseId: page.redirect_horse_id }, claimCta: false });
    }
    res.json({
      horse: {
        id: page.id,
        name: page.name,
        breed: page.breed,
        source: page.source,
        status: page.status,
        claimCta: page.status === "unclaimed",
        followerCount: page.follower_count ?? 0,
        following: page.following === true,
        clips: (page.clips ?? []).map((clip: HorseClip) => clipView(clip)),
      },
    });
  }),
);

workoutIndexRoutes.post(
  "/:id/follow",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    const { error } = await supabase.from("workout_index_follows").upsert(
      { user_id: me(req).id, horse_id: req.params.id },
      { onConflict: "user_id,horse_id" },
    );
    if (error) return res.status(404).json({ error: "That horse isn't available." });
    res.json({ following: true });
  }),
);

workoutIndexRoutes.delete(
  "/:id/follow",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    await supabase.from("workout_index_follows").delete().eq("horse_id", req.params.id).eq("user_id", me(req).id);
    res.json({ following: false });
  }),
);

workoutIndexRoutes.post(
  "/:id/confirm",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.body?.horseId)) return res.status(400).json({ error: "Say which of your horses this is." });
    const owned = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.body.horseId).maybeSingle();
    if (!owned.data || owned.data.owner_id !== me(req).id) return res.status(404).json({ error: "That horse isn't available." });
    const stub = await supabase.from("workout_index_horses").select("id,status").eq("id", req.params.id).maybeSingle();
    if (!stub.data || stub.data.status !== "unclaimed") return res.status(404).json({ error: "That horse isn't available." });
    await confirmIndexHorse(req.params.id, req.body.horseId);
    res.json({ redirect: { horseId: req.body.horseId }, claimCta: false });
  }),
);
