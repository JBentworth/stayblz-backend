/**
 * Email fallback adapter. Sends only when EMAIL_PROVIDER=resend, RESEND_API_KEY, and EMAIL_FROM
 * are all set. Otherwise it logs and returns sent: false. Tests never set those keys.
 * This file does not sign up for Resend or any other provider.
 */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  unsubscribeUrl: string;
  listUnsubscribe: string;
}

export function emailConfigured() {
  return (
    (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend" &&
    !!(process.env.RESEND_API_KEY ?? "").trim() &&
    !!(process.env.EMAIL_FROM ?? "").trim()
  );
}

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useAlertEmailFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

export async function sendAlertEmail(message: EmailMessage): Promise<{ sent: boolean; reason?: string }> {
  if (!emailConfigured()) {
    console.info("[alert-email] skipped (email provider settings are not set)");
    return { sent: false, reason: "off" };
  }
  if (process.env.NODE_ENV === "test" && process.env.ALERT_EMAIL_LIVE !== "on") {
    console.info("[alert-email] skipped in tests");
    return { sent: false, reason: "test" };
  }
  try {
    const response = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY!.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM!.trim(),
        to: [message.to],
        subject: message.subject,
        text: `${message.text}\n\nUnsubscribe: ${message.unsubscribeUrl}`,
        headers: {
          "List-Unsubscribe": `<${message.listUnsubscribe}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      }),
    });
    if (!response.ok) {
      console.warn(`[alert-email] provider refused the message (${response.status})`);
      return { sent: false, reason: "provider" };
    }
    return { sent: true };
  } catch {
    console.warn("[alert-email] send failed");
    return { sent: false, reason: "error" };
  }
}
