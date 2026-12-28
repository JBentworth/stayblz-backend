/**
 * Open Graph preview for a public Marketplace listing.
 *   GET /api/share/marketplace/:id
 *
 * Facebook and other social crawlers read the HTML tags. Human browsers get a
 * 302 to https://stayblz-app.com/marketplace/:id.
 */
import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { isShareCrawler, marketplaceListingUrl, marketplaceShareHtml, publicMarketplaceListing } from "../lib/marketplaceShare";
import { readShareHtml, writeShareHtml } from "../lib/marketplacePublicCache";

const router = Router();
const readLimit = authLimit("marketplace-share", 300, 60_000);
const missing = (res: Response) => res.status(404).json({ error: "Listing not found." });

router.get(
  "/marketplace/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    const id = typeof req.params.id === "string" ? req.params.id : "";
    if (!isUuid(id)) return missing(res);
    res.setHeader("Vary", "User-Agent");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!isShareCrawler(req.headers["user-agent"])) {
      res.setHeader("Cache-Control", "private, no-store");
      return res.redirect(302, marketplaceListingUrl(id));
    }
    const cached = readShareHtml(id);
    if (cached) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.send(cached);
    }
    let listing;
    try {
      listing = await publicMarketplaceListing(id);
    } catch (error) {
      const err = error as { code?: string; message?: string };
      console.error(`[marketplace] share ${id}: ${err.code ?? "?"} ${err.message ?? ""}`);
      return res.status(503).json({ error: "The marketplace is temporarily unavailable. Please try again." });
    }
    if (!listing) return missing(res);
    const html = marketplaceShareHtml(listing, { crawler: true });
    writeShareHtml(id, html);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(html);
  }),
);

export default router;
