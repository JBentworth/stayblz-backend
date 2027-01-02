/**
 * Chat list and thread presentation. Markdown is stripped from previews.
 * A missing or blank stored file key becomes a null attachment instead of a broken URL.
 */
import { plainText } from "./chatFormat";

const PLACEHOLDER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export function chatPreviewText(value: unknown): string | null {
  if (typeof value !== "string") return value == null ? null : String(value);
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^(📷 Photo|🎤 Voice message|🎬 Video|GIF)$/.test(trimmed)) return trimmed;
  return plainText(trimmed);
}

function attachmentPath(attachment: unknown): string {
  if (!attachment || typeof attachment !== "object") return "";
  const path = (attachment as { path?: unknown }).path;
  return typeof path === "string" ? path.trim() : "";
}

/** Drop a stored attachment that has no usable file key. Keep type and name when the file can still be asked for. */
export function presentAttachment(attachment: unknown): Record<string, unknown> | null {
  if (attachment == null) return null;
  if (typeof attachment === "string") {
    const name = attachment.trim();
    return name ? { name, missing: false } : null;
  }
  if (typeof attachment !== "object") return null;
  const row = attachment as Record<string, unknown>;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  const type = typeof row.type === "string" ? row.type.trim() : "";
  const path = attachmentPath(row);
  if (!name && !type && !path) return null;
  if ("path" in row && !path) return null;
  return { ...row, missing: false };
}

export function presentChatMessage(message: unknown): unknown {
  if (!message || typeof message !== "object") return message;
  const row = { ...(message as Record<string, unknown>) };
  if ("attachment" in row) row.attachment = presentAttachment(row.attachment);
  if (row.replyTo && typeof row.replyTo === "object") {
    const reply = { ...(row.replyTo as Record<string, unknown>) };
    if (typeof reply.body === "string") reply.body = chatPreviewText(reply.body) ?? "";
    row.replyTo = reply;
  }
  return row;
}

export function presentChatPreview(conversation: unknown): unknown {
  if (!conversation || typeof conversation !== "object") return conversation;
  const row = { ...(conversation as Record<string, unknown>) };
  if ("lastMessage" in row) row.lastMessage = chatPreviewText(row.lastMessage);
  if (row.lastReaction && typeof row.lastReaction === "object") {
    const reaction = { ...(row.lastReaction as Record<string, unknown>) };
    if (typeof reaction.body === "string") reaction.body = chatPreviewText(reaction.body);
    row.lastReaction = reaction;
  }
  if (Array.isArray(row.messages)) row.messages = row.messages.map(presentChatMessage);
  if (Array.isArray(row.pinnedMessages)) {
    row.pinnedMessages = row.pinnedMessages.map((pin) => {
      if (!pin || typeof pin !== "object") return pin;
      const item = { ...(pin as Record<string, unknown>) };
      if (typeof item.body === "string") item.body = chatPreviewText(item.body);
      return item;
    });
  }
  return row;
}

export function presentChatList(rows: unknown): unknown[] {
  return Array.isArray(rows) ? rows.map(presentChatPreview) : [];
}

export function presentChatThread(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const body = { ...(data as Record<string, unknown>) };
  if (body.conversation) body.conversation = presentChatPreview(body.conversation);
  return body;
}

/** Tiny PNG used when a stored photo key is missing, so the thread does not show a broken image. */
export function chatPhotoPlaceholder() {
  return PLACEHOLDER_PNG;
}

export function storedChatPath(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const path = (data as { path?: unknown }).path;
  return typeof path === "string" ? path.trim() : "";
}
