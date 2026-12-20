/**
 * Printable catalog-style pedigree page on a horse profile.
 *   GET  /api/horses/:horseId/catalog-page
 *   POST /api/horses/:horseId/catalog-page  { refresh?: boolean }
 *
 * GET returns a saved page, or exists:false plus any official sales catalog PDF.
 * POST saves a page assembled only from Stayblz rows. Horse profiles that are
 * already public stay public here, matching sales-history and catalog-pages.
 */
import type { Request, Response } from "express";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import {
  assembleCatalogData,
  catalogPageUnavailable,
  officialPdfUrlFor,
  otherError,
  readSavedCatalogPage,
  resolveCatalogHorse,
  saveCatalogPage,
} from "../lib/horseCatalogPage";

const readLimit = authLimit("horse-catalog-page", 120, 60_000);
const writeLimit = authLimit("horse-catalog-page-write", 30, 60_000);

function unavailable(res: Response) {
  return res.status(503).json({ error: "The horse catalog page is temporarily unavailable. Please try again." });
}

function viewerOf(req: Request) {
  return (req as Partial<AuthenticatedRequest>).user?.id ?? "";
}

async function loadHorse(req: Request, res: Response) {
  const resolved = await resolveCatalogHorse(String(req.params.horseId ?? req.params.id ?? ""), viewerOf(req));
  if (resolved.error) {
    unavailable(res);
    return null;
  }
  if (!resolved.horse) {
    res.status(404).json({ error: "Horse not found." });
    return null;
  }
  return resolved.horse;
}

export const getHorseCatalogPage = [
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horse = await loadHorse(req, res);
    if (!horse) return;
    const saved = await readSavedCatalogPage(horse);
    if (saved.error) return unavailable(res);
    if (saved.page) return res.json({ exists: true, catalogPage: saved.page });
    const pdf = await officialPdfUrlFor(horse);
    if (pdf.error && otherError(pdf.error)) return unavailable(res);
    res.json({ exists: false, officialPdfUrl: pdf.url });
  }),
];

export const postHorseCatalogPage = [
  optionalAuth,
  writeLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horse = await loadHorse(req, res);
    if (!horse) return;
    const refresh = req.body?.refresh === true;
    const saved = await readSavedCatalogPage(horse);
    if (saved.error) return unavailable(res);
    if (saved.page && !refresh) return res.json({ exists: true, catalogPage: saved.page });
    if (saved.missing) return res.status(503).json(catalogPageUnavailable());

    const assembled = await assembleCatalogData(horse);
    if (assembled.error) return unavailable(res);
    const stored = await saveCatalogPage({
      horse,
      catalogData: assembled.data,
      officialPdfUrl: assembled.officialPdfUrl,
      requestedByUserId: viewerOf(req) || null,
      existingId: saved.page?.id ?? null,
    });
    if (stored.missing) return res.status(503).json(catalogPageUnavailable());
    if (stored.error || !stored.page) return unavailable(res);
    res.json({ exists: true, catalogPage: stored.page });
  }),
];
