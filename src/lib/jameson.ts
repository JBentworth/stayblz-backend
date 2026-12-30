/**
 * Jameson: product-feedback assistant for Stayblz Chat groups.
 * When Jameson is on, new messages in that group are copied to jameson_feedback for admin review.
 * Migration 202701070001 is not applied by deploy. Until it is, reads skip Jameson and writes answer schema_pending.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

export type ChatKind = "personal" | "team";

export const JAMESON_SCHEMA_PENDING = {
  error: "Jameson isn't switched on yet. Try again soon.",
  code: "schema_pending",
};

export type JamesonState = {
  enabled: boolean;
  canToggle: boolean;
  available: boolean;
};

type DbError = { code?: string; message?: string } | null;

function pending(error: DbError) {
  if (!schemaMissing(error)) return false;
  warnOnce("jameson", "[jameson] tables are not available yet (migration 202701070001 not applied)");
  return true;
}

export function isStaffRole(role: string | undefined) {
  return role === "admin" || role === "superadmin";
}

export async function readJameson(kind: ChatKind, conversationId: string): Promise<{ enabled: boolean; available: boolean }> {
  const { data, error } = await supabase
    .from("chat_jameson")
    .select("enabled")
    .eq("chat_kind", kind)
    .eq("conversation_id", conversationId)
    .maybeSingle();
  if (error) {
    if (pending(error)) return { enabled: false, available: false };
    throw error;
  }
  return { enabled: !!data?.enabled, available: true };
}

export async function attachJameson(
  kind: ChatKind,
  data: { conversation?: { id?: string; kind?: string; createdBy?: string | null } } | null,
  me: { id: string; role?: string },
) {
  const c = data?.conversation;
  if (!c?.id) return;
  if (c.kind !== "group") {
    (c as { jameson?: JamesonState }).jameson = { enabled: false, canToggle: false, available: true };
    return;
  }
  try {
    const state = await readJameson(kind, c.id);
    (c as { jameson?: JamesonState }).jameson = {
      enabled: state.enabled,
      available: state.available,
      canToggle: state.available && (c.createdBy === me.id || isStaffRole(me.role)),
    };
  } catch {
    (c as { jameson?: JamesonState }).jameson = { enabled: false, canToggle: false, available: false };
  }
}

export async function setJameson(opts: {
  kind: ChatKind;
  conversationId: string;
  enabled: boolean;
  actorId: string;
}): Promise<{ enabled: boolean } | { pending: true }> {
  const now = new Date().toISOString();
  const { error } = await supabase.from("chat_jameson").upsert(
    {
      chat_kind: opts.kind,
      conversation_id: opts.conversationId,
      enabled: opts.enabled,
      enabled_by: opts.actorId,
      enabled_at: opts.enabled ? now : null,
      updated_at: now,
    },
    { onConflict: "chat_kind,conversation_id" },
  );
  if (error) {
    if (pending(error)) return { pending: true };
    throw error;
  }
  return { enabled: opts.enabled };
}

export async function captureJamesonMessage(opts: {
  kind: ChatKind;
  conversationId: string;
  conversationTitle?: string;
  message: {
    id?: string;
    senderId?: string;
    from?: string;
    body?: string;
    sentAt?: string;
    system?: boolean;
    attachment?: { name?: string } | null;
  } | null;
}) {
  const message = opts.message;
  if (!message?.id || message.system) return;
  try {
    const state = await readJameson(opts.kind, opts.conversationId);
    if (!state.available || !state.enabled) return;
    let title = (opts.conversationTitle ?? "").slice(0, 120);
    if (!title) {
      const conversation = await loadGroupConversation(opts.kind, opts.conversationId);
      title = String(conversation?.title ?? "").slice(0, 120);
    }
    const { error } = await supabase.from("jameson_feedback").upsert(
      {
        chat_kind: opts.kind,
        conversation_id: opts.conversationId,
        conversation_title: title,
        message_id: message.id,
        sender_id: message.senderId ?? null,
        sender_name: (message.from ?? "").slice(0, 120),
        body: (message.body ?? "").slice(0, 4000),
        attachment_name: message.attachment?.name ? String(message.attachment.name).slice(0, 240) : null,
        removed: false,
        sent_at: message.sentAt ?? new Date().toISOString(),
        captured_at: new Date().toISOString(),
      },
      { onConflict: "chat_kind,message_id" },
    );
    if (error && !pending(error)) console.warn("[jameson] feedback was not stored");
  } catch {
    console.warn("[jameson] feedback was not stored");
  }
}

export async function markJamesonRemoved(kind: ChatKind, messageId: string) {
  try {
    const { error } = await supabase
      .from("jameson_feedback")
      .update({ removed: true, body: "" })
      .eq("chat_kind", kind)
      .eq("message_id", messageId);
    if (error && !pending(error)) console.warn("[jameson] removed feedback was not updated");
  } catch {
    console.warn("[jameson] removed feedback was not updated");
  }
}

export async function updateJamesonBody(kind: ChatKind, messageId: string, body: string) {
  try {
    const { error } = await supabase
      .from("jameson_feedback")
      .update({ body: body.slice(0, 4000) })
      .eq("chat_kind", kind)
      .eq("message_id", messageId)
      .eq("removed", false);
    if (error && !pending(error)) console.warn("[jameson] edited feedback was not updated");
  } catch {
    console.warn("[jameson] edited feedback was not updated");
  }
}

export async function listJamesonChannels() {
  const { data, error } = await supabase
    .from("chat_jameson")
    .select("chat_kind,conversation_id,enabled,enabled_at,updated_at")
    .eq("enabled", true)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) {
    if (pending(error)) return { pending: true as const, channels: [] };
    throw error;
  }
  const rows = data ?? [];
  const channels = [];
  for (const row of rows) {
    const table = row.chat_kind === "team" ? "member_conversations" : "personal_conversations";
    const found = await supabase.from(table).select("id,title,kind").eq("id", row.conversation_id).maybeSingle();
    channels.push({
      kind: row.chat_kind,
      conversationId: row.conversation_id,
      title: found.data?.title ?? "Chat",
      group: found.data?.kind === "group",
      enabled: true,
      enabledAt: row.enabled_at,
    });
  }
  return { pending: false as const, channels };
}

export async function listJamesonFeedback(limit = 100) {
  const cap = Math.min(200, Math.max(1, limit));
  const { data, error } = await supabase
    .from("jameson_feedback")
    .select(
      "id,chat_kind,conversation_id,conversation_title,message_id,sender_id,sender_name,body,attachment_name,removed,sent_at,captured_at",
    )
    .order("captured_at", { ascending: false })
    .limit(cap);
  if (error) {
    if (pending(error)) return { pending: true as const, items: [] };
    throw error;
  }
  return {
    pending: false as const,
    items: (data ?? []).map((row) => ({
      id: row.id,
      kind: row.chat_kind,
      conversationId: row.conversation_id,
      conversationTitle: row.conversation_title,
      messageId: row.message_id,
      senderId: row.sender_id,
      senderName: row.sender_name,
      body: row.removed ? "" : row.body,
      attachmentName: row.attachment_name,
      removed: !!row.removed,
      sentAt: row.sent_at,
      capturedAt: row.captured_at,
    })),
  };
}

export async function loadGroupConversation(kind: ChatKind, conversationId: string) {
  const table = kind === "team" ? "member_conversations" : "personal_conversations";
  const { data, error } = await supabase.from(table).select("id,title,kind,created_by").eq("id", conversationId).maybeSingle();
  if (error) throw error;
  return data;
}
