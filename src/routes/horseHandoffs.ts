/**
 * Multi-horse handoff V1 routes.
 * Signed-in owner:  /api/horse-handoffs (list, create, resend, cancel, return strategy)
 * Recipient care:   /api/horse-handoffs/care, /api/horse-handoffs/:id/horses/:horseId[...]
 * Public claim:     /api/public/handoffs/:token (preview, accept, decline, photo)
 * Missing migration -> 503 { code: "schema_pending" }.
 */
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { optionalAuth, requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { forgetUserKey, rememberUser } from "../lib/userCache";
import {
  HandoffError,
  acceptHandoff,
  cancelHandoff,
  careHorseDetail,
  carePhoto,
  createHandoff,
  declineHandoff,
  isSchemaPending,
  listCare,
  listSent,
  previewHandoff,
  publicPhoto,
  resendHandoff,
  returnHorse,
  schemaPendingBody,
  setReturnStrategy,
} from "../lib/horseHandoffs";

const me = (req: Request) => (req as AuthenticatedRequest).user;

function fail(res: Response, error: unknown, what: string) {
  if (error instanceof HandoffError) {
    const own: HandoffError = error;
    res.status(own.status).json({ error: own.message, code: own.code });
    return;
  }
  if (isSchemaPending(error)) {
    res.status(503).json(schemaPendingBody);
    return;
  }
  console.error(`[horse-handoff] ${what} failed`, error instanceof Error ? error.message : error);
  res.status(503).json({ error: "Horse handoffs are busy. Try again in a moment.", code: "handoffs_unavailable" });
}

function sendImage(res: Response, image: { body: Buffer; type: string } | null) {
  if (!image) {
    res.status(404).json({ error: "That photo wasn't found." });
    return;
  }
  res.setHeader("Content-Type", /^image\/(jpeg|png|webp|gif)$/.test(image.type) ? image.type : "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=600");
  res.setHeader("Content-Length", String(image.body.length));
  res.end(image.body);
}

const router = Router();
router.use(requireAuth);
const sendLimit = authLimit("horse-handoff-send", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

const handoffListCache = new Map<string, { at: number; handoffs: unknown }>();

router.get("/", asyncRoute(async (req, res) => {
  const userId = me(req).id;
  const cached = handoffListCache.get(userId);
  try {
    const handoffs = await Promise.race([
      rememberUser(userId, "horse-handoffs", () => listSent(userId)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    if (handoffs) {
      handoffListCache.set(userId, { at: Date.now(), handoffs });
      res.json({ handoffs });
      return;
    }
    if (cached) {
      res.json({ handoffs: cached.handoffs, stale: true });
      return;
    }
    res.json({ handoffs: [], stale: true });
  } catch (error) {
    if (isSchemaPending(error)) {
      fail(res, error, "list");
      return;
    }
    try {
      const handoffs = await listSent(userId);
      handoffListCache.set(userId, { at: Date.now(), handoffs });
      res.json({ handoffs });
    } catch (retryError) {
      if (cached && !isSchemaPending(retryError)) {
        res.json({ handoffs: cached.handoffs, stale: true });
        return;
      }
      fail(res, retryError, "list");
    }
  }
}));

router.post("/", sendLimit, asyncRoute(async (req, res) => {
  try {
    const created = await createHandoff(me(req).id, (req.body ?? {}) as Record<string, unknown>, req.get("idempotency-key"));
    forgetUserKey(me(req).id, "horse-handoffs");
    res.status(created.deduplicated ? 200 : 201).json(created);
  } catch (error) {
    fail(res, error, "create");
  }
}));

router.get("/care", asyncRoute(async (req, res) => {
  try {
    res.json({ handoffs: await rememberUser(me(req).id, "horse-handoffs-care", () => listCare(me(req).id)) });
  } catch (error) {
    fail(res, error, "care list");
  }
}));

router.post("/:id/resend", sendLimit, asyncRoute(async (req, res) => {
  try {
    const handoff = await resendHandoff(me(req).id, String(req.params.id));
    forgetUserKey(me(req).id, "horse-handoffs");
    res.json({ handoff });
  } catch (error) {
    fail(res, error, "resend");
  }
}));

router.post("/:id/cancel", asyncRoute(async (req, res) => {
  try {
    const handoff = await cancelHandoff(me(req).id, String(req.params.id));
    forgetUserKey(me(req).id, "horse-handoffs");
    res.json({ handoff });
  } catch (error) {
    fail(res, error, "cancel");
  }
}));

router.get("/:id/horses/:horseId", asyncRoute(async (req, res) => {
  try {
    res.json(await careHorseDetail(me(req).id, String(req.params.id), String(req.params.horseId)));
  } catch (error) {
    fail(res, error, "care detail");
  }
}));

router.get("/:id/horses/:horseId/photos/:imageId", asyncRoute(async (req, res) => {
  try {
    sendImage(res, await carePhoto(me(req).id, String(req.params.id), String(req.params.horseId), String(req.params.imageId)));
  } catch (error) {
    fail(res, error, "care photo");
  }
}));

router.post("/:id/horses/:horseId/return", asyncRoute(async (req, res) => {
  try {
    const body = await returnHorse(me(req).id, String(req.params.id), String(req.params.horseId));
    forgetUserKey(me(req).id, "horse-handoffs");
    forgetUserKey(me(req).id, "horse-handoffs-care");
    res.json(body);
  } catch (error) {
    fail(res, error, "return");
  }
}));

router.patch("/:id/horses/:horseId/strategy", asyncRoute(async (req, res) => {
  try {
    const handoff = await setReturnStrategy(me(req).id, String(req.params.id), String(req.params.horseId), (req.body ?? {}) as Record<string, unknown>);
    forgetUserKey(me(req).id, "horse-handoffs");
    forgetUserKey(me(req).id, "horse-handoffs-care");
    res.json({ handoff });
  } catch (error) {
    fail(res, error, "strategy");
  }
}));

export const publicHandoffRoutes = Router();
const lookupLimit = authLimit("horse-handoff-lookup", 60, 10 * 60_000);
const acceptLimit = authLimit("horse-handoff-accept", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
// CodeQL only recognizes express-rate-limit as a rate limiter, so the public preview (which reads the
// optional session) also carries this one. Same 60 per 10 minutes per visitor as lookupLimit.
const previewLimit = rateLimit({
  windowMs: 10 * 60_000,
  limit: 60,
  standardHeaders: false,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
  },
});

publicHandoffRoutes.get("/:token", lookupLimit, previewLimit, optionalAuth, asyncRoute(async (req, res) => {
  try {
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? null;
    res.json(await previewHandoff(req.params.token, viewer));
  } catch (error) {
    fail(res, error, "preview");
  }
}));

publicHandoffRoutes.get("/:token/horses/:horseId/photo", lookupLimit, asyncRoute(async (req, res) => {
  try {
    sendImage(res, await publicPhoto(req.params.token, String(req.params.horseId)));
  } catch (error) {
    fail(res, error, "public photo");
  }
}));

publicHandoffRoutes.post("/:token/accept", requireAuth, acceptLimit, asyncRoute(async (req, res) => {
  try {
    const body = await acceptHandoff(me(req).id, req.params.token);
    forgetUserKey(me(req).id, "horse-handoffs-care");
    res.json(body);
  } catch (error) {
    fail(res, error, "accept");
  }
}));

publicHandoffRoutes.post("/:token/decline", requireAuth, acceptLimit, asyncRoute(async (req, res) => {
  try {
    const body = await declineHandoff(me(req).id, req.params.token);
    forgetUserKey(me(req).id, "horse-handoffs-care");
    res.json(body);
  } catch (error) {
    fail(res, error, "decline");
  }
}));

export default router;
