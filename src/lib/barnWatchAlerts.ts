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
import { cameraAutomaticAlertsAllowed, hydrateBarnWatchMonitor, isBarnWideWatchEvent, recipientsFor } from "./barnWatchMonitor";
import { runAsBarnWatch } from "./dbGate";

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
  return runAsBarnWatch(() => fanOutBarnWatchEventInner(event, cameraName));
}

async function fanOutBarnWatchEventInner(event: BarnWatchEvent, cameraName: string): Promise<BarnWatchFanout> {
  const result: BarnWatchFanout = { skipped: false, inApp: 0, sms: 0, email: 0, smsSkipped: 0, emailSkipped: 0 };
  await hydrateBarnWatchMonitor();
  if (!event.test && !isBarnWideWatchEvent(event) && !cameraAutomaticAlertsAllowed(event.barnId, event.cameraId)) {
    event.suppressedReason = "watch_mode";
    return { ...result, skipped: true, reason: "watch_mode" };
  }
  if (!shouldSendBarnWatchAlert(event.barnId, event.cameraId, event.type)) {
    return { ...result, skipped: true, reason: "rate_limited" };
  }
  const { decideBarnWatchDelivery } = require("./barnWatchAlertControl") as typeof import("./barnWatchAlertControl");
  const decision = await decideBarnWatchDelivery(event);
  if (!decision.notify) {
    return { ...result, skipped: true, reason: decision.suppressedReason ?? "suppressed" };
  }
  if (decision.mode === "pause_push") {
    const { notifyPausePushOnly } = require("./barnWatchEscalation") as typeof import("./barnWatchEscalation");
    await notifyPausePushOnly(event, cameraName);
    return { ...result, skipped: false, reason: "pause_push" };
  }
  const audience = await recipientsFor(event.barnId, event.cameraId);
  const barn = await barnName(event.barnId);
  const when = event.at;
  const link = `${liveViewPath(event.barnId, event.cameraId)}&event=${encodeURIComponent(event.id)}`;
  const title = `${cameraName}: ${event.type}`;
  const body = `${barn} camera ${cameraName} reported ${event.type} at ${when}.`;
  const absolute = `${siteOrigin()}${link}`;
  const horseNotVisible = event.type === "horse_not_visible" || event.type === "no_horse";
  if (!horseNotVisible && highSeverity(event.type)) {
    try {
      startEscalation({
        eventId: event.id,
        barnId: event.barnId,
        cameraId: event.cameraId,
        cameraName,
        barnName: barn,
        type: event.type,
      });
    } catch (error) {
      console.warn("[barn-watch] call escalation failed", {
        barnId: event.barnId,
        cameraId: event.cameraId,
        eventId: event.id,
        error: error instanceof Error ? error.message : "call_failed",
      });
    }
  }

  for (const userId of audience) {
    if (!(await barnWatchUserHasAccess(userId, event.barnId))) continue;
    const prefs = await getAlertPrefs(event.barnId, userId);
    if (prefs.inApp) {
      try {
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
      } catch (error) {
        console.warn("[barn-watch] in-app alert failed", {
          barnId: event.barnId,
          cameraId: event.cameraId,
          eventId: event.id,
          error: error instanceof Error ? error.message : "in_app_failed",
        });
      }
    }
    let contact: Record<string, unknown> | null = null;
    try {
      contact = await accountContact(userId);
    } catch (error) {
      console.warn("[barn-watch] alert contact lookup failed", {
        barnId: event.barnId,
        cameraId: event.cameraId,
        eventId: event.id,
        error: error instanceof Error ? error.message : "contact_failed",
      });
      continue;
    }
    if (!contact || contact.status !== "active") continue;
    if (!horseNotVisible && prefs.sms) {
      const phone = normalizePhoneE164(contact.phone_e164 ?? "");
      if (!smsOn() || !phone || contact.sms_opt_out_at) {
        result.smsSkipped += 1;
      } else {
        try {
          const sent = await sendAlertSms({
            to: phone,
            text: `${title}. ${body} Reply 1 to acknowledge. ${absolute}`,
          });
          if (sent.sent) {
            result.sms += 1;
            rememberTextedPhone(event.id, phone, userId);
          } else result.smsSkipped += 1;
        } catch (error) {
          result.smsSkipped += 1;
          console.warn("[barn-watch] sms alert failed", {
            barnId: event.barnId,
            cameraId: event.cameraId,
            eventId: event.id,
            error: error instanceof Error ? error.message : "sms_failed",
          });
        }
      }
    }
    if (!horseNotVisible && prefs.email) {
      const email = typeof contact.email === "string" ? contact.email.trim() : "";
      if (!transactionalEmailConfigured() || !email) {
        result.emailSkipped += 1;
      } else {
        try {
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
        } catch (error) {
          result.emailSkipped += 1;
          console.warn("[barn-watch] email alert failed", {
            barnId: event.barnId,
            cameraId: event.cameraId,
            eventId: event.id,
            error: error instanceof Error ? error.message : "email_failed",
          });
        }
      }
    }
  }
  return result;
}

export async function deliverBarnWatchFanout(event: BarnWatchEvent, cameraName: string) {
  try {
    const result = await fanOutBarnWatchEvent(event, cameraName);
    return { ok: true as const, result };
  } catch (error) {
    const { recordBarnWatchAlertFailure } = await import("./barnWatchEscalation.js");
    recordBarnWatchAlertFailure(event, error);
    return { ok: false as const, error: "alert_delivery_failed" as const };
  }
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
