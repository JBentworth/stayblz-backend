/**
 * Collections reminders go out only after the barn owner or a manager presses Send,
 * or after autopilot is on and a cadence day hits. Saving a draft never emails.
 */
import { supabase } from "./supabase";
import { siteOrigin } from "./site";
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";

export type CollectionDelivery = { delivered: boolean; deliveryNote: string };

function clientEmail(value: unknown) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

export async function deliverCollectionEmail(input: {
  stableId: string;
  clientId: string;
  subject: string;
  body: string;
}): Promise<CollectionDelivery> {
  const [{ data: client }, { data: stable }] = await Promise.all([
    supabase.from("billing_clients").select("name,email").eq("id", input.clientId).eq("stable_id", input.stableId).maybeSingle(),
    supabase.from("member_stables").select("name").eq("id", input.stableId).maybeSingle(),
  ]);
  const to = clientEmail(client?.email);
  if (!to) return { delivered: false, deliveryNote: "This client has no email address on file." };
  const barn = String(stable?.name || "Your barn").trim() || "Your barn";
  const who = String(client?.name || "there").trim() || "there";
  const subject = (input.subject && input.subject !== "Payment reminder" ? input.subject : `${barn}: payment reminder`).slice(0, 180);
  const text = input.body.trim().slice(0, 2000);
  const html = stayblzEmailHtml({
    preview: subject,
    kicker: "Reminder",
    title: "Payment reminder",
    bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(who)},</p><p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;white-space:pre-wrap;">${escapeHtml(text)}</p>`,
    buttonLabel: "Open Stayblz",
    buttonUrl: `${siteOrigin()}/billing`,
    footer: "Questions go to the barn that sent this reminder.",
  });
  const result = await sendTransactionalEmail({ to, subject, text, html });
  if (result.sent) return { delivered: true, deliveryNote: "Reminder emailed to the client." };
  if (result.reason === "off" || result.reason === "test") {
    return { delivered: false, deliveryNote: "Email isn't set up. Copy the reminder and send it yourself." };
  }
  return { delivered: false, deliveryNote: "The reminder email could not be sent." };
}
