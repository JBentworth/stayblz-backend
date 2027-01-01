/**
 * Barn Watch Web Push subscriptions for the signed-in account.
 * Hidden unless FEATURE_BARN_WATCH is exactly "on".
 */
import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { barnWatchOn } from "../lib/barnWatch";
import {
  barnWatchVapid,
  parsePushSubscription,
  removeBarnWatchPush,
  saveBarnWatchPush,
} from "../lib/barnWatchPush";

const router = Router();

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

router.use((req, res, next) => {
  if (req.path !== "/push-subscriptions") {
    next();
    return;
  }
  if (!barnWatchOn()) {
    hidden(res);
    return;
  }
  next();
});

router.post(
  "/push-subscriptions",
  requireAuth,
  asyncRoute(async (req, res) => {
    const sub = parsePushSubscription(req.body);
    if (!sub) {
      res.status(400).json({ error: "Send a Web Push subscription.", code: "barn_watch_push_invalid" });
      return;
    }
    saveBarnWatchPush((req as AuthenticatedRequest).user.id, sub);
    res.status(201).json({
      ok: true,
      endpoint: sub.endpoint,
      vapidPublicKey: barnWatchVapid()?.publicKey ?? null,
    });
  }),
);

router.delete(
  "/push-subscriptions",
  requireAuth,
  asyncRoute(async (req, res) => {
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
    if (!endpoint) {
      res.status(400).json({ error: "Send the subscription endpoint.", code: "barn_watch_push_invalid" });
      return;
    }
    const removed = removeBarnWatchPush((req as AuthenticatedRequest).user.id, endpoint);
    res.json({ ok: true, removed });
  }),
);

export default router;
