/**
 * Multi-horse handoff V1. An owner sends one or more of their horses to a trainer or breeding farm.
 * The recipient gets a text (Telnyx, platform number) and/or an email (Resend) with /handoff/:token.
 * Follow-ups go out at 24h, 72h and 7 days after sending until the recipient accepts, declines,
 * or the owner cancels. Accepting gives the recipient read access to each horse's profile, vet
 * records, notes and race history through the handoff, and marks a warm Barn Office lead.
 *
 * Migration 202701010005_horse_handoffs.sql is not applied by deploy. Until it is, every handoff
 * route answers 503 { code: "schema_pending" } and the reminder job stays quiet.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { PRODUCTION_SITE } from "./site";
import { schemaMissing, warnOnce } from "./schemaGap";
import { normalizeUsPhoneE164, normalizePhoneE164, sendSms, smsAvailable } from "./sms";
import { sendAlertSms, alertSmsConfigured } from "./alertSms";
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml, transactionalEmailConfigured } from "./transactionalEmail";
import { communityStorage } from "./communityStorage";
import { allLimited } from "./limitConcurrency";
import { withBusyBackoff } from "./dbBusy";

const HANDOFF_LIST_COLUMNS =
  "id,sender_id,recipient_role,recipient_name,recipient_phone,recipient_email,note,token,status,sent_at,opened_at,accepted_at,accepted_by,declined_at,canceled_at,returned_at,last_reminded_at,reminder_count,sms_status,email_status";
const IN_CHUNK = 80;

async function readInChunks<T>(ids: string[], run: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += IN_CHUNK) chunks.push(unique.slice(i, i + IN_CHUNK));
  const pages = await allLimited(2, chunks.map((chunk) => () => run(chunk)));
  return pages.flat();
}

export const HANDOFF_ROLES = ["trainer", "breeding_farm"] as const;
export type HandoffRole = "trainer" | "breeding_farm" | "sale" | "auction_consignment";
export const TOKEN_RE = /^[0-9a-f]{64}$/;
export const MAX_HORSES = 20;
export const REMINDER_DELAYS_MS = [24 * 3600_000, 72 * 3600_000, 7 * 24 * 3600_000];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HORSE_STATUSES = ["racing", "training", "resting", "injured", "retired", "for_sale", "breeding"];

export class HandoffError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function isSchemaPending(error: unknown) {
  const pending = schemaMissing(error as { code?: string; message?: string } | null);
  if (pending) warnOnce("horse-handoffs", "[horse-handoff] tables are not available yet (migration 202701010005 not applied)");
  return pending;
}

export const schemaPendingBody = {
  error: "Horse handoffs aren't switched on yet. Try again soon.",
  code: "schema_pending",
};

export function handoffUrl(token: string) {
  return `${PRODUCTION_SITE}/handoff/${token}`;
}

export function roleLabel(role: string) {
  if (role === "breeding_farm") return "Breeding farm";
  if (role === "sale") return "Sale";
  if (role === "auction_consignment") return "Auction consignment";
  return "Trainer";
}

type Row = Record<string, any>;

/** Owner-facing live status. */
export function displayStatus(row: Row, horses: Row[]): { key: string; label: string } {
  const role = row.recipient_role;
  if (row.status === "canceled") return { key: "canceled", label: "Canceled" };
  if (row.status === "declined") return { key: "declined", label: "Declined" };
  if (row.status === "returned" || (horses.length > 0 && horses.every((h) => h.returned_at))) return { key: "returned", label: "Returned" };
  if (row.status === "accepted") {
    const someBack = horses.some((h) => h.returned_at);
    const base = role === "breeding_farm" ? "At breeding farm" : role === "trainer" ? "In training" : "Accepted";
    return { key: "accepted", label: someBack ? `${base} · some returned` : base };
  }
  if (row.opened_at) return { key: "pending", label: "Pending acceptance" };
  return { key: "sent", label: "Sent" };
}

function horseStatus(row: Row, link: Row) {
  if (link.returned_at) return { key: "returned", label: "Returned" };
  if (row.status === "accepted") return { key: "accepted", label: row.recipient_role === "breeding_farm" ? "At breeding farm" : "In training" };
  if (row.status === "sent") return row.opened_at ? { key: "pending", label: "Pending acceptance" } : { key: "sent", label: "Sent" };
  return displayStatus(row, []);
}

const clean = (value: unknown, max: number) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "");

export function parseCreate(body: Row) {
  const role = body?.recipientRole ?? body?.role;
  if (typeof role !== "string" || !(HANDOFF_ROLES as readonly string[]).includes(role))
    throw new HandoffError(400, "bad_role", "Choose Trainer or Breeding Farm.");
  const ids = Array.isArray(body?.horseIds) ? [...new Set(body.horseIds)] : [];
  if (!ids.length || ids.length > MAX_HORSES || ids.some((id) => typeof id !== "string" || !UUID_RE.test(id)))
    throw new HandoffError(400, "bad_horses", "Choose at least one of your horses.");
  const recipientName = clean(body?.recipientName ?? body?.name, 120);
  if (!recipientName) throw new HandoffError(400, "bad_name", "Enter the recipient's name.");
  const rawPhone = clean(body?.phone, 40);
  const phone = rawPhone ? normalizeUsPhoneE164(rawPhone) : null;
  if (rawPhone && !phone) throw new HandoffError(400, "bad_phone", "Enter a valid US phone number.");
  const email = clean(body?.email, 254).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HandoffError(400, "bad_email", "Check the email address.");
  if (!phone && !email) throw new HandoffError(400, "no_contact", "Enter a phone number, an email, or both.");
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";
  return { role: role as HandoffRole, horseIds: ids as string[], recipientName, phone, email: email || null, note: note || null };
}

async function ownedHorseIds(userId: string, ids: string[]) {
  const { data: own, error } = await supabase.from("owner_horses").select("id").in("id", ids).eq("owner_id", userId);
  if (error) throw error;
  const ok = new Set((own ?? []).map((h: Row) => h.id as string));
  const rest = ids.filter((id) => !ok.has(id));
  if (rest.length) {
    const co = await supabase.from("owner_horse_members").select("horse_id").in("horse_id", rest).eq("account_id", userId).eq("status", "accepted");
    if (!co.error) for (const row of co.data ?? []) ok.add((row as Row).horse_id);
  }
  return ok;
}

async function horseSummaries(ids: string[]) {
  const cleanIds = [...new Set(ids.filter((id) => typeof id === "string" && UUID_RE.test(id)))];
  if (!cleanIds.length) return new Map<string, Row>();
  const [horses, photos] = await Promise.all([
    readInChunks(cleanIds, async (chunk) => {
      const { data, error } = await supabase
        .from("owner_horses")
        .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,status,trainer,location,description,cover_image_id")
        .in("id", chunk);
      if (error) throw error;
      return (data ?? []) as Row[];
    }),
    readInChunks(cleanIds, async (chunk) => {
      const photos = await supabase.from("owner_horse_images").select("id,horse_id,position,kind").in("horse_id", chunk).order("position");
      return (photos.error ? [] : photos.data ?? []) as Row[];
    }),
  ]);
  photos.sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
  const firstPhoto = new Map<string, string>();
  for (const img of photos) {
    if (img.kind && img.kind !== "photo") continue;
    if (!firstPhoto.has(img.horse_id)) firstPhoto.set(img.horse_id, img.id);
  }
  const map = new Map<string, Row>();
  for (const h of horses) {
    map.set(h.id, {
      id: h.id,
      name: h.name,
      breed: h.breed,
      sex: h.sex,
      foaledYear: h.foaled_year,
      color: h.color,
      sire: h.sire,
      dam: h.dam,
      status: h.status,
      trainer: h.trainer,
      location: h.location,
      description: h.description,
      photoId: h.cover_image_id ?? firstPhoto.get(h.id) ?? null,
    });
  }
  return map;
}

async function linksFor(handoffIds: string[]) {
  const map = new Map<string, Row[]>();
  if (!handoffIds.length) return map;
  const rows = await readInChunks(handoffIds, async (chunk) => {
    const { data, error } = await supabase
      .from("horse_handoff_horses")
      .select("id,handoff_id,horse_id,returned_at,return_strategy,strategy_updated_at,created_at")
      .in("handoff_id", chunk)
      .order("created_at");
    if (error) throw error;
    return (data ?? []) as Row[];
  });
  rows.sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
  for (const row of rows) {
    const list = map.get(row.handoff_id) ?? [];
    list.push(row);
    map.set(row.handoff_id, list);
  }
  return map;
}

async function accountNames(ids: string[]) {
  const map = new Map<string, string>();
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return map;
  const { data } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique);
  for (const a of (data ?? []) as Row[]) map.set(a.id, `${a.first_name ?? ""} ${a.last_name ?? ""}`.trim() || "Stayblz member");
  return map;
}

function photoPath(token: string, horseId: string, photoId: string | null) {
  return photoId ? `/api/public/handoffs/${token}/horses/${horseId}/photo` : null;
}

function ownerView(row: Row, links: Row[], horses: Map<string, Row>) {
  return {
    id: row.id,
    recipientRole: row.recipient_role,
    recipientRoleLabel: roleLabel(row.recipient_role),
    recipientName: row.recipient_name,
    recipientPhone: row.recipient_phone,
    recipientEmail: row.recipient_email,
    note: row.note,
    status: row.status,
    display: displayStatus(row, links),
    shareUrl: row.token ? handoffUrl(String(row.token)) : null,
    sentAt: row.sent_at,
    openedAt: row.opened_at,
    acceptedAt: row.accepted_at,
    declinedAt: row.declined_at,
    canceledAt: row.canceled_at,
    returnedAt: row.returned_at,
    lastRemindedAt: row.last_reminded_at,
    reminderCount: row.reminder_count ?? 0,
    delivery: { sms: row.sms_status, email: row.email_status },
    horses: links.map((link) => {
      const h = horses.get(link.horse_id) ?? { id: link.horse_id, name: "Horse" };
      return {
        ...h,
        photoUrl: photoPath(row.token, link.horse_id, h.photoId ?? null),
        handoffStatus: horseStatus(row, link),
        returnedAt: link.returned_at,
        returnStrategy: link.return_strategy,
        strategyUpdatedAt: link.strategy_updated_at,
      };
    }),
  };
}

async function ownerViews(rows: Row[]) {
  const links = await linksFor(rows.map((r) => r.id));
  const horses = await horseSummaries([...links.values()].flat().map((l) => l.horse_id));
  return rows.map((row) => ownerView(row, links.get(row.id) ?? [], horses));
}

function names(list: { name: string }[]) {
  const n = list.map((h) => h.name);
  if (n.length <= 1) return n[0] ?? "a horse";
  if (n.length === 2) return `${n[0]} and ${n[1]}`;
  return `${n.slice(0, -1).join(", ")}, and ${n[n.length - 1]}`;
}

export function handoffSmsText(input: { sender: string; horses: string; role: string; url: string; reminder: boolean }) {
  const purpose = input.role === "breeding_farm" ? "for breeding care" : "for training";
  const lead = input.reminder
    ? `Reminder: ${input.sender} sent you ${input.horses} ${purpose} on Stayblz.`
    : `${input.sender} sent you ${input.horses} ${purpose} on Stayblz.`;
  return `${lead} Review and accept: ${input.url} Reply STOP to opt out.`;
}

async function sendText(to: string, text: string): Promise<"sent" | "failed" | "off"> {
  try {
    if (alertSmsConfigured()) {
      const result = await sendAlertSms({ to, text });
      if (result.sent) return "sent";
      return result.reason === "off" || result.reason === "test" ? "off" : "failed";
    }
    const from = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "");
    if (smsAvailable() && from) {
      const result = await sendSms({ to, from, text });
      if (result.sent) return "sent";
      return result.reason === "off" ? "off" : "failed";
    }
    return "off";
  } catch {
    return "failed";
  }
}

/**
 * A text or email provider that hangs must not hold the owner's request open. Each channel gets
 * DELIVERY_CHANNEL_TIMEOUT_MS; past that the channel is recorded as failed and the link stays shareable.
 */
export const DELIVERY_CHANNEL_TIMEOUT_MS = 8_000;
/** How long create/resend waits for delivery before answering with the delivery still running. */
export const DELIVERY_RESPONSE_WAIT_MS = 4_000;

function channelTimeout(ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<"failed">((resolve) => {
    timer = setTimeout(() => resolve("failed"), ms);
    timer.unref?.();
  });
  return { promise, clear: () => clearTimeout(timer) };
}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T | "failed"> {
  const t = channelTimeout(ms);
  try {
    return await Promise.race([work.catch(() => "failed" as const), t.promise]);
  } finally {
    t.clear();
  }
}

async function deliver(row: Row, senderName: string, horseNames: string, reminder: boolean) {
  const url = handoffUrl(row.token);
  const role = row.recipient_role as string;
  let sms: string = "none";
  let email: string = "none";
  if (row.recipient_phone) sms = await bounded(sendText(row.recipient_phone, handoffSmsText({ sender: senderName, horses: horseNames, role, url, reminder })), DELIVERY_CHANNEL_TIMEOUT_MS);
  if (row.recipient_email) {
    if (!transactionalEmailConfigured()) email = "off";
    else {
      const purpose = role === "breeding_farm" ? "breeding farm care" : "training";
      const title = reminder ? `Reminder: ${horseNames} ${horseNames.includes(" and ") || horseNames.includes(",") ? "are" : "is"} waiting for you` : `${senderName} sent you ${horseNames}`;
      const result = await bounded(sendTransactionalEmail({
        to: row.recipient_email,
        subject: reminder ? `Reminder: accept ${horseNames} on Stayblz` : `${senderName} sent you ${horseNames} on Stayblz`,
        text: `${senderName} sent you ${horseNames} for ${purpose} on Stayblz.${row.note ? `\n\nNote: ${row.note}` : ""}\n\nReview and accept: ${url}`,
        html: stayblzEmailHtml({
          preview: `${senderName} sent you ${horseNames} on Stayblz`,
          kicker: reminder ? "Reminder · Horse handoff" : "Horse handoff",
          title,
          bodyHtml:
            `<p style="margin:0 0 14px;font:16px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;"><strong>${escapeHtml(senderName)}</strong> sent you <strong>${escapeHtml(horseNames)}</strong> for ${escapeHtml(purpose)}. Open the link to see ${horseNames.includes(" and ") || horseNames.includes(",") ? "their" : "the"} profile, vet records and notes, then tap Accept.</p>` +
            (row.note ? `<p style="margin:0 0 14px;font:15px/1.6 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Note: ${escapeHtml(row.note)}</p>` : ""),
          buttonLabel: "Review and accept",
          buttonUrl: url,
          footer: "If you weren't expecting this, you can ignore it or decline on the page.",
        }),
      }), DELIVERY_CHANNEL_TIMEOUT_MS);
      email = typeof result === "string" ? "failed" : result.sent ? "sent" : result.reason === "off" || result.reason === "test" ? "off" : "failed";
    }
  }
  return { sms, email };
}

async function senderName(id: string) {
  return (await accountNames([id])).get(id) ?? "A Stayblz owner";
}

/** Same open handoff sent again within this window returns the first one instead of a duplicate. */
export const DUPLICATE_WINDOW_MS = 5 * 60_000;
const IDEMPOTENCY_TTL_MS = 30 * 60_000;
const idempotencyKeys = new Map<string, { handoffId: string; at: number }>();
const senderLocks = new Map<string, Promise<unknown>>();

/** One create at a time per sender inside the single pm2 fork, so two quick taps can't both pass the duplicate check. */
async function withSenderLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const prev = senderLocks.get(userId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mine = prev.catch(() => undefined).then(() => gate);
  senderLocks.set(userId, mine);
  await prev.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (senderLocks.get(userId) === mine) senderLocks.delete(userId);
  }
}

export function cleanIdempotencyKey(value: unknown) {
  if (typeof value !== "string") return null;
  const key = value.trim();
  return /^[A-Za-z0-9._:-]{8,200}$/.test(key) ? key : null;
}

function rememberIdempotency(userId: string, key: string | null, handoffId: string) {
  if (!key) return;
  const now = Date.now();
  for (const [k, v] of idempotencyKeys) if (now - v.at > IDEMPOTENCY_TTL_MS) idempotencyKeys.delete(k);
  idempotencyKeys.set(userId + ":" + key, { handoffId, at: now });
}

const sameText = (a: unknown, b: unknown) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/** An open (status sent) handoff from this sender to the same recipient and role with exactly the same horses, sent in the last 5 minutes. */
async function findRecentDuplicate(userId: string, input: ReturnType<typeof parseCreate>) {
  const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const { data, error } = await supabase
    .from("horse_handoffs")
    .select("*")
    .eq("sender_id", userId)
    .eq("status", "sent")
    .eq("recipient_role", input.role)
    .gte("sent_at", since)
    .order("sent_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  const candidates = ((data ?? []) as Row[]).filter(
    (row) =>
      sameText(row.recipient_name, input.recipientName) &&
      (row.recipient_phone ?? null) === (input.phone ?? null) &&
      (row.recipient_email ?? null) === (input.email ?? null),
  );
  if (!candidates.length) return null;
  const links = await linksFor(candidates.map((row) => row.id));
  const want = [...input.horseIds].sort().join(",");
  return candidates.find((row) => (links.get(row.id) ?? []).map((l) => l.horse_id as string).sort().join(",") === want) ?? null;
}

async function viewOf(row: Row) {
  const [view] = await ownerViews([row]);
  return view;
}

/**
 * Sends the text/email, then stores the delivery status. Never throws: the handoff row already exists,
 * so a delivery problem is reported in delivery, not as a failed request.
 */
async function deliverAndRecord(row: Row, userId: string, horseIds: string[], reminder: boolean): Promise<Row> {
  try {
    const horses = await horseSummaries(horseIds);
    const delivery = await deliver(row, await senderName(userId), names(horseIds.map((id) => ({ name: horses.get(id)?.name ?? "a horse" }))), reminder);
    const updated = await supabase.from("horse_handoffs").update({ sms_status: delivery.sms, email_status: delivery.email }).eq("id", row.id).select("*").single();
    return (updated.data as Row) ?? { ...row, sms_status: delivery.sms, email_status: delivery.email };
  } catch (error) {
    console.warn("[horse-handoff] delivery failed", error instanceof Error ? error.message : "");
    return row;
  }
}

/** Waits up to DELIVERY_RESPONSE_WAIT_MS for delivery; otherwise answers now and lets delivery finish in the background. */
async function settleDelivery(job: Promise<Row>, row: Row): Promise<Row> {
  const t = channelTimeout(DELIVERY_RESPONSE_WAIT_MS);
  try {
    const result = await Promise.race([job, t.promise.then(() => null)]);
    return result ?? row;
  } finally {
    t.clear();
  }
}

export type CreateResult = { handoff: Awaited<ReturnType<typeof viewOf>>; deduplicated: boolean };

export async function createHandoff(userId: string, body: Row, idempotencyKey?: unknown): Promise<CreateResult> {
  const input = parseCreate(body ?? {});
  const owned = await ownedHorseIds(userId, input.horseIds);
  if (input.horseIds.some((id) => !owned.has(id))) throw new HandoffError(403, "not_your_horse", "You can only send horses you own.");
  const key = cleanIdempotencyKey(idempotencyKey);
  return withSenderLock(userId, async () => {
    if (key) {
      const seen = idempotencyKeys.get(userId + ":" + key);
      if (seen && Date.now() - seen.at <= IDEMPOTENCY_TTL_MS) {
        const prior = await supabase.from("horse_handoffs").select("*").eq("id", seen.handoffId).eq("sender_id", userId).maybeSingle();
        if (prior.error) throw prior.error;
        if (prior.data) return { handoff: await viewOf(prior.data as Row), deduplicated: true };
      }
    }
    const duplicate = await findRecentDuplicate(userId, input);
    if (duplicate) {
      rememberIdempotency(userId, key, duplicate.id);
      return { handoff: await viewOf(duplicate), deduplicated: true };
    }
    const token = randomBytes(32).toString("hex");
    const inserted = await supabase
      .from("horse_handoffs")
      .insert({
        sender_id: userId,
        recipient_role: input.role,
        recipient_name: input.recipientName,
        recipient_phone: input.phone,
        recipient_email: input.email,
        note: input.note,
        token,
        status: "sent",
      })
      .select("*")
      .single();
    if (inserted.error) throw inserted.error;
    const row = inserted.data as Row;
    const links = await supabase.from("horse_handoff_horses").insert(input.horseIds.map((horse_id) => ({ handoff_id: row.id, horse_id })));
    if (links.error) {
      await supabase.from("horse_handoffs").delete().eq("id", row.id);
      throw links.error;
    }
    rememberIdempotency(userId, key, row.id);
    const job = deliverAndRecord(row, userId, input.horseIds, false);
    const settled = await settleDelivery(job, row);
    try {
      return { handoff: await viewOf(settled), deduplicated: false };
    } catch {
      return { handoff: await viewOf(row), deduplicated: false };
    }
  });
}

export async function listSent(userId: string) {
  return withBusyBackoff(async () => {
    const { data, error } = await supabase.from("horse_handoffs").select(HANDOFF_LIST_COLUMNS).eq("sender_id", userId).order("sent_at", { ascending: false }).limit(100);
    if (error) throw error;
    return ownerViews((data ?? []) as Row[]);
  });
}

async function ownedHandoff(userId: string, id: string) {
  if (!UUID_RE.test(id)) throw new HandoffError(404, "not_found", "That handoff wasn't found.");
  const { data, error } = await supabase.from("horse_handoffs").select("*").eq("id", id).eq("sender_id", userId).maybeSingle();
  if (error) throw error;
  if (!data) throw new HandoffError(404, "not_found", "That handoff wasn't found.");
  return data as Row;
}

export async function resendHandoff(userId: string, id: string) {
  const row = await ownedHandoff(userId, id);
  if (row.status !== "sent") throw new HandoffError(409, "not_pending", "Only a handoff waiting for acceptance can be resent.");
  const links = (await linksFor([row.id])).get(row.id) ?? [];
  const horses = await horseSummaries(links.map((l) => l.horse_id));
  const now = new Date().toISOString();
  const stamped = await supabase.from("horse_handoffs").update({ last_reminded_at: now, updated_at: now }).eq("id", row.id).select("*").single();
  if (stamped.error) throw stamped.error;
  const job = deliverAndRecord(row, userId, links.map((l) => l.horse_id), true);
  const settled = await settleDelivery(job, (stamped.data as Row) ?? row);
  const [view] = await ownerViews([settled]);
  return view;
}

export async function cancelHandoff(userId: string, id: string) {
  const row = await ownedHandoff(userId, id);
  if (row.status !== "sent") throw new HandoffError(409, "not_pending", "Only a handoff waiting for acceptance can be canceled.");
  const now = new Date().toISOString();
  const updated = await supabase.from("horse_handoffs").update({ status: "canceled", canceled_at: now, updated_at: now }).eq("id", row.id).eq("status", "sent").select("*").single();
  if (updated.error) throw updated.error;
  const [view] = await ownerViews([updated.data as Row]);
  return view;
}

export async function setReturnStrategy(userId: string, id: string, horseId: string, body: Row) {
  const row = await ownedHandoff(userId, id);
  if (!UUID_RE.test(horseId)) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  const { data: link, error } = await supabase.from("horse_handoff_horses").select("*").eq("handoff_id", row.id).eq("horse_id", horseId).maybeSingle();
  if (error) throw error;
  if (!link) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  if (!(link as Row).returned_at) throw new HandoffError(409, "not_returned", "Update the strategy after the horse is returned.");
  const strategy = typeof body?.strategy === "string" ? body.strategy.trim().slice(0, 500) : "";
  const status = typeof body?.status === "string" ? body.status : "";
  if (status && !HORSE_STATUSES.includes(status)) throw new HandoffError(400, "bad_status", "Choose a horse status.");
  const now = new Date().toISOString();
  const saved = await supabase.from("horse_handoff_horses").update({ return_strategy: strategy || null, strategy_updated_at: now }).eq("id", (link as Row).id);
  if (saved.error) throw saved.error;
  if (status) {
    const horse = await supabase.from("owner_horses").update({ status, updated_at: now }).eq("id", horseId);
    if (horse.error) throw horse.error;
  }
  const [view] = await ownerViews([row]);
  return view;
}

async function byToken(token: unknown) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const { data, error } = await supabase.from("horse_handoffs").select("*").eq("token", token).maybeSingle();
  if (error) throw error;
  return (data as Row) ?? null;
}

async function publicHorses(row: Row, links: Row[]) {
  const horses = await horseSummaries(links.map((l) => l.horse_id));
  return links.map((link) => {
    const h = horses.get(link.horse_id) ?? { id: link.horse_id, name: "Horse" };
    const { description, ...rest } = h;
    return { ...rest, photoUrl: photoPath(row.token, link.horse_id, h.photoId ?? null), returnedAt: link.returned_at };
  });
}

/** Public claim preview. Marks the handoff opened (Sent -> Pending acceptance). */
export async function previewHandoff(token: unknown, viewerId: string | null) {
  const row = await byToken(token);
  if (!row) throw new HandoffError(404, "not_found", "This handoff link isn't valid.");
  if (row.status === "sent" && !row.opened_at) {
    const opened = await supabase.from("horse_handoffs").update({ opened_at: new Date().toISOString() }).eq("id", row.id).is("opened_at", null);
    if (!opened.error) row.opened_at = new Date().toISOString();
  }
  const links = (await linksFor([row.id])).get(row.id) ?? [];
  const closed = row.status === "canceled";
  return {
    valid: !closed,
    status: row.status,
    display: displayStatus(row, links),
    senderName: await senderName(row.sender_id),
    recipientName: row.recipient_name,
    recipientRole: row.recipient_role,
    recipientRoleLabel: roleLabel(row.recipient_role),
    note: closed ? null : row.note,
    sentAt: row.sent_at,
    acceptedAt: row.accepted_at,
    acceptedByMe: !!viewerId && row.accepted_by === viewerId,
    acceptedByOther: row.status !== "sent" && !!row.accepted_by && row.accepted_by !== viewerId && ["accepted", "returned"].includes(row.status),
    isSender: !!viewerId && row.sender_id === viewerId,
    horses: closed ? [] : await publicHorses(row, links),
  };
}

export async function acceptHandoff(userId: string, token: unknown) {
  const row = await byToken(token);
  if (!row) throw new HandoffError(404, "not_found", "This handoff link isn't valid.");
  if (row.sender_id === userId) throw new HandoffError(409, "own_handoff", "You sent this handoff. The recipient accepts it.");
  if (["accepted", "returned"].includes(row.status)) {
    if (row.accepted_by === userId) return { ok: true, alreadyAccepted: true, landing: "/horses-in-my-care" };
    throw new HandoffError(409, "already_accepted", "This handoff was already accepted by another account.");
  }
  if (row.status !== "sent") throw new HandoffError(410, "closed", row.status === "canceled" ? "The owner canceled this handoff." : "This handoff was declined.");
  const now = new Date().toISOString();
  const lead = ["trainer", "breeding_farm"].includes(row.recipient_role) ? now : null;
  const updated = await supabase
    .from("horse_handoffs")
    .update({ status: "accepted", accepted_at: now, accepted_by: userId, opened_at: row.opened_at ?? now, barn_office_lead_at: lead, updated_at: now })
    .eq("id", row.id)
    .eq("status", "sent")
    .select("id")
    .maybeSingle();
  if (updated.error) throw updated.error;
  if (!updated.data) throw new HandoffError(409, "changed", "This handoff just changed. Reload the page.");
  if (row.recipient_role === "trainer") {
    // Only fills an empty role on a brand-new or unset profile; never overwrites a chosen role.
    const acct = await supabase.from("accounts").update({ racing_role: "trainer" }).eq("id", userId).eq("racing_role", "");
    if (acct.error) console.warn("[horse-handoff] profile role was not updated");
  }
  return { ok: true, alreadyAccepted: false, landing: "/horses-in-my-care", recipientRole: row.recipient_role };
}

export async function declineHandoff(userId: string, token: unknown) {
  const row = await byToken(token);
  if (!row) throw new HandoffError(404, "not_found", "This handoff link isn't valid.");
  if (row.status !== "sent") throw new HandoffError(409, "not_pending", "This handoff is no longer waiting for acceptance.");
  if (row.sender_id === userId) throw new HandoffError(409, "own_handoff", "You sent this handoff.");
  const now = new Date().toISOString();
  const updated = await supabase.from("horse_handoffs").update({ status: "declined", declined_at: now, updated_at: now }).eq("id", row.id).eq("status", "sent");
  if (updated.error) throw updated.error;
  return { ok: true };
}

/** Horses in my care: accepted handoffs for this recipient. */
export async function listCare(userId: string) {
  const { data, error } = await supabase
    .from("horse_handoffs")
    .select(HANDOFF_LIST_COLUMNS)
    .eq("accepted_by", userId)
    .in("status", ["accepted", "returned"])
    .order("accepted_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const links = await linksFor(rows.map((r) => r.id));
  const horses = await horseSummaries([...links.values()].flat().map((l) => l.horse_id));
  const senders = await accountNames(rows.map((r) => r.sender_id));
  return rows.map((row) => ({
    id: row.id,
    token: row.token,
    senderName: senders.get(row.sender_id) ?? "Stayblz owner",
    recipientRole: row.recipient_role,
    recipientRoleLabel: roleLabel(row.recipient_role),
    note: row.note,
    acceptedAt: row.accepted_at,
    status: row.status,
    display: displayStatus(row, links.get(row.id) ?? []),
    horses: (links.get(row.id) ?? []).map((link) => {
      const h = horses.get(link.horse_id) ?? { id: link.horse_id, name: "Horse" };
      return { ...h, photoUrl: photoPath(row.token, link.horse_id, h.photoId ?? null), returnedAt: link.returned_at, handoffStatus: horseStatus(row, link) };
    }),
  }));
}

async function careAccess(userId: string, handoffId: string, horseId: string) {
  if (!UUID_RE.test(handoffId) || !UUID_RE.test(horseId)) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  const { data: row, error } = await supabase.from("horse_handoffs").select("*").eq("id", handoffId).maybeSingle();
  if (error) throw error;
  if (!row) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  const h = row as Row;
  const { data: link, error: linkError } = await supabase.from("horse_handoff_horses").select("*").eq("handoff_id", handoffId).eq("horse_id", horseId).maybeSingle();
  if (linkError) throw linkError;
  if (!link) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  const recipient = h.accepted_by === userId && ["accepted", "returned"].includes(h.status);
  const sender = h.sender_id === userId;
  if (!recipient && !sender) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  if (recipient && (link as Row).returned_at) throw new HandoffError(410, "returned", "This horse was returned to its owner.");
  return { row: h, link: link as Row, recipient };
}

export async function careHorseDetail(userId: string, handoffId: string, horseId: string) {
  const { row, link } = await careAccess(userId, handoffId, horseId);
  const horse = (await horseSummaries([horseId])).get(horseId);
  if (!horse) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  const [records, history, images, papers] = await Promise.all([
    supabase.from("care_records").select("id,kind,record_on,notes,expires_on,next_due,shoe_type").eq("horse_id", horseId).order("record_on", { ascending: false }).limit(100),
    supabase.from("owner_horse_records").select("id,race_date,track,race_name,distance,surface,finish,field_size,earnings_cents,notes").eq("horse_id", horseId).order("race_date", { ascending: false }).limit(100),
    supabase.from("owner_horse_images").select("id,kind,position,caption").eq("horse_id", horseId).order("position"),
    supabase.from("owner_horse_papers").select("id,kind,label,expires_on,created_at").eq("horse_id", horseId).limit(50),
  ]);
  const owners = await accountNames([row.sender_id]);
  return {
    handoffId: row.id,
    senderName: owners.get(row.sender_id) ?? "Stayblz owner",
    recipientRole: row.recipient_role,
    recipientRoleLabel: roleLabel(row.recipient_role),
    note: row.note,
    returnedAt: link.returned_at,
    horse: {
      ...horse,
      photoUrl: photoPath(row.token, horseId, horse.photoId ?? null),
      photos: ((images.error ? [] : images.data ?? []) as Row[])
        .filter((img) => !img.kind || img.kind === "photo")
        .map((img) => ({ id: img.id, caption: img.caption, url: `/api/horse-handoffs/${row.id}/horses/${horseId}/photos/${img.id}` })),
    },
    vetRecords: ((records.error ? [] : records.data ?? []) as Row[]).map((r) => ({
      id: r.id, kind: r.kind, date: r.record_on, notes: r.notes, expiresOn: r.expires_on, nextDue: r.next_due, shoeType: r.shoe_type,
    })),
    raceHistory: ((history.error ? [] : history.data ?? []) as Row[]).map((r) => ({
      id: r.id, date: r.race_date, track: r.track, raceName: r.race_name, distance: r.distance, surface: r.surface, finish: r.finish, fieldSize: r.field_size, earningsCents: r.earnings_cents, notes: r.notes,
    })),
    papers: ((papers.error ? [] : papers.data ?? []) as Row[]).map((p) => ({ id: p.id, kind: p.kind, title: p.label || p.kind, expiresOn: p.expires_on })),
  };
}

export async function returnHorse(userId: string, handoffId: string, horseId: string) {
  const { row, link, recipient } = await careAccess(userId, handoffId, horseId);
  if (!recipient && row.sender_id !== userId) throw new HandoffError(404, "not_found", "That horse wasn't found.");
  if (row.status !== "accepted" && row.status !== "returned") throw new HandoffError(409, "not_accepted", "This handoff hasn't been accepted.");
  const now = new Date().toISOString();
  if (!link.returned_at) {
    const saved = await supabase.from("horse_handoff_horses").update({ returned_at: now, returned_by: userId }).eq("id", link.id);
    if (saved.error) throw saved.error;
  }
  const links = (await linksFor([row.id])).get(row.id) ?? [];
  if (links.every((l) => l.returned_at || l.id === link.id)) {
    const done = await supabase.from("horse_handoffs").update({ status: "returned", returned_at: now, updated_at: now }).eq("id", row.id);
    if (done.error) throw done.error;
  }
  return { ok: true, returnedAt: link.returned_at ?? now };
}

async function imageBytes(imageId: string, horseId: string) {
  if (!UUID_RE.test(imageId)) return null;
  const { data, error } = await supabase.from("owner_horse_images").select("id,horse_id,path,content_type,kind").eq("id", imageId).eq("horse_id", horseId).maybeSingle();
  if (error || !data) return null;
  const img = data as Row;
  if (img.kind && img.kind !== "photo") return null;
  try {
    return { body: await communityStorage.download(img.path), type: img.content_type as string };
  } catch {
    return null;
  }
}

/** Photo for the public claim page: only a horse on this token, and only while the link is live. */
export async function publicPhoto(token: unknown, horseId: string) {
  const row = await byToken(token);
  if (!row || ["canceled", "declined"].includes(row.status) || !UUID_RE.test(horseId)) return null;
  const { data: link } = await supabase.from("horse_handoff_horses").select("id").eq("handoff_id", row.id).eq("horse_id", horseId).maybeSingle();
  if (!link) return null;
  const horse = (await horseSummaries([horseId])).get(horseId);
  if (!horse?.photoId) return null;
  return imageBytes(horse.photoId, horseId);
}

export async function carePhoto(userId: string, handoffId: string, horseId: string, imageId: string) {
  await careAccess(userId, handoffId, horseId);
  return imageBytes(imageId, horseId);
}

/** Which reminder is due now, or null. Cadence: 24h, 72h, 7d after sending; cap 3. */
export function reminderDue(row: Row, now = Date.now()) {
  if (row.status !== "sent") return false;
  const count = row.reminder_count ?? 0;
  if (count >= REMINDER_DELAYS_MS.length) return false;
  return now - new Date(row.sent_at).getTime() >= REMINDER_DELAYS_MS[count];
}

export async function runHandoffReminders(now = Date.now()) {
  const cutoff = new Date(now - REMINDER_DELAYS_MS[0]).toISOString();
  const { data, error } = await supabase.from("horse_handoffs").select("*").eq("status", "sent").lte("sent_at", cutoff).lt("reminder_count", REMINDER_DELAYS_MS.length).limit(200);
  if (error) {
    if (isSchemaPending(error)) return { checked: 0, sent: 0, pending: true };
    throw error;
  }
  let sent = 0;
  for (const row of (data ?? []) as Row[]) {
    if (!reminderDue(row, now)) continue;
    const links = (await linksFor([row.id])).get(row.id) ?? [];
    const horses = await horseSummaries(links.map((l) => l.horse_id));
    const delivery = await deliver(row, await senderName(row.sender_id), names(links.map((l) => ({ name: horses.get(l.horse_id)?.name ?? "a horse" }))), true);
    const delivered = delivery.sms === "sent" || delivery.email === "sent";
    const stamp = new Date(now).toISOString();
    // Count the attempt only when something went out, so an unconfigured environment doesn't burn reminders.
    const patch: Row = delivered
      ? { reminder_count: (row.reminder_count ?? 0) + 1, last_reminded_at: stamp, updated_at: stamp }
      : { last_reminded_at: stamp, updated_at: stamp };
    if (delivery.sms !== "none") patch.sms_status = delivery.sms;
    if (delivery.email !== "none") patch.email_status = delivery.email;
    const saved = await supabase.from("horse_handoffs").update(patch).eq("id", row.id).eq("status", "sent");
    if (!saved.error && delivered) sent += 1;
  }
  return { checked: (data ?? []).length, sent, pending: false };
}

let timer: NodeJS.Timeout | null = null;

/** Runs inside the single pm2 fork instance. Quiet in tests. */
export function startHorseHandoffReminders() {
  if (timer || process.env.NODE_ENV === "test") return false;
  const tick = () => runHandoffReminders().catch(() => console.warn("[horse-handoff] reminder pass failed"));
  timer = setInterval(tick, 30 * 60_000);
  timer.unref?.();
  setTimeout(tick, 60_000).unref?.();
  return true;
}
