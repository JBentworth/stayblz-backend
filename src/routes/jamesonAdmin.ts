import { Router } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import {
  JAMESON_SCHEMA_PENDING,
  listJamesonChannels,
  listJamesonFeedback,
  loadGroupConversation,
  setJameson,
} from "../lib/jameson";
import type { ChatKind } from "../lib/jameson";
import { bumpChat } from "../lib/chatLive";

const router = Router();
router.use(requireAuth, requireRole("admin"));

router.get(
  "/feedback",
  asyncRoute(async (req, res) => {
    const limit = Number(req.query.limit);
    const listed = await listJamesonFeedback(Number.isFinite(limit) ? limit : 100);
    if (listed.pending) return res.status(503).json(JAMESON_SCHEMA_PENDING);
    res.json({ items: listed.items });
  }),
);

router.get(
  "/channels",
  asyncRoute(async (_req, res) => {
    const listed = await listJamesonChannels();
    if (listed.pending) return res.status(503).json(JAMESON_SCHEMA_PENDING);
    res.json({ channels: listed.channels });
  }),
);

router.post(
  "/channels",
  asyncRoute(async (req, res) => {
    const kind = req.body?.kind === "team" ? "team" : req.body?.kind === "personal" ? "personal" : null;
    const conversationId = req.body?.conversationId;
    const enabled = req.body?.enabled;
    if (!kind || !isUuid(conversationId) || typeof enabled !== "boolean") {
      return res.status(400).json({ error: "Choose a group chat and whether Jameson is on." });
    }
    const conversation = await loadGroupConversation(kind as ChatKind, conversationId);
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });
    if (conversation.kind !== "group") return res.status(400).json({ error: "Jameson works in group chats." });
    const saved = await setJameson({
      kind: kind as ChatKind,
      conversationId,
      enabled,
      actorId: (req as AuthenticatedRequest).user.id,
    });
    if ("pending" in saved) return res.status(503).json(JAMESON_SCHEMA_PENDING);
    bumpChat(kind as ChatKind, conversationId);
    res.json({
      channel: {
        kind,
        conversationId,
        title: conversation.title,
        enabled: saved.enabled,
      },
    });
  }),
);

export default router;
