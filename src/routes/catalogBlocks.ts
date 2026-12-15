import { Router, type Request, type Response } from "express";
import { catalogSireDamBlocksOn } from "../lib/features";
import { catalogBlockHealth, pageFromParents } from "../lib/auction/catalogBlocks";
import { pedigreeFrom } from "../lib/auction/catalogBuild";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, requireRole } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";

const router = Router();
const limit = authLimit("catalog-blocks", 30, 60_000);

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 80) : "";
}

/**
 * GET /api/catalog/by-parents?sire=&dam=&name=
 * A catalog page for a horse that has no hip yet. 404 unless FEATURE_CATALOG_SIRE_DAM_BLOCKS is exactly "on".
 * The auction house page is only the source link on each section.
 */
router.get(
  "/by-parents",
  limit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!catalogSireDamBlocksOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const sire = text(req.query.sire);
    const dam = text(req.query.dam);
    if (sire.length < 2 || dam.length < 2) return res.status(400).json({ error: "Send a sire and a dam." });
    const page = await pageFromParents(sire, dam, text(req.query.name));
    if (!page) return res.status(404).json({ error: "No catalog block is on file for that sire and dam." });
    res.json({
      ...page,
      ...pedigreeFrom(page),
      identity: page.identity,
      note: page.note,
    });
  }),
);

/** GET /api/catalog/health Parser status per sale site. Admin session, or X-Catalog-Health matching CATALOG_HEALTH_TOKEN. */
router.get("/health", (req: Request, res: Response, next) => {
  const token = (process.env.CATALOG_HEALTH_TOKEN ?? "").trim();
  if (token && req.get("x-catalog-health") === token) return next();
  requireAuth(req, res, () => requireRole("admin")(req, res, next));
}, asyncRoute(async (_req: Request, res: Response) => {
  res.json(await catalogBlockHealth());
}));

export default router;
