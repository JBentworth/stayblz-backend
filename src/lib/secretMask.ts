/**
 * Notification and chat previews must not echo secrets that were pasted into a message.
 * The original chat body stays in the conversation; only the preview is masked.
 */

const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._\-+/=]{12,}/gi;
const KEY_ASSIGN = /\b((?:api[_-]?key|secret|token|password|passwd|authorization|database_url|db_url)\s*[:=]\s*)\S+/gi;
const SUPABASE = /\b(?:sb_secret_|sb_publishable_|eyJ)[A-Za-z0-9._\-]{12,}/g;
const AWS = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;
const STRIPE = /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g;
const LONG_TOKEN = /\b[A-Za-z0-9_\-]{32,}\b/g;
const DB_URL = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s]+/gi;

function looksHighEntropy(token: string): boolean {
  if (token.length < 32) return false;
  const hasLetter = /[A-Za-z]/.test(token);
  const hasDigit = /\d/.test(token);
  return hasLetter && hasDigit;
}

/** Mask secret-like tokens in a short preview. Plain sentences stay readable. */
export function maskSensitiveText(value: unknown): string {
  let text = typeof value === "string" ? value : "";
  if (!text) return "";
  text = text.replace(DB_URL, "[hidden]");
  text = text.replace(JWT, "[hidden]");
  text = text.replace(BEARER, "$1[hidden]");
  text = text.replace(KEY_ASSIGN, "$1[hidden]");
  text = text.replace(SUPABASE, "[hidden]");
  text = text.replace(AWS, "[hidden]");
  text = text.replace(STRIPE, "[hidden]");
  text = text.replace(LONG_TOKEN, (token) => (looksHighEntropy(token) ? "[hidden]" : token));
  return text;
}

export function maskAlertItem<T extends { body?: unknown; title?: unknown }>(item: T): T {
  if (!item || typeof item !== "object") return item;
  return {
    ...item,
    ...(typeof item.body === "string" ? { body: maskSensitiveText(item.body) } : {}),
    ...(typeof item.title === "string" ? { title: maskSensitiveText(item.title) } : {}),
  };
}

export function maskAlertPayload(data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const row = data as { items?: unknown; alerts?: unknown };
  if (Array.isArray(row.items)) {
    return { ...row, items: row.items.map((item) => (item && typeof item === "object" ? maskAlertItem(item as { body?: unknown; title?: unknown }) : item)) };
  }
  if (Array.isArray(data)) {
    return data.map((item) => (item && typeof item === "object" ? maskAlertItem(item as { body?: unknown; title?: unknown }) : item));
  }
  return data;
}
