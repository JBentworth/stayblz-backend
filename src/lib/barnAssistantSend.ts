/**
 * One send path for Barn Office assistant notices.
 * Email uses the existing transactional mailer (Resend when configured).
 * Text uses Telnyx only while FEATURE_SMS is exactly on.
 * A missing provider reports delivered: false and does not throw, so a confirm card can still finish.
 */
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml } from "./transactionalEmail";
import { smsAvailable } from "./sms";
import { textClient, SmsError } from "./smsDelivery";
import { siteOrigin } from "./site";
import { supabase } from "./supabase";

export type NoticeChannel = "email" | "sms";

export type NoticeResult = {
  delivered: boolean;
  channel: NoticeChannel;
  deliveryNote: string;
};

function clientEmail(value: unknown) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

export async function deliverClientNotice(input: {
  stableId: string;
  accountId: string;
  clientId: string;
  invoiceId?: string | null;
  subject: string;
  body: string;
  channel?: NoticeChannel;
}): Promise<NoticeResult> {
  const { data: client } = await supabase
    .from("billing_clients")
    .select("id,name,email,phone")
    .eq("id", input.clientId)
    .eq("stable_id", input.stableId)
    .maybeSingle();
  if (!client) return { delivered: false, channel: input.channel === "sms" ? "sms" : "email", deliveryNote: "That client is not in this barn." };

  const wantsSms = input.channel === "sms";
  if (wantsSms) {
    if (!smsAvailable()) {
      return { delivered: false, channel: "sms", deliveryNote: "Texting is off. The reminder was not sent as a text." };
    }
    try {
      await textClient({
        stableId: input.stableId,
        accountId: input.accountId,
        clientId: input.clientId,
        invoiceId: input.invoiceId ?? null,
        text: input.body.slice(0, 480),
      });
      return { delivered: true, channel: "sms", deliveryNote: "Reminder texted to the client." };
    } catch (error) {
      const note = error instanceof SmsError ? error.message : "The text could not be sent.";
      return { delivered: false, channel: "sms", deliveryNote: note };
    }
  }

  const to = clientEmail(client.email);
  if (!to) return { delivered: false, channel: "email", deliveryNote: "This client has no email address on file." };
  const subject = input.subject.slice(0, 160) || "A note from your barn";
  const text = input.body.slice(0, 4000);
  const html = stayblzEmailHtml({
    preview: subject,
    kicker: "Barn office",
    title: subject,
    bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(text).replace(/\n/g, "<br>")}</p>`,
    buttonLabel: "Open Stayblz",
    buttonUrl: `${siteOrigin()}/billing`,
    footer: "Questions go to the barn that sent this note.",
  });
  const sent = await sendTransactionalEmail({ to, subject, text, html });
  if (sent.sent) return { delivered: true, channel: "email", deliveryNote: "Reminder emailed to the client." };
  if (sent.reason === "off" || sent.reason === "test") {
    return { delivered: false, channel: "email", deliveryNote: "Email isn't set up. The reminder was saved and not emailed." };
  }
  return { delivered: false, channel: "email", deliveryNote: "The reminder email could not be sent." };
}
