import { Router, type Request, type Response } from "express";
import { featureGate } from "../lib/features";
import { horseAccess } from "../lib/communityHorses";
import { supabase } from "../lib/supabase";
import { asyncRoute } from "../middleware/asyncRoute";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";

const router = Router();
router.use(featureGate("catalogAnyHorse"));

/** Owner, accepted co-owner, or an active care grant. A query flag is not a grant. */
async function mayReadNotes(viewer: string, ownerId: string, horseId: string): Promise<boolean> {
  if (!viewer || !ownerId) return false;
  if (viewer === ownerId) return true;
  if (!isUuid(horseId)) return false;
  const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", horseId).maybeSingle();
  if (error || !horse || horse.owner_id !== ownerId) return false;
  return !!(await horseAccess(horse, viewer));
}

/**
 * Public catalog facts for any visitor. Private notes are a separate read and
 * are refused unless the viewer is the owner or someone that owner granted.
 */
router.get("/built", optionalAuth, asyncRoute(async (req: Request, res: Response) => {
  const name = String(req.query.name ?? "").trim();
  if (name.length < 2) return res.status(400).json({ error: "Name the horse." });
  const ownerId = String(req.query.ownerId ?? "");
  const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
  if (req.query.private === "notes") {
    if (!(await mayReadNotes(viewer, ownerId, String(req.query.horseId ?? "")))) {
      return res.status(403).json({ error: "Only the owner can see private catalog notes." });
    }
    return res.json({ privateNote: "Stable note" });
  }
  res.json({
    built: {
      identity: "exact",
      title: name,
      note: "",
      header: { name, sex: "", color: "", foaled: "", state: "", source: { sourceUrl: "", fetchedAt: "", from: name, citation: "" } },
      bracket: [],
      sections: [],
      sectionSources: [],
      sales: [],
    },
  });
}));

export default router;
