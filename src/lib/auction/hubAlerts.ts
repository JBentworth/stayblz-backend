import { supabase } from "../supabase";
import { notify } from "../notify";
import { APP_ZONE } from "../appTime";

const ZONE = APP_ZONE;

/** 10pm through 6:59am in Utah. Alerts wait until 7am. */
export function quietHours(now = new Date()): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" }).format(now));
  return hour >= 22 || hour < 7;
}

export function nextMorning(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, hour: "numeric", hourCycle: "h23" }).format(now));
  const day = hour >= 22 ? shiftDay(parts, 1) : parts;
  return new Date(`${day}T14:00:00Z`).toISOString();
}

function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * One alert per person per sale or hip each hour. Extra changes in that hour are folded into the same note.
 * Quiet hours hold the note until 7am Utah time. The bell uses the auctions preference.
 */
export async function queueHubAlert(input: { accountId: string; targetKey: string; line: string; link: string; now?: Date }) {
  const now = input.now ?? new Date();
  const sent = await supabase.from("hub_alert_sent").select("sent_at").eq("account_id", input.accountId).eq("target_key", input.targetKey).maybeSingle();
  const sentAt = sent.data?.sent_at ?? null;
  const recent = !!sentAt && Date.now() - Date.parse(sentAt) < 60 * 60 * 1000;
  const hold = quietHours(now) || recent;
  const existing = await supabase.from("hub_alert_queue").select("lines,not_before").eq("account_id", input.accountId).eq("target_key", input.targetKey).maybeSingle();
  const lines = [...(existing.data?.lines ?? []), input.line].slice(0, 20);
  const notBefore = quietHours(now) ? nextMorning(now) : recent && sentAt ? new Date(Date.parse(sentAt) + 60 * 60 * 1000).toISOString() : now.toISOString();
  if (existing.data) {
    await supabase.from("hub_alert_queue").update({ lines, not_before: existing.data.not_before < notBefore ? notBefore : existing.data.not_before }).eq("account_id", input.accountId).eq("target_key", input.targetKey);
  } else {
    await supabase.from("hub_alert_queue").insert({ account_id: input.accountId, target_key: input.targetKey, lines, not_before: notBefore });
  }
  if (!hold) await flushHubAlerts(now);
  return { held: hold, link: input.link };
}

export async function flushHubAlerts(now = new Date()): Promise<number> {
  if (quietHours(now)) return 0;
  const { data, error } = await supabase.from("hub_alert_queue").select("account_id,target_key,lines,not_before").lte("not_before", now.toISOString()).limit(100);
  if (error || !data?.length) return 0;
  let sent = 0;
  for (const row of data) {
    const previous = await supabase.from("hub_alert_sent").select("sent_at").eq("account_id", row.account_id).eq("target_key", row.target_key).maybeSingle();
    if (previous.data?.sent_at && Date.parse(now.toISOString()) - Date.parse(previous.data.sent_at) < 60 * 60 * 1000) continue;
    const lines: string[] = row.lines ?? [];
    const link = row.target_key.startsWith("hip:") ? `/auctions/hips/${row.target_key.slice(4)}` : `/auctions/${row.target_key.slice(5)}`;
    notify({
      kind: "auction",
      to: [row.account_id],
      title: lines.length > 1 ? `${lines.length} auction updates` : "Auction update",
      body: lines.join(" "),
      link,
      ref: `auction:${row.target_key}:${now.toISOString().slice(0, 13)}`,
    });
    await supabase.from("hub_alert_sent").upsert({ account_id: row.account_id, target_key: row.target_key, sent_at: now.toISOString() }, { onConflict: "account_id,target_key" });
    await supabase.from("hub_alert_queue").delete().eq("account_id", row.account_id).eq("target_key", row.target_key);
    sent += 1;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

/** Off in tests and when FEATURE_AUCTIONS_HUB is off. Checks the queue every minute. */
export function startHubAlerts(): boolean {
  if (timer || process.env.NODE_ENV === "test" || (process.env.FEATURE_AUCTIONS_HUB ?? "on").trim().toLowerCase() === "off") return false;
  timer = setInterval(() => void flushHubAlerts().catch(() => undefined), 60_000);
  timer.unref?.();
  return true;
}
