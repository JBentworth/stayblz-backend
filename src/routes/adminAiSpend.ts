/**
 * Admin AI spend, prepaid balances, markups, and margin.
 * Hidden with 404 unless FEATURE_AI_SPEND_METERING is exactly "on".
 */
import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { aiSpendMeteringOn } from "../lib/aiSpendMeter";
import { setPrepaidBalance } from "../lib/aiSpendBalances";
import { buildAiSpendReport, setAiSpendMarkup } from "../lib/aiSpendReport";
import type { AiPriceProvider } from "../lib/aiProviderPrices";

const router = Router();

router.use(requireAuth, requireRole("admin"));
router.use((_req, res, next) => {
  if (!aiSpendMeteringOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

router.get(
  "/",
  asyncRoute(async (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await buildAiSpendReport());
  }),
);

router.post(
  "/balances",
  asyncRoute(async (req, res) => {
    const provider = String(req.body?.provider ?? "").trim().toLowerCase();
    const balanceUsd = Number(req.body?.balanceUsd ?? req.body?.balance_usd);
    if (provider !== "gemini" && provider !== "xai") {
      res.status(400).json({ error: "Name gemini or xai.", code: "ai_spend_provider_invalid" });
      return;
    }
    if (!Number.isFinite(balanceUsd) || balanceUsd < 0) {
      res.status(400).json({ error: "Set a prepaid balance in USD.", code: "ai_spend_balance_invalid" });
      return;
    }
    const user = (req as AuthenticatedRequest).user;
    const balance = await setPrepaidBalance({
      provider: provider as AiPriceProvider,
      balanceUsd,
      setBy: user.id,
      note: typeof req.body?.note === "string" ? req.body.note.slice(0, 300) : null,
    });
    res.json({ balance });
  }),
);

router.post(
  "/markups",
  asyncRoute(async (req, res) => {
    const scope = String(req.body?.scope ?? "feature").trim().toLowerCase();
    const key = String(req.body?.key ?? "").trim();
    const multiplier = Number(req.body?.multiplier);
    if (scope !== "default" && scope !== "feature" && scope !== "pack" && scope !== "plan") {
      res.status(400).json({ error: "Markup scope is default, feature, pack, or plan.", code: "ai_spend_markup_invalid" });
      return;
    }
    try {
      const user = (req as AuthenticatedRequest).user;
      const markup = await setAiSpendMarkup({
        scope,
        key: scope === "default" ? "default" : key,
        multiplier,
        updatedBy: user.id,
      });
      res.json({ markup });
    } catch {
      res.status(400).json({ error: "Set a markup multiplier between 0 and 100.", code: "ai_spend_markup_invalid" });
    }
  }),
);

export default router;
