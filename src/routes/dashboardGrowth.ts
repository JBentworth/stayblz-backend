/**
 * Dashboard retention and acquisition.
 *   GET  /api/dashboard/growth
 *   POST /api/dashboard/visit
 *   POST /api/dashboard/checklist/dismiss
 *   POST /api/dashboard/growth/events
 *   GET  /api/dashboard/growth/funnel-summary   admin and superadmin
 * A missing migration answers 200 with empty defaults, not 500.
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { checklistFor, dismissChecklist, emptyGrowth, growthFor, recordVisit } from "../lib/dashboardGrowth";
import { emptyFunnel, eventChangesGrowth, funnelSummary, parseOnboardingEvent, recordOnboardingEvent, touchOnboardingState } from "../lib/onboardingFunnel";
import { forgetUserKey, peekUser, rememberUser, storeUser } from "../lib/userCache";
import type { GrowthPayload } from "../lib/dashboardGrowth";

const router = Router();
router.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: false,
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
    },
  }),
);
router.use(requireAuth);

router.get(
  "/growth",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const started = Date.now();
      res.set("Cache-Control", "no-store");
      const body = await rememberUser(id, "growth", () => growthFor(id));
      res.set("Server-Timing", `dashboard-growth;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      console.warn("[dashboard] growth read failed");
      res.json(emptyGrowth(id));
    }
  }),
);

router.post(
  "/visit",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const saved = await recordVisit(id);
      if (saved) {
        const previous = peekUser<GrowthPayload>(id, "growth");
        if (previous) {
          storeUser(id, "growth", {
            ...previous,
            sinceLastVisit: {
              lastSeenAt: new Date().toISOString(),
              newEntriesCount: 0,
              newResultsCount: 0,
              scratchesCount: 0,
              items: [],
            },
          });
        } else {
          forgetUserKey(id, "growth");
        }
      }
      res.json({ ok: true, saved });
    } catch {
      res.json({ ok: true, saved: false });
    }
  }),
);

router.post(
  "/checklist/dismiss",
  asyncRoute(async (req, res) => {
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const saved = await dismissChecklist(id);
      if (saved) {
        const previous = peekUser<GrowthPayload>(id, "growth");
        if (previous) {
          storeUser(id, "growth", {
            ...previous,
            checklist: { ...previous.checklist, dismissed: true },
          });
        } else {
          forgetUserKey(id, "growth");
        }
      }
      res.json({ ok: true, saved });
    } catch {
      res.json({ ok: true, saved: false });
    }
  }),
);

router.post(
  "/growth/events",
  asyncRoute(async (req, res) => {
    const parsed = parseOnboardingEvent(req.body);
    if (!parsed.ok) return res.status(400).json({ error: "That event could not be saved." });
    const id = (req as AuthenticatedRequest).user.id;
    try {
      const saved = await recordOnboardingEvent(id, parsed.value);
      if (saved.saved && eventChangesGrowth(parsed.value)) forgetUserKey(id, "growth");
      if (saved.saved) {
        void checklistFor(id, false)
          .then((list) => {
            if (list && list.completedCount >= list.totalCount) return touchOnboardingState(id, { complete: true });
          })
          .catch(() => undefined);
      }
      res.json({ ok: true, saved: saved.saved, shareCompleted: saved.shareCompleted });
    } catch {
      console.warn("[dashboard] onboarding event failed");
      res.json({ ok: true, saved: false, shareCompleted: false });
    }
  }),
);

router.get(
  "/growth/funnel-summary",
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    try {
      const result = await funnelSummary();
      if (result.failed) return res.status(503).json({ error: "The onboarding summary is temporarily unavailable." });
      res.set("Cache-Control", "no-store");
      res.json(result.summary);
    } catch {
      console.warn("[dashboard] onboarding funnel failed");
      res.json(emptyFunnel());
    }
  }),
);

export default router;
