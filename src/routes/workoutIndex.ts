import { Router, type Request } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import { confirmIndexHorse } from "../lib/workoutIndex";
import { SUGGESTED_LABEL } from "../lib/workoutMatch";

const me = (req: Request) => (req as AuthenticatedRequest).user;

export const workoutIndexRoutes = Router();
workoutIndexRoutes.use(requireAuth, featureGate("workoutHorseIndex"));

workoutIndexRoutes.get(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse isn't available." });
    const { data: horse } = await supabase.from("workout_index_horses").select("id,name,breed,source,status,redirect_horse_id").eq("id", req.params.id).maybeSingle();
    if (!horse) return res.status(404).json({ error: "That horse isn't available." });
    if (horse.status === "retired" && horse.redirect_horse_id) {
      return res.json({ redirect: { horseId: horse.redirect_horse_id }, claimCta: false });
    }
    const { data: links } = await supabase.from("workout_clip_horses").select("clip_id,horse_name,match_status,owner_horse_id").eq("workout_index_horse_id", horse.id);
    const ids = [...new Set((links ?? []).map((link) => link.clip_id as string))];
    const { data: clips } = ids.length
      ? await supabase.from("workout_clips").select("id,title,credit,work_date,source,horse_name,hidden").in("id", ids).eq("hidden", false)
      : { data: [] };
    const { count } = await supabase.from("workout_index_follows").select("user_id", { count: "exact", head: true }).eq("horse_id", horse.id);
    const mine = await supabase.from("workout_index_follows").select("user_id").eq("horse_id", horse.id).eq("user_id", me(req).id).maybeSingle();
    res.json({
      horse: {
        id: horse.id,
        name: horse.name,
        breed: horse.breed,
        source: horse.source,
        status: horse.status,
        claimCta: horse.status === "unclaimed",
        followerCount: count ?? 0,
        following: !!mine.data,
        clips: (clips ?? []).map((clip) => ({
          id: clip.id,
          title: clip.title,
          credit: clip.credit,
          date: clip.work_date,
          horse_name: clip.horse_name,
          matchLabel: (links ?? []).some((link) => link.clip_id === clip.id && link.match_status === "suggested") ? SUGGESTED_LABEL : null,
        })),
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
