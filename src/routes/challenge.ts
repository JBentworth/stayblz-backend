import express, { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { ChallengeUnavailable } from "../lib/challenge/config";
import { loadLeaderboard, loadPoolSummary } from "../lib/challenge/ranking";
import { parseBreedFilter, parseBreedInput } from "../lib/challenge/breed";
import { nominateChallenge, handleChallengeStripeEvent } from "../lib/challenge/payments";
import { loadMySlots, loadSlotScarcity, loadStallionPricingQuote } from "../lib/challenge/slots";
import { loadChallengeActivity } from "../lib/challenge/activity";
import { swapStallionOnSlot, transferStallionSlot } from "../lib/challenge/slotOps";
import { updateChallengeAdminConfig } from "../lib/challenge/adminConfig";
import { parseMaresBred } from "../lib/challenge/waves";
import { loadPayoutLedger } from "../lib/challenge/ledger";
import { loadNominationCatalog, loadPublicFeeConfig } from "../lib/challenge/catalog";
import { challengeReadKey, dropChallengeReads, rememberChallengeRead } from "../lib/challenge/readCache";
import { loadHorseChallengeProfile, resolveHorseChallengeQuarter } from "../lib/challenge/profile";
import { loadMyBarn } from "../lib/challenge/barn";
import { isUuid } from "../middleware/stable";
import { syncChallengeNight } from "../lib/challenge/sync";
import { lockAndDisburse } from "../lib/challenge/lock";
import {
  listAdminVerifications,
  listMyVerifications,
  reviewOwnershipVerification,
  submitOwnershipVerification,
} from "../lib/challenge/verification";
import { visitorAddress } from "../lib/clientAddress";
import { CHALLENGE_ESIGN_JSON_LIMIT, createChallengeSignature, listMySignatures } from "../lib/challenge/signatures";
import { listAdminW9, loadMyW9, reviewChallengeW9, submitChallengeW9 } from "../lib/challenge/w9";
import { requireChallengeAdminConsole } from "../lib/challenge/adminAccess";
import { redactW9Audit, writeChallengeAdminAudit } from "../lib/challenge/adminAudit";
import {
  loadChallengeAdminAuditLog,
  loadChallengeAdminNominations,
  loadChallengeAdminOverview,
  loadChallengeAdminSlots,
} from "../lib/challenge/adminConsole";
import { supabase } from "../lib/supabase";

const router = Router();
const UNAVAILABLE = { error: "The Supreme Q Racing Challenge is unavailable.", code: "challenge_unavailable" };
const esignJson = express.json({ limit: CHALLENGE_ESIGN_JSON_LIMIT });
// CodeQL only recognizes express-rate-limit as a rate limiter on authorized routes.
const adminConsoleLimit = rateLimit({
  windowMs: 10 * 60_000,
  limit: 120,
  standardHeaders: false,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
  },
});

function queryFlag(value: unknown) {
  if (typeof value !== "string") return false;
  const flag = value.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function fail(error: unknown, res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  if (error instanceof ChallengeUnavailable) return !!res.status(503).json(UNAVAILABLE);
  return false;
}

function breedFromQuery(value: unknown) {
  return parseBreedFilter(typeof value === "string" ? value : value == null ? undefined : value);
}

function adminBreedFrom(value: unknown) {
  return parseBreedInput(typeof value === "string" ? value : value == null ? undefined : value);
}

function pageNumber(value: unknown, fallback: number) {
  const n = typeof value === "string" ? Number(value) : typeof value === "number" ? value : fallback;
  return Number.isFinite(n) ? n : fallback;
}

router.get(
  "/pool-summary",
  asyncRoute(async (req, res) => {
    try {
      const quarter = typeof req.query.quarter === "string" ? req.query.quarter : undefined;
      const period = typeof req.query.period === "string" ? req.query.period : undefined;
      const breed = breedFromQuery(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH, TB, or ALL.", code: "invalid_breed" });
        return;
      }
      const started = Date.now();
      const body = await rememberChallengeRead(challengeReadKey("pool-summary", { quarter, period, breed }), () =>
        loadPoolSummary(quarter, period, breed),
      );
      res.set("Server-Timing", `challenge-pool;dur=${Date.now() - started}`);
      res.json(body);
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
      const breed = breedFromQuery(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH, TB, or ALL.", code: "invalid_breed" });
        return;
      }
      res.json(
        await rememberChallengeRead(challengeReadKey("leaderboard", { quarter, period, division, breed }), () =>
          loadLeaderboard(quarter, division, period, breed),
        ),
      );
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
      const started = Date.now();
      const body = await rememberChallengeRead(challengeReadKey("config"), () => loadPublicFeeConfig());
      res.set("Server-Timing", `challenge-config;dur=${Date.now() - started}`);
      res.json(body);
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
      const started = Date.now();
      const body = await rememberChallengeRead(challengeReadKey("my-barn", { userId: user.id, quarter }), () => loadMyBarn(user.id, quarter));
      res.set("Server-Timing", `challenge-barn;dur=${Date.now() - started}`);
      res.json(body);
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
      const optional = queryFlag(req.query.optional);
      const profile = await loadHorseChallengeProfile(horseId, quarter);
      if (!profile) {
        if (optional) {
          res.json({ nominated: false, horseId, quarter: await resolveHorseChallengeQuarter(quarter) });
          return;
        }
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
  "/my-slots",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      res.json(await loadMySlots(user.id));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/slots",
  asyncRoute(async (req, res) => {
    try {
      const breed = breedFromQuery(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH, TB, or ALL.", code: "invalid_breed" });
        return;
      }
      const started = Date.now();
      const body = await rememberChallengeRead(challengeReadKey("slots", { breed }), () => loadSlotScarcity(breed));
      res.set("Server-Timing", `challenge-slots;dur=${Date.now() - started}`);
      res.json(body);
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/pricing-quote",
  asyncRoute(async (req, res) => {
    try {
      const role = typeof req.query.role === "string" ? req.query.role.trim().toLowerCase() : "";
      if (role !== "stallion") {
        res.status(400).json({ error: "role must be stallion.", code: "invalid_role" });
        return;
      }
      const maresBred = parseMaresBred(req.query.maresBred ?? req.query.maresBredPerYear);
      if (maresBred == null) {
        res.status(400).json({ error: "maresBred must be a whole number of 1 or more.", code: "invalid_mares_bred" });
        return;
      }
      res.json(await loadStallionPricingQuote(maresBred));
    } catch (error) {
      if (fail(error, res)) return;
      res.status(503).json(UNAVAILABLE);
    }
  }),
);

router.get(
  "/activity",
  asyncRoute(async (req, res) => {
    try {
      const started = Date.now();
      const body = await rememberChallengeRead(
        challengeReadKey("activity", { breed: typeof req.query.breed === "string" ? req.query.breed : undefined }),
        () => loadChallengeActivity(req.query.breed),
      );
      res.set("Server-Timing", `challenge-activity;dur=${Date.now() - started}`);
      res.json(body);
    } catch (error) {
      const err = error as { status?: number; code?: string; message?: string };
      if (err.status === 400) {
        res.status(400).json({ error: "breed must be QH, TB, or ALL.", code: err.code ?? "invalid_breed" });
        return;
      }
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
      const started = Date.now();
      const body = await rememberChallengeRead(challengeReadKey("payout-ledger", { userId: user.id, quarter, horseId }), () =>
        loadPayoutLedger(user.id, quarter, horseId),
      );
      res.set("Server-Timing", `challenge-ledger;dur=${Date.now() - started}`);
      res.json(body);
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
      const verificationId = String(req.params.id ?? "");
      const before = await supabase.from("challenge_ownership_verifications").select("*").eq("id", verificationId).maybeSingle();
      const result = await reviewOwnershipVerification(user.id, verificationId, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "ownership_review",
        entityType: "ownership_verification",
        entityId: verificationId,
        before: before.data ?? null,
        after: result.verification ?? result,
      });
      dropChallengeReads();
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

function requestMeta(req: AuthenticatedRequest) {
  return {
    ipAddress: visitorAddress(req),
    userAgent: req.get("user-agent") ?? null,
    signerEmail: req.user.email ?? null,
  };
}

router.post(
  "/signatures",
  requireAuth,
  esignJson,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await createChallengeSignature(user.id, (req.body ?? {}) as Record<string, unknown>, requestMeta(req as AuthenticatedRequest));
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
  "/signatures/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      res.json(await listMySignatures(user.id));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/w9",
  requireAuth,
  esignJson,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await submitChallengeW9(user.id, (req.body ?? {}) as Record<string, unknown>, requestMeta(req as AuthenticatedRequest));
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
  "/w9/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      res.json(await loadMyW9(user.id));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/w9",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      res.json(await listAdminW9(status));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/admin/w9/:id/review",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const submissionId = String(req.params.id ?? "");
      const before = await supabase.from("challenge_w9_submissions").select("*").eq("id", submissionId).maybeSingle();
      const result = await reviewChallengeW9(user.id, submissionId, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "w9_review",
        entityType: "w9",
        entityId: submissionId,
        before: redactW9Audit((before.data ?? null) as Record<string, unknown> | null),
        after: redactW9Audit((result.w9 ?? null) as Record<string, unknown> | null),
      });
      dropChallengeReads();
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/slots/:slotId/swap-stallion",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await swapStallionOnSlot(user.id, String(req.params.slotId ?? ""), (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      dropChallengeReads();
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/slots/:slotId/transfer",
  requireAuth,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const result = await transferStallionSlot(user.id, String(req.params.slotId ?? ""), (req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      dropChallengeReads();
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.patch(
  "/admin/config",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const before = await loadPublicFeeConfig();
      const result = await updateChallengeAdminConfig((req.body ?? {}) as Record<string, unknown>);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "config_patch",
        entityType: "challenge_config",
        entityId: "1",
        before,
        after: result,
      });
      dropChallengeReads();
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
      dropChallengeReads();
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
    dropChallengeReads();
    res.json({ received: true });
  }),
);

router.post(
  "/cron/equibase-sync",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const raceDate = typeof req.body?.raceDate === "string" ? req.body.raceDate : undefined;
      const source = req.body?.source;
      const period = typeof req.body?.period === "string" ? req.body.period : undefined;
      const quarter = typeof req.body?.quarter === "string" ? req.body.quarter : undefined;
      const before = await supabase
        .from("challenge_sync_runs")
        .select("id,source,race_date,created_at")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const synced = await syncChallengeNight({ raceDate, source, period, quarter });
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "sync_trigger",
        entityType: "sync_run",
        entityId: typeof synced === "object" && synced && "raceDate" in synced ? String(synced.raceDate) : raceDate ?? null,
        before: before.data ?? null,
        after: synced,
      });
      dropChallengeReads();
      res.json(synced);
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
      const user = (req as AuthenticatedRequest).user;
      const quarter = typeof req.body?.quarter === "string" ? req.body.quarter : undefined;
      const breed = adminBreedFrom(req.body?.breed ?? req.query.breed);
      const before = quarter
        ? await supabase.from("challenge_quarter_locks").select("*").eq("quarter_id", quarter).maybeSingle()
        : { data: null };
      const result = await lockAndDisburse(quarter);
      if ("error" in result) {
        res.status(Number(result.status)).json({ error: result.error, code: result.code });
        return;
      }
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "lock_and_disburse",
        entityType: "quarter_lock",
        entityId: result.quarter ?? quarter ?? null,
        breed: breed ?? null,
        before: before.data ?? null,
        after: result,
      });
      dropChallengeReads();
      res.json(result);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/overview",
  adminConsoleLimit,
  requireChallengeAdminConsole,
  asyncRoute(async (req, res) => {
    try {
      const breed = adminBreedFrom(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH or TB.", code: "invalid_breed" });
        return;
      }
      res.json(await loadChallengeAdminOverview(breed));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/slots",
  adminConsoleLimit,
  requireChallengeAdminConsole,
  asyncRoute(async (req, res) => {
    try {
      const breed = adminBreedFrom(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH or TB.", code: "invalid_breed" });
        return;
      }
      res.json(await loadChallengeAdminSlots(breed));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/nominations",
  adminConsoleLimit,
  requireChallengeAdminConsole,
  asyncRoute(async (req, res) => {
    try {
      const breed = adminBreedFrom(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH or TB.", code: "invalid_breed" });
        return;
      }
      res.json(
        await loadChallengeAdminNominations(breed, {
          crop: typeof req.query.crop === "string" ? req.query.crop : typeof req.query.foalYear === "string" ? req.query.foalYear : undefined,
          stage: typeof req.query.stage === "string" ? req.query.stage : typeof req.query.ageCategory === "string" ? req.query.ageCategory : undefined,
          paymentStatus: typeof req.query.paymentStatus === "string" ? req.query.paymentStatus : undefined,
          status: typeof req.query.status === "string" ? req.query.status : undefined,
        }),
      );
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/admin/audit-log",
  adminConsoleLimit,
  requireChallengeAdminConsole,
  asyncRoute(async (req, res) => {
    try {
      const breed = adminBreedFrom(req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH or TB.", code: "invalid_breed" });
        return;
      }
      res.json(
        await loadChallengeAdminAuditLog({
          breed,
          page: pageNumber(req.query.page, 1),
          pageSize: pageNumber(req.query.pageSize, 50),
        }),
      );
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/admin/sync/run",
  adminConsoleLimit,
  requireChallengeAdminConsole,
  asyncRoute(async (req, res) => {
    try {
      const user = (req as AuthenticatedRequest).user;
      const breed = adminBreedFrom(req.body?.breed ?? req.query.breed);
      if (!breed) {
        res.status(400).json({ error: "breed must be QH or TB.", code: "invalid_breed" });
        return;
      }
      const raceDate = typeof req.body?.raceDate === "string" ? req.body.raceDate : undefined;
      const source = req.body?.source;
      const period = typeof req.body?.period === "string" ? req.body.period : undefined;
      const quarter = typeof req.body?.quarter === "string" ? req.body.quarter : undefined;
      const before = await supabase
        .from("challenge_sync_runs")
        .select("id,source,race_date,created_at")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const synced = await syncChallengeNight({ raceDate, source, period, quarter });
      await writeChallengeAdminAudit({
        actorUserId: user.id,
        action: "sync_trigger",
        entityType: "sync_run",
        entityId: typeof synced === "object" && synced && "raceDate" in synced ? String(synced.raceDate) : raceDate ?? null,
        breed,
        before: before.data ?? null,
        after: synced,
      });
      dropChallengeReads();
      res.json({ breed, ...synced });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

export default router;
