import express, { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { ChallengeUnavailable } from "../lib/challenge/config";
import { loadLeaderboard, loadPoolSummary } from "../lib/challenge/ranking";
import { nominateChallenge, handleChallengeStripeEvent } from "../lib/challenge/payments";
import { loadSlotScarcity } from "../lib/challenge/slots";
import { loadPayoutLedger } from "../lib/challenge/ledger";
import { loadNominationCatalog, loadPublicFeeConfig } from "../lib/challenge/catalog";
import { loadHorseChallengeProfile } from "../lib/challenge/profile";
import { loadMyBarn } from "../lib/challenge/barn";
import { isUuid } from "../middleware/stable";
import { priorRaceDate, syncChallengeNight } from "../lib/challenge/sync";
import { lockAndDisburse } from "../lib/challenge/lock";
import { utahToday } from "../lib/appTime";
import {
  listAdminVerifications,
  listMyVerifications,
  reviewOwnershipVerification,
  submitOwnershipVerification,
} from "../lib/challenge/verification";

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
      const period = typeof req.query.period === "string" ? req.query.period : undefined;
      res.json(await loadPoolSummary(quarter, period));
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
      const period = typeof req.query.period === "string" ? req.query.period : undefined;
      const division = typeof req.query.division === "string" ? req.query.division : undefined;
      res.json(await loadLeaderboard(quarter, division, period));
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/config",
  asyncRoute(async (_req, res) => {
    try {
      res.json(await loadPublicFeeConfig());
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/nomination-catalog",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      res.json(await loadNominationCatalog(user.id));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/my-barn",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : typeof req.query.period === "string" ? req.query.period : undefined;
      res.json(await loadMyBarn(user.id, quarter));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/horses/:horseId",
  asyncRoute(async (req, res) => {
    try {
      const horseId = String(req.params.horseId ?? "");
      if (!isUuid(horseId)) {
        res.status(404).json({ error: "That horse was not found.", code: "not_found" });
        return;
      }
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : typeof req.query.period === "string" ? req.query.period : undefined;
      const profile = await loadHorseChallengeProfile(horseId, quarter);
      if (!profile) {
        res.status(404).json({ error: "That horse was not found.", code: "not_found" });
        return;
      }
      res.json(profile);
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/slots",
  asyncRoute(async (_req, res) => {
    try {
      res.json(await loadSlotScarcity());
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/payout-ledger",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : undefined;
      const horseId = typeof req.query.horseId === "string" ? req.query.horseId : undefined;
      res.json(await loadPayoutLedger(user.id, quarter, horseId));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/verifications",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await submitOwnershipVerification(user.id, (req.body ?? {}) as Record<string, unknown>);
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

router.get(
  "/verifications/mine",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      res.json(await listMyVerifications(user.id));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/verifications",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      res.json(await listAdminVerifications(status));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/admin/verifications/:id/review",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await reviewOwnershipVerification(user.id, String(req.params.id ?? ""), (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/nominate",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await nominateChallenge(user.id, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      res.status(result.waitlisted ? 202 : 201).json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/webhook",
  express.raw({ type: () => true, limit: "256kb" }),
  asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signature = String(req.headers["stripe-signature"] ?? "");
    const handled = await handleChallengeStripeEvent(raw, signature);
    if (!handled.ok) {
      res.status(400).json({ error: "Invalid webhook." });
      return;
    }
    res.json({ received: true });
  }),
);

router.post(
  "/cron/equibase-sync",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const raceDate = typeof req.body?.raceDate === "string" ? req.body.raceDate : priorRaceDate(utahToday());
      const source = req.body?.source;
      const period = typeof req.body?.period === "string" ? req.body.period : undefined;
      const quarter = typeof req.body?.quarter === "string" ? req.body.quarter : undefined;
      res.json(await syncChallengeNight({ raceDate, source, period, quarter }));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/quarter/lock-and-disburse",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const quarter = typeof req.body?.quarter === "string" ? req.body.quarter : undefined;
      const result = await lockAndDisburse(quarter);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

export default router;
