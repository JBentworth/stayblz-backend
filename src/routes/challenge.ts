import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { ChallengeUnavailable } from "../lib/challenge/config";
import { loadLeaderboard, loadPoolSummary } from "../lib/challenge/ranking";
import { stubNominate } from "../lib/challenge/nominate";

const router = Router();
const UNAVAILABLE = { error: "The Supreme Q Racing Challenge is unavailable.", code: "challenge_unavailable" };

function fail(error: unknown, res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  if (error instanceof ChallengeUnavailable) return !!res.status(503).json(UNAVAILABLE);
  return false;
}

router.get(
  "/pool-summary",
  asyncRoute(async (req, res) => {
    try {
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : undefined;
      res.json(await loadPoolSummary(quarter));
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/leaderboard",
  asyncRoute(async (req, res) => {
    try {
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : undefined;
      const division = typeof req.query.division === "string" ? req.query.division : undefined;
      res.json(await loadLeaderboard(quarter, division));
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.post(
  "/nominate",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await stubNominate(user.id, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      res.status(201).json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/cron/equibase-sync",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    res.status(501).json({
      stub: true,
      stage: 4,
      endpoint: "POST /api/challenge/cron/equibase-sync",
      message: "Nightly Equibase sync is a Stage 4 stub. No race results were fetched.",
    });
  }),
);

router.post(
  "/quarter/lock-and-disburse",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    res.status(501).json({
      stub: true,
      stage: 4,
      endpoint: "POST /api/challenge/quarter/lock-and-disburse",
      message: "Quarter lock and Stripe Connect disbursement is a Stage 4 stub. No payouts were sent.",
    });
  }),
);

export default router;
