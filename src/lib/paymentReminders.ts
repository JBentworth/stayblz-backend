/**
 * Suggested payment reminders. The job writes drafts. Nothing is emailed, texted, or posted
 * in-app until a barn owner or manager reviews the message and confirms the send.
 * FEATURE_AI_PAYMENT_REMINDERS must be exactly "on". Tests never call a real mailer or SMS provider.
 */
import { supabase } from "./supabase";
import { BillingError } from "./billing/errors";
import { billingAlert, stableStaff } from "./billing/alerts";
import {
  DEFAULT_CADENCE,
  balanceCents,
  cadenceHits,
  denverHour,
  denverToday,
  draftFromFacts,
  inQuietHours,
  type Tone,
} from "./collectionsMath";
import { addEvent, draftForClient, loadPayments, loadStableInvoices, sendManualCollectionEmail } from "./collectionsStore";
import { smsAvailable } from "./sms";
import { textClient, SmsError } from "./smsDelivery";
import { aiPaymentRemindersOn } from "./features";

type Row = Record<string, unknown>;

export type ReminderChannel = "email" | "sms" | "in_app";
export type ReminderStatus = "pending" | "sent" | "dismissed";

export interface ReminderDraft {
  id: string;
  clientId: string;
  clientName: string;
  invoiceIds: string[];
  tone: Tone;
  channel: ReminderChannel;
  subject: string;
  body: string;
  status: ReminderStatus;
  usedModel: boolean;
  createdAt: string;
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function missingSchema(error: { message?: string; code?: string } | null) {
  const detail = `${error?.code ?? ""} ${error?.message ?? ""}`;
  return /billing_reminder_|schema cache|does not exist|42P01/i.test(detail);
}

function schemaPending() {
  return new BillingError(503, "schema_pending", "Payment reminders aren't ready until the reminder migration is applied.");
}

function toneOf(value: unknown): Tone {
  return value === "firm" || value === "final" ? value : "friendly";
}

export type ReminderSettings = {
  enabled: boolean;
  defaultTone: Tone;
  cadenceDays: number[];
  quietStartHour: number;
  quietEndHour: number;
};

const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  enabled: false,
  defaultTone: "friendly",
  cadenceDays: [...DEFAULT_CADENCE],
  quietStartHour: 20,
  quietEndHour: 8,
};

function cadenceOf(value: unknown) {
  const days = Array.isArray(value) ? value.map(Number).filter((day) => Number.isInteger(day) && day >= -30 && day <= 90) : [];
  return days.length ? days : [...DEFAULT_CADENCE];
}

function hourOf(value: unknown, fallback: number) {
  const hour = Number(value);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : fallback;
}

function channelOf(value: unknown): ReminderChannel {
  return value === "sms" || value === "in_app" ? value : "email";
}

async function requireSchema() {
  if (!aiPaymentRemindersOn()) throw new BillingError(404, "route_not_found", "Route not found.");
  const { error } = await supabase.from("billing_reminder_settings").select("stable_id").limit(1);
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
}

export async function readReminderSettings(stableId: string): Promise<ReminderSettings> {
  await requireSchema();
  const { data, error } = await supabase.from("billing_reminder_settings").select("*").eq("stable_id", stableId).maybeSingle();
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  if (!data) return { ...DEFAULT_REMINDER_SETTINGS, cadenceDays: [...DEFAULT_REMINDER_SETTINGS.cadenceDays] };
  const row = data as Row;
  return {
    enabled: row.enabled === true,
    defaultTone: toneOf(row.default_tone),
    cadenceDays: cadenceOf(row.cadence_days),
    quietStartHour: hourOf(row.quiet_start_hour, 20),
    quietEndHour: hourOf(row.quiet_end_hour, 8),
  };
}

export async function writeReminderSettings(stableId: string, input: Partial<ReminderSettings> & { enabled?: boolean }, actorId: string) {
  await requireSchema();
  const current = await readReminderSettings(stableId);
  const next: ReminderSettings = {
    enabled: input.enabled === undefined ? current.enabled : input.enabled === true,
    defaultTone: input.defaultTone ? toneOf(input.defaultTone) : current.defaultTone,
    cadenceDays: input.cadenceDays ? cadenceOf(input.cadenceDays) : current.cadenceDays,
    quietStartHour: input.quietStartHour === undefined ? current.quietStartHour : hourOf(input.quietStartHour, current.quietStartHour),
    quietEndHour: input.quietEndHour === undefined ? current.quietEndHour : hourOf(input.quietEndHour, current.quietEndHour),
  };
  const { error } = await supabase.from("billing_reminder_settings").upsert({
    stable_id: stableId,
    enabled: next.enabled,
    default_tone: next.defaultTone,
    cadence_days: next.cadenceDays,
    quiet_start_hour: next.quietStartHour,
    quiet_end_hour: next.quietEndHour,
    updated_at: new Date().toISOString(),
    updated_by: actorId,
  }, { onConflict: "stable_id" });
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  return next;
}

async function clientContact(stableId: string, clientId: string) {
  const { data } = await supabase.from("billing_clients").select("id,name,email,phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return {
    name: text(data?.name) || "Client",
    email: text(data?.email),
    phone: text(data?.phone),
  };
}

async function accountIdForEmail(email: string) {
  const clean = email.trim().toLowerCase();
  if (!clean) return "";
  const { data } = await supabase.from("accounts").select("id").eq("email", clean).maybeSingle();
  return text(data?.id);
}

function draftFrom(row: Row, clientName: string): ReminderDraft {
  const ids = Array.isArray(row.invoice_ids) ? row.invoice_ids.map((id) => text(id)).filter(Boolean) : [];
  const tone = row.tone === "firm" || row.tone === "final" ? row.tone : "friendly";
  const status = row.status === "sent" || row.status === "dismissed" ? row.status : "pending";
  return {
    id: text(row.id),
    clientId: text(row.client_id),
    clientName,
    invoiceIds: ids,
    tone,
    channel: channelOf(row.channel),
    subject: text(row.subject),
    body: text(row.body),
    status,
    usedModel: row.used_model === true,
    createdAt: text(row.created_at),
  };
}

export async function listReminderDrafts(stableId: string) {
  await requireSchema();
  const settings = await readReminderSettings(stableId);
  const { data, error } = await supabase
    .from("billing_reminder_drafts")
    .select("*")
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .order("created_at", { ascending: false });
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  const drafts: ReminderDraft[] = [];
  for (const row of (data ?? []) as Row[]) {
    const contact = await clientContact(stableId, text(row.client_id));
    drafts.push(draftFrom(row, contact.name));
  }
  return { settings, drafts, sms: smsAvailable() };
}

async function pendingFor(stableId: string, clientId: string) {
  const { data } = await supabase
    .from("billing_reminder_drafts")
    .select("id")
    .eq("stable_id", stableId)
    .eq("client_id", clientId)
    .eq("status", "pending")
    .maybeSingle();
  return text(data?.id);
}

export async function generateReminderDrafts(stableId: string, actorId?: string | null, now = new Date(), scheduled = false) {
  await requireSchema();
  const settings = await readReminderSettings(stableId);
  if (!settings.enabled) return { created: [] as ReminderDraft[], skipped: "disabled" };
  const today = denverToday(now);
  const hour = denverHour(now);
  if (scheduled && inQuietHours(hour, settings.quietStartHour, settings.quietEndHour)) {
    return { created: [] as ReminderDraft[], skipped: "quiet_hours" };
  }
  const invoices = await loadStableInvoices(stableId);
  const payments = await loadPayments(stableId, invoices.map((invoice) => invoice.id));
  const byClient = new Map<string, typeof invoices>();
  for (const invoice of invoices) {
    if (invoice.status !== "open" || balanceCents(invoice) <= 0) continue;
    if (payments.some((payment) => payment.invoiceId === invoice.id && payment.amountCents > 0 && payment.status === "succeeded")) continue;
    if (scheduled && !cadenceHits(invoice.dueOn, today, settings.cadenceDays)) continue;
    const list = byClient.get(invoice.clientId) ?? [];
    list.push(invoice);
    byClient.set(invoice.clientId, list);
  }
  const created: ReminderDraft[] = [];
  for (const [clientId, list] of byClient) {
    if (await pendingFor(stableId, clientId)) continue;
    const tone = settings.defaultTone;
    const drafted = await draftForClient(stableId, clientId, tone);
    if (!drafted) continue;
    const contact = await clientContact(stableId, clientId);
    const channel: ReminderChannel = contact.email ? "email" : contact.phone && smsAvailable() ? "sms" : "in_app";
    const fallback = draftFromFacts({
      tone,
      clientName: contact.name,
      invoices: list.map((invoice) => ({
        number: invoice.number || "Invoice",
        dueOn: invoice.dueOn,
        balanceCents: balanceCents(invoice),
        payPath: invoice.payPath,
      })),
    });
    const { data, error } = await supabase
      .from("billing_reminder_drafts")
      .insert({
        stable_id: stableId,
        client_id: clientId,
        invoice_ids: list.map((invoice) => invoice.id),
        tone,
        channel,
        subject: drafted.subject || fallback.subject,
        body: drafted.body || fallback.body,
        status: "pending",
        used_model: drafted.usedModel === true,
      })
      .select("*")
      .maybeSingle();
    if (error && missingSchema(error)) throw schemaPending();
    if (error) throw error;
    if (data) created.push(draftFrom(data as Row, contact.name));
  }
  if (created.length) {
    const staff = await stableStaff(stableId);
    billingAlert(
      staff,
      "Payment reminders ready to review",
      `${created.length} suggested reminder${created.length === 1 ? "" : "s"} waiting. Nothing is sent until you review and confirm.`,
      "/workspace/billing/invoices?reminders=1",
      `payment-reminders:${stableId}:${today}`,
    );
  }
  void actorId;
  return { created, skipped: null };
}

export async function updateReminderDraft(stableId: string, id: string, patch: { body?: string; subject?: string; channel?: string; tone?: string }) {
  await requireSchema();
  const { data: current, error: readError } = await supabase
    .from("billing_reminder_drafts")
    .select("*")
    .eq("id", id)
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .maybeSingle();
  if (readError && missingSchema(readError)) throw schemaPending();
  if (readError) throw readError;
  if (!current) throw new BillingError(404, "not_found", "That reminder is no longer waiting.");
  const next: Row = {};
  if (typeof patch.body === "string") next.body = patch.body.trim().slice(0, 2000);
  if (typeof patch.subject === "string") next.subject = patch.subject.trim().slice(0, 160);
  if (patch.channel === "email" || patch.channel === "sms" || patch.channel === "in_app") next.channel = patch.channel;
  if (patch.tone === "friendly" || patch.tone === "firm" || patch.tone === "final") {
    next.tone = patch.tone;
    if (typeof patch.body !== "string") {
      const rewritten = await draftForClient(stableId, text((current as Row).client_id), patch.tone);
      if (rewritten) {
        next.body = rewritten.body;
        next.subject = rewritten.subject;
        next.used_model = rewritten.usedModel === true;
      }
    }
  }
  if (!Object.keys(next).length) throw new BillingError(400, "invalid_input", "Change the message before saving.");
  if (typeof next.body === "string" && !next.body) throw new BillingError(400, "body_required", "Write the note before sending.");
  const { data, error } = await supabase
    .from("billing_reminder_drafts")
    .update(next)
    .eq("id", id)
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  if (!data) throw new BillingError(404, "not_found", "That reminder is no longer waiting.");
  const contact = await clientContact(stableId, text((data as Row).client_id));
  return draftFrom(data as Row, contact.name);
}

export async function dismissReminderDraft(stableId: string, id: string, actorId: string) {
  await requireSchema();
  const { data, error } = await supabase
    .from("billing_reminder_drafts")
    .update({ status: "dismissed", reviewed_at: new Date().toISOString(), reviewed_by: actorId })
    .eq("id", id)
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  if (!data) throw new BillingError(404, "not_found", "That reminder is no longer waiting.");
  return { dismissed: true };
}

export async function sendReminderDraft(stableId: string, id: string, actorId: string, confirm: boolean) {
  await requireSchema();
  if (!confirm) throw new BillingError(400, "confirm_required", "Confirm this message before it is sent.");
  const settings = await readReminderSettings(stableId);
  if (!settings.enabled) throw new BillingError(409, "reminders_disabled", "Suggested reminders are turned off for this barn.");
  const { data, error } = await supabase
    .from("billing_reminder_drafts")
    .select("*")
    .eq("id", id)
    .eq("stable_id", stableId)
    .eq("status", "pending")
    .maybeSingle();
  if (error && missingSchema(error)) throw schemaPending();
  if (error) throw error;
  if (!data) throw new BillingError(404, "not_found", "That reminder is no longer waiting.");
  const draft = draftFrom(data as Row, "");
  if (!draft.body.trim()) throw new BillingError(400, "body_required", "Write the note before sending.");
  const contact = await clientContact(stableId, draft.clientId);
  let deliveryNote = "";
  if (draft.channel === "sms") {
    try {
      await textClient({ stableId, accountId: actorId, clientId: draft.clientId, invoiceId: draft.invoiceIds[0] ?? null, text: draft.body });
    } catch (caught) {
      if (caught instanceof SmsError) throw new BillingError(caught.status, caught.code, caught.message);
      throw caught;
    }
    deliveryNote = "Reminder texted to the client.";
  } else if (draft.channel === "in_app") {
    const accountId = await accountIdForEmail(contact.email);
    if (!accountId) throw new BillingError(409, "client_account_missing", "This client has no Stayblz account for an in-app reminder.", { delivered: false });
    billingAlert(
      [accountId],
      draft.subject || "Payment reminder",
      draft.body,
      "/billing",
      `payment-reminder:${draft.id}`,
    );
    deliveryNote = "Reminder posted to the client's Stayblz account.";
  } else {
    const emailed = await sendManualCollectionEmail({ stableId, actorId, clientId: draft.clientId, body: draft.body });
    deliveryNote = emailed.deliveryNote;
  }
  await supabase
    .from("billing_reminder_drafts")
    .update({ status: "sent", reviewed_at: new Date().toISOString(), reviewed_by: actorId })
    .eq("id", id)
    .eq("stable_id", stableId);
  if (draft.channel !== "email") {
    await addEvent({
      stableId,
      clientId: draft.clientId,
      invoiceId: draft.invoiceIds[0] ?? null,
      kind: "sent",
      channel: draft.channel,
      body: draft.body,
      actorId,
    }).catch(() => undefined);
  }
  return { sent: true, delivered: true, channel: draft.channel, deliveryNote };
}

export async function runReminderSweep(now = new Date()) {
  if (!aiPaymentRemindersOn()) return { stables: 0 };
  const { data, error } = await supabase.from("billing_reminder_settings").select("stable_id").eq("enabled", true);
  if (error) {
    if (missingSchema(error)) return { stables: 0 };
    throw error;
  }
  let stables = 0;
  for (const row of data ?? []) {
    const stableId = text((row as Row).stable_id);
    if (!stableId) continue;
    await generateReminderDrafts(stableId, null, now, true);
    stables += 1;
  }
  return { stables };
}
