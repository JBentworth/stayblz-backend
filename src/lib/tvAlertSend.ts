import { supabase } from "./supabase";
import { notify } from "./notify";
import { featureOn } from "./features";
import {
  planTvAlert,
  streamMoments,
  tvAlertRef,
  tvLink,
  bundleLine,
  type TvAlertDelivery,
  type TvAlertType,
  type TvTargetType,
} from "./tvAlerts";

/** Bell, and Web Push when the existing push keys are set. No email or SMS. */
export const bellDelivery: TvAlertDelivery = {
  async send(alert) {
    notify({
      kind: "tv_alert",
      to: [alert.userId],
      title: alert.title,
      body: alert.body,
      link: alert.link,
      ref: alert.ref,
    });
  },
};

async function enabled(userId: string) {
  const { data } = await supabase.from("notification_settings").select("categories").eq("user_id", userId).maybeSingle();
  const level = (data?.categories as { tv?: string } | null)?.tv;
  return level !== "off";
}

async function prefs(userId: string) {
  const { data } = await supabase.from("tv_alert_preferences").select("timezone,live_during_quiet").eq("user_id", userId).maybeSingle();
  return {
    timezone: (data?.timezone as string) || "America/Denver",
    liveDuringQuiet: data?.live_during_quiet === true,
  };
}

export async function offerTvAlert(
  input: {
    userId: string;
    alertType: TvAlertType;
    targetType: TvTargetType;
    targetId: string;
    title: string;
    body: string;
    link: string;
  },
  delivery: TvAlertDelivery = bellDelivery,
  now = new Date(),
) {
  if (!featureOn("tvAlerts")) return "skipped" as const;
  const ref = tvAlertRef(input.targetType, input.targetId, now);
  const since = new Date(now.getTime() - 3600_000).toISOString();
  const recent = await supabase
    .from("tv_alert_deliveries")
    .select("id")
    .eq("user_id", input.userId)
    .eq("target_type", input.targetType)
    .eq("target_id", input.targetId)
    .gte("created_at", since)
    .limit(1);
  const pref = await prefs(input.userId);
  const plan = planTvAlert({
    enabled: await enabled(input.userId),
    now,
    timeZone: pref.timezone,
    liveDuringQuiet: pref.liveDuringQuiet,
    alertType: input.alertType,
    alreadyThisHour: (recent.data ?? []).length > 0,
  });
  if (plan.action === "skip") return "skipped" as const;
  const { error } = await supabase.from("tv_alert_deliveries").insert({
    user_id: input.userId,
    alert_type: input.alertType,
    target_type: input.targetType,
    target_id: input.targetId,
    title: input.title,
    body: input.body,
    link: input.link,
    bundle_count: Number(input.body.match(/^(\d+) new /)?.[1] ?? 1),
    status: plan.action === "queue" ? "queued" : "sent",
    send_after: plan.sendAfter,
    sent_at: plan.action === "send" ? now.toISOString() : null,
    ref,
  });
  if (error) return "skipped" as const;
  if (plan.action === "send") await delivery.send({ userId: input.userId, title: input.title, body: input.body, link: input.link, ref });
  return plan.action === "queue" ? ("queued" as const) : ("sent" as const);
}

/** Confirmed horse matches only. A suggestion from ingest does not call this. */
export async function offerConfirmedWorkout(input: { horseId: string; horseName: string; clipId: string; track: string; count?: number }) {
  const { data } = await supabase.from("tv_alert_subscriptions").select("user_id").eq("target_type", "horse").eq("target_id", input.horseId);
  const count = input.count ?? 1;
  const place = input.track || "Stayblz TV";
  const body = bundleLine(count, "workouts", place) ?? `${input.horseName} has a new workout.`;
  const link = count === 1 ? tvLink("workouts", input.clipId) : tvLink("workouts");
  let sent = 0;
  for (const row of data ?? []) {
    const result = await offerTvAlert({
      userId: row.user_id as string,
      alertType: "workout",
      targetType: "horse",
      targetId: input.horseId,
      title: "New workout",
      body,
      link,
    });
    if (result === "sent" || result === "queued") sent += 1;
  }
  return sent;
}

export async function offerTrackEvent(input: { trackId: string; trackName: string; alertType: "live" | "card" | "replay"; title: string }) {
  const [{ data: tracks }, { data: everyone }] = await Promise.all([
    supabase.from("tv_alert_subscriptions").select("user_id").eq("target_type", "track").eq("target_id", input.trackId),
    input.alertType === "replay"
      ? Promise.resolve({ data: [] as { user_id: string }[] })
      : supabase.from("tv_alert_subscriptions").select("user_id").eq("target_type", "all_live"),
  ]);
  const ids = new Set([...(tracks ?? []), ...(everyone ?? [])].map((row) => row.user_id as string));
  const link = tvLink(input.alertType === "replay" ? "replays" : "live");
  for (const userId of ids) {
    await offerTvAlert({
      userId,
      alertType: input.alertType,
      targetType: input.alertType === "replay" ? "track" : "track",
      targetId: input.trackId,
      title: input.title,
      body: input.title,
      link,
    });
  }
}

export async function offerDueStreams(now = new Date()) {
  const { data } = await supabase.from("tv_alert_subscriptions").select("user_id,target_id,heads_up,starts_at").eq("target_type", "stream");
  for (const row of data ?? []) {
    if (!row.starts_at) continue;
    for (const moment of streamMoments(new Date(row.starts_at as string), now, row.heads_up === true)) {
      await offerTvAlert({
        userId: row.user_id as string,
        alertType: moment,
        targetType: "stream",
        targetId: row.target_id as string,
        title: moment === "stream_heads_up" ? "Starting in 15 minutes" : "Your stream is starting",
        body: moment === "stream_heads_up" ? "A stream you asked about starts in about 15 minutes." : "A stream you asked about is starting.",
        link: tvLink("live"),
      }, bellDelivery, now);
    }
  }
}

export async function flushQueuedTvAlerts(now = new Date(), delivery: TvAlertDelivery = bellDelivery) {
  const { data } = await supabase.from("tv_alert_deliveries").select("id,user_id,title,body,link,ref,send_after").eq("status", "queued").limit(200);
  let sent = 0;
  for (const row of data ?? []) {
    if (row.send_after && Date.parse(row.send_after as string) > now.getTime()) continue;
    await delivery.send({
      userId: row.user_id as string,
      title: row.title as string,
      body: row.body as string,
      link: row.link as string,
      ref: row.ref as string,
    });
    await supabase.from("tv_alert_deliveries").update({ status: "sent", sent_at: now.toISOString() }).eq("id", row.id);
    sent += 1;
  }
  return sent;
}

export async function tvAlertMetrics() {
  const { data } = await supabase.from("tv_alert_deliveries").select("alert_type,status").limit(5000);
  const counts: Record<string, { sent: number; opened: number; queued: number }> = {};
  for (const row of data ?? []) {
    const type = row.alert_type as string;
    const bucket = counts[type] ?? { sent: 0, opened: 0, queued: 0 };
    if (row.status === "opened") bucket.opened += 1;
    else if (row.status === "queued") bucket.queued += 1;
    else bucket.sent += 1;
    counts[type] = bucket;
  }
  return counts;
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startTvAlertSweep() {
  if (timer || process.env.NODE_ENV === "test" || !featureOn("tvAlerts")) return false;
  const run = () => {
    flushQueuedTvAlerts().catch(() => undefined);
    offerDueStreams().catch(() => undefined);
  };
  setTimeout(run, 60_000).unref?.();
  timer = setInterval(run, 60_000);
  timer.unref?.();
  return true;
}
