import type { Request, Response } from "express";
import { featureGate } from "../lib/features";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { catalogPageForHorse } from "../lib/auction/catalogResolve";

const readLimit = authLimit("catalog-any-horse", 20, 60_000);

/** GET /api/horses/:id/catalog-page A page built from public catalogs. Off unless FEATURE_CATALOG_ANY_HORSE=on. */
export const horseCatalogPage = [
  featureGate("catalogAnyHorse"),
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Horse not found." });
    const buyer = (req as Partial<AuthenticatedRequest>).user?.id ?? null;
    const result = await catalogPageForHorse(req.params.id, buyer);
    res.status(result.status).json(result.body);
  }),
];
