import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { horseAccess } from "../lib/communityHorses";
import { supabase } from "../lib/supabase";
import { loadPublicHorseFacts, previewPublicFacts } from "../lib/stayblzAiPublicFacts";

const router = Router();
const previewLimit = authLimit("horse-public-facts", 30, 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);

router.use(requireAuth);

/** POST /api/horses/:id/public-facts — owner preview of public facts. Does not save and does not call Stayblz AI. */
router.post(
  "/:id/public-facts",
  previewLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horseId = String(req.params.id ?? "");
    if (!isUuid(horseId)) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const viewer = (req as AuthenticatedRequest).user.id;
    const found = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,trainer,location,formfav_name,formfav_code")
      .eq("id", horseId)
      .maybeSingle();
    if (found.error) return res.status(503).json({ error: "Horse lookup isn't available right now.", code: "horse_unavailable" });
    if (!found.data) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const access = await horseAccess({ id: found.data.id, owner_id: found.data.owner_id }, viewer);
    if (!access || (access.role !== "lead" && access.role !== "coowner")) {
      return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    }
    const facts = await loadPublicHorseFacts({
      name: String(found.data.name ?? ""),
      sire: found.data.sire,
      dam: found.data.dam,
      year: found.data.foaled_year,
      breed: found.data.breed,
      formfavName: found.data.formfav_name,
      formfavCode: found.data.formfav_code,
    });
    res.json(previewPublicFacts(found.data, facts));
  }),
);

export default router;
