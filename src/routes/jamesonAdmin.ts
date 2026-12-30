import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { jamesonOn } from "../lib/features";
import {
  ensureProductFeedbackChannel,
  listChannels,
  listFeedback,
  postFeedbackUpdate,
  updateFeedbackStatus,
} from "../lib/jameson";

const router = Router();
router.use(requireAuth, requireRole("admin"));
router.use((_req, res, next) => {
  if (!jamesonOn()) return res.status(404).json({ error: "Jameson is off.", code: "jameson_off" });
  next();
});

router.get(
  "/feedback",
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const result = await listFeedback(status);
    if (!result.ok) return res.status(result.status).json(result.body);
    res.json({ items: result.items });
  }),
);

router.get(
  "/channels",
  asyncRoute(async (_req, res) => {
    const result = await listChannels();
    if (!result.ok) return res.status(result.status).json(result.body);
    res.json({ channels: result.channels });
  }),
);

router.patch(
  "/feedback/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That feedback item was not found." });
    const result = await updateFeedbackStatus(req.params.id, String(req.body?.status ?? ""));
    if (!result.ok) return res.status(result.status).json(result.body);
    res.json({ item: result.item });
  }),
);

router.post(
  "/feedback/:id/post-update",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That feedback item was not found." });
    const user = (req as AuthenticatedRequest).user;
    const result = await postFeedbackUpdate({
      id: req.params.id,
      body: typeof req.body?.body === "string" ? req.body.body : "",
      confirm: req.body?.confirm === true,
      actorId: user.id,
    });
    if (!result.ok) return res.status(result.status).json(result.body);
    res.json({ item: result.item, message: result.message });
  }),
);

router.post(
  "/product-feedback-channel",
  asyncRoute(async (req, res) => {
    const user = (req as AuthenticatedRequest).user;
    const result = await ensureProductFeedbackChannel({ id: user.id, displayName: user.displayName });
    if (!result.ok) return res.status(result.status).json(result.body);
    res.status(201).json(result.channel);
  }),
);

export default router;
