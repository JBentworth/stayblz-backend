import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { horseAccess } from "../lib/communityHorses";
import { supabase } from "../lib/supabase";
import { loadEnrichedHorseFacts, lookupPublicPayload, previewPublicFacts } from "../lib/stayblzAiPublicFacts";

const router = Router();
const previewLimit = authLimit("horse-public-facts", 30, 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);
const lookupLimit = authLimit("horse-lookup-public", 20, 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);

router.use(requireAuth);

function text(value: unknown, max: number) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function yearOf(value: unknown) {
  const year = typeof value === "number" ? value : typeof value === "string" && /^\d{4}$/.test(value.trim()) ? Number(value) : null;
  return year && year >= 1980 && year <= 2100 ? year : null;
}

/** POST /api/horses/lookup-public — signed-in lookup before a horse is saved. Free, not a Stayblz AI run. */
router.post(
  "/lookup-public",
  lookupLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = text(body.name ?? body.horse ?? body.horseName, 80);
    if (!name) return res.status(400).json({ error: "Enter the horse's name.", code: "horse_required" });
    const found = await loadEnrichedHorseFacts({
      name,
      breed: text(body.breed, 60),
      sire: text(body.sire, 80),
      dam: text(body.dam, 80),
      year: yearOf(body.foalingYear ?? body.foaledYear ?? body.year),
      sex: text(body.sex, 40),
      color: text(body.color, 40),
    });
    res.json(lookupPublicPayload(name, found));
  }),
);

/** POST /api/horses/:id/public-facts — owner preview of public facts. Does not save and does not meter Stayblz AI. */
router.post(
  "/:id/public-facts",
  previewLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horseId = String(req.params.id ?? "");
    if (!isUuid(horseId)) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const viewer = (req as AuthenticatedRequest).user.id;
    const found = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,trainer,location,description,state_bred,formfav_name,formfav_code")
      .eq("id", horseId)
      .maybeSingle();
    if (found.error) return res.status(503).json({ error: "Horse lookup isn't available right now.", code: "horse_unavailable" });
    if (!found.data) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const access = await horseAccess({ id: found.data.id, owner_id: found.data.owner_id }, viewer);
    if (!access || (access.role !== "lead" && access.role !== "coowner")) {
      return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    }
    const facts = await loadEnrichedHorseFacts({
      name: String(found.data.name ?? ""),
      sire: found.data.sire,
      dam: found.data.dam,
      year: found.data.foaled_year,
      breed: found.data.breed,
      sex: found.data.sex,
      color: found.data.color,
      formfavName: found.data.formfav_name,
      formfavCode: found.data.formfav_code,
    });
    res.json(previewPublicFacts(found.data, facts));
  }),
);

export default router;
