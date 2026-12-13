import { Router } from "express";
import { requireAuth } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { featureGate } from "../lib/features";
import { searchCatalog, searchSuggest } from "../lib/tvSearch";
import { searchKey } from "../lib/tvSearchRank";

const router = Router();

function limitOf(raw: unknown) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 8;
  return Math.min(25, Math.floor(n));
}

router.get(
  "/search/suggest",
  requireAuth,
  featureGate("tvSearch"),
  asyncRoute(async (req, res) => {
    const recent = typeof req.query.recent === "string" ? req.query.recent.slice(0, 500) : "";
    const body = await searchSuggest(limitOf(req.query.limit), recent);
    if (!body) return res.status(503).json({ error: "Search isn't available right now." });
    res.json(body);
  }),
);

router.get(
  "/search",
  requireAuth,
  featureGate("tvSearch"),
  asyncRoute(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 80) : "";
    if (searchKey(q).length < 2) return res.status(400).json({ error: "Enter at least two letters." });
    const body = await searchCatalog(q, limitOf(req.query.limit));
    if (!body) return res.status(503).json({ error: "Search isn't available right now." });
    res.json(body);
  }),
);

export default router;
