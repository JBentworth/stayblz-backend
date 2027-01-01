/**
 * Daily foaling-watch Stayblz Chat DMs for configured repro_alert_recipients.
 * Missing tables skip quietly. REPRO_REMINDERS=off or REPRO_DAILY_SUMMARY=off turns the job off.
 */
import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { messageArrived, rememberMembers } from "./chatLive";
import { notifyChat } from "./chatAlerts";
import { schemaMissing, warnOnce } from "./schemaGap";
import { horseName } from "./repro";
import { livePregnancies, withDeletedAtFallback, withoutDeletedPregnancyReminders } from "./reproPregnancy";
import { isUuid } from "../middleware/stable";
import { channelResult, fanOutRecipientChannels, logDmDelivery } from "./reproAlertDelivery";

export const MAX_DM = 4000;
const DEFAULT_ZONE = "America/Denver";
const DAY_MS = 86_400_000;

export type RecipientRow = {
  id: string;
  stable_id: string;
  user_id: string;
  role: string;
  push_reminders: boolean;
  daily_dm: boolean;
  dm_sender_id: string | null;
  send_hour_local: number;
  timezone: string;
  summary_window_days: number;
  enabled: boolean;
  last_daily_dm_date: string | null;
  email_backup?: boolean;
  sms_backup?: boolean;
  backup_email?: string | null;
  backup_phone?: string | null;
};

type PregnancyLine = {
  mareName: string;
  stallion: string;
  breedDate: string | null;
  dueDate: string;
  daysLeft: number;
  extra: string;
};

type ReminderLine = {
  title: string;
  horseName: string;
  dueAt: string;
};

export function validTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 80) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function localClock(timeZone: string, now = Date.now()) {
  const zone = validTimeZone(timeZone) ? timeZone : DEFAULT_ZONE;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = Number(get("hour"));
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number.isInteger(hour) ? hour : 0,
    timeZone: zone,
  };
}

export function addDays(day: string, days: number) {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  return new Date(ms + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / DAY_MS);
}

export function dailyClientId(stableId: string, userId: string, day: string, test = false) {
  const hex = createHash("sha256")
    .update(["stayblz-repro-daily", stableId, userId, day, test ? `test:${Date.now()}` : "daily"].join(":"))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function dayText(value: unknown) {
  if (value == null || value === "") return null;
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

function clipBody(text: string) {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_DM) return trimmed;
  return `${trimmed.slice(0, MAX_DM - 20).trimEnd()}\n…truncated`;
}

function extraNote(collar: string, recipNotes: string) {
  const bits = [collar ? `collar ${collar}` : "", recipNotes].filter(Boolean);
  return bits.length ? ` (${bits.join("; ")})` : "";
}

function pregnancyLine(row: PregnancyLine, compact: boolean) {
  const due = row.daysLeft < 0 ? `${Math.abs(row.daysLeft)}d overdue` : row.daysLeft === 0 ? "due today" : `${row.daysLeft}d left`;
  if (compact) return `• ${row.mareName} — ${row.dueDate} (${due})${row.extra}`;
  const stallion = row.stallion ? ` x ${row.stallion}` : "";
  const bred = row.breedDate ? `, bred ${row.breedDate}` : "";
  return `• ${row.mareName}${stallion}${bred}, due ${row.dueDate}, ${due}${row.extra}`;
}

export function buildDailySummary(input: {
  stableName: string;
  date: string;
  windowDays: number;
  pregnancies: PregnancyLine[];
  reminders: ReminderLine[];
  checkins: string[];
}) {
  const dueNow = input.pregnancies.filter((row) => row.daysLeft <= 0).sort((a, b) => a.daysLeft - b.daysLeft);
  const soon = input.pregnancies.filter((row) => row.daysLeft >= 1 && row.daysLeft <= 10).sort((a, b) => a.daysLeft - b.daysLeft);
  const later = input.pregnancies
    .filter((row) => row.daysLeft >= 11 && row.daysLeft <= input.windowDays)
    .sort((a, b) => a.daysLeft - b.daysLeft);
  const lines = [`Foaling Watch Daily Summary — ${input.stableName} (${input.date})`, ""];
  const section = (title: string, items: string[]) => {
    lines.push(title);
    if (!items.length) lines.push("• None");
    else lines.push(...items);
    lines.push("");
  };
  section(
    "Due Today / Overdue (LIVE FOALING DATE)",
    dueNow.map((row) => pregnancyLine(row, false)),
  );
  section(
    "Due Within 10 Days",
    soon.map((row) => pregnancyLine(row, false)),
  );
  if (input.windowDays >= 11) {
    section(
      `Coming Up (11–${input.windowDays} Days)`,
      later.map((row) => pregnancyLine(row, true)),
    );
  }
  section(
    "Reminders Due Today / Next 3 Days",
    input.reminders.map((row) => `• ${row.horseName}: ${row.title} (${row.dueAt})`),
  );
  if (input.checkins.length) {
    section("Foaling check-ins", input.checkins);
  }
  return clipBody(lines.join("\n"));
}

async function loadStableName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name,owner_id").eq("id", stableId).maybeSingle();
  return {
    name: typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "Stable",
    ownerId: isUuid(data?.owner_id) ? (data!.owner_id as string) : null,
  };
}

async function resolveSender(row: RecipientRow, ownerId: string | null) {
  if (isUuid(row.dm_sender_id) && row.dm_sender_id !== row.user_id) return row.dm_sender_id;
  if (ownerId && ownerId !== row.user_id) return ownerId;
  const { data } = await supabase
    .from("stable_memberships")
    .select("user_id")
    .eq("stable_id", row.stable_id)
    .eq("role", "owner")
    .limit(1);
  const fallback = (data ?? [])[0]?.user_id;
  return isUuid(fallback) && fallback !== row.user_id ? fallback : null;
}

async function displayName(userId: string) {
  const { data } = await supabase.from("accounts").select("first_name,last_name").eq("id", userId).limit(1);
  const person = (data as { first_name?: string; last_name?: string }[] | null)?.[0];
  const name = person ? `${person.first_name ?? ""} ${person.last_name ?? ""}`.trim() : "";
  return name || "Member";
}

async function loadPregnancies(stableId: string, today: string, windowDays: number): Promise<PregnancyLine[]> {
  const until = addDays(today, windowDays);
  const { data, error } = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select("id,carrying_horse_id,stallion_name,cycle_id,conception_date,expected_foaling_date,status")
      .eq("stable_id", stableId)
      .in("status", ["in_foal", "foal_watch"])
      .lte("expected_foaling_date", until)
      .order("expected_foaling_date", { ascending: true })
      .limit(200);
    if (live) query = livePregnancies(query);
    return query;
  });
  if (error || !data?.length) return [];
  const horseIds = [...new Set(data.map((row) => row.carrying_horse_id as string))];
  const cycleIds = [...new Set(data.map((row) => row.cycle_id as string | null).filter((id): id is string => !!id))];
  const [{ data: horses }, { data: mares }, cycles] = await Promise.all([
    supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).in("id", horseIds),
    supabase.from("repro_mares").select("member_horse_id,recip_notes").eq("stable_id", stableId).in("member_horse_id", horseIds),
    cycleIds.length
      ? supabase.from("repro_cycles").select("id,breeding_dates,stallion_name").eq("stable_id", stableId).in("id", cycleIds)
      : Promise.resolve({ data: [] as Record<string, unknown>[] }),
  ]);
  const horseById = new Map((horses ?? []).map((row) => [row.id as string, row as Record<string, unknown>]));
  const mareByHorse = new Map((mares ?? []).map((row) => [row.member_horse_id as string, row as Record<string, unknown>]));
  const cycleById = new Map(((cycles.data ?? []) as Record<string, unknown>[]).map((row) => [row.id as string, row]));
  return data.map((row) => {
    const horse = horseById.get(row.carrying_horse_id as string);
    const inventory = horse?.inventory && typeof horse.inventory === "object" ? (horse.inventory as Record<string, unknown>) : {};
    const collarRaw = inventory.collar ?? inventory.collarNumber ?? inventory.collar_number;
    const collar = typeof collarRaw === "string" || typeof collarRaw === "number" ? String(collarRaw).trim() : "";
    const mare = mareByHorse.get(row.carrying_horse_id as string);
    const recipNotes = typeof mare?.recip_notes === "string" ? mare.recip_notes.trim() : "";
    const cycle = row.cycle_id ? cycleById.get(row.cycle_id as string) : undefined;
    const breedDates = Array.isArray(cycle?.breeding_dates) ? (cycle!.breeding_dates as unknown[]).map(dayText).filter(Boolean) : [];
    const dueDate = dayText(row.expected_foaling_date) ?? today;
    return {
      mareName: horseName(horse?.inventory),
      stallion: String(row.stallion_name || cycle?.stallion_name || "").trim(),
      breedDate: (breedDates[breedDates.length - 1] as string | undefined) ?? dayText(row.conception_date),
      dueDate,
      daysLeft: daysBetween(today, dueDate),
      extra: extraNote(collar, recipNotes),
    };
  });
}

async function loadReminders(stableId: string, today: string, timeZone: string): Promise<ReminderLine[]> {
  const until = addDays(today, 3);
  const { data, error } = await supabase
    .from("repro_reminders")
    .select("id,member_horse_id,pregnancy_id,title,due_at,status")
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .order("due_at", { ascending: true })
    .limit(200);
  if (error || !data?.length) return [];
  const liveReminders = await withoutDeletedPregnancyReminders(data as Array<{ member_horse_id?: unknown; pregnancy_id?: unknown; title?: unknown; due_at?: unknown }>);
  const inWindow = liveReminders.filter((row) => {
    const local = localClock(timeZone, Date.parse(String(row.due_at))).date;
    return local >= today && local <= until;
  });
  if (!inWindow.length) return [];
  const horseIds = [...new Set(inWindow.map((row) => row.member_horse_id as string))];
  const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).in("id", horseIds);
  const names = new Map((horses ?? []).map((row) => [row.id as string, horseName(row.inventory)]));
  return inWindow.map((row) => ({
    title: String(row.title || "Reminder"),
    horseName: names.get(row.member_horse_id as string) ?? "Horse",
    dueAt: localClock(timeZone, Date.parse(String(row.due_at))).date,
  }));
}

async function loadCheckinNotes(stableId: string, today: string, timeZone: string): Promise<string[]> {
  const { data, error } = await supabase.from("repro_foaling_checkins").select("*").eq("stable_id", stableId).limit(200);
  if (error) {
    if (!schemaMissing(error)) warnOnce("repro-checkins", "[repro] foaling check-ins could not be read.");
    return [];
  }
  const rows = (data ?? []) as Record<string, unknown>[];
  const notes: string[] = [];
  const checkedToday = new Set<string>();
  for (const row of rows) {
    const horseId = String(row.member_horse_id ?? row.carrying_horse_id ?? row.pregnancy_id ?? "");
    const when = dayText(row.checked_on) ?? dayText(row.check_date) ?? (row.checked_at ? localClock(timeZone, Date.parse(String(row.checked_at))).date : null);
    if (when === today && horseId) checkedToday.add(horseId);
    if (row.bring_inside === true) {
      notes.push(`• Bring inside: ${horseId || "a mare on watch"}`);
    }
  }
  const { data: watch } = await withDeletedAtFallback((live) => {
    let query = supabase
      .from("repro_pregnancies")
      .select("id,carrying_horse_id")
      .eq("stable_id", stableId)
      .eq("status", "foal_watch")
      .limit(100);
    if (live) query = livePregnancies(query);
    return query;
  });
  const missing = (watch ?? []).filter((row) => !checkedToday.has(String(row.carrying_horse_id)) && !checkedToday.has(String(row.id)));
  if (missing.length) {
    const horseIds = missing.map((row) => row.carrying_horse_id as string);
    const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).in("id", horseIds);
    const names = new Map((horses ?? []).map((row) => [row.id as string, horseName(row.inventory)]));
    for (const row of missing) notes.push(`• Missing today's check-in: ${names.get(row.carrying_horse_id as string) ?? "Mare"}`);
  }
  return notes.slice(0, 20);
}

export async function stableInSeason(stableId: string, today: string, windowDays: number, timeZone: string) {
  const pregnancies = await loadPregnancies(stableId, today, windowDays);
  if (pregnancies.some((row) => row.daysLeft <= windowDays)) return true;
  const reminders = await loadReminders(stableId, today, timeZone);
  return reminders.length > 0;
}

async function claimDailyDm(id: string, today: string, previous: string | null) {
  if (!previous) {
    const claimed = await supabase
      .from("repro_alert_recipients")
      .update({ last_daily_dm_date: today, updated_at: new Date().toISOString() })
      .eq("id", id)
      .is("last_daily_dm_date", null)
      .select("id")
      .maybeSingle();
    return !claimed.error && !!claimed.data;
  }
  if (previous >= today) return false;
  const claimed = await supabase
    .from("repro_alert_recipients")
    .update({ last_daily_dm_date: today, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("last_daily_dm_date", previous)
    .lt("last_daily_dm_date", today)
    .select("id")
    .maybeSingle();
  return !claimed.error && !!claimed.data;
}

async function releaseDailyDm(id: string, today: string, previous: string | null) {
  await supabase
    .from("repro_alert_recipients")
    .update({ last_daily_dm_date: previous, updated_at: new Date().toISOString() })
    .eq("id", id)
    .eq("last_daily_dm_date", today);
}

export async function sendDailySummary(
  row: RecipientRow,
  options: { now?: number; test?: boolean } = {},
): Promise<
  | { ok: true; body: string; conversationId: string; channels: Record<string, { ok: boolean; status: string; detail: string }> }
  | { ok: false; detail: string; skipped?: boolean; channels?: Record<string, { ok: boolean; status: string; detail: string }> }
> {
  const now = options.now ?? Date.now();
  const clock = localClock(row.timezone, now);
  const stable = await loadStableName(row.stable_id);
  const senderId = await resolveSender(row, stable.ownerId);
  if (!senderId) return { ok: false, detail: "No stable owner is available to send the daily summary." };
  const [pregnancies, reminders, checkins] = await Promise.all([
    loadPregnancies(row.stable_id, clock.date, row.summary_window_days),
    loadReminders(row.stable_id, clock.date, clock.timeZone),
    loadCheckinNotes(row.stable_id, clock.date, clock.timeZone),
  ]);
  const inSeason = pregnancies.some((item) => item.daysLeft <= row.summary_window_days) || reminders.length > 0;
  if (!inSeason && !options.test) return { ok: false, detail: "off-season", skipped: true };
  const built = buildDailySummary({
    stableName: stable.name,
    date: clock.date,
    windowDays: row.summary_window_days,
    pregnancies,
    reminders,
    checkins,
  });
  const body = clipBody(options.test ? `TEST foaling alert — this is a drill, not a live foaling.\n\n${built}` : built);
  const display = await displayName(senderId);
  const started = await supabase.rpc("chat_start_direct_user", {
    p_user: senderId,
    p_display: display,
    p_other: row.user_id,
  });
  if (started.error || !started.data) {
    const message = started.error?.message ?? "";
    if (/blocked/.test(message)) return { ok: false, detail: "Those two accounts cannot message each other." };
    if (/no_account/.test(message)) return { ok: false, detail: "The recipient does not have an active Stayblz account." };
    return { ok: false, detail: "The chat server was busy." };
  }
  const conversationId = String(started.data);
  await supabase.from("personal_conversations").update({ requested_ids: [] }).eq("id", conversationId);
  const clientId = dailyClientId(row.stable_id, row.user_id, clock.date, !!options.test);
  const sent = await supabase.rpc("chat_send", {
    p_kind: "personal",
    p_user: senderId,
    p_stable: null,
    p_conversation: conversationId,
    p_display: display,
    p_body: body,
    p_client: clientId,
    p_reply: null,
    p_attachment: null,
    p_forwarded: false,
  });
  const payload = {
    alertKind: (options.test ? "test" : "daily_summary") as "test" | "daily_summary",
    refId: options.test ? `repro-test-${row.id}-${clock.date}` : `repro-daily-${row.stable_id}-${row.user_id}-${clock.date}`,
    title: options.test ? `TEST Foaling Watch Daily Summary — ${stable.name}` : `Foaling Watch Daily Summary — ${stable.name}`,
    body: options.test ? `TEST: ${body.split("\n").slice(0, 4).join(" ")}` : body.split("\n").slice(0, 6).join(" "),
    link: "/reproduction",
  };
  if (sent.error || !sent.data?.id) {
    await logDmDelivery(row, payload, channelResult("failed", "The daily summary could not be sent."));
    const channels = await fanOutRecipientChannels(row, payload);
    return { ok: false, detail: "The daily summary could not be sent.", channels: { dm: channelResult("failed", "The daily summary could not be sent."), ...channels } };
  }
  const { data: chat } = await supabase.from("personal_conversations").select("member_ids").eq("id", conversationId).limit(1);
  const members = (chat as { member_ids?: string[] }[] | null)?.[0]?.member_ids;
  if (Array.isArray(members)) rememberMembers("personal", conversationId, members);
  messageArrived("personal", conversationId, senderId);
  void notifyChat("personal", conversationId, senderId, { type: "message", messageId: sent.data.id });
  await logDmDelivery(row, payload, channelResult("sent", "Stayblz Chat DM sent."));
  const channels = await fanOutRecipientChannels(row, payload);
  return { ok: true, body, conversationId, channels: { dm: channelResult("sent", "Stayblz Chat DM sent."), ...channels } };
}

let running = false;

export async function runReproDailySummary(now = Date.now()): Promise<number> {
  if (running) return 0;
  running = true;
  let sent = 0;
  try {
    const { data, error } = await supabase
      .from("repro_alert_recipients")
      .select("id,stable_id,user_id,role,push_reminders,daily_dm,dm_sender_id,send_hour_local,timezone,summary_window_days,enabled,last_daily_dm_date,email_backup,sms_backup,backup_email,backup_phone")
      .eq("enabled", true)
      .eq("daily_dm", true)
      .limit(500);
    if (error) {
      if (schemaMissing(error)) {
        warnOnce("repro-daily-summary", "[repro] alert recipient tables are not on this database yet.");
        return 0;
      }
      return 0;
    }
    for (const raw of (data ?? []) as RecipientRow[]) {
      const row = { ...raw, last_daily_dm_date: dayText(raw.last_daily_dm_date) };
      const clock = localClock(row.timezone, now);
      if (clock.hour < row.send_hour_local) continue;
      if (row.last_daily_dm_date && row.last_daily_dm_date >= clock.date) continue;
      const inSeason = await stableInSeason(row.stable_id, clock.date, row.summary_window_days, clock.timeZone);
      if (!inSeason) continue;
      const claimed = await claimDailyDm(row.id, clock.date, row.last_daily_dm_date);
      if (!claimed) continue;
      const result = await sendDailySummary(row, { now });
      if (result.ok) sent += 1;
      else await releaseDailyDm(row.id, clock.date, row.last_daily_dm_date);
    }
  } catch {
    /* The next pass tries again. */
  } finally {
    running = false;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

export function startReproDailySummary(): boolean {
  if (timer || process.env.REPRO_REMINDERS === "off" || process.env.REPRO_DAILY_SUMMARY === "off") return false;
  const tick = () => void runReproDailySummary().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
