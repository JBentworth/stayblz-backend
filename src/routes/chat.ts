import express, { Router, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid, type StableRequest } from "../middleware/stable";
import type { AuthenticatedRequest } from "../middleware/auth";
import { supabase } from "../lib/supabase";
import { messageCursor } from "../lib/workspace";
import {
  ALLOWED_TYPES,
  MAX_GROUP_PHOTO_BYTES,
  chatLimits,
  chatStorage,
  safeFileName,
} from "../lib/chatStorage";
import { IMAGE_TYPES } from "../lib/communityStorage";
import { StorageError } from "../lib/r2Storage";
import { peek } from "../lib/streamPeek";
import { Transform } from "node:stream";
import { allow, allowed, isActive, presenceOf, presenceParam, seenAt, setTyping, touch, typers } from "../lib/presence";
import { bumpChat, bumpPeople, bumpTyping, chatVersion, liveParams, membersOf, messageArrived, rememberMembers, waitForChat } from "../lib/chatLive";
import { hasCardNumber, CARD_IN_TEXT } from "../lib/sensitiveText";
import { notifyChat } from "../lib/chatAlerts";
import { rememberUser } from "../lib/userCache";
import { chatPhotoPlaceholder, presentChatList, presentChatPreview, storedChatPath } from "../lib/chatPresent";
import {
  dropChatCache,
  dropMediaCache,
  etagMatches,
  photoEtag,
  readChatCache,
  readMediaCache,
  writeChatCache,
  writeMediaCache,
} from "../lib/chatMediaCache";
import { chatVideoTranscodeOn, mp4FileName, playPath, queueVideoTranscode, withPlayCopies, writeStream } from "../lib/chatVideoTranscode";
import { attachJameson, captureFeedback, isStaffRole, setChannelEnabled } from "../lib/jameson";

/**
 * Stayblz Chat endpoints shared by personal chats (/api/messages) and team chats (/api/team-messages).
 * Every read and write is a checked SQL function (`chat_*`, migrations 202611110001 + 202611120001) that
 * verifies membership itself. RPC arguments are passed in parameter order.
 *
 * No websockets on the free plan: while a chat is open the browser long-polls `GET /:id/updates?since=&v=&wait=`,
 * which answers as soon as anything in the chat changes (lib/chatLive.ts) or after `wait` seconds.
 * "Typing…" and Online / Away / Offline live in server memory (lib/presence.ts), not the database.
 */
export type ChatKind = "personal" | "team";
export const PAGE_SIZE = 50;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const user = (req: Request) => (req as AuthenticatedRequest).user;

export function chatScope(req: Request, kind: ChatKind) {
  return {
    p_kind: kind,
    p_user: user(req).id,
    p_stable: kind === "team" ? (req as StableRequest).stable.id : null,
  };
}

const ERRORS: Record<string, [number, string]> = {
  request_pending: [409, "Accept this message request before you reply or react."],
  blocked: [403, "You can't message this person."],
  invalid_reaction: [400, "Pick one of the reactions shown."],
  invalid_message: [400, "Use 1–4,000 characters and try again."],
  edit_window: [409, "Messages can only be edited for 15 minutes after sending."],
  not_editable: [400, "Only text messages can be edited."],
  pin_limit: [409, "You can pin up to 20. Unpin one first."],
  invalid_folder: [400, "That folder no longer exists."],
  invalid_settings: [400, "Those settings couldn't be saved."],
  not_group: [400, "That only works in group chats."],
  not_admin: [403, "Only the person who created the group can remove people."],
  invalid_participants: [400, "Some of those people can't be added."],
  conversation_full: [409, "Groups can have up to 30 people."],
  invalid_query: [400, "Type at least 2 characters to search."],
  invalid_attachment: [400, "That file can't be sent."],
  invalid_title: [400, "Use 1–120 characters for the group name."],
};

export function chatError(res: Response, error: { message?: string } | null) {
  const reason = error?.message ?? "";
  if (/not_found|not_a_participant/.test(reason))
    return res.status(404).json({ error: "Conversation not found." });
  for (const [code, [status, message]] of Object.entries(ERRORS))
    if (reason.includes(code)) return res.status(status).json({ error: message, code });
  return res.status(503).json({ error: "Chat is busy right now. Wait a moment and try again." });
}

/** One conversation with its newest page of messages (or the page before `before`). */
export async function loadThread(req: Request, kind: ChatKind, id: string, before?: { time: string; id: string } | null) {
  const result = await supabase.rpc("chat_thread", {
    ...chatScope(req, kind),
    p_conversation: id,
    p_before_time: before?.time ?? null,
    p_before_id: before?.id ?? null,
    p_since: null,
    p_limit: PAGE_SIZE,
  });
  if (!result.error && result.data) {
    decorate(kind, user(req).id, result.data);
    await attachJameson(kind, result.data, user(req));
  }
  return result;
}

/** Adds what only the server's memory knows: who's online, who's typing, and the chat's live version. */
function decorate(kind: ChatKind, me: string, data: any, version?: number) {
  const c = data?.conversation;
  if (!c) return;
  allow(kind, c.id, me);
  const list: any[] = Array.isArray(c.members) ? c.members : [];
  if (list.length) rememberMembers(kind, c.id, list.map((m) => m.id));
  const mine = list.find((m) => m.me);
  const share = mine?.showActive !== false;
  for (const m of list) {
    // Presence only between people who both share it ("Show when I'm active" in chat settings).
    const visible = share && m.showActive !== false && !m.me;
    m.presence = visible ? presenceOf(m.id) : null;
    m.active = m.presence === "online";
    m.seenAt = visible ? seenAt(m.id) : null;
    delete m.showActive;
  }
  c.typing = typers(kind, c.id, me);
  // The browser sends this back as `v`, so its next updates request can wait for a change.
  data.v = version ?? chatVersion(kind, c.id);
  data.conversation = presentChatPreview(c) as typeof c;
}

/** Last-sent errors for uploads: per person, 40 files per 10 minutes. */
const uploads = new Map<string, number[]>();
function uploadAllowed(id: string) {
  const now = Date.now();
  const recent = (uploads.get(id) ?? []).filter((t) => now - t < 10 * 60_000);
  if (recent.length >= 40) return false;
  recent.push(now);
  uploads.set(id, recent);
  if (uploads.size > 5000) uploads.delete(uploads.keys().next().value!);
  return true;
}

const mb = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

async function captureAfterSend(req: Request, kind: ChatKind, message: { id?: string; from?: string; body?: string; sentAt?: string; system?: boolean }) {
  try {
    const { data: chat } = await supabase.rpc("chat_get", { ...chatScope(req, kind), p_conversation: req.params.id });
    if (!chat || chat.kind !== "group") return;
    await captureFeedback({
      kind,
      conversationId: req.params.id,
      stableId: kind === "team" ? (req as StableRequest).stable.id : null,
      channelTitle: String(chat.title ?? "Chat"),
      message: {
        id: message.id,
        senderId: user(req).id,
        from: message.from ?? user(req).displayName,
        body: message.body,
        sentAt: message.sentAt,
        system: message.system,
      },
    });
  } catch {
    /* Capture must never fail a customer's send. */
  }
}
const rawPhoto = express.raw({ type: () => true, limit: MAX_GROUP_PHOTO_BYTES });
function rawPhotoOrError(req: Request, res: Response, next: NextFunction) {
  rawPhoto(req, res, (error?: any) => {
    if (error?.type === "entity.too.large")
      return res.status(413).json({ error: "Group photos can be up to 2 MB.", code: "file_too_large" });
    if (error) return next(error);
    next();
  });
}
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];

export function chatRoutes(kind: ChatKind) {
  const router = Router();
  router.use((req, _res, next) => {
    touch(user(req).id, presenceParam(req.query.presence));
    next();
  });
  router.param("id", (req, res, next, id) => {
    if (isUuid(id)) next();
    else res.status(404).json({ error: "Conversation not found." });
  });
  router.param("message", (req, res, next, id) => {
    if (isUuid(id)) next();
    else res.status(404).json({ error: "Message not found." });
  });

  router.get(
    "/",
    asyncRoute(async (req, res) => {
      let rows: any[];
      try {
        const scope = chatScope(req, kind);
        // The stable is part of the key: someone in two stables must never get one stable's chats under the other.
        rows = await rememberUser(scope.p_user, `messages:${kind}:${scope.p_stable ?? ""}`, async () => {
          const listed = await supabase.rpc("chat_list", scope);
          if (listed.error) throw listed.error;
          return listed.data ?? [];
        });
      } catch (error) {
        return chatError(res, error as { message?: string });
      }
      // "Active now" dots for one-to-one chats, respecting everyone's "show when I'm active" choice.
      const others = [...new Set(rows.map((c) => c.otherId).filter(isUuid))] as string[];
      if (others.length) {
        const me = user(req).id;
        const loadHidden = async () => {
          const { data } = await supabase
            .from("chat_profiles")
            .select("user_id")
            .in("user_id", [...others, me])
            .eq("show_active", false);
          return (data ?? []).map((r: any) => r.user_id as string);
        };
        // Team list is on the Barn Office path. Personal /api/messages keeps the same short cache.
        const hiddenIds = await rememberUser(
          me,
          kind === "team"
            ? `team-chat-hidden:${[...others, me].sort().join(",")}`
            : `chat-hidden:${others.slice().sort().join(",")}`,
          loadHidden,
        );
        const off = new Set(hiddenIds);
        for (const c of rows) {
          const shown = !off.has(me) && !!c.otherId && !off.has(c.otherId);
          c.presence = shown ? presenceOf(c.otherId) : null;
          c.active = shown && isActive(c.otherId);
        }
      }
      res.setHeader("Cache-Control", "private, max-age=5");
      res.json({ conversations: presentChatList(rows) });
    }),
  );

  router.get(
    "/:id",
    asyncRoute(async (req, res) => {
      const before = req.query.before;
      const cursor = messageCursor(before);
      if (before !== undefined && !cursor) return res.status(400).json({ error: "Invalid history request." });
      const { data, error } = await loadThread(req, kind, req.params.id, cursor);
      if (error) return chatError(res, error);
      res.json(data);
    }),
  );

  // Cheap poll: only what changed since `since` (the `now` from the previous response). With `v` (the version from
  // the previous response) and `wait` (seconds, up to 15) it first waits until something in the chat changes.
  router.get(
    "/:id/updates",
    asyncRoute(async (req, res) => {
      const since = req.query.since;
      if (typeof since !== "string" || !ISO.test(since) || !Number.isFinite(Date.parse(since)))
        return res.status(400).json({ error: "Invalid update request." });
      res.set("Cache-Control", "no-store");
      const live = liveParams(req.query.v, req.query.wait);
      // Only people who loaded this chat recently may wait on it (no database check while waiting).
      if (live.waitMs && live.version !== null && allowed(kind, req.params.id, user(req).id)) {
        let cancel: (() => void) | null = null;
        res.on("close", () => {
          if (!res.writableEnded) cancel?.();
        });
        await waitForChat(kind, req.params.id, live.version, live.waitMs, (fn) => {
          cancel = fn;
        });
        if (res.destroyed) return;
        touch(user(req).id, presenceParam(req.query.presence)); // still here after the wait: the page is open
      }
      // Read the version before the database: a change landing during the read wakes the next request at once.
      const version = chatVersion(kind, req.params.id);
      const { data, error } = await supabase.rpc("chat_thread", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_before_time: null,
        p_before_id: null,
        p_since: since,
        p_limit: PAGE_SIZE,
      });
      if (error) return chatError(res, error);
      decorate(kind, user(req).id, data, version);
      await attachJameson(kind, data, user(req));
      res.json(data);
    }),
  );

  router.post(
    "/:id/messages",
    asyncRoute(async (req, res) => {
      const body = req.body?.body;
      const replyTo = req.body?.replyTo ?? null;
      if (
        typeof body !== "string" ||
        !body.trim() ||
        body.trim().length > 4000 ||
        !isUuid(req.body?.clientId) ||
        (replyTo !== null && !isUuid(replyTo))
      )
        return res.status(400).json({ error: "Use 1–4,000 characters and try again." });
      if (hasCardNumber(body)) return res.status(422).json(CARD_IN_TEXT);
      setTyping(kind, req.params.id, user(req).id, "", false);
      const { data, error } = await supabase.rpc("chat_send", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_body: body,
        p_client: req.body.clientId,
        p_reply: replyTo,
        p_attachment: null,
        p_forwarded: false,
      });
      if (error) {
        if (/not_found|not_a_participant|request_pending|invalid_message|blocked/.test(error.message ?? ""))
          return chatError(res, error);
        return res.status(503).json({ error: "Message not sent. The chat server is busy — tap Retry in a moment." });
      }
      res.status(201).json({ message: data });
      if (data?.id) {
        messageArrived(kind, req.params.id, user(req).id);
        void notifyChat(kind, req.params.id, user(req).id, { type: "message", messageId: data.id });
        void captureAfterSend(req, kind, data);
      }
    }),
  );

  // One photo or file per message. The body is the raw file (streamed, never held whole in memory on R2); details
  // travel in the query string. Everything is checked before the body is read.
  router.post(
    "/:id/attachments",
    asyncRoute(async (req, res) => {
      const me = user(req);
      const drop = () => req.resume();
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const rule = ALLOWED_TYPES[type];
      const name = safeFileName(req.query.name);
      const clientId = req.query.clientId;
      const replyTo = req.query.replyTo ?? null;
      if (!rule) {
        drop();
        return res.status(415).json({
          error: "Send photos, videos, voice clips, or PDF, Word, Excel, PowerPoint, text and Markdown files.",
          code: "file_type",
        });
      }
      const length = Number(req.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length <= 0 || !name || !isUuid(clientId) || (replyTo !== null && !isUuid(replyTo))) {
        drop();
        return res.status(400).json({ error: "That file can't be sent." });
      }
      const limits = chatLimits();
      if (length > limits.fileBytes) {
        drop();
        return res.status(413).json({ error: `Files can be up to ${mb(limits.fileBytes)}.`, code: "file_too_large" });
      }
      if (!uploadAllowed(me.id)) {
        drop();
        return res.status(429).json({ error: "You've sent a lot of files. Wait a few minutes.", retryAfterSeconds: 600 });
      }

      const scope = chatScope(req, kind);
      const { data: chat, error: chatErr } = await supabase.rpc("chat_get", { ...scope, p_conversation: req.params.id });
      if (chatErr || !chat || (chat.requested_ids ?? []).includes(me.id)) drop();
      if (chatErr) return chatError(res, chatErr);
      if (!chat) return res.status(404).json({ error: "Conversation not found." });
      if ((chat.requested_ids ?? []).includes(me.id)) return chatError(res, { message: "request_pending" });

      // A retry of a file that already arrived: return the saved message, don't store it twice.
      const table = kind === "team" ? "member_messages" : "personal_messages";
      const { data: existing } = await supabase.from(table).select("id").eq("conversation_id", req.params.id)
        .eq("sender_id", me.id).eq("client_id", clientId).maybeSingle();
      if (!existing) {
        const { data: used, error: quotaErr } = await supabase.rpc("chat_quota", { p_user: me.id });
        if (quotaErr) {
          drop();
          return chatError(res, quotaErr);
        }
        if (Number(used ?? 0) + length > limits.quotaBytes) {
          drop();
          return res.status(413).json({
            error: `You've used your ${mb(limits.quotaBytes)} of chat files. Unsend some old files to make room.`,
            code: "quota",
          });
        }
      }

      const { head, body } = await peek(req, 16);
      if (rule.magic && !rule.magic(head)) {
        body.resume();
        return res.status(415).json({ error: "That file doesn't look like the type it claims to be.", code: "file_type" });
      }

      const path = `${kind}/${req.params.id}/${randomUUID()}`;
      const dims = (v: unknown) => (typeof v === "string" && /^\d{1,5}$/.test(v) ? Number(v) : undefined);
      // Voice clips (1–300 s) and videos (up to an hour) carry their length, shown before the file loads.
      const seconds = typeof req.query.duration === "string" && /^\d{1,4}$/.test(req.query.duration) ? Number(req.query.duration) : 0;
      const maxSeconds = rule.audio ? 300 : rule.video ? 3600 : 0;
      const attachment = {
        path,
        name,
        size: length,
        type,
        ...(rule.image && dims(req.query.width) && dims(req.query.height)
          ? { width: dims(req.query.width), height: dims(req.query.height) }
          : {}),
        ...(seconds >= 1 && seconds <= maxSeconds ? { duration: seconds } : {}),
      };
      if (existing) body.resume();
      else {
        // Exactly the declared length: a body that runs longer (or stops short) fails instead of being stored.
        let seen = 0;
        const limited = body.pipe(
          new Transform({
            transform(chunk: Buffer, _enc, done) {
              seen += chunk.length;
              if (seen > length) return done(new Error("too_long"));
              done(null, chunk);
            },
            flush(done) {
              done(seen === length ? null : new Error("short_body"));
            },
          }),
        );
        body.on("error", (e) => limited.destroy(e));
        try {
          await chatStorage.putStream(path, limited, length, type);
        } catch (e) {
          body.resume();
          const tooBig = e instanceof StorageError && e.code === "too_large";
          return res
            .status(tooBig ? 413 : 503)
            .json(tooBig ? { error: `Files can be up to ${mb(limits.fileBytes)}.`, code: "file_too_large" } : { error: "File storage is busy. Tap Retry in a moment." });
        }
      }
      const { data, error } = await supabase.rpc("chat_send", {
        ...scope,
        p_conversation: req.params.id,
        p_display: me.displayName,
        p_body: "",
        p_client: clientId,
        p_reply: replyTo,
        p_attachment: existing ? null : attachment,
        p_forwarded: false,
      });
      if (error) {
        if (!existing) await chatStorage.remove(withPlayCopies([path])).catch(() => undefined);
        return chatError(res, error);
      }
      res.status(201).json({ message: data });
      if (!existing && data?.id) {
        messageArrived(kind, req.params.id, me.id);
        void notifyChat(kind, req.params.id, me.id, { type: "message", messageId: data.id });
        if (rule.video) {
          queueVideoTranscode({
            label: `chat ${data.id}`,
            load: async (dest) => {
              const stored = await chatStorage.open(path);
              await writeStream(stored.stream, dest, 100 * 1024 * 1024);
            },
            save: (body) => chatStorage.upload(playPath(path), body, "video/mp4"),
          });
        }
      }
    }),
  );

  // Streams a stored file to members only (in parts when the browser asks, so videos start and seek quickly).
  // Same-origin, so the site's image policy doesn't change.
  router.get(
    "/:id/files/:message",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_attachment", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_message: req.params.message,
      });
      if (error) return chatError(res, error);
      const rule = ALLOWED_TYPES[data?.type];
      const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
      let file;
      let servedType = rule ? data.type : "application/octet-stream";
      let servedName = String(data.name);
      let servedSize = Number(data.size) || 0;
      const storedPath = storedChatPath(data);
      const openStored = async (storagePath: string) => chatStorage.open(storagePath, range);
      const sendPlaceholder = () => {
        const png = chatPhotoPlaceholder();
        res.status(200);
        res.setHeader("Content-Type", "image/png");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, max-age=60");
        res.setHeader("Content-Length", String(png.length));
        res.setHeader("Content-Disposition", "inline; filename=\"photo.png\"");
        return res.end(png);
      };
      if (!storedPath) {
        if (rule?.image) return sendPlaceholder();
        return res.status(404).json({ error: "This file is no longer available." });
      }
      try {
        if (rule?.video && chatVideoTranscodeOn()) {
          try {
            file = await openStored(playPath(storedPath));
            servedType = "video/mp4";
            servedName = mp4FileName(servedName);
            if (file.size !== null) servedSize = file.size;
          } catch (playError) {
            if ((playError as Error).message === "range_not_satisfiable") throw playError;
            file = await openStored(storedPath);
          }
        } else {
          file = await openStored(storedPath);
        }
      } catch (e) {
        if ((e as Error).message === "range_not_satisfiable") {
          res.setHeader("Content-Range", `bytes */${servedSize}`);
          return res.status(416).end();
        }
        if (rule?.image) return sendPlaceholder();
        return res.status(404).json({ error: "This file is no longer available." });
      }
      if (servedType === "video/mp4") servedName = mp4FileName(servedName);
      const inline = !!rule?.image && req.query.download !== "1";
      res.status(file.partial ? 206 : 200);
      res.setHeader("Content-Type", servedType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Accept-Ranges", "bytes");
      if (file.size !== null) res.setHeader("Content-Length", String(file.size));
      if (file.partial && file.contentRange) res.setHeader("Content-Range", file.contentRange);
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader(
        "Content-Disposition",
        `${inline ? "inline" : "attachment"}; filename="${servedName.replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(servedName)}`,
      );
      // Stop reading from storage as soon as the viewer leaves.
      res.on("close", () => file.stream.destroy());
      file.stream.on("error", () => res.destroy());
      file.stream.pipe(res);
    }),
  );

  router.post(
    "/:id/read",
    asyncRoute(async (req, res) => {
      const { error } = await supabase.rpc("chat_read", { ...chatScope(req, kind), p_conversation: req.params.id });
      if (error) return chatError(res, error);
      // Opening the chat also reads its alerts (the bell list), on every device.
      await supabase.rpc("chat_alerts_read_chat", { p_user: user(req).id, p_kind: kind, p_conversation: req.params.id });
      res.json({ ok: true });
      bumpChat(kind, req.params.id); // "Seen" shows for the others straight away
      // Your own badge poll (this device and your others) is waiting for something new: one fewer unread is new.
      bumpPeople([user(req).id]);
    }),
  );

  // "Typing…": memory only. Only people who loaded this chat recently can set it.
  router.post("/:id/typing", (req, res) => {
    const me = user(req);
    if (!allowed(kind, req.params.id, me.id)) return res.json({ ok: false });
    setTyping(kind, req.params.id, me.id, me.displayName, req.body?.on !== false);
    res.json({ ok: true });
    bumpTyping(kind, req.params.id);
  });

  router.post(
    "/:id/messages/:message/react",
    asyncRoute(async (req, res) => {
      const emoji = req.body?.emoji ?? "";
      if (typeof emoji !== "string" || emoji.length > 16)
        return res.status(400).json({ error: "Pick one of the reactions shown." });
      const { data, error } = await supabase.rpc("chat_react", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_message: req.params.message,
        p_emoji: emoji,
      });
      if (error) return chatError(res, error);
      res.json({ message: data });
      bumpChat(kind, req.params.id);
      // The chat list shows the newest reaction: wake the other members' site-wide polls so their lists catch up.
      const me = user(req).id;
      bumpPeople(membersOf(kind, req.params.id).filter((id) => id !== me));
      // Only adding (or changing to) a reaction tells the author; taking one back stays quiet.
      if (emoji && data?.reactions?.some((r: { emoji: string; ids?: string[] }) => r.emoji === emoji && r.ids?.includes(me)))
        void notifyChat(kind, req.params.id, me, { type: "reaction", messageId: req.params.message, emoji });
    }),
  );

  router.post(
    "/:id/messages/:message/edit",
    asyncRoute(async (req, res) => {
      const body = req.body?.body;
      if (typeof body !== "string" || !body.trim() || body.trim().length > 4000)
        return res.status(400).json({ error: "Use 1–4,000 characters and try again." });
      if (hasCardNumber(body)) return res.status(422).json(CARD_IN_TEXT);
      const { data, error } = await supabase.rpc("chat_edit", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_message: req.params.message,
        p_body: body,
      });
      if (error) return chatError(res, error);
      res.json({ message: data });
      bumpChat(kind, req.params.id);
    }),
  );

  router.post(
    "/:id/messages/:message/pin",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_pin", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_message: req.params.message,
        p_pin: req.body?.pin !== false,
      });
      if (error) return chatError(res, error);
      res.json({ message: data });
      bumpChat(kind, req.params.id);
    }),
  );

  router.post(
    "/:id/messages/:message/unsend",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_unsend", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_message: req.params.message,
      });
      if (error) return chatError(res, error);
      if (data?.removePath) await chatStorage.remove(withPlayCopies([data.removePath])).catch(() => undefined);
      res.json({ message: data?.message });
      bumpChat(kind, req.params.id);
    }),
  );

  // Forward one message to up to 10 chats of the same kind (team: same stable).
  router.post(
    "/:id/messages/:message/forward",
    asyncRoute(async (req, res) => {
      const to = req.body?.to;
      if (!Array.isArray(to) || !to.length || to.length > 10 || !to.every(isUuid))
        return res.status(400).json({ error: "Choose up to 10 chats." });
      const results: { to: string; ok: boolean; error?: string }[] = [];
      for (const target of [...new Set(to as string[])]) {
        const { data: sent, error } = await supabase.rpc("chat_forward", {
          ...chatScope(req, kind),
          p_from: req.params.id,
          p_message: req.params.message,
          p_to: target,
          p_display: user(req).displayName,
          p_client: randomUUID(),
        });
        const code = error ? Object.keys(ERRORS).find((k) => error.message?.includes(k)) : undefined;
        results.push(error ? { to: target, ok: false, error: code ? ERRORS[code][1] : "Not sent." } : { to: target, ok: true });
        if (!error && sent?.id) messageArrived(kind, target, user(req).id);
        if (!error && sent?.id) void notifyChat(kind, target, user(req).id, { type: "message", messageId: sent.id });
      }
      res.json({ results });
    }),
  );

  // Your own settings for this chat: pin, archive, mute, mark unread, folder.
  router.post(
    "/:id/settings",
    asyncRoute(async (req, res) => {
      const body = req.body ?? {};
      const changes: Record<string, unknown> = {};
      for (const key of ["pinned", "archived", "muted", "unread"])
        if (key in body) {
          if (typeof body[key] !== "boolean") return res.status(400).json({ error: "Those settings couldn't be saved." });
          changes[key] = body[key];
        }
      if ("folder" in body) {
        if (body.folder !== null && !isUuid(body.folder)) return res.status(400).json({ error: "That folder no longer exists." });
        changes.folder = body.folder;
      }
      // Mute for a while: 15 minutes up to 7 days.
      if ("muteMinutes" in body) {
        if (!Number.isInteger(body.muteMinutes) || body.muteMinutes < 1 || body.muteMinutes > 10080 || "muted" in body)
          return res.status(400).json({ error: "Those settings couldn't be saved." });
        changes.muteMinutes = body.muteMinutes;
      }
      const { data, error } = await supabase.rpc("chat_settings_set", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_changes: changes,
      });
      if (error) return chatError(res, error);
      res.json({ settings: data });
      // Mute, unread and archive change your badge: wake your own badge polls.
      bumpPeople([user(req).id]);
    }),
  );

  router.get(
    "/:id/search",
    asyncRoute(async (req, res) => {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const { data, error } = await supabase.rpc("chat_search", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_query: q,
      });
      if (error) return chatError(res, error);
      res.json({ messages: data ?? [] });
    }),
  );

  router.get(
    "/:id/media",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_media", { ...chatScope(req, kind), p_conversation: req.params.id });
      if (error) return chatError(res, error);
      res.json({ messages: data ?? [] });
    }),
  );

  // Messages with web links in them (Chat info → Links), newest first.
  router.get(
    "/:id/links",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_links", { ...chatScope(req, kind), p_conversation: req.params.id });
      if (error) return chatError(res, error);
      res.json({ messages: data ?? [] });
    }),
  );

  router.post(
    "/:id/rename",
    asyncRoute(async (req, res) => {
      const title = req.body?.title;
      if (typeof title !== "string") return res.status(400).json({ error: "Use 1–120 characters for the group name." });
      const { error } = await supabase.rpc("chat_rename", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_title: title,
      });
      if (error) return chatError(res, error);
      res.json({ ok: true });
      bumpChat(kind, req.params.id);
    }),
  );

  // Group photo: any member can change or remove it. Square JPEG/PNG/WebP (made in the browser), up to 2 MB,
  // kept in the chat file store (R2 under stayblz/chat/group-photos/…, or Supabase) and shown to members only.
  router.post(
    "/:id/photo",
    rawPhotoOrError,
    asyncRoute(async (req, res) => {
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const file = req.body;
      if (!PHOTO_TYPES.includes(type)) return res.status(415).json({ error: "Choose a JPG, PNG or WebP photo.", code: "file_type" });
      if (!Buffer.isBuffer(file) || !file.length || !IMAGE_TYPES[type]?.(file))
        return res.status(415).json({ error: "That file doesn't look like a photo.", code: "file_type" });
      if (!uploadAllowed(user(req).id)) return res.status(429).json({ error: "You've sent a lot of files. Wait a few minutes.", retryAfterSeconds: 600 });
      const scope = chatScope(req, kind);
      const { data: chat, error: chatErr } = await supabase.rpc("chat_get", { ...scope, p_conversation: req.params.id });
      if (chatErr) return chatError(res, chatErr);
      if (!chat) return res.status(404).json({ error: "Conversation not found." });
      if (chat.kind !== "group") return chatError(res, { message: "not_group" });
      const path = `group-photos/${kind}/${req.params.id}/${randomUUID()}`;
      try {
        await chatStorage.upload(path, file, type);
      } catch {
        return res.status(503).json({ error: "Photo storage is busy. Try again in a moment." });
      }
      const { data, error } = await supabase.rpc("chat_set_photo", {
        ...scope,
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_path: path,
      });
      if (error) {
        await chatStorage.remove([path]).catch(() => undefined);
        return chatError(res, error);
      }
      if (data?.old) await chatStorage.remove([data.old]).catch(() => undefined);
      dropChatCache(`${kind}:${req.params.id}:`);
      dropMediaCache(`gphoto:${kind}:${req.params.id}:`);
      res.status(201).json({ photo: path.slice(path.lastIndexOf("/") + 1) });
      bumpChat(kind, req.params.id);
    }),
  );

  router.post(
    "/:id/photo/remove",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("chat_set_photo", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_path: null,
      });
      if (error) return chatError(res, error);
      if (data?.old) await chatStorage.remove([data.old]).catch(() => undefined);
      dropChatCache(`${kind}:${req.params.id}:`);
      dropMediaCache(`gphoto:${kind}:${req.params.id}:`);
      res.json({ photo: null });
      bumpChat(kind, req.params.id);
    }),
  );

  router.get(
    "/:id/photo/:version",
    asyncRoute(async (req, res) => {
      const chatKey = `${kind}:${req.params.id}:${user(req).id}`;
      let chat = readChatCache(chatKey) as { photo?: string | null } | null;
      if (!chat) {
        const got = await supabase.rpc("chat_get", { ...chatScope(req, kind), p_conversation: req.params.id });
        if (got.error) return chatError(res, got.error);
        chat = got.data;
        writeChatCache(chatKey, chat);
      }
      const path: string | null = chat?.photo ?? null;
      if (!path || !isUuid(req.params.version) || !path.endsWith("/" + req.params.version))
        return res.status(404).json({ error: "That photo isn't available." });
      const mediaKey = `gphoto:${kind}:${req.params.id}:${req.params.version}`;
      const cached = readMediaCache(mediaKey);
      if (cached) {
        if (etagMatches(req.headers["if-none-match"], cached.etag)) {
          res.setHeader("ETag", cached.etag);
          res.setHeader("Cache-Control", "private, max-age=86400");
          return res.status(304).end();
        }
        res.setHeader("Content-Type", cached.type);
        res.setHeader("Content-Length", String(cached.bytes.length));
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("ETag", cached.etag);
        res.setHeader("Cache-Control", "private, max-age=86400");
        return res.end(cached.bytes);
      }
      let file: Buffer;
      try {
        file = await chatStorage.download(path);
      } catch {
        return res.status(404).json({ error: "That photo isn't available." });
      }
      const head = file.subarray(0, 16);
      const type = PHOTO_TYPES.find((t) => IMAGE_TYPES[t]?.(head)) ?? "application/octet-stream";
      const etag = photoEtag(file);
      writeMediaCache(mediaKey, type, file, etag);
      if (etagMatches(req.headers["if-none-match"], etag)) {
        res.setHeader("ETag", etag);
        res.setHeader("Cache-Control", "private, max-age=86400");
        return res.status(304).end();
      }
      res.setHeader("Content-Type", type);
      res.setHeader("Content-Length", String(file.length));
      res.setHeader("Content-Disposition", "inline");
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.end(file);
    }),
  );

  router.post(
    "/:id/members",
    asyncRoute(async (req, res) => {
      const ids = req.body?.ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 29 || !ids.every(isUuid))
        return res.status(400).json({ error: "Choose up to 29 people." });
      // Who was already here, so only the people really added hear "X added you".
      const { data: before } = await supabase.rpc("chat_get", { ...chatScope(req, kind), p_conversation: req.params.id });
      const already = new Set<string>(Array.isArray(before?.member_ids) ? before.member_ids : []);
      const { data, error } = await supabase.rpc("chat_add_members", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_ids: ids,
      });
      if (error) return chatError(res, error);
      res.json({ added: data });
      bumpChat(kind, req.params.id);
      const added = (ids as string[]).filter((id) => !already.has(id));
      if (data && added.length) void notifyChat(kind, req.params.id, user(req).id, { type: "group_added", ids: added });
    }),
  );

  router.post(
    "/:id/members/:member/remove",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.member)) return res.status(404).json({ error: "Member not found." });
      const { error } = await supabase.rpc("chat_remove_member", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
        p_target: req.params.member,
      });
      if (error) return chatError(res, error);
      res.json({ ok: true });
      bumpChat(kind, req.params.id);
      bumpPeople([req.params.member]); // the chat leaves their list and badge now, not after their poll times out
    }),
  );

  router.post(
    "/:id/jameson",
    asyncRoute(async (req, res) => {
      if (typeof req.body?.enabled !== "boolean")
        return res.status(400).json({ error: "Say whether Jameson should be on or off." });
      const { data: chat, error } = await supabase.rpc("chat_get", { ...chatScope(req, kind), p_conversation: req.params.id });
      if (error || !chat) return chatError(res, error ?? { message: "not_found" });
      if (chat.kind !== "group") return res.status(400).json({ error: "Jameson works in group chats.", code: "not_group" });
      const me = user(req);
      if (chat.created_by !== me.id && !isStaffRole(me.role))
        return res.status(403).json({ error: "Only the person who created the group, or an admin, can turn Jameson on or off." });
      const stableId = kind === "team" ? (req as StableRequest).stable.id : null;
      const saved = await setChannelEnabled({
        kind,
        conversationId: req.params.id,
        stableId,
        enabled: req.body.enabled,
        actorId: me.id,
      });
      if (!saved.ok) return res.status(saved.status).json(saved.body);
      const thread = await loadThread(req, kind, req.params.id);
      if (thread.error) return chatError(res, thread.error);
      res.json({ jamesonEnabled: saved.enabled, conversation: thread.data?.conversation ?? null });
    }),
  );

  router.post(
    "/:id/leave",
    asyncRoute(async (req, res) => {
      // Remember the group photo: if you're the last one out, the chat (and its photo) goes.
      const { data: before } = await supabase.rpc("chat_get", { ...chatScope(req, kind), p_conversation: req.params.id });
      const { data, error } = await supabase.rpc("chat_leave", {
        ...chatScope(req, kind),
        p_conversation: req.params.id,
        p_display: user(req).displayName,
      });
      if (error) return chatError(res, error);
      const paths = Array.isArray(data?.removePaths) ? data.removePaths.filter((p: unknown) => typeof p === "string") : [];
      if (data?.deleted && typeof before?.photo === "string") paths.push(before.photo);
      if (paths.length) await chatStorage.remove(withPlayCopies(paths)).catch(() => undefined);
      res.json({ ok: true });
      bumpChat(kind, req.params.id);
      bumpPeople([user(req).id]); // its unread count leaves your badge
    }),
  );

  return router;
}
