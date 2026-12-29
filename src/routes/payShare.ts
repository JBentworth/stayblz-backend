/**
 * Open Graph preview for a pay link.
 *   GET /api/share/pay/:token
 *
 * Link-preview crawlers read the HTML tags. Human browsers get a 302 to
 * https://stayblz-app.com/pay/:token. The lookup returns the barn name only
 * and does not mark the invoice viewed.
 */
import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isPayToken, readPayPreview } from "../lib/billing/payToken";
import { isPayShareCrawler, payPageUrl, payShareHtml } from "../lib/payShare";

const router = Router();
const readLimit = authLimit("pay-share", 60, 10 * 60_000);
const missing = (res: Response) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.setHeader("Cache-Control", "private, no-store");
  res.status(404).type("html").send(payShareHtml({ token: "", missing: true }));
};

router.get(
  "/pay/:token",
  readLimit,
  asyncRoute(async (req, res) => {
    const token = typeof req.params.token === "string" ? req.params.token : "";
    res.setHeader("Vary", "User-Agent");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (!isPayToken(token)) return missing(res);
    if (!isPayShareCrawler(req.headers["user-agent"])) {
      res.setHeader("Cache-Control", "private, no-store");
      return res.redirect(302, payPageUrl(token));
    }
    // Share HTML still names the barn only. Extra preview fields stay on GET /api/pay/:token/preview.
    let preview: { barnName: string } | null = null;
    try {
      preview = await readPayPreview(token);
    } catch {
      // A lookup failure still gives crawlers a generic card, not a 503.
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "private, no-store");
      return res.status(200).send(payShareHtml({ token, barnName: null }));
    }
    if (!preview?.barnName) return missing(res);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(payShareHtml({ token, barnName: preview.barnName }));
  }),
);

export default router;
