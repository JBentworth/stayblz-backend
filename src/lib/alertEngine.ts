/**
 * Delivery after the bell row is saved: quiet hours, daily push cap, bundling, then
 * push if a subscription exists, else email, else SMS for high-value types.
 * The bell is always kept. Missing migration tables fall back to the earlier push path.
 */
import { bumpPeople } from "./chatLive";
import { deliver, pushConfig, type Target } from "./push";
import { sendAlertEmail } from "./alertEmail";
import { sendAlertSms } from "./alertSms";
import { alertRulesOn, alertTypeOn, bundleWindowMs, HIGH_VALUE_TYPES, kindToAlertType, type AlertType } from "./alertFlags";
import {
  bundleCopy,
  inQuietHours,
  pushEnableLine,
  pushEnableLink,
  shouldBundle,
  underPushCap,
  withClickRef,
  type BundleItem,
} from "./alertRules";
import {
  alertsSchemaMissing,
  claimDelivery,
  dueBundles,
  emailUnsubscribed,
  hasPushSubscription,
  loadPrefs,
  markBundleFlushed,
  pushesSentToday,
  queueBundle,
} from "./alertStore";
import { signAlertToken } from "./alertSign";
import { siteOrigin } from "./site";
import { supabase } from "./supabase";

export interface SavedAlert {
  id: string;
  userId: string;
  kind: string;
  title: string | null;
  body: string;
  link: string | null;
}

function dayStartIso(now: number) {
  return new Date(now - 24 * 60 * 60_000).toISOString();
}

async function accountRow(userId: string) {
  const { data } = await supabase
    .from("accounts")
    .select("id,email,phone_e164,phone_verified_at,sms_opt_in_at,sms_opt_out_at,email_unsubscribed_at,push_enabled,status")
    .eq("id", userId)
    .maybeSingle();
  return data;
}

async function pushOne(alert: SavedAlert, targets: (Target & { alertId?: string })[], kind: string) {
  if (!pushConfig()) return 0;
  const devices = targets.filter((t) => t.alertId === alert.id);
  if (!devices.length) return 0;
  return deliver(devices, () => ({
    kind: "alert" as const,
    alert: kind,
    alertId: alert.id,
    tag: `${kind}-${alert.id}`,
    url: alert.link ?? "/dashboard",
    title: alert.title ?? "Stayblz",
    body: alert.body,
  }));
}

function unsubUrl(userId: string, category: string) {
  const token = signAlertToken([userId, category, String(Date.now())]);
  return `${siteOrigin()}/api/alerts/unsubscribe?token=${encodeURIComponent(token)}`;
}

async function fallbackChannels(input: {
  userId: string;
  alertType: AlertType;
  title: string;
  body: string;
  link: string;
  dedupe: string;
  deliveryHint: string;
}) {
  const account = await accountRow(input.userId);
  if (!account || account.status !== "active") return { email: 0, sms: 0 };
  const enable = `${siteOrigin()}${pushEnableLink(input.deliveryHint)}`;
  const extra = `\n\n${pushEnableLine()}: ${enable}`;
  let email = 0;
  let sms = 0;
  if (account.email && !(await emailUnsubscribed(input.userId, input.alertType))) {
    const claimed = await claimDelivery({
      userId: input.userId,
      alertType: input.alertType,
      channel: "email",
      dedupeKey: input.dedupe,
      title: input.title,
      body: input.body,
      link: input.link,
    });
    if (claimed) {
      const unsub = unsubUrl(input.userId, input.alertType);
      const result = await sendAlertEmail({
        to: String(account.email),
        subject: input.title,
        text: `${input.body}${extra}`,
        unsubscribeUrl: unsub,
        listUnsubscribe: unsub,
      });
      if (result.sent || result.reason === "off" || result.reason === "test") email = 1;
    }
  }
  const smsOk =
    HIGH_VALUE_TYPES.has(input.alertType) &&
    account.phone_e164 &&
    account.phone_verified_at &&
    account.sms_opt_in_at &&
    !account.sms_opt_out_at;
  if (smsOk) {
    const claimed = await claimDelivery({
      userId: input.userId,
      alertType: input.alertType,
      channel: "sms",
      dedupeKey: input.dedupe,
      title: input.title,
      body: input.body,
      link: input.link,
    });
    if (claimed) {
      const result = await sendAlertSms({
        to: String(account.phone_e164),
        text: `${input.title}. ${input.body} ${pushEnableLine()}: ${enable} Reply STOP to opt out.`,
      });
      if (result.sent || result.reason === "off" || result.reason === "test") sms = 1;
    }
  }
  return { email, sms };
}

export async function deliverSavedAlerts(
  alerts: SavedAlert[],
  targets: (Target & { alertId?: string })[],
  kind: string,
  opts: { push?: boolean; bundleKey?: string; dedupe?: string; skipBundle?: boolean } = {},
) {
  if (!alerts.length) return { pushed: 0, emailed: 0, texted: 0 };
  bumpPeople(alerts.map((a) => a.userId));
  const alertType = kindToAlertType(kind);
  const preRacePersonal = kind === "pre_race_followed";
  const preRace = preRacePersonal || kind === "pre_race_community";
  if (!alertRulesOn() || (!alertType && !preRace) || alertsSchemaMissing()) {
    if (opts.push === false || !pushConfig()) return { pushed: 0, emailed: 0, texted: 0 };
    let pushed = 0;
    for (const alert of alerts) pushed += await pushOne(alert, targets, kind);
    return { pushed, emailed: 0, texted: 0 };
  }
  if (alertType && !alertTypeOn(alertType)) return { pushed: 0, emailed: 0, texted: 0 };

  const windowMs = bundleWindowMs();
  if (!preRace && !opts.skipBundle && windowMs > 0 && alertType && shouldBundle(alertType)) {
    const ends = new Date(Date.now() + windowMs).toISOString();
    for (const alert of alerts) {
      await queueBundle({
        userId: alert.userId,
        bundleKey: opts.bundleKey ?? `${alertType}:${alert.link ?? "x"}`,
        alertType: alertType!,
        item: { title: alert.title, body: alert.body, link: alert.link, alertId: alert.id, kind },
        windowEndsAt: ends,
      });
      await claimDelivery({
        userId: alert.userId,
        alertType: alertType!,
        channel: "bell",
        dedupeKey: opts.dedupe ?? `bell:${alert.id}`,
        title: alert.title ?? undefined,
        body: alert.body,
        link: alert.link ?? undefined,
        bundled: true,
      });
    }
    return { pushed: 0, emailed: 0, texted: 0 };
  }

  const deliveryType = alertType ?? "racing_follow";

  let pushed = 0;
  let emailed = 0;
  let texted = 0;
  const now = Date.now();
  for (const alert of alerts) {
    const prefs = await loadPrefs(alert.userId);
    const dedupe = opts.dedupe ?? `alert:${alert.id}`;
    await claimDelivery({
      userId: alert.userId,
      alertType: deliveryType,
      channel: "bell",
      dedupeKey: `bell:${dedupe}`,
      title: alert.title ?? undefined,
      body: alert.body,
      link: alert.link ?? undefined,
    });
    const quiet = !preRacePersonal && inQuietHours(now, { start: prefs.quietStart, end: prefs.quietEnd, timeZone: prefs.timezone });
    const sentToday = await pushesSentToday(alert.userId, dayStartIso(now));
    const capped = !preRacePersonal && !underPushCap(sentToday, prefs.dailyPushCap);
    const subscribed = await hasPushSubscription(alert.userId);
    const link = withClickRef(alert.link ?? "/dashboard", alert.id);
    if (opts.push !== false && subscribed && !quiet && !capped) {
      const claimed = await claimDelivery({
        userId: alert.userId,
        alertType: deliveryType,
        channel: "push",
        dedupeKey: dedupe,
        title: alert.title ?? undefined,
        body: alert.body,
        link,
      });
      if (claimed) pushed += await pushOne({ ...alert, link }, targets, kind);
      continue;
    }
    if (!subscribed) {
      const fallback = await fallbackChannels({
        userId: alert.userId,
        alertType: deliveryType,
        title: alert.title ?? "Stayblz",
        body: alert.body,
        link,
        dedupe,
        deliveryHint: alert.id,
      });
      emailed += fallback.email;
      texted += fallback.sms;
    }
  }
  return { pushed, emailed, texted };
}

export async function flushAlertBundles(now = Date.now()) {
  if (!alertRulesOn()) return 0;
  const rows = await dueBundles(new Date(now).toISOString());
  let flushed = 0;
  for (const row of rows) {
    const items = (Array.isArray(row.items) ? row.items : []) as BundleItem[];
    const copy = bundleCopy(String(row.alert_type), items);
    await markBundleFlushed(String(row.id));
    const fake: SavedAlert = {
      id: String(row.id),
      userId: String(row.user_id),
      kind: String(row.alert_type),
      title: copy.title,
      body: copy.body,
      link: copy.link,
    };
    const subs = await supabase.from("push_subscriptions").select("user_id,endpoint,p256dh,auth").eq("user_id", row.user_id);
    const deviceTargets = (subs.data ?? []).map((s: { user_id: string; endpoint: string; p256dh: string; auth: string }) => ({
      userId: s.user_id,
      endpoint: s.endpoint,
      p256dh: s.p256dh,
      auth: s.auth,
      alertId: fake.id,
    }));
    await deliverSavedAlerts([fake], deviceTargets, String(row.alert_type), {
      skipBundle: true,
      dedupe: `bundle:${row.bundle_key}:${row.id}`,
      bundleKey: String(row.bundle_key),
    });
    flushed++;
  }
  return flushed;
}
