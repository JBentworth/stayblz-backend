/**
 * Invoice payment reminders. A barn reviews drafts unless it turns a rule to Send automatically.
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
import { addEvent, draftForClient, ensureOpenPayTokens, loadPayments, loadStableInvoices, sendManualCollectionEmail } from "./collectionsStore";
import { smsAvailable } from "./sms";
import { textClient, SmsError } from "./smsDelivery";
import { aiPaymentRemindersOn } from "./features";
import { siteOrigin } from "./site";

type Row = Record<string, unknown>;

export type ReminderChannel = "email" | "sms" | "in_app";
export type ReminderStatus = "pending" | "sent" | "dismissed";

export interface ReminderDraft {
  id: string;
  clientId: string;
  clientName: string;
  invoiceIds: string[];
  invoiceId: string | null;
  ruleSlot: number | null;
  tone: Tone;
  channel: ReminderChannel;
  subject: string;
  body: string;
  status: ReminderStatus;
  usedModel: boolean;
  createdAt: string;
}

export type ReminderSendMode = "review" | "automatic";

export type ReminderRule = {
  slot: number;
  enabled: boolean;
  offsetDays: number;
  tone: Tone;
  sendMode: ReminderSendMode;
  subject: string;
  body: string;
};

export type ReminderActivity = {
  id: string;
  invoiceId: string;
  kind: string;
  channel: string;
  body: string;
  createdAt: string;
  ruleSlot: number | null;
};

export type ReminderInvoiceRow = {
  id: string;
  number: string | null;
  clientId: string;
  clientName: string;
  amountCents: number;
  dueOn: string | null;
  status: string;
  chip: string;
  viewed: boolean;
  paid: boolean;
  draftId: string | null;
  history: ReminderActivity[];
};

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function missingSchema(error: { message?: string; code?: string } | null) {
  const detail = `${error?.code ?? ""} ${error?.message ?? ""}`;
  return /billing_reminder_|reminder_viewed_at|schema cache|does not exist|42P01/i.test(detail);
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
  rules: ReminderRule[];
};

const DEFAULT_RULES: ReminderRule[] = [
  {
    slot: 1,
    enabled: false,
    offsetDays: -3,
    tone: "friendly",
    sendMode: "review",
    subject: "[Amount] due soon",
    body: "Hi [Client name], a friendly reminder that [Amount] is due [Due date]. You can pay by bank transfer or card here: [Pay link]",
  },
  {
    slot: 2,
    enabled: false,
    offsetDays: 0,
    tone: "firm",
    sendMode: "review",
    subject: "[Amount] due today",
    body: "Hi [Client name], [Amount] is due today, [Due date]. Pay by bank transfer or card here: [Pay link]",
  },
  {
    slot: 3,
    enabled: false,
    offsetDays: 7,
    tone: "final",
    sendMode: "review",
    subject: "[Amount] is past due",
    body: "Hi [Client name], [Amount] was due [Due date] and is still open. Please pay by bank transfer or card here: [Pay link]",
  },
];

const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  enabled: false,
  defaultTone: "friendly",
  cadenceDays: [...DEFAULT_CADENCE],
  quietStartHour: 20,
  quietEndHour: 8,
  rules: DEFAULT_RULES.map((rule) => ({ ...rule })),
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

function rulesOf(value: unknown): ReminderRule[] {
  const rows = Array.isArray(value) ? value : [];
  return DEFAULT_RULES.map((fallback) => {
    const row = rows.find((item) => item && typeof item === "object" && Number((item as Row).slot) === fallback.slot) as Row | undefined;
    if (!row) return { ...fallback };
    const offset = Number(row.offsetDays);
    return {
      slot: fallback.slot,
      enabled: row.enabled === true,
      offsetDays: Number.isInteger(offset) && offset >= -30 && offset <= 90 ? offset : fallback.offsetDays,
      tone: toneOf(row.tone),
      sendMode: row.sendMode === "automatic" ? "automatic" : "review",
      subject: text(row.subject).trim().slice(0, 160) || fallback.subject,
      body: text(row.body).trim().slice(0, 2000) || fallback.body,
    };
  });
}

function moneyText(cents: number) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function plainDate(value: string) {
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return value;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
}

function plainDatesIn(value: string) {
  return value.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (iso) => plainDate(iso));
}

function fillTemplate(template: string, fields: { clientName: string; amount: string; dueDate: string; payLink: string }) {
  return template
    .replaceAll("[Client name]", fields.clientName)
    .replaceAll("[Amount]", fields.amount)
    .replaceAll("[Due date]", fields.dueDate)
    .replaceAll("[Pay link]", fields.payLink);
}

function dueChip(status: string, dueOn: string | null, today: string, viewed: boolean) {
  if (status === "paid") return "Paid";
  if (!dueOn) return viewed ? "Viewed" : "Open";
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueOn.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
  if (days > 0) return days === 1 ? "Overdue 1 day" : `Overdue ${days} days`;
  if (days === 0) return "Due today";
  const ahead = Math.abs(days);
  const due = ahead === 1 ? "Due in 1 day" : `Due in ${ahead} days`;
  return viewed ? `Viewed · ${due}` : due;
}

async function noteActivity(input: { stableId: string; invoiceId: string; clientId?: string | null; ruleSlot?: number | null; kind: string; channel?: string | null; body?: string }) {
  const { error } = await supabase.from("billing_reminder_activity").insert({
    stable_id: input.stableId,
    invoice_id: input.invoiceId,
    client_id: input.clientId ?? null,
    rule_slot: input.ruleSlot ?? null,
    kind: input.kind,
    channel: input.channel ?? null,
    body: (input.body ?? "").slice(0, 2000),
  });
  if (error && !missingSchema(error)) throw error;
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
  if (!data) return { ...DEFAULT_REMINDER_SETTINGS, cadenceDays: [...DEFAULT_REMINDER_SETTINGS.cadenceDays], rules: rulesOf([]) };
  const row = data as Row;
  return {
    enabled: row.enabled === true,
    defaultTone: toneOf(row.default_tone),
    cadenceDays: cadenceOf(row.cadence_days),
    quietStartHour: hourOf(row.quiet_start_hour, 20),
    quietEndHour: hourOf(row.quiet_end_hour, 8),
    rules: rulesOf(row.rules),
  };
}

export async function writeReminderSettings(stableId: string, input: Partial<Omit<ReminderSettings, "rules">> & { enabled?: boolean; rules?: unknown }, actorId: string) {
  await requireSchema();
  const current = await readReminderSettings(stableId);
  const next: ReminderSettings = {
    enabled: input.enabled === undefined ? current.enabled : input.enabled === true,
    defaultTone: input.defaultTone ? toneOf(input.defaultTone) : current.defaultTone,
    cadenceDays: input.cadenceDays ? cadenceOf(input.cadenceDays) : current.cadenceDays,
    quietStartHour: input.quietStartHour === undefined ? current.quietStartHour : hourOf(input.quietStartHour, current.quietStartHour),
    quietEndHour: input.quietEndHour === undefined ? current.quietEndHour : hourOf(input.quietEndHour, current.quietEndHour),
    rules: input.rules ? rulesOf(input.rules) : current.rules,
  };
  const { error } = await supabase.from("billing_reminder_settings").upsert({
    stable_id: stableId,
    enabled: next.enabled,
    default_tone: next.defaultTone,
    cadence_days: next.cadenceDays,
    quiet_start_hour: next.quietStartHour,
    quiet_end_hour: next.quietEndHour,
    rules: next.rules,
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
    invoiceId: text(row.invoice_id) || ids[0] || null,
    ruleSlot: Number.isInteger(Number(row.rule_slot)) ? Number(row.rule_slot) : null,
    tone,
    channel: channelOf(row.channel),
    subject: text(row.subject),
    body: text(row.body),
    status,
    usedModel: row.used_model === true,
    createdAt: text(row.created_at),
  };
}

async function stopPaidReminders(stableId: string) {
  const invoices = await loadStableInvoices(stableId);
  const paid = new Set(invoices.filter((invoice) => invoice.status === "paid" || balanceCents(invoice) <= 0).map((invoice) => invoice.id));
  if (!paid.size) return;
  const { data } = await supabase
    .from("billing_reminder_drafts")
    .select("id,invoice_id,invoice_ids,client_id")
    .eq("stable_id", stableId)
    .eq("status", "pending");
  for (const row of (data ?? []) as Row[]) {
    const invoiceId = text(row.invoice_id) || (Array.isArray(row.invoice_ids) ? text(row.invoice_ids[0]) : "");
    if (!invoiceId || !paid.has(invoiceId)) continue;
    await supabase.from("billing_reminder_drafts").update({ status: "dismissed" }).eq("id", text(row.id)).eq("stable_id", stableId);
    await noteActivity({ stableId, invoiceId, clientId: text(row.client_id), kind: "paid", body: "Reminders stopped because the invoice is paid." });
  }
}

export async function listReminderDrafts(stableId: string) {
  await requireSchema();
  await stopPaidReminders(stableId);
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
  const today = denverToday();
  const invoices = await loadStableInvoices(stableId);
  const { data: viewedRows } = await supabase.from("billing_invoices").select("id,reminder_viewed_at,status").eq("stable_id", stableId);
  const viewed = new Map((viewedRows ?? []).map((row) => [text((row as Row).id), text((row as Row).reminder_viewed_at)]));
  const { data: activityRows } = await supabase
    .from("billing_reminder_activity")
    .select("id,invoice_id,kind,channel,body,created_at,rule_slot")
    .eq("stable_id", stableId)
    .order("created_at", { ascending: false })
    .limit(200);
  const history = new Map<string, ReminderActivity[]>();
  for (const row of (activityRows ?? []) as Row[]) {
    const invoiceId = text(row.invoice_id);
    const list = history.get(invoiceId) ?? [];
    if (list.length < 8) {
      list.push({
        id: text(row.id),
        invoiceId,
        kind: text(row.kind),
        channel: text(row.channel),
        body: text(row.body),
        createdAt: text(row.created_at),
        ruleSlot: Number.isInteger(Number(row.rule_slot)) ? Number(row.rule_slot) : null,
      });
    }
    history.set(invoiceId, list);
  }
  const draftByInvoice = new Map(drafts.map((draft) => [draft.invoiceId || draft.invoiceIds[0] || "", draft.id]));
  const rows: ReminderInvoiceRow[] = invoices
    .filter((invoice) => invoice.status === "open" || invoice.status === "paid")
    .filter((invoice) => invoice.status === "open" || (history.get(invoice.id) ?? []).length > 0)
    .map((invoice) => {
      const paid = invoice.status === "paid" || balanceCents(invoice) <= 0;
      const seen = Boolean(viewed.get(invoice.id));
      return {
        id: invoice.id,
        number: invoice.number,
        clientId: invoice.clientId,
        clientName: invoice.clientName,
        amountCents: balanceCents(invoice),
        dueOn: invoice.dueOn,
        status: invoice.status,
        chip: dueChip(paid ? "paid" : invoice.status, invoice.dueOn, today, seen),
        viewed: seen,
        paid,
        draftId: draftByInvoice.get(invoice.id) ?? null,
        history: history.get(invoice.id) ?? [],
      };
    });
  return { settings, drafts, invoices: rows, sms: smsAvailable() };
}

async function pendingForInvoice(stableId: string, invoiceId: string) {
  const { data } = await supabase
    .from("billing_reminder_drafts")
    .select("id")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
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
  await stopPaidReminders(stableId);
  const invoices = await loadStableInvoices(stableId);
  await ensureOpenPayTokens(stableId, invoices);
  const payments = await loadPayments(stableId, invoices.map((invoice) => invoice.id));
  const activeRules = settings.rules.filter((rule) => rule.enabled);
  const created: ReminderDraft[] = [];
  for (const invoice of invoices) {
    if (invoice.status !== "open" || balanceCents(invoice) <= 0) continue;
    if (payments.some((payment) => payment.invoiceId === invoice.id && payment.amountCents > 0 && payment.status === "succeeded")) continue;
    const overdue = invoice.dueOn ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${invoice.dueOn.slice(0, 10)}T00:00:00Z`)) / 86_400_000) : null;
    const rule = activeRules.find((item) => overdue !== null && item.offsetDays === overdue) ?? null;
    if (scheduled && activeRules.length && !rule) continue;
    if (scheduled && !activeRules.length && !cadenceHits(invoice.dueOn, today, settings.cadenceDays)) continue;
    if (await pendingForInvoice(stableId, invoice.id)) continue;
    const tone = rule?.tone ?? settings.defaultTone;
    const contact = await clientContact(stableId, invoice.clientId);
    const channel: ReminderChannel = contact.email ? "email" : contact.phone && smsAvailable() ? "sms" : "in_app";
    const payLink = invoice.payPath ? `${siteOrigin()}${invoice.payPath}` : "";
    const fields = {
      clientName: contact.name,
      amount: moneyText(balanceCents(invoice)),
      dueDate: invoice.dueOn ? plainDate(invoice.dueOn) : "on receipt",
      payLink,
    };
    const drafted = rule ? null : await draftForClient(stableId, invoice.clientId, tone);
    const fallback = draftFromFacts({
      tone,
      clientName: contact.name,
      invoices: [{
        number: invoice.number || "Invoice",
        dueOn: invoice.dueOn,
        balanceCents: balanceCents(invoice),
        payPath: invoice.payPath,
      }],
    });
    let body = plainDatesIn(rule ? fillTemplate(rule.body, fields) : drafted?.body || fallback.body);
    if (payLink && !body.includes(payLink) && !body.includes(invoice.payPath || "___")) body = `${body}\nPay: ${payLink}`;
    const subject = plainDatesIn(rule ? fillTemplate(rule.subject, fields) : drafted?.subject || fallback.subject);
    const { data, error } = await supabase
      .from("billing_reminder_drafts")
      .insert({
        stable_id: stableId,
        client_id: invoice.clientId,
        invoice_id: invoice.id,
        invoice_ids: [invoice.id],
        rule_slot: rule?.slot ?? null,
        tone,
        channel,
        subject,
        body,
        status: "pending",
        used_model: drafted?.usedModel === true,
      })
      .select("*")
      .maybeSingle();
    if (error && missingSchema(error)) throw schemaPending();
    if (error) throw error;
    if (!data) continue;
    const draft = draftFrom(data as Row, contact.name);
    created.push(draft);
    await noteActivity({ stableId, invoiceId: invoice.id, clientId: invoice.clientId, ruleSlot: rule?.slot ?? null, kind: "drafted", channel, body });
    if (scheduled && rule?.sendMode === "automatic") {
      await sendReminderDraft(stableId, draft.id, "", true, true);
    }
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

export async function sendReminderDraft(stableId: string, id: string, actorId: string, confirm: boolean, automatic = false) {
  await requireSchema();
  const settings = await readReminderSettings(stableId);
  if (!settings.enabled) throw new BillingError(409, "reminders_disabled", "Suggested reminders are turned off for this barn.");
  if (!confirm && !automatic) throw new BillingError(400, "confirm_required", "Confirm this message before it is sent.");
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
  if (automatic) {
    const rule = settings.rules.find((item) => item.slot === draft.ruleSlot);
    if (!rule?.enabled || rule.sendMode !== "automatic") {
      throw new BillingError(409, "review_required", "This reminder is set to draft for review.");
    }
  }
  const invoiceId = draft.invoiceId || draft.invoiceIds[0] || "";
  if (invoiceId) {
    const invoices = await loadStableInvoices(stableId);
    const invoice = invoices.find((item) => item.id === invoiceId);
    if (!invoice || invoice.status !== "open" || balanceCents(invoice) <= 0) {
      await dismissReminderDraft(stableId, id, actorId || stableId).catch(() => undefined);
      throw new BillingError(409, "invoice_paid", "This invoice is paid, so the reminder was stopped.");
    }
  }
  if (!actorId) {
    const { data: stable } = await supabase.from("member_stables").select("owner_id").eq("id", stableId).maybeSingle();
    actorId = text(stable?.owner_id);
  }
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
  if (invoiceId) {
    await noteActivity({
      stableId,
      invoiceId,
      clientId: draft.clientId,
      ruleSlot: draft.ruleSlot,
      kind: "sent",
      channel: draft.channel,
      body: draft.body,
    });
  }
  return { sent: true, delivered: true, channel: draft.channel, deliveryNote };
}

export async function markPayLinkViewed(invoiceId: string, stableId: string | null) {
  if (!invoiceId || !stableId || !aiPaymentRemindersOn()) return;
  const { error } = await supabase
    .from("billing_invoices")
    .update({ reminder_viewed_at: new Date().toISOString() })
    .eq("id", invoiceId)
    .eq("stable_id", stableId)
    .is("reminder_viewed_at", null);
  if (error) return;
  await noteActivity({ stableId, invoiceId, kind: "viewed", body: "Pay link opened." }).catch(() => undefined);
}

export async function ensureInvoiceDraft(stableId: string, invoiceId: string, actorId: string) {
  await requireSchema();
  const existing = await pendingForInvoice(stableId, invoiceId);
  if (existing) {
    const listed = await listReminderDrafts(stableId);
    const draft = listed.drafts.find((item) => item.id === existing);
    if (draft) return draft;
  }
  const made = await generateReminderDrafts(stableId, actorId);
  const draft = made.created.find((item) => item.invoiceId === invoiceId);
  if (draft) return draft;
  const listed = await listReminderDrafts(stableId);
  const again = listed.drafts.find((item) => item.invoiceId === invoiceId || item.invoiceIds.includes(invoiceId));
  if (!again) throw new BillingError(404, "not_found", "That invoice has no reminder to send.");
  return again;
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
