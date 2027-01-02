/**
 * Barn Watch Web Push subscriptions for the signed-in account.
 * Hidden unless FEATURE_BARN_WATCH is exactly "on".
 */
import { Router, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { barnWatchOn, pendingInvitesForUser, watchInviteStatus } from "../lib/barnWatch";
import { listWatchableBarns } from "../lib/barnWatchBarns";
import { peekAccount } from "../lib/accounts";
import { supabase } from "../lib/supabase";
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
  if (req.path !== "/push-subscriptions" && req.path !== "/barn-watch/invites" && req.path !== "/barn-watch/barns") {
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

router.get(
  "/barn-watch/invites",
  requireAuth,
  asyncRoute(async (req, res) => {
    const userId = (req as AuthenticatedRequest).user.id;
    const invites = await pendingInvitesForUser(userId);
    const rows = [];
    for (const invite of invites) {
      const { data } = await supabase.from("member_stables").select("name").eq("id", invite.barnId).maybeSingle();
      const inviter = await peekAccount(invite.invitedBy);
      rows.push({
        id: invite.id,
        barnId: invite.barnId,
        barnName: typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn",
        inviterName: inviter ? `${inviter.first_name} ${inviter.last_name}`.trim() || "A barn owner" : "A barn owner",
        status: watchInviteStatus(invite),
        createdAt: invite.createdAt,
        expiresAt: invite.expiresAt,
        acceptPath: `/api/barns/watch-invites/id/${invite.id}/accept`,
        declinePath: `/api/barns/watch-invites/id/${invite.id}/decline`,
      });
    }
    res.json({ invites: rows });
  }),
);

router.get(
  "/barn-watch/barns",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barns = await listWatchableBarns((req as AuthenticatedRequest).user);
    res.json({ barns });
  }),
);

export default router;
