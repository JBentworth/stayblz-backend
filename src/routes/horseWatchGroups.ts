/**
 * Private horse watch groups.
 * Signed in: /api/watch-groups
 * Public invite preview: /api/public/watch-groups/:token
 * Missing migration -> 503 schema_pending.
 */
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import {
  WatchGroupError,
  acceptInvite,
  addComment,
  addHorse,
  createGroup,
  deleteGroup,
  getGroup,
  inviteMember,
  isSchemaPending,
  leaveGroup,
  listComments,
  listGroups,
  previewInvite,
  getGroupChat,
  removeHorse,
  removeMember,
  renameGroup,
  revokeInvite,
  rotateInvite,
  schemaPendingBody,
  updateHorse,
} from "../lib/horseWatchGroups";
import { simulateEntry, watchEntrySimulationAllowed } from "../lib/horseWatchAlerts";
import { supabase } from "../lib/supabase";
import { horseWatchGroupsOn } from "../lib/features";

const me = (req: Request) => (req as AuthenticatedRequest).user;

function fail(res: Response, error: unknown, what: string) {
  if (error instanceof WatchGroupError) {
    const own: WatchGroupError = error;
    res.status(own.status).json({ error: own.message, code: own.code });
    return;
  }
  if (isSchemaPending(error)) {
    res.status(503).json(schemaPendingBody);
    return;
  }
  console.error(`[watch-groups] ${what} failed`, error instanceof Error ? error.message : "");
  res.status(503).json({ error: "Horse watch groups are busy. Try again in a moment.", code: "watch_groups_unavailable" });
}

function featureGate(res: Response) {
  if (horseWatchGroupsOn()) return true;
  res.status(404).json({ error: "Horse watch groups are off.", code: "feature_off" });
  return false;
}

const previewLimit = rateLimit({
  windowMs: 10 * 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

const inviteLimit = authLimit("watch-group-invite", 20, 10 * 60_000, (req) => {
  const userId = (req as Partial<AuthenticatedRequest>).user?.id;
  const groupId = String(req.params.id ?? "");
  return userId && groupId ? `${userId}:${groupId}` : null;
});

export const publicWatchGroupRoutes = Router();
publicWatchGroupRoutes.get(
  "/:token",
  previewLimit,
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await previewInvite(String(req.params.token ?? "")));
    } catch (error) {
      fail(res, error, "preview");
    }
  }),
);

const router = Router();
router.use(requireAuth);

router.get(
  "/",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json({ groups: await listGroups(me(req).id) });
    } catch (error) {
      fail(res, error, "list");
    }
  }),
);

router.post(
  "/",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.status(201).json({ group: await createGroup(me(req).id, req.body?.name) });
    } catch (error) {
      fail(res, error, "create");
    }
  }),
);

router.post(
  "/join/:token",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await acceptInvite(me(req).id, String(req.params.token ?? "")));
    } catch (error) {
      fail(res, error, "join");
    }
  }),
);

router.get(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      const sort = typeof req.query.sort === "string" ? req.query.sort : "priority";
      res.json({ group: await getGroup(me(req).id, String(req.params.id), sort) });
    } catch (error) {
      fail(res, error, "get");
    }
  }),
);

router.patch(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json({ group: await renameGroup(me(req).id, String(req.params.id), req.body?.name) });
    } catch (error) {
      fail(res, error, "rename");
    }
  }),
);

router.delete(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await deleteGroup(me(req).id, String(req.params.id)));
    } catch (error) {
      fail(res, error, "delete");
    }
  }),
);

router.post(
  "/:id/invite",
  inviteLimit,
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.status(201).json({ invite: await inviteMember(me(req).id, String(req.params.id), req.body ?? {}) });
    } catch (error) {
      fail(res, error, "invite");
    }
  }),
);

router.delete(
  "/:id/invites/:inviteId",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await revokeInvite(me(req).id, String(req.params.id), String(req.params.inviteId)));
    } catch (error) {
      fail(res, error, "revoke-invite");
    }
  }),
);

router.get(
  "/:id/chat",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json({ chat: await getGroupChat(me(req).id, String(req.params.id)) });
    } catch (error) {
      fail(res, error, "chat");
    }
  }),
);

router.post(
  "/:id/invite-link",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await rotateInvite(me(req).id, String(req.params.id)));
    } catch (error) {
      fail(res, error, "rotate");
    }
  }),
);

router.delete(
  "/:id/members/:userId",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await removeMember(me(req).id, String(req.params.id), String(req.params.userId)));
    } catch (error) {
      fail(res, error, "remove-member");
    }
  }),
);

router.post(
  "/:id/leave",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await leaveGroup(me(req).id, String(req.params.id)));
    } catch (error) {
      fail(res, error, "leave");
    }
  }),
);

router.post(
  "/:id/horses",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.status(201).json({ horse: await addHorse(me(req).id, String(req.params.id), (req.body ?? {}) as Record<string, unknown>) });
    } catch (error) {
      fail(res, error, "add-horse");
    }
  }),
);

router.patch(
  "/:id/horses/:horseId",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json({ horse: await updateHorse(me(req).id, String(req.params.id), String(req.params.horseId), (req.body ?? {}) as Record<string, unknown>) });
    } catch (error) {
      fail(res, error, "update-horse");
    }
  }),
);

router.delete(
  "/:id/horses/:horseId",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json(await removeHorse(me(req).id, String(req.params.id), String(req.params.horseId)));
    } catch (error) {
      fail(res, error, "remove-horse");
    }
  }),
);

router.get(
  "/:id/horses/:horseId/comments",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.json({ comments: await listComments(me(req).id, String(req.params.id), String(req.params.horseId)) });
    } catch (error) {
      fail(res, error, "comments");
    }
  }),
);

router.post(
  "/:id/horses/:horseId/comments",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    try {
      res.status(201).json({
        comment: await addComment(me(req).id, String(req.params.id), String(req.params.horseId), req.body?.body, req.body?.parentId),
      });
    } catch (error) {
      fail(res, error, "comment");
    }
  }),
);

router.post(
  "/:id/horses/:horseId/simulate-entry",
  asyncRoute(async (req, res) => {
    if (!featureGate(res)) return;
    if (!watchEntrySimulationAllowed(me(req).role)) {
      res.status(403).json({ error: "Simulated entries are not available.", code: "simulate_disabled" });
      return;
    }
    try {
      const groupId = String(req.params.id);
      const horseId = String(req.params.horseId);
      const group = await getGroup(me(req).id, groupId);
      if (!isUuid(horseId)) {
        res.status(404).json({ error: "That horse is not in this group.", code: "not_found" });
        return;
      }
      const { data: horse } = await supabase.from("horse_watch_group_horses").select("*").eq("id", horseId).eq("group_id", groupId).maybeSingle();
      if (!horse) {
        res.status(404).json({ error: "That horse is not in this group.", code: "not_found" });
        return;
      }
      const result = await simulateEntry(horse, { id: group.id, name: group.name }, (req.body ?? {}) as Record<string, unknown>);
      res.json({ ok: true, ...result });
    } catch (error) {
      fail(res, error, "simulate");
    }
  }),
);

export default router;
