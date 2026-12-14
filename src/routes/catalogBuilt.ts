import { Router, type Request, type Response } from "express";
import { catalogPaywallOn, featureGate } from "../lib/features";
import { CatalogBusyError, findBuiltCatalog, provenanceOf } from "../lib/auction/catalogBuilt";
import { horseAccess } from "../lib/communityHorses";
import { supabase } from "../lib/supabase";
import { asyncRoute } from "../middleware/asyncRoute";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";

/** A page that isn't saved yet is read from the sale company's site, so one visitor can't ask for many at once. */
const builtLimit = authLimit("catalog-built", 20, 60_000);

const router = Router();
router.use(featureGate("catalogAnyHorse"));

/** Horse names, and "Sire – Dam, 2022" for a hip that was sold unnamed. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} '’.,&()×–-]*$/u;

function nameOf(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** The horse's note for its owner, an accepted co-owner, or someone with an active care grant. Anyone else gets null. */
async function privateNote(viewer: string, ownerId: string, horseId: string, name: string): Promise<string | null> {
  if (!viewer || !isUuid(ownerId)) return null;
  const mine = supabase.from("owner_horses").select("id,owner_id,description").eq("owner_id", ownerId);
  const { data, error } = await (isUuid(horseId) ? mine.eq("id", horseId) : mine.eq("name", name)).limit(1);
  const horse = error ? undefined : data?.[0];
  if (!horse) return null;
  if (viewer !== ownerId && !(isUuid(horseId) && (await horseAccess(horse, viewer)))) return null;
  return String(horse.description ?? "");
}

/**
 * GET /api/catalog/built?name=&sire=&dam=&year= The Stayblz catalog page, built from the words on the official one.
 * Public sale facts for any visitor. 404 when no catalog page fits the horse, never an empty page.
 * Private notes are a separate read and are refused unless the viewer is the owner or someone that owner granted.
 */
router.get("/built", optionalAuth, builtLimit, asyncRoute(async (req: Request, res: Response) => {
  const name = nameOf(req.query.name);
  const sire = nameOf(req.query.sire);
  const dam = nameOf(req.query.dam);
  if (name.length < 2) return res.status(400).json({ error: "Name the horse." });
  if ([name, sire, dam].some((part) => part && (part.length > 120 || !NAME.test(part)))) return res.status(400).json({ error: "Check the horse's name, sire and dam." });
  if (req.query.private === "notes") {
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
    const note = await privateNote(viewer, String(req.query.ownerId ?? ""), String(req.query.horseId ?? ""), name);
    if (note === null) return res.status(403).json({ error: "Only the owner can see private catalog notes." });
    return res.json({ privateNote: note });
  }
  // Paid pages are opened from their sale, where the payment is checked.
  if (catalogPaywallOn()) return res.status(403).json({ error: "Open this catalog page from its sale.", code: "catalog_paywall" });
  const year = Number(req.query.year);
  try {
    const built = await findBuiltCatalog({ name, sire, dam, year: Number.isInteger(year) && year >= 1980 && year <= 2100 ? year : null });
    if (!built) return res.status(404).json({ error: "No sale catalog page is on file for this horse.", code: "catalog_not_on_file" });
    const source = provenanceOf(built);
    res.json({ built: { ...built, source, provenance: source } });
  } catch (error) {
    if (!(error instanceof CatalogBusyError)) throw error;
    res.status(503).json({ error: "The sale catalogs are busy. Try again in a moment.", code: "catalog_busy" });
  }
}));

export default router;
