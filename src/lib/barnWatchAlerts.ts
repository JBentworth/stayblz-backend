/**
 * Barn Watch alert fan-out. In-app uses the existing bell. SMS and email send only when
 * the viewer opted in and the matching provider is configured.
 */
import { supabase } from "./supabase";
import { sendNotice } from "./notify";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml, transactionalEmailConfigured } from "./transactionalEmail";
import { sendAlertSms } from "./alertSms";
import { normalizePhoneE164 } from "./sms";
import { smsOn } from "./features";
import { siteOrigin } from "./site";
import {
  barnWatchUserHasAccess,
  getAlertPrefs,
  liveViewPath,
  shouldSendBarnWatchAlert,
  type BarnWatchEvent,
} from "./barnWatch";
import { highSeverity, rememberTextedPhone, startEscalation } from "./barnWatchCalls";
import { recipientsFor } from "./barnWatchMonitor";
import { cameraProducesFoalingAlerts, foalingAlertCopy, isFoalingAlertType } from "./barnWatchMares";

export type BarnWatchFanout = {
  skipped: boolean;
  reason?: string;
  inApp: number;
  sms: number;
  email: number;
  smsSkipped: number;
  emailSkipped: number;
};

async function accountContact(userId: string) {
  const full = await supabase
    .from("accounts")
    .select("id,email,phone_e164,sms_opt_out_at,status")
    .eq("id", userId)
    .maybeSingle();
  if (!full.error && full.data) return full.data as Record<string, unknown>;
  const basic = await supabase.from("accounts").select("id,email,status").eq("id", userId).maybeSingle();
  return (basic.data as Record<string, unknown> | null) ?? null;
}

async function barnName(barnId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
  return typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn";
}

export async function fanOutBarnWatchEvent(event: BarnWatchEvent, cameraName: string): Promise<BarnWatchFanout> {
  const result: BarnWatchFanout = { skipped: false, inApp: 0, sms: 0, email: 0, smsSkipped: 0, emailSkipped: 0 };
  if (!shouldSendBarnWatchAlert(event.barnId, event.cameraId, event.type)) {
    return { ...result, skipped: true, reason: "rate_limited" };
  }
  const audience = await recipientsFor(event.barnId, event.cameraId);
  const barn = await barnName(event.barnId);
  const when = event.at;
  const link = `${liveViewPath(event.barnId, event.cameraId)}&event=${encodeURIComponent(event.id)}`;
  if (isFoalingAlertType(event.type) && !(await cameraProducesFoalingAlerts(event.barnId, event.cameraId))) {
    return { ...result, skipped: true, reason: "not_foaling_mode" };
  }
  const mareBody = await foalingAlertCopy(event.barnId, event.cameraId, cameraName, event.type, (event as { details?: unknown }).details);
  const title = mareBody.replace(/\.$/, "");
  const body = mareBody || `${barn} camera ${cameraName} reported ${event.type} at ${when}.`;
  const absolute = `${siteOrigin()}${link}`;
  if (highSeverity(event.type)) {
    startEscalation({
      eventId: event.id,
      barnId: event.barnId,
      cameraId: event.cameraId,
      cameraName,
      barnName: barn,
      type: event.type,
    });
  }

  for (const userId of audience) {
    if (!(await barnWatchUserHasAccess(userId, event.barnId))) continue;
    const prefs = getAlertPrefs(event.barnId, userId);
    if (prefs.inApp) {
      const saved = await sendNotice({
        kind: "reproduction",
        to: [userId],
        actor: null,
        title,
        body: `${body} Open the live view.`,
        link,
        ref: `barn-watch:${event.barnId}:${event.cameraId}:${event.type}:${event.at}:${userId}`,
      });
      result.inApp += saved.saved;
    }
    const contact = await accountContact(userId);
    if (!contact || contact.status !== "active") continue;
    if (prefs.sms) {
      const phone = normalizePhoneE164(contact.phone_e164 ?? "");
      if (!smsOn() || !phone || contact.sms_opt_out_at) {
        result.smsSkipped += 1;
      } else {
        const sent = await sendAlertSms({
          to: phone,
          text: `${title}. ${body} Reply 1 to acknowledge. ${absolute}`,
        });
        if (sent.sent) {
          result.sms += 1;
          rememberTextedPhone(event.id, phone, userId);
        } else result.smsSkipped += 1;
      }
    }
    if (prefs.email) {
      const email = typeof contact.email === "string" ? contact.email.trim() : "";
      if (!transactionalEmailConfigured() || !email) {
        result.emailSkipped += 1;
      } else {
        const sent = await sendTransactionalEmail({
          to: email,
          subject: title,
          text: `${body}\n${absolute}`,
          html: stayblzEmailHtml({
            preview: title,
            kicker: "Barn Watch",
            title,
            bodyHtml: `<p>${escapeHtml(body)}</p>`,
            buttonLabel: "Open the live view",
            buttonUrl: absolute,
            footer: "You can change Barn Watch alerts in Stayblz.",
          }),
        });
        if (sent.sent) result.email += 1;
        else result.emailSkipped += 1;
      }
    }
  }
  return result;
}

export async function sendWatchInviteNotice(input: {
  email: string | null;
  phone: string | null;
  name: string | null;
  barnName: string;
  inviteUrl: string;
}) {
  const who = input.name?.trim() || "there";
  const text = `${input.barnName} invited ${who} to watch the barn cameras on Stayblz. Sign in or create an account: ${input.inviteUrl}`;
  let emailSent = false;
  let smsSent = false;
  let emailSkipped = false;
  let smsSkipped = false;
  if (input.email) {
    if (!transactionalEmailConfigured()) emailSkipped = true;
    else {
      const sent = await sendTransactionalEmail({
        to: input.email,
        subject: `${input.barnName} invited you to watch the barn cameras`,
        text,
        html: stayblzEmailHtml({
          preview: `${input.barnName} invited you to watch the barn cameras.`,
          kicker: "Barn Watch",
          title: `${input.barnName} invited you to watch`,
          bodyHtml: `<p>Hi ${escapeHtml(who)}, ${escapeHtml(input.barnName)} invited you to watch the barn cameras on Stayblz. You need a Stayblz account to open the live view.</p>`,
          buttonLabel: "Open the invite",
          buttonUrl: input.inviteUrl,
          footer: "If you were not expecting this, you can ignore the email.",
        }),
      });
      emailSent = sent.sent;
      emailSkipped = !sent.sent;
    }
  }
  if (input.phone) {
    if (!smsOn()) smsSkipped = true;
    else {
      const sent = await sendAlertSms({ to: input.phone, text });
      smsSent = sent.sent;
      smsSkipped = !sent.sent;
    }
  }
  return { emailSent, smsSent, emailSkipped, smsSkipped };
}
