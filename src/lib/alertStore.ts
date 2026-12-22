import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import { DEFAULT_PUSH_CAP, DEFAULT_QUIET_END, DEFAULT_QUIET_START, DEFAULT_ZONE, safeZone } from "./alertRules";

export interface AlertPrefs {
  timezone: string;
  quietStart: number;
  quietEnd: number;
  dailyPushCap: number;
  liveRacing: boolean;
}

const DEFAULT_PREFS: AlertPrefs = {
  timezone: DEFAULT_ZONE,
  quietStart: DEFAULT_QUIET_START,
  quietEnd: DEFAULT_QUIET_END,
  dailyPushCap: DEFAULT_PUSH_CAP,
  liveRacing: true,
};

let missing = false;

export function alertsSchemaMissing() {
  return missing;
}

function noteMissing(error: { code?: string; message?: string } | null | undefined) {
  if (schemaMissing(error)) {
    missing = true;
    warnOnce("alert-engagement", "[alerts] skipped (migration 202612290001 not applied)");
    return true;
  }
  return false;
}

export async function recordAppEvent(userId: string | null, event: string, props: Record<string, unknown> = {}) {
  if (!/^[a-z][a-z0-9_]{1,59}$/.test(event)) return;
  const { error } = await supabase.from("app_events").insert({
    user_id: userId && isUuid(userId) ? userId : null,
    event,
    props,
  });
  if (error) noteMissing(error);
}

export async function touchLastActive(userId: string) {
  if (!isUuid(userId)) return;
  const { error } = await supabase.rpc("touch_last_active", { p_user: userId, p_min_seconds: 900 });
  if (error) noteMissing(error);
}

export async function loadPrefs(userId: string): Promise<AlertPrefs> {
  const { data, error } = await supabase.from("alert_prefs").select("timezone,quiet_start,quiet_end,daily_push_cap,live_racing").eq("user_id", userId).maybeSingle();
  if (error) {
    noteMissing(error);
    return DEFAULT_PREFS;
  }
  if (!data) return DEFAULT_PREFS;
  return {
    timezone: safeZone(data.timezone),
    quietStart: Number(data.quiet_start ?? DEFAULT_QUIET_START),
    quietEnd: Number(data.quiet_end ?? DEFAULT_QUIET_END),
    dailyPushCap: Number(data.daily_push_cap ?? DEFAULT_PUSH_CAP),
    liveRacing: data.live_racing !== false,
  };
}

export async function savePrefs(userId: string, patch: Partial<AlertPrefs>) {
  const current = await loadPrefs(userId);
  const next = { ...current, ...patch, timezone: safeZone(patch.timezone ?? current.timezone) };
  const { error } = await supabase.from("alert_prefs").upsert({
    user_id: userId,
    timezone: next.timezone,
    quiet_start: next.quietStart,
    quiet_end: next.quietEnd,
    daily_push_cap: next.dailyPushCap,
    live_racing: next.liveRacing,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
  if (error) noteMissing(error);
  return next;
}

export async function claimDelivery(row: {
  userId: string;
  alertType: string;
  channel: "bell" | "push" | "email" | "sms";
  dedupeKey: string;
  title?: string;
  body?: string;
  link?: string;
  bundled?: boolean;
}) {
  const { data, error } = await supabase
    .from("alert_deliveries")
    .insert({
      user_id: row.userId,
      alert_type: row.alertType,
      channel: row.channel,
      dedupe_key: row.dedupeKey.slice(0, 160),
      title: row.title ?? null,
      body: row.body ?? null,
      link: row.link ?? null,
      bundled: !!row.bundled,
    })
    .select("id")
    .maybeSingle();
  if (error) {
    if (noteMissing(error)) return null;
    return null;
  }
  return data?.id ? String(data.id) : null;
}

export async function pushesSentToday(userId: string, dayStartIso: string) {
  const { count, error } = await supabase
    .from("alert_deliveries")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("channel", "push")
    .gte("created_at", dayStartIso);
  if (error) {
    noteMissing(error);
    return 0;
  }
  return count ?? 0;
}

export async function hasPushSubscription(userId: string) {
  const { count, error } = await supabase.from("push_subscriptions").select("endpoint", { count: "exact", head: true }).eq("user_id", userId);
  if (error) return false;
  return (count ?? 0) > 0;
}

export async function markPushEnabled(userId: string, on: boolean, source?: string | null) {
  const { error } = await supabase.rpc("alert_set_push_enabled", { p_user: userId, p_on: on, p_source: source ?? null });
  if (error) noteMissing(error);
}

export async function queueBundle(input: {
  userId: string;
  bundleKey: string;
  alertType: string;
  item: Record<string, unknown>;
  windowEndsAt: string;
}) {
  const existing = await supabase
    .from("alert_bundles")
    .select("id,items")
    .eq("user_id", input.userId)
    .eq("bundle_key", input.bundleKey)
    .is("flushed_at", null)
    .maybeSingle();
  if (existing.error) {
    noteMissing(existing.error);
    return;
  }
  if (existing.data) {
    const items = Array.isArray(existing.data.items) ? existing.data.items : [];
    await supabase.from("alert_bundles").update({ items: [...items, input.item] }).eq("id", existing.data.id);
    return;
  }
  const { error } = await supabase.from("alert_bundles").insert({
    user_id: input.userId,
    bundle_key: input.bundleKey.slice(0, 120),
    alert_type: input.alertType,
    items: [input.item],
    window_ends_at: input.windowEndsAt,
  });
  if (error) noteMissing(error);
}

export async function dueBundles(nowIso: string) {
  const { data, error } = await supabase
    .from("alert_bundles")
    .select("id,user_id,bundle_key,alert_type,items")
    .is("flushed_at", null)
    .lte("window_ends_at", nowIso)
    .limit(80);
  if (error) {
    noteMissing(error);
    return [];
  }
  return data ?? [];
}

export async function markBundleFlushed(id: string) {
  await supabase.from("alert_bundles").update({ flushed_at: new Date().toISOString() }).eq("id", id);
}

export async function markOpened(deliveryId: string, userId: string | null) {
  if (!isUuid(deliveryId)) return null;
  const { data } = await supabase.from("alert_deliveries").select("id,user_id,alert_type,link,opened_at").eq("id", deliveryId).maybeSingle();
  if (!data) return null;
  if (!data.opened_at) await supabase.from("alert_deliveries").update({ opened_at: new Date().toISOString() }).eq("id", deliveryId);
  await recordAppEvent(userId ?? data.user_id, "alert_opened", { deliveryId, alertType: data.alert_type, link: data.link });
  return data;
}

export async function emailUnsubscribed(userId: string, category: string) {
  const { data } = await supabase.from("alert_email_unsubs").select("category").eq("user_id", userId).eq("category", category).maybeSingle();
  if (data) return true;
  const { data: account } = await supabase.from("accounts").select("email_unsubscribed_at").eq("id", userId).maybeSingle();
  return !!account?.email_unsubscribed_at;
}

export async function unsubscribeEmail(userId: string, category: string | null) {
  if (category) {
    await supabase.from("alert_email_unsubs").upsert({ user_id: userId, category, unsubscribed_at: new Date().toISOString() }, { onConflict: "user_id,category" });
    return;
  }
  await supabase.rpc("alert_set_sms_opt_in", { p_user: userId, p_on: false, p_source: "email" });
}
