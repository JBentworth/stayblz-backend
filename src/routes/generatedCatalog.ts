/**
 * GET a horse's generated catalog page. Only a ready page is returned.
 * Incomplete and conflict pages answer 404 with the stored status and reasons.
 */
import { Router, type Request, type Response } from "express";
import { generatedCatalogPagesOn } from "../lib/features";
import { catalogPageField, readReadyCatalogPage } from "../lib/generatedCatalog/store";
import { readCatalogHealth } from "../lib/generatedCatalog/health";
import { loadHorseRecord } from "../lib/generatedCatalog/inputs";
import { supabase } from "../lib/supabase";
import { asyncRoute } from "../middleware/asyncRoute";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";

const router = Router();

async function ownerVisible(viewer: string, horseId: string): Promise<boolean> {
  const { data } = await supabase.from("owner_horses").select("id,owner_id,visibility").eq("id", horseId).maybeSingle();
  if (!data) return false;
  if (data.visibility === "private" || data.visibility === "followers") return !!viewer && viewer === data.owner_id;
  return true;
}

async function resolveHorse(id: string): Promise<{ kind: "owner" | "racing" | "stayblz"; id: string } | null> {
  if (await loadHorseRecord("racing", id)) return { kind: "racing", id };
  if (await loadHorseRecord("owner", id)) return { kind: "owner", id };
  if (await loadHorseRecord("stayblz", id)) return { kind: "stayblz", id };
  return null;
}

export const generatedCatalogPage = [
  optionalAuth,
  asyncRoute(async (req: Request, res: Response) => {
    if (!generatedCatalogPagesOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Horse not found.", status: "missing", reasons: [] });
    const horse = await resolveHorse(req.params.id);
    if (!horse) return res.status(404).json({ error: "Horse not found.", status: "missing", reasons: [] });
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
    if (horse.kind === "owner" && !(await ownerVisible(viewer, horse.id))) {
      return res.status(404).json({ error: "Horse not found.", status: "missing", reasons: [] });
    }
    const found = await readReadyCatalogPage(horse.kind, horse.id);
    if (!found.ok) {
      return res.status(404).json({
        error: "Catalog page is not ready.",
        status: found.status,
        reasons: found.reasons,
      });
    }
    res.json({
      ready: true,
      kind: found.kind,
      version: found.version,
      page: found.page,
    });
  }),
] as const;

router.get("/:id/catalog-page", ...generatedCatalogPage);

export async function attachCatalogPage<T extends Record<string, unknown>>(horse: T, kind: "owner" | "racing" | "stayblz", id: string): Promise<T> {
  if (!generatedCatalogPagesOn()) return horse;
  return { ...horse, catalogPage: await catalogPageField(kind, id) };
}

export const generatedCatalogHealth = asyncRoute(async (_req: Request, res: Response) => {
  const health = await readCatalogHealth();
  res.json(health);
});

export default router;
