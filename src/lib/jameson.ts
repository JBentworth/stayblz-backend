import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { roleRank } from "./accounts";
import { bumpChat, bumpPeople, membersOf } from "./chatLive";
import { notifyChat, type ChatKind } from "./chatAlerts";
import { jamesonOn } from "./features";
import { customerFirstName, notifyFeedbackCreated } from "./jamesonWebhook";

/**
 * Jameson: per-chat product-feedback capture and admin-triggered progress posts.
 * Missing migration -> schema_pending. FEATURE_JAMESON=off hides the feature.
 */
export const FEEDBACK_STATUSES = ["new", "planned", "in_progress", "shipped"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export { jamesonOn };

export function isStaffRole(role: string | undefined) {
  return roleRank(role) >= roleRank("admin");
}

function missingSchema(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`;
  return /jameson_|schema cache|does not exist|42P01/i.test(text);
}

export function schemaPending() {
  return { error: "Jameson is not available until the feedback migration is applied.", code: "schema_pending" };
}

let schemaReady: boolean | null = null;

export async function jamesonSchemaReady() {
  if (!jamesonOn()) return false;
  if (schemaReady === true) return true;
  const { error } = await supabase.from("jameson_channels").select("conversation_id").limit(1);
  if (!error) {
    schemaReady = true;
    return true;
  }
  if (missingSchema(error)) return false;
  return false;
}

export function messagePath(kind: ChatKind, conversationId: string, messageId: string, stableId?: string | null) {
  const base = kind === "team" ? `/team-messages/${conversationId}` : `/messages/${conversationId}`;
  const params = new URLSearchParams();
  if (kind === "team" && stableId) params.set("stable", stableId);
  params.set("m", messageId);
  return `${base}?${params}`;
}

export async function channelEnabled(kind: ChatKind, conversationId: string) {
  if (!(await jamesonSchemaReady())) return false;
  const { data, error } = await supabase
    .from("jameson_channels")
    .select("enabled")
    .eq("kind", kind)
    .eq("conversation_id", conversationId)
    .maybeSingle();
  if (error || !data) return false;
  return data.enabled === true;
}

export async function attachJameson(
  kind: ChatKind,
  data: { conversation?: Record<string, unknown> } | null,
  viewer: { id: string; role?: string },
) {
  const conversation = data?.conversation;
  if (!conversation) return;
  const group = conversation.kind === "group";
  if (!group || !jamesonOn()) {
    conversation.jamesonEnabled = false;
    conversation.canToggleJameson = false;
    return;
  }
  const enabled = await channelEnabled(kind, String(conversation.id));
  conversation.jamesonEnabled = enabled;
  const owner = conversation.createdBy === viewer.id;
  conversation.canToggleJameson = owner || isStaffRole(viewer.role);
}

export async function setChannelEnabled(opts: {
  kind: ChatKind;
  conversationId: string;
  stableId: string | null;
  enabled: boolean;
  actorId: string;
}) {
  if (!jamesonOn()) return { ok: false as const, status: 404, body: { error: "Jameson is off.", code: "jameson_off" } };
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };
  const { error } = await supabase.from("jameson_channels").upsert(
    {
      kind: opts.kind,
      conversation_id: opts.conversationId,
      stable_id: opts.stableId,
      enabled: opts.enabled,
      updated_by: opts.actorId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "kind,conversation_id" },
  );
  if (error) {
    if (missingSchema(error)) return { ok: false as const, status: 503, body: schemaPending() };
    return { ok: false as const, status: 503, body: { error: "Jameson could not be saved. Try again." } };
  }
  schemaReady = true;
  bumpChat(opts.kind, opts.conversationId);
  return { ok: true as const, enabled: opts.enabled };
}

const OFF = new Set(["off", "false", "0", "no"]);

/** Unset means on. Staff and admin messages are captured unless this is off, false, 0, or no. */
export function jamesonCaptureStaffOn() {
  const raw = (process.env.JAMESON_CAPTURE_STAFF ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

/** Unset means on. Jameson posts one acknowledgment per new feedback row unless this is off, false, 0, or no. */
export function jamesonAutoAckOn() {
  const raw = (process.env.JAMESON_AUTO_ACK ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

async function authorIsStaff(authorId: string) {
  const { data } = await supabase.from("accounts").select("platform_role").eq("id", authorId).maybeSingle();
  const role = (data as { platform_role?: string } | null)?.platform_role;
  return role === "admin" || role === "superadmin";
}

function ackText(authorName: string) {
  const first = customerFirstName(authorName);
  const thanks = first === "Member" ? "Thanks!" : `Thanks, ${first}!`;
  return `${thanks} I've logged this for the team and will update you here as it moves.`;
}

/** One Jameson reply to the captured message. Never throws. Skips if that reply is already there. */
export async function acknowledgeFeedback(opts: {
  kind: ChatKind;
  conversationId: string;
  messageId: string;
  authorId: string;
  authorName: string;
  body?: string;
}) {
  if (!opts.body && !jamesonAutoAckOn()) return;
  try {
    const messages = opts.kind === "team" ? "member_messages" : "personal_messages";
    const conversations = opts.kind === "team" ? "member_conversations" : "personal_conversations";
    const existing = await supabase
      .from(messages)
      .select("id")
      .eq("conversation_id", opts.conversationId)
      .eq("reply_to", opts.messageId)
      .eq("sender", "Jameson")
      .limit(1);
    if (existing.error || (existing.data ?? []).length > 0) return;
    const text = (opts.body ?? ackText(opts.authorName)).trim();
    if (!text) return;
    const insert = await supabase
      .from(messages)
      .insert({
        conversation_id: opts.conversationId,
        sender_id: opts.authorId,
        sender: "Jameson",
        body: text,
        client_id: randomUUID(),
        reply_to: opts.messageId,
      })
      .select("id,sent_at")
      .single();
    if (insert.error || !insert.data) {
      console.error("[jameson] acknowledgment could not be posted", { messageId: opts.messageId });
      return;
    }
    await supabase
      .from(conversations)
      .update({
        last_message: text.slice(0, 200),
        last_message_at: insert.data.sent_at,
        last_sender_id: opts.authorId,
      })
      .eq("id", opts.conversationId);
    await notifyChat(opts.kind, opts.conversationId, opts.authorId, { type: "message", messageId: insert.data.id });
    await supabase.from("chat_alerts").update({ actor_name: "Jameson" }).eq("message_id", insert.data.id);
    bumpChat(opts.kind, opts.conversationId);
    bumpPeople(membersOf(opts.kind, opts.conversationId).filter((id) => id !== opts.authorId));
  } catch {
    console.error("[jameson] acknowledgment could not be posted", { messageId: opts.messageId });
  }
}

/** Capture a message after it is saved. Never throws into the send path. Jameson's own posts are never captured. */
export async function captureFeedback(opts: {
  kind: ChatKind;
  conversationId: string;
  stableId: string | null;
  message: { id?: string; senderId?: string; from?: string; body?: string; sentAt?: string; system?: boolean };
  channelTitle: string;
}) {
  try {
    if (!opts.message.id || !opts.message.senderId || opts.message.system) return;
    const body = (opts.message.body ?? "").trim();
    if (!body) return;
    if ((opts.message.from ?? "") === "Jameson") return;
    if (!(await channelEnabled(opts.kind, opts.conversationId))) return;
    if (!jamesonCaptureStaffOn() && (await authorIsStaff(opts.message.senderId))) return;
    const authorName = (opts.message.from ?? "Member").slice(0, 120);
    const sentAt = opts.message.sentAt ?? new Date().toISOString();
    const path = messagePath(opts.kind, opts.conversationId, opts.message.id, opts.stableId);
    const saved = await supabase
      .from("jameson_feedback")
      .upsert(
        {
          kind: opts.kind,
          conversation_id: opts.conversationId,
          stable_id: opts.stableId,
          message_id: opts.message.id,
          channel_title: opts.channelTitle.slice(0, 120),
          author_id: opts.message.senderId,
          author_name: authorName,
          body: body.slice(0, 4000),
          sent_at: sentAt,
          message_path: path,
          status: "new",
        },
        { onConflict: "kind,message_id", ignoreDuplicates: true },
      )
      .select("id,created_at")
      .maybeSingle();
    if (saved.error || !saved.data?.id) return;
    void notifyFeedbackCreated({
      feedbackId: String(saved.data.id),
      chatId: opts.conversationId,
      chatName: opts.channelTitle.slice(0, 120),
      authorName,
      message: body.slice(0, 4000),
      createdAt: String(saved.data.created_at ?? sentAt),
      messagePath: path,
    });
    void acknowledgeFeedback({
      kind: opts.kind,
      conversationId: opts.conversationId,
      messageId: opts.message.id,
      authorId: opts.message.senderId,
      authorName,
    });
  } catch {
    /* Capture must never fail a customer's send. */
  }
}

export type FeedbackItem = {
  id: string;
  kind: ChatKind;
  conversationId: string;
  stableId: string | null;
  messageId: string;
  channelTitle: string;
  authorId: string | null;
  authorName: string;
  body: string;
  sentAt: string;
  messagePath: string;
  status: FeedbackStatus;
  postedUpdateAt: string | null;
  postedUpdateBody: string | null;
  postedMessageId: string | null;
};

function toItem(row: Record<string, unknown>): FeedbackItem {
  return {
    id: String(row.id),
    kind: row.kind === "team" ? "team" : "personal",
    conversationId: String(row.conversation_id),
    stableId: (row.stable_id as string | null) ?? null,
    messageId: String(row.message_id),
    channelTitle: String(row.channel_title ?? ""),
    authorId: (row.author_id as string | null) ?? null,
    authorName: String(row.author_name ?? ""),
    body: String(row.body ?? ""),
    sentAt: String(row.sent_at ?? ""),
    messagePath: String(row.message_path ?? ""),
    status: FEEDBACK_STATUSES.includes(row.status as FeedbackStatus) ? (row.status as FeedbackStatus) : "new",
    postedUpdateAt: (row.posted_update_at as string | null) ?? null,
    postedUpdateBody: (row.posted_update_body as string | null) ?? null,
    postedMessageId: (row.posted_message_id as string | null) ?? null,
  };
}

export async function listFeedback(status?: string) {
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };
  let query = supabase.from("jameson_feedback").select("*").order("sent_at", { ascending: false }).limit(200);
  if (status && FEEDBACK_STATUSES.includes(status as FeedbackStatus)) query = query.eq("status", status);
  const { data, error } = await query;
  if (error) {
    if (missingSchema(error)) return { ok: false as const, status: 503, body: schemaPending() };
    return { ok: false as const, status: 503, body: { error: "Feedback could not be loaded." } };
  }
  return { ok: true as const, items: ((data ?? []) as Record<string, unknown>[]).map(toItem) };
}

export async function listChannels() {
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };
  const { data, error } = await supabase
    .from("jameson_channels")
    .select("kind,conversation_id,stable_id,enabled,updated_at")
    .eq("enabled", true)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) {
    if (missingSchema(error)) return { ok: false as const, status: 503, body: schemaPending() };
    return { ok: false as const, status: 503, body: { error: "Jameson channels could not be loaded." } };
  }
  const channels = [];
  for (const row of data ?? []) {
    const kind = row.kind === "team" ? "team" : "personal";
    const table = kind === "team" ? "member_conversations" : "personal_conversations";
    const found = await supabase.from(table).select("id,title,member_ids").eq("id", row.conversation_id).maybeSingle();
    channels.push({
      kind,
      conversationId: row.conversation_id,
      stableId: row.stable_id,
      title: found.data?.title ?? "Chat",
      memberCount: Array.isArray(found.data?.member_ids) ? found.data.member_ids.length : 0,
      path: kind === "team" ? `/team-messages/${row.conversation_id}` : `/messages/${row.conversation_id}`,
      updatedAt: row.updated_at,
    });
  }
  return { ok: true as const, channels };
}

export async function updateFeedbackStatus(id: string, status: string) {
  if (!FEEDBACK_STATUSES.includes(status as FeedbackStatus))
    return { ok: false as const, status: 400, body: { error: "Pick new, planned, in progress, or shipped." } };
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };
  const { data, error } = await supabase
    .from("jameson_feedback")
    .update({ status, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("*")
    .maybeSingle();
  if (error) {
    if (missingSchema(error)) return { ok: false as const, status: 503, body: schemaPending() };
    return { ok: false as const, status: 503, body: { error: "The status could not be saved." } };
  }
  if (!data) return { ok: false as const, status: 404, body: { error: "That feedback item was not found." } };
  return { ok: true as const, item: toItem(data as Record<string, unknown>) };
}

async function loadConversation(kind: ChatKind, conversationId: string) {
  const table = kind === "team" ? "member_conversations" : "personal_conversations";
  const { data } = await supabase.from(table).select("id,title,member_ids,stable_id,kind").eq("id", conversationId).maybeSingle();
  return data as { id: string; title: string; member_ids: string[]; stable_id?: string; kind?: string } | null;
}

/** Admin-triggered Jameson reply. Requires confirm: true. */
export async function postFeedbackUpdate(opts: {
  id: string;
  body: string;
  confirm: boolean;
  actorId: string;
}) {
  if (!opts.confirm) return { ok: false as const, status: 400, body: { error: "Confirm before Jameson posts to the channel." } };
  const text = opts.body.trim();
  if (!text || text.length > 4000) return { ok: false as const, status: 400, body: { error: "Use 1–4,000 characters and try again." } };
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };

  const { data: row, error } = await supabase.from("jameson_feedback").select("*").eq("id", opts.id).maybeSingle();
  if (error) {
    if (missingSchema(error)) return { ok: false as const, status: 503, body: schemaPending() };
    return { ok: false as const, status: 503, body: { error: "That feedback item could not be loaded." } };
  }
  if (!row) return { ok: false as const, status: 404, body: { error: "That feedback item was not found." } };

  const kind: ChatKind = row.kind === "team" ? "team" : "personal";
  const conversation = await loadConversation(kind, row.conversation_id);
  if (!conversation) return { ok: false as const, status: 404, body: { error: "The original chat is no longer available." } };
  if (!(conversation.member_ids ?? []).includes(opts.actorId))
    return { ok: false as const, status: 403, body: { error: "Join the original chat before Jameson posts there." } };

  const messages = kind === "team" ? "member_messages" : "personal_messages";
  const conversations = kind === "team" ? "member_conversations" : "personal_conversations";
  const clientId = randomUUID();
  const insert = await supabase
    .from(messages)
    .insert({
      conversation_id: row.conversation_id,
      sender_id: opts.actorId,
      sender: "Jameson",
      body: text,
      client_id: clientId,
      reply_to: row.message_id,
    })
    .select("id,sent_at")
    .single();
  if (insert.error || !insert.data)
    return { ok: false as const, status: 503, body: { error: "Jameson could not post that update. Try again." } };

  await supabase
    .from(conversations)
    .update({
      last_message: text.slice(0, 200),
      last_message_at: insert.data.sent_at,
      last_sender_id: opts.actorId,
    })
    .eq("id", row.conversation_id);

  await notifyChat(kind, row.conversation_id, opts.actorId, { type: "message", messageId: insert.data.id });
  await supabase.from("chat_alerts").update({ actor_name: "Jameson" }).eq("message_id", insert.data.id);

  const saved = await supabase
    .from("jameson_feedback")
    .update({
      posted_update_at: insert.data.sent_at,
      posted_update_body: text,
      posted_message_id: insert.data.id,
      updated_at: new Date().toISOString(),
    })
    .eq("id", opts.id)
    .select("*")
    .maybeSingle();

  bumpChat(kind, row.conversation_id);
  bumpPeople(membersOf(kind, row.conversation_id).filter((id) => id !== opts.actorId));
  return {
    ok: true as const,
    item: toItem((saved.data ?? row) as Record<string, unknown>),
    message: { id: insert.data.id, from: "Jameson", body: text, sentAt: insert.data.sent_at, replyTo: row.message_id },
  };
}

export async function ensureProductFeedbackChannel(actor: { id: string; displayName: string }) {
  if (!jamesonOn()) return { ok: false as const, status: 404, body: { error: "Jameson is off.", code: "jameson_off" } };
  if (!(await jamesonSchemaReady())) return { ok: false as const, status: 503, body: schemaPending() };

  const existing = await supabase
    .from("personal_conversations")
    .select("id,title,created_by,member_ids")
    .eq("created_by", actor.id)
    .eq("title", "Product Feedback")
    .eq("kind", "group")
    .limit(1)
    .maybeSingle();

  let conversationId = existing.data?.id as string | undefined;
  if (!conversationId) {
    const created = await supabase
      .from("personal_conversations")
      .insert({
        title: "Product Feedback",
        created_by: actor.id,
        member_ids: [actor.id],
        member_names: { [actor.id]: actor.displayName },
        kind: "group",
      })
      .select("id")
      .single();
    if (created.error || !created.data)
      return { ok: false as const, status: 503, body: { error: "The Product Feedback chat could not be created." } };
    conversationId = created.data.id;
  }

  if (!conversationId)
    return { ok: false as const, status: 503, body: { error: "The Product Feedback chat could not be created." } };

  const toggled = await setChannelEnabled({
    kind: "personal",
    conversationId,
    stableId: null,
    enabled: true,
    actorId: actor.id,
  });
  if (!toggled.ok) return toggled;
  return {
    ok: true as const,
    channel: {
      conversationId,
      title: "Product Feedback",
      jamesonEnabled: true,
      path: `/messages/${conversationId}`,
      memberLimit: 30,
      inviteHint: "Open the chat, then Chat info → invite link, and send that link to customers. Groups can have up to 30 people.",
    },
  };
}
