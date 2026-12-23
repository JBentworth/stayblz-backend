/**
 * Open Graph preview for a public Marketplace listing.
 *   GET /api/share/marketplace/:id
 *
 * Facebook and Meta crawlers read the HTML tags. Human browsers get the same
 * tags plus a meta refresh to https://stayblz-app.com/marketplace/:id.
 */
import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isMetaCrawler, marketplaceShareHtml, publicMarketplaceListing } from "../lib/marketplaceShare";

const router = Router();
const readLimit = authLimit("marketplace-share", 300, 60_000);
const missing = (res: Response) => res.status(404).json({ error: "Listing not found." });

router.get(
  "/marketplace/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    let listing;
    try {
      listing = await publicMarketplaceListing(req.params.id);
    } catch (error) {
      const err = error as { code?: string; message?: string };
      console.error(`[marketplace] share ${req.params.id}: ${err.code ?? "?"} ${err.message ?? ""}`);
      return res.status(503).json({ error: "The marketplace is temporarily unavailable. Please try again." });
    }
    if (!listing) return missing(res);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(marketplaceShareHtml(listing, { crawler: isMetaCrawler(req.headers["user-agent"]) }));
  }),
);

export default router;
