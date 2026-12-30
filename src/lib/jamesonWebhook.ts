/**
 * Outbound alert when a Jameson feedback row is created.
 * Unset JAMESON_WEBHOOK_URL or JAMESON_WEBHOOK_SECRET means do nothing.
 * The chat send must not wait on this call.
 */

const TIMEOUT_MS = 2000;

export type JamesonFeedbackCreated = {
  feedbackId: string;
  chatId: string;
  chatName: string;
  authorName: string;
  message: string;
  createdAt: string;
  messagePath: string;
};

export function customerFirstName(displayName: string) {
  const trimmed = displayName.trim();
  if (!trimmed || trimmed.includes("@")) return "Member";
  const first = trimmed.split(/\s+/)[0] ?? "";
  return first.slice(0, 40) || "Member";
}

function siteOrigin() {
  const raw = (process.env.AUTH_SITE_URL || process.env.FRONTEND_URL || "https://stayblz-app.com").split(",")[0]?.trim() ?? "";
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  } catch {
    /* Fall through to the public site. */
  }
  return "https://stayblz-app.com";
}

function webhookTarget() {
  const url = (process.env.JAMESON_WEBHOOK_URL ?? "").trim();
  const secret = (process.env.JAMESON_WEBHOOK_SECRET ?? "").trim();
  if (!url || !secret) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return { url: parsed.toString(), secret };
  } catch {
    return null;
  }
}

function payload(item: JamesonFeedbackCreated) {
  const path = item.messagePath.startsWith("/") ? item.messagePath : `/${item.messagePath}`;
  return {
    event: "jameson.feedback.created",
    feedback_id: item.feedbackId,
    chat_id: item.chatId,
    chat_name: item.chatName,
    customer_first_name: customerFirstName(item.authorName),
    message: item.message,
    created_at: item.createdAt,
    message_url: `${siteOrigin()}${path}`,
  };
}

async function postOnce(url: string, secret: string, body: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error(`webhook status ${response.status}`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
}

/** Fire-and-forget. Never throws. Logs a failure after one retry. */
export async function notifyFeedbackCreated(item: JamesonFeedbackCreated) {
  const target = webhookTarget();
  if (!target) {
    const url = (process.env.JAMESON_WEBHOOK_URL ?? "").trim();
    const secret = (process.env.JAMESON_WEBHOOK_SECRET ?? "").trim();
    if (url || secret) console.error("[jameson] feedback webhook is not configured");
    return;
  }
  const body = JSON.stringify(payload(item));
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await postOnce(target.url, target.secret, body);
      return;
    } catch (error) {
      if (attempt === 2) {
        const status = error && typeof error === "object" && "status" in error ? (error as { status?: number }).status : undefined;
        const reason = error instanceof Error ? error.name : "error";
        console.error("[jameson] feedback webhook failed", { feedbackId: item.feedbackId, attempt, status, reason });
      }
    }
  }
}
