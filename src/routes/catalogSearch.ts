import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { featureGate, searchUpcomingEntries1223On } from "../lib/features";
import { pageLimit, pageOffset, searchUpcomingEntries } from "../lib/searchUpcomingEntries";
import { visibleCommunityHorseId } from "../lib/communityHorses";
import { optionalAuth, requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { remember } from "../lib/freshCache";
import { withDatabaseDeadline } from "../lib/dbGate";
import { ensureCatalogHorse, saveSearchAlert, searchCatalog } from "../lib/auction/catalogSearch";
import { auctionBreed } from "../lib/auction/facts";
import { supabase } from "../lib/supabase";

const searchLimit = authLimit("catalog-search", 60, 60_000);
const upcomingSearchLimit = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: false,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
  },
});
const alertLimit = authLimit("catalog-search-alert", 30, 60 * 60_000);
const stubLimit = authLimit("catalog-stub", 20, 60 * 60_000);

const router = Router();

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function queryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function breedOf(value: unknown): "" | "TB" | "QH" {
  return auctionBreed(queryText(value) || value) ?? "";
}

function yearOf(value: unknown): number | null {
  const raw = queryText(value) || (typeof value === "number" ? String(value) : "");
  if (!raw.trim()) return null;
  const year = Number(raw);
  if (!Number.isInteger(year) || year < 1980 || year > 2100) return null;
  return year;
}

/** Sale hips. Name, sire, and dam are separate. q still works. The same handler answers /api/search and /api/search/catalog. */
async function breedForHorse(horseId: string): Promise<"" | "TB" | "QH"> {
  if (!isUuid(horseId)) return "";
  const owner = await supabase.from("owner_horses").select("breed").eq("id", horseId).maybeSingle();
  const owned = auctionBreed(owner.data?.breed);
  if (owned) return owned;
  const racing = await supabase.from("racing_horses").select("breed").eq("id", horseId).maybeSingle();
  const raced = auctionBreed(racing.data?.breed);
  if (raced) return raced;
  const barn = await supabase.from("member_horses").select("inventory,owner_horse_id").eq("id", horseId).maybeSingle();
  const inventory = barn.data?.inventory && typeof barn.data.inventory === "object" ? barn.data.inventory as { breed?: unknown } : {};
  const barnBreed = auctionBreed(inventory.breed);
  if (barnBreed) return barnBreed;
  if (typeof barn.data?.owner_horse_id === "string") {
    const linked = await supabase.from("owner_horses").select("breed").eq("id", barn.data.owner_horse_id).maybeSingle();
    return auctionBreed(linked.data?.breed) ?? "";
  }
  return "";
}

const catalogQuery = asyncRoute(async (req: Request, res: Response) => {
  const horseId = queryText(req.query.horseId) || queryText(req.query.horse_id);
  const inferred = horseId ? await breedForHorse(horseId).catch(() => "" as const) : "";
  const fields = {
    q: queryText(req.query.q),
    name: queryText(req.query.name),
    sire: queryText(req.query.sire),
    dam: queryText(req.query.dam),
    year: yearOf(req.query.year) ?? yearOf(req.query.foalYear) ?? yearOf(req.query.foaledYear) ?? yearOf(req.query.foalingYear),
    breed: breedOf(req.query.breed) || breedOf(req.query.horseBreed) || inferred,
  };
  try {
    const started = Date.now();
    const body = await remember(`catalog-search:${JSON.stringify(fields)}`, { ttlMs: 5 * 60_000, staleMs: 15 * 60_000, timeoutMs: 8_000, keepLast: true }, () =>
      withDatabaseDeadline(7_000, () => searchCatalog(fields)),
    );
    res.set("Server-Timing", `catalog-search;dur=${Date.now() - started}`);
    res.json(body);
  } catch {
    res.json({ q: fields.q, results: [], suggestions: [], resolveStatus: "miss", partial: true });
  }
});

router.get("/", featureGate("auctionArchive"), searchLimit, catalogQuery);
router.get("/catalog", featureGate("auctionArchive"), searchLimit, catalogQuery);

/** GET /api/search/upcoming-entries?q=&limit=&offset= One horse per result. Public. Signed-in users also get isFollowed. */
router.get(
  "/upcoming-entries",
  upcomingSearchLimit,
  optionalAuth,
  searchLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!searchUpcomingEntries1223On()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const q = queryText(req.query.q).trim();
    if (q.length < 2 || q.length > 80) return res.status(400).json({ error: "Type at least 2 characters." });
    try {
      const userId = (req as AuthenticatedRequest).user?.id ?? null;
      const page = await searchUpcomingEntries(q, {
        limit: pageLimit(queryText(req.query.limit) || undefined),
        offset: pageOffset(queryText(req.query.offset) || undefined),
        userId,
      });
      if (userId) {
        page.results = await Promise.all(
          page.results.map(async (horse) => {
            const communityId = await visibleCommunityHorseId(userId, horse.code, horse.horseName).catch(() => null);
            return communityId ? { ...horse, profilePath: `/community/horses/${communityId}` } : horse;
          }),
        );
      }
      res.set("Cache-Control", "no-store");
      res.json(page);
    } catch {
      res.set("Cache-Control", "no-store");
      res.json({
        query: q,
        limit: pageLimit(queryText(req.query.limit) || undefined),
        offset: pageOffset(queryText(req.query.offset) || undefined),
        total: 0,
        hasMore: false,
        partial: true,
        results: [],
      });
    }
  }),
);

/** POST /api/search/alerts {q} Remember a name. One note when it shows up. At most 20 per person. */
router.post(
  "/alerts",
  featureGate("auctionArchive"),
  requireAuth,
  alertLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const q = typeof req.body?.q === "string" ? req.body.q : "";
    const saved = await saveSearchAlert((req as AuthenticatedRequest).user.id, q);
    if ("error" in saved && saved.error === "too_many")
      return res.status(409).json({ error: "You can watch up to 20 searches." });
    if ("error" in saved) return res.status(400).json({ error: "Type at least 2 characters." });
    res.status(saved.created ? 201 : 200).json({ id: saved.id, created: saved.created, count: saved.count });
  }),
);

export default router;

/** POST /api/catalog-pages/:id/horse Create an unclaimed horse from the page, or return the one already linked. */
export const catalogStubHorse = [
  featureGate("auctionArchive"),
  requireAuth,
  stubLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Catalog page not found." });
    const made = await ensureCatalogHorse(req.params.id);
    if (!made) return res.status(404).json({ error: "Catalog page not found." });
    res.status(made.created ? 201 : 200).json(made);
  }),
];
