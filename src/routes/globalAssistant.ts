/**
 * Global Stayblz AI assistant. Signed-in beta routes. Free during beta:
 * no payment-method check and no billing_unavailable gate.
 * Mounted at /api/ai/assistant before the Stayblz AI workflow router.
 */
import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid, omittedStableId, readOptionalStableId } from "../middleware/stable";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import {
  endAssistantSse,
  isAssistantStreamAborted,
  prepareAssistantSse,
  startAssistantSseKeepalive,
  stripAssistantMarkdownFences,
  watchAssistantClientClose,
  writeAssistantSse,
} from "../lib/globalAssistantStream";
import { assistantRequestDeadlineMs, assistantSseKeepaliveMs } from "../lib/globalAssistantTimeouts";
import {
  cancelGlobalAssistantAction,
  confirmGlobalAssistantAction,
  createReminder,
  deleteReminder,
  listKnowledge,
  listReminders,
  patchReminder,
  forgetAssistantProactive,
  loadProactiveAssistant,
  reviewKnowledge,
  runGlobalChat,
  saveFeedback,
} from "../lib/globalAssistant";
import { ASSISTANT_CHAT_JSON_LIMIT, parseAssistantAttachments } from "../lib/globalAssistantVision";
import {
  SPEECH_TEXT_MAX,
  speechRequestTimeoutMs,
  speechUnavailableBody,
  stripSpeechMarkdown,
  synthesizeAssistantSpeech,
} from "../lib/assistantSpeech";
import { AI_BUDGET_CODE, AI_BUDGET_MESSAGE, takeAiDailyBudget } from "../lib/aiSpendGuard";

const router = Router();
router.use(requireAuth);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const chatLimit = authLimit("global-assistant-chat", 60, 10 * 60_000, (req) => me(req)?.id ?? null);
const writeLimit = authLimit("global-assistant-write", 40, 10 * 60_000, (req) => me(req)?.id ?? null);
const speechLimit = authLimit("global-assistant-speech", 40, 10 * 60_000, (req) => me(req)?.id ?? null);
const assistantChatJson = express.json({ limit: ASSISTANT_CHAT_JSON_LIMIT });

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[global-assistant] request failed");
  return res.status(503).json({ error: "Stayblz assistant isn't ready yet.", code: "assistant_unavailable" });
}

function pageContextRecord(req: Request) {
  const pageContext = req.body?.pageContext;
  return pageContext && typeof pageContext === "object" ? (pageContext as Record<string, unknown>) : null;
}

function pageContextStableId(req: Request) {
  const pageContext = pageContextRecord(req);
  if (!pageContext) return null;
  for (const value of [pageContext.stableId, pageContext.stable_id, pageContext.stable]) {
    if (omittedStableId(value)) continue;
    if (isUuid(value)) return value;
  }
  return null;
}

function stableOf(req: Request) {
  return readOptionalStableId(req) ?? pageContextStableId(req);
}

function chatRequest(req: Request) {
  const conversationId =
    typeof req.body?.threadId === "string"
      ? req.body.threadId
      : typeof req.body?.conversationId === "string"
        ? req.body.conversationId
        : typeof req.body?.conversation_id === "string"
          ? req.body.conversation_id
          : null;
  const pageContext = pageContextRecord(req);
  return {
    conversationId,
    threadId: conversationId && isUuid(conversationId) ? conversationId : null,
    message: typeof req.body?.message === "string" ? req.body.message : "",
    route: req.body?.route ?? req.body?.pathname ?? pageContext?.route ?? pageContext?.pathname,
    history: req.body?.history,
    pageContext: req.body?.pageContext,
    stableId: stableOf(req),
    attachments: parseAssistantAttachments(req.body?.attachments),
    liveVision: req.body?.liveVision === true,
    voiceMode: req.body?.voiceMode === true,
  };
}

function streamErrorPayload(error: unknown) {
  if (error instanceof BillingError) return billingErrorJson(error);
  console.error("[global-assistant] request failed");
  return { error: "Stayblz assistant isn't ready yet.", code: "assistant_unavailable" };
}

const ASSISTANT_TIMEOUT_REPLY = "Stayblz AI took too long. Please tap Retry.";

function isAbortLike(error: unknown) {
  return isAssistantStreamAborted(error) || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

async function runChatWithDeadline<T>(work: (signal: AbortSignal) => Promise<T>, abort: AbortController, deadlineMs: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(Object.assign(new Error("assistant_timeout"), { name: "TimeoutError", code: "assistant_timeout" }));
    }, deadlineMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(abort.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

router.post(
  "/speech",
  speechLimit,
  asyncRoute(async (req, res) => {
    const raw =
      typeof req.body?.text === "string"
        ? req.body.text
        : typeof req.body?.message === "string"
          ? req.body.message
          : typeof req.body?.reply === "string"
            ? req.body.reply
            : "";
    const spoken = stripSpeechMarkdown(raw).slice(0, SPEECH_TEXT_MAX);
    if (!spoken) {
      res.status(400).json({ error: "Type or paste the words to speak.", code: "speech_text_required" });
      return;
    }
    const timeoutMs = speechRequestTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    const budget = takeAiDailyBudget(me(req).id);
    if (!budget.ok) {
      res.status(429).json({ error: AI_BUDGET_MESSAGE, code: AI_BUDGET_CODE });
      return;
    }
    try {
      const audio = await Promise.race([
        synthesizeAssistantSpeech(spoken, timeoutMs),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (!audio) {
        if (!res.headersSent) res.status(503).json(speechUnavailableBody());
        return;
      }
      res.set("Content-Type", audio.contentType);
      res.set("Cache-Control", "no-store");
      res.send(audio.bytes);
    } catch {
      if (!res.headersSent) res.status(503).json(speechUnavailableBody());
    } finally {
      if (timer) clearTimeout(timer);
    }
  }),
);

router.post(
  "/chat",
  chatLimit,
  assistantChatJson,
  asyncRoute(async (req, res) => {
    const abort = new AbortController();
    try {
      const input = chatRequest(req);
      const turn = await runChatWithDeadline(
        (signal) =>
          runGlobalChat({
            user: me(req),
            message: input.message,
            route: input.route,
            threadId: input.threadId,
            conversationId: input.conversationId,
            history: input.history,
            pageContext: input.pageContext,
            stableId: input.stableId,
            attachments: input.attachments,
            liveVision: input.liveVision,
            voiceMode: input.voiceMode,
            stream: { signal },
          }),
        abort,
        assistantRequestDeadlineMs(),
      );
      if (turn.reminder) forgetAssistantProactive(me(req).id);
      const reply = stripAssistantMarkdownFences(turn.reply ?? "") || turn.reply;
      res.json(reply !== turn.reply ? { ...turn, reply } : turn);
    } catch (error) {
      if ((error instanceof Error && error.name === "TimeoutError") || abort.signal.aborted) {
        return res.status(504).json({ error: ASSISTANT_TIMEOUT_REPLY, code: "assistant_timeout", unanswered: true });
      }
      fail(res, error);
    }
  }),
);

router.post(
  "/chat/stream",
  chatLimit,
  assistantChatJson,
  asyncRoute(async (req, res) => {
    const abort = new AbortController();
    let timedOut = false;
    const deadlineMs = assistantRequestDeadlineMs();
    const deadline = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, deadlineMs);
    const stopWatching = watchAssistantClientClose(res, () => abort.abort());
    prepareAssistantSse(req, res);
    writeAssistantSse(res, "status", { phase: "thinking" });
    const stopKeepalive = startAssistantSseKeepalive(res, assistantSseKeepaliveMs());
    const finishTimeout = (conversationId: string | null) => {
      writeAssistantSse(res, "error", { error: ASSISTANT_TIMEOUT_REPLY, code: "assistant_timeout" });
      writeAssistantSse(res, "done", {
        reply: ASSISTANT_TIMEOUT_REPLY,
        unanswered: true,
        conversationId,
      });
    };
    try {
      const input = chatRequest(req);
      const turn = await runChatWithDeadline(
        (signal) =>
          runGlobalChat({
            user: me(req),
            message: input.message,
            route: input.route,
            threadId: input.threadId,
            conversationId: input.conversationId,
            history: input.history,
            pageContext: input.pageContext,
            stableId: input.stableId,
            attachments: input.attachments,
            liveVision: input.liveVision,
            voiceMode: input.voiceMode,
            stream: {
              signal,
              onStatus: (status) => {
                if (!abort.signal.aborted) writeAssistantSse(res, "status", status);
              },
              onDelta: (text) => {
                if (abort.signal.aborted) return;
                const clean = stripAssistantMarkdownFences(text);
                if (clean) writeAssistantSse(res, "delta", { text: clean });
              },
            },
          }),
        abort,
        deadlineMs,
      );
      if (timedOut) {
        stopKeepalive();
        finishTimeout(input.conversationId);
        return;
      }
      if (abort.signal.aborted) return;
      if (turn.reminder) forgetAssistantProactive(me(req).id);
      const reply = stripAssistantMarkdownFences(turn.reply ?? "").trim()
        ? stripAssistantMarkdownFences(turn.reply ?? "")
        : "Stayblz AI couldn't finish that. Please tap Retry.";
      stopKeepalive();
      if (!stripAssistantMarkdownFences(turn.reply ?? "").trim()) writeAssistantSse(res, "error", { error: reply, code: "assistant_empty" });
      writeAssistantSse(res, "done", {
        ...turn,
        reply,
        conversationId: turn.threadId ?? input.conversationId,
      });
    } catch (error) {
      stopKeepalive();
      if (timedOut || (error instanceof Error && error.name === "TimeoutError")) {
        finishTimeout(null);
        return;
      }
      if (isAbortLike(error) || abort.signal.aborted) return;
      writeAssistantSse(res, "error", streamErrorPayload(error));
      if (!(error instanceof BillingError)) {
        writeAssistantSse(res, "done", {
          reply: "Stayblz assistant isn't ready yet.",
          unanswered: true,
          conversationId: null,
        });
      }
    } finally {
      clearTimeout(deadline);
      stopKeepalive();
      stopWatching();
      endAssistantSse(res);
    }
  }),
);

router.get(
  "/proactive",
  asyncRoute(async (req, res) => {
    try {
      const started = Date.now();
      const body = await loadProactiveAssistant(me(req), stableOf(req));
      res.set("Server-Timing", `assistant-proactive;dur=${Date.now() - started}`);
      res.json(body);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/reminders",
  asyncRoute(async (req, res) => {
    try {
      res.json(await listReminders(me(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/reminders",
  writeLimit,
  asyncRoute(async (req, res) => {
    try {
      const saved = await createReminder(me(req).id, (req.body ?? {}) as Record<string, unknown>);
      forgetAssistantProactive(me(req).id);
      res.status(saved.migrationPending ? 200 : 201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.patch(
  "/reminders/:id",
  writeLimit,
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That reminder wasn't found.", code: "not_found" });
        return;
      }
      const saved = await patchReminder(me(req).id, req.params.id, (req.body ?? {}) as Record<string, unknown>);
      forgetAssistantProactive(me(req).id);
      res.json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.delete(
  "/reminders/:id",
  writeLimit,
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That reminder wasn't found.", code: "not_found" });
        return;
      }
      const saved = await deleteReminder(me(req).id, req.params.id);
      forgetAssistantProactive(me(req).id);
      res.json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/feedback",
  writeLimit,
  asyncRoute(async (req, res) => {
    try {
      res.json(await saveFeedback(me(req), (req.body ?? {}) as Record<string, unknown>));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/confirm",
  chatLimit,
  asyncRoute(async (req, res) => {
    try {
      const actionId = typeof req.body?.id === "string" ? req.body.id : typeof req.body?.actionId === "string" ? req.body.actionId : "";
      if (!isUuid(actionId)) {
        res.status(404).json({ error: "That confirm card wasn't found.", code: "not_found" });
        return;
      }
      const meta = { ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null };
      res.json(await confirmGlobalAssistantAction(me(req), actionId, stableOf(req), meta));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/actions/:id/confirm",
  chatLimit,
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That confirm card wasn't found.", code: "not_found" });
        return;
      }
      const meta = { ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null };
      res.json(await confirmGlobalAssistantAction(me(req), req.params.id, stableOf(req), meta));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/actions/:id/cancel",
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That confirm card wasn't found.", code: "not_found" });
        return;
      }
      res.json(await cancelGlobalAssistantAction(me(req), req.params.id, stableOf(req)));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get(
  "/admin/knowledge",
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "draft";
      res.json(await listKnowledge(status));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.patch(
  "/admin/knowledge/:id",
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    try {
      if (!isUuid(req.params.id)) {
        res.status(404).json({ error: "That knowledge entry wasn't found.", code: "not_found" });
        return;
      }
      res.json(await reviewKnowledge(me(req).id, req.params.id, (req.body ?? {}) as Record<string, unknown>));
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
