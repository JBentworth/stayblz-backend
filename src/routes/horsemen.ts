import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { horsemenHubOn } from "../lib/features";
import {
  addAnnouncement,
  addEvent,
  addPoll,
  addPost,
  browseInventory,
  createGroup,
  decideRequest,
  horsemenSchemaReady,
  hubFor,
  joinGroup,
  leaveGroup,
  listGroups,
  markDues,
  myHorsesForHub,
  readGroup,
  saveDues,
  startCall,
  saveListing,
  schemaPending,
  setMemberRole,
  votePoll,
} from "../lib/horsemen";

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => {
  if (!horsemenHubOn()) return res.status(404).json({ error: "Horsemen's Hub is off.", code: "horsemen_off" });
  next();
});
router.use(async (_req, res, next) => {
  if (await horsemenSchemaReady()) return next();
  res.status(503).json(schemaPending());
});

const user = (req: any) => (req as AuthenticatedRequest).user;
const fail = (res: any, error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  if (/horsemen_|schema cache|does not exist/i.test(message)) return res.status(503).json(schemaPending());
  return res.status(503).json({ error: "Horsemen's Hub is busy right now. Try again." });
};

router.get(
  "/hub",
  asyncRoute(async (req, res) => {
    try {
      res.json(await hubFor(user(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/groups",
  asyncRoute(async (req, res) => {
    try {
      res.json(await listGroups(user(req).id, req.query as Record<string, unknown>));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups",
  asyncRoute(async (req, res) => {
    try {
      const result = await createGroup(user(req), req.body ?? {});
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/groups/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await readGroup(user(req).id, req.params.id);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/join",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await joinGroup(user(req), req.params.id);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/leave",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await leaveGroup(user(req), req.params.id);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/requests/:userId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.userId)) return res.status(404).json({ error: "Request not found." });
    try {
      const result = await decideRequest(user(req).id, req.params.id, req.params.userId, req.body?.accept !== false, user(req).displayName);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/members/:userId/role",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.userId)) return res.status(404).json({ error: "Member not found." });
    try {
      const result = await setMemberRole(user(req).id, req.params.id, req.params.userId, req.body?.role);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/posts",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await addPost(user(req).id, req.params.id, req.body?.body);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/events",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await addEvent(user(req).id, req.params.id, req.body ?? {});
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/polls",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await addPoll(user(req).id, req.params.id, req.body ?? {});
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/polls/:pollId/vote",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.pollId)) return res.status(404).json({ error: "Poll not found." });
    try {
      const result = await votePoll(user(req).id, req.params.id, req.params.pollId, req.body?.optionId);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/inventory/browse",
  asyncRoute(async (req, res) => {
    try {
      res.json(await browseInventory(user(req).id, req.query as Record<string, unknown>));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/inventory",
  asyncRoute(async (req, res) => {
    try {
      res.json(await myHorsesForHub(user(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/announcements",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await addAnnouncement(user(req).id, req.params.id, req.body?.body);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/groups/:id/dues",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await saveDues(user(req).id, req.params.id, req.body ?? {});
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/dues/:userId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.userId)) return res.status(404).json({ error: "Member not found." });
    try {
      const result = await markDues(user(req).id, req.params.id, req.params.userId, req.body?.paid !== false, req.body?.note);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/groups/:id/call",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Group not found." });
    try {
      const result = await startCall(user(req).id, req.params.id);
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/inventory",
  asyncRoute(async (req, res) => {
    try {
      const result = await saveListing(user(req).id, req.body ?? {});
      res.status(result.status).json(result.body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
