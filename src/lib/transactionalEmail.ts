/**
 * Barn and billing mail through Resend. Sends only when EMAIL_PROVIDER=resend, RESEND_API_KEY,
 * and EMAIL_FROM are all set. Tests never set those keys unless a test turns the live flag on
 * and stubs fetch. Nothing here logs a key, a token, or a recipient address.
 */
import { PRODUCTION_SITE } from "./site";

export type TransactionalEmail = {
  to: string;
  cc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: string }[];
};

export function transactionalEmailConfigured() {
  return (
    (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend" &&
    !!(process.env.RESEND_API_KEY ?? "").trim() &&
    !!(process.env.EMAIL_FROM ?? "").trim()
  );
}

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useTransactionalEmailFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SILK =
  '<tr><td style="padding:0;border-radius:12px 12px 0 0;overflow:hidden;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
  '<td bgcolor="#c4342b" height="6" style="height:6px;line-height:6px;font-size:0;background:#c4342b;">&nbsp;</td>' +
  '<td bgcolor="#2650a8" height="6" style="height:6px;line-height:6px;font-size:0;background:#2650a8;">&nbsp;</td>' +
  '<td bgcolor="#efbf32" height="6" style="height:6px;line-height:6px;font-size:0;background:#efbf32;">&nbsp;</td>' +
  '<td bgcolor="#1b8a60" height="6" style="height:6px;line-height:6px;font-size:0;background:#1b8a60;">&nbsp;</td>' +
  '<td bgcolor="#1b1e20" height="6" style="height:6px;line-height:6px;font-size:0;background:#1b1e20;">&nbsp;</td>' +
  '<td bgcolor="#e2762c" height="6" style="height:6px;line-height:6px;font-size:0;background:#e2762c;">&nbsp;</td>' +
  '<td bgcolor="#46b0ab" height="6" style="height:6px;line-height:6px;font-size:0;background:#46b0ab;">&nbsp;</td>' +
  '<td bgcolor="#6a479e" height="6" style="height:6px;line-height:6px;font-size:0;background:#6a479e;">&nbsp;</td>' +
  "</tr></table></td></tr>";

/** Shared Stayblz card: silk band, one green button, plain-word labels. */
export function stayblzEmailHtml(input: {
  preview: string;
  kicker: string;
  title: string;
  bodyHtml: string;
  buttonLabel: string;
  buttonUrl: string;
  footer: string;
}) {
  const site = PRODUCTION_SITE;
  const url = escapeHtml(input.buttonUrl);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f6f5;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(input.preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f6f5">
<tr><td align="center" style="padding:32px 14px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:540px;">
    <tr><td align="left" style="padding:0 2px 16px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="padding-right:10px;vertical-align:middle;"><img src="${site}/icons/icon-192.png" width="36" height="36" alt="" style="display:block;border:0;border-radius:8px;"></td>
        <td style="vertical-align:middle;font:800 18px 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;letter-spacing:.04em;color:#12181a;">STAYBLZ</td>
      </tr></table>
    </td></tr>
    ${SILK}
    <tr><td bgcolor="#ffffff" style="padding:30px 30px 8px;border:1px solid #dde2df;border-top:0;border-bottom:0;">
      <p style="margin:0 0 6px;font:700 14px 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#0b6b4d;">${escapeHtml(input.kicker)}</p>
      <h1 style="margin:0 0 14px;font:700 30px/1.15 'Archivo Condensed', 'Archivo Narrow', 'Arial Narrow', 'Helvetica Neue', Arial, sans-serif;color:#12181a;">${escapeHtml(input.title)}</h1>
      ${input.bodyHtml}
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 22px;">
        <tr><td bgcolor="#0b6b4d" style="border-radius:8px;background:#0b6b4d;">
          <a href="${url}" style="display:inline-block;padding:14px 26px;font:700 16px 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#ffffff;text-decoration:none;border-radius:8px;border:1px solid #08573e;">${escapeHtml(input.buttonLabel)}</a>
        </td></tr>
      </table>
      <p style="margin:0 0 6px;font:13px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#5b6765;">Button not working? Copy this link into your browser:</p>
      <p style="margin:0 0 22px;padding:10px 12px;background:#eef1ef;border:1px solid #dde2df;border-radius:8px;font:12px/1.5 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;word-break:break-all;">${url}</p>
    </td></tr>
    <tr><td bgcolor="#ffffff" style="padding:0 30px 28px;border:1px solid #dde2df;border-top:0;border-radius:0 0 12px 12px;">
      <p style="margin:0;padding-top:18px;border-top:1px solid #dde2df;font:13px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#5b6765;">${escapeHtml(input.footer)}</p>
    </td></tr>
    <tr><td style="padding:18px 2px;font:12px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#5b6765;text-align:left;">
      Sent by Stayblz. Stayblz staff will never ask for your password.<br>
      <a href="${site}" style="color:#5b6765;">stayblz-app.com</a>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

export async function sendTransactionalEmail(message: TransactionalEmail): Promise<{ sent: boolean; reason?: string }> {
  if (!transactionalEmailConfigured()) {
    console.info("[transactional-email] skipped (email provider settings are not set)");
    return { sent: false, reason: "off" };
  }
  if (process.env.NODE_ENV === "test" && process.env.TRANSACTIONAL_EMAIL_LIVE !== "on") {
    console.info("[transactional-email] skipped in tests");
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
        ...(message.cc?.length ? { cc: message.cc } : {}),
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        text: message.text,
        html: message.html,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      }),
    });
    if (!response.ok) {
      console.warn(`[transactional-email] provider refused the message (${response.status})`);
      return { sent: false, reason: "provider" };
    }
    return { sent: true };
  } catch {
    console.warn("[transactional-email] send failed");
    return { sent: false, reason: "error" };
  }
}
