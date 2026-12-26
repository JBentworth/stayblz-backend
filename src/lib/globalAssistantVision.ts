/**
 * Photo attachments and vision-model selection for Stayblz AI chat.
 * Images stay in the request. Nothing here logs the data URL or the API key.
 */
import { BillingError } from "./billing/errors";
import { visionModelFor } from "./stayblzAiEngine";

export { visionModelFor };

export const ASSISTANT_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const ASSISTANT_IMAGE_MAX_COUNT = 3;
export const ASSISTANT_CHAT_JSON_LIMIT = "20mb";

export type AssistantImageAttachment = {
  type: "image";
  dataUrl: string;
  name?: string;
};

const DATA_URL = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

function decodeBase64(raw: string) {
  const compact = raw.replace(/\s+/g, "");
  if (!compact || compact.length % 4 === 1) return null;
  try {
    return Buffer.from(compact, "base64");
  } catch {
    return null;
  }
}

function looksLikeImage(kind: string, bytes: Buffer) {
  if (kind === "jpeg" || kind === "jpg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (kind === "png") return bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (kind === "webp") return bytes.length > 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

export function parseAssistantAttachments(raw: unknown): AssistantImageAttachment[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new BillingError(400, "invalid_attachments", "Send photos as a list of image attachments.");
  if (raw.length > ASSISTANT_IMAGE_MAX_COUNT) {
    throw new BillingError(400, "too_many_attachments", "Stayblz AI can look at up to 3 photos at a time.");
  }
  const attachments: AssistantImageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") throw new BillingError(400, "invalid_attachments", "Each photo needs a type and a data URL.");
    const row = item as Record<string, unknown>;
    if (row.type !== "image") throw new BillingError(400, "invalid_attachments", "Stayblz AI currently accepts image attachments only.");
    const dataUrl = typeof row.dataUrl === "string" ? row.dataUrl.trim() : "";
    const match = DATA_URL.exec(dataUrl);
    if (!match) {
      throw new BillingError(400, "invalid_attachments", "Photos must be JPEG, PNG, or WebP data URLs.");
    }
    const bytes = decodeBase64(match[2] ?? "");
    if (!bytes || !looksLikeImage((match[1] ?? "").toLowerCase(), bytes)) {
      throw new BillingError(400, "invalid_attachments", "That photo could not be read. Try a JPEG, PNG, or WebP image.");
    }
    if (bytes.length > ASSISTANT_IMAGE_MAX_BYTES) {
      throw new BillingError(400, "attachment_too_large", "Each photo must be 4 MB or smaller.");
    }
    const name = typeof row.name === "string" ? row.name.replace(/\s+/g, " ").trim().slice(0, 120) : "";
    attachments.push({ type: "image", dataUrl, ...(name ? { name } : {}) });
  }
  return attachments;
}

export function multimodalUserContent(text: string, attachments: AssistantImageAttachment[]) {
  if (!attachments.length) return text;
  return [
    { type: "text" as const, text },
    ...attachments.map((item) => ({ type: "image_url" as const, image_url: { url: item.dataUrl } })),
  ];
}
