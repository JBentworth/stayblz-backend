/**
 * Loads one stable's open invoices and writes collection notes. Queries always filter by stable id.
 * source and held are read when those columns exist (other billing branches). They stay empty here.
 */
import { supabase } from "./supabase";
import { notify } from "./notify";
import {
  DEFAULT_SETTINGS,
  aging,
  balanceCents,
  daysOverdue,
  denverHour,
  denverToday,
  draftFromFacts,
  money,
  rankClients,
  scopedToStable,
  shouldAutopilotSend,
  summarySentence,
  trendLabel,
  type AutopilotSettings,
  type ClientHistory,
  type CollectionInvoice,
  type RecordedPayment,
  type Tone,
} from "./collectionsMath";
import { rewriteCollections } from "./collectionsAi";
import { smsAvailable } from "./sms";
import { textClient, SmsError } from "./smsDelivery";
import { BillingError } from "./billing/errors";
import { deliverAutopilotEmail } from "./collectionEmail";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml } from "./transactionalEmail";
import { isPayToken, issuePayToken } from "./billing/payToken";
import { siteOrigin } from "./site";

type Row = Record<string, unknown>;

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function invoiceFrom(row: Row): CollectionInvoice {
  const bill = row.bill_to && typeof row.bill_to === "object" ? (row.bill_to as Record<string, unknown>) : {};
  const id = text(row.id);
  const clientId = text(row.client_id) || id;
  const token = text(row.pay_token);
  return {
    id,
    stableId: text(row.stable_id),
    number: text(row.number) || null,
    clientId,
    clientName: text(bill.name) || "Client",
    status: text(row.status),
    totalCents: Number(row.total_cents) || 0,
    paidCents: Number(row.amount_paid_cents) || 0,
    dueOn: text(row.due_on) || null,
    source: text(row.source) || null,
    held: row.held === true || text(row.status) === "held",
    payPath: isPayToken(token) ? `/pay/${token}` : null,
  };
}

export async function loadStableInvoices(stableId: string) {
  const { data, error } = await supabase.from("billing_invoices").select("*").eq("stable_id", stableId).eq("issuer", "stable");
  if (error) throw error;
  return scopedToStable(stableId, ((data ?? []) as Row[]).map(invoiceFrom));
}

export async function loadPayments(stableId: string, invoiceIds: string[]): Promise<RecordedPayment[]> {
  if (!invoiceIds.length) return [];
  const { data, error } = await supabase.from("billing_payments").select("invoice_id,amount_cents,status,stable_id").eq("stable_id", stableId).in("invoice_id", invoiceIds);
  if (error) throw error;
  return ((data ?? []) as Row[])
    .filter((row) => text(row.stable_id) === stableId)
    .map((row) => ({ invoiceId: text(row.invoice_id), amountCents: Number(row.amount_cents) || 0, status: text(row.status) }));
}

function historyFrom(invoices: CollectionInvoice[], today: string): ClientHistory[] {
  const map = new Map<string, ClientHistory>();
  for (const invoice of invoices) {
    if (invoice.status !== "paid") continue;
    const row = map.get(invoice.clientId) ?? { clientId: invoice.clientId, latePaid: 0, onTimePaid: 0 };
    if (daysOverdue(invoice.dueOn, today) > 0) row.latePaid += 1;
    else row.onTimePaid += 1;
    map.set(invoice.clientId, row);
  }
  return [...map.values()];
}

async function emailOptInColumnsReady() {
  const { error } = await supabase.from("billing_collection_settings").select("email_opt_in").limit(1);
  return !error;
}

export async function readSettings(stableId: string): Promise<AutopilotSettings> {
  const { data, error } = await supabase.from("billing_collection_settings").select("*").eq("stable_id", stableId).maybeSingle();
  if (error || !data) return { ...DEFAULT_SETTINGS, cadenceDays: [...DEFAULT_SETTINGS.cadenceDays], emailOptInReady: await emailOptInColumnsReady() };
  const row = data as Row;
  const cadence = Array.isArray(row.cadence_days) ? row.cadence_days.map(Number).filter((day) => Number.isInteger(day) && day >= -30 && day <= 90) : [];
  return {
    enabled: row.autopilot === true,
    includeImported: row.include_imported === true,
    includeHeld: row.include_held === true,
    cadenceDays: cadence.length ? cadence : [...DEFAULT_SETTINGS.cadenceDays],
    quietStartHour: Number.isInteger(row.quiet_start_hour) ? Number(row.quiet_start_hour) : 20,
    quietEndHour: Number.isInteger(row.quiet_end_hour) ? Number(row.quiet_end_hour) : 8,
    emailOptIn: row.email_opt_in === true,
    emailOptInBy: typeof row.email_opt_in_by === "string" ? row.email_opt_in_by : null,
    emailOptInAt: typeof row.email_opt_in_at === "string" ? row.email_opt_in_at : null,
    emailOptInReady: Object.prototype.hasOwnProperty.call(row, "email_opt_in"),
  };
}

export async function writeSettings(stableId: string, settings: AutopilotSettings, actorId?: string | null) {
  const current = await readSettings(stableId);
  const row: Record<string, unknown> = {
    stable_id: stableId,
    autopilot: settings.enabled,
    include_imported: settings.includeImported,
    include_held: settings.includeHeld,
    cadence_days: settings.cadenceDays,
    quiet_start_hour: settings.quietStartHour,
    quiet_end_hour: settings.quietEndHour,
    updated_at: new Date().toISOString(),
  };
  if (current.emailOptInReady) {
    const turningOn = settings.emailOptIn && !current.emailOptIn;
    row.email_opt_in = settings.emailOptIn === true;
    row.email_opt_in_by = settings.emailOptIn ? (turningOn ? actorId || current.emailOptInBy : current.emailOptInBy) : null;
    row.email_opt_in_at = settings.emailOptIn ? (turningOn ? new Date().toISOString() : current.emailOptInAt) : null;
  } else if (settings.emailOptIn) {
    throw new BillingError(503, "schema_pending", "Automatic collection emails aren't ready yet.");
  }
  const { error } = await supabase.from("billing_collection_settings").upsert(row, { onConflict: "stable_id" });
  if (error) {
    if (/email_opt_in/i.test(String(error.message ?? ""))) {
      throw new BillingError(503, "schema_pending", "Automatic collection emails aren't ready yet.");
    }
    throw error;
  }
}

async function priorOutstanding(stableId: string, today: string) {
  const { data } = await supabase
    .from("billing_collection_events")
    .select("amount_cents,created_at,kind")
    .eq("stable_id", stableId)
    .eq("kind", "snapshot")
    .order("created_at", { ascending: false })
    .limit(8);
  const rows = (data ?? []) as Row[];
  const weekAgo = Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000;
  const older = rows.find((row) => Date.parse(text(row.created_at)) < weekAgo);
  return older ? Number(older.amount_cents) : null;
}

async function rememberSnapshot(stableId: string, outstanding: number, today: string) {
  const { data } = await supabase
    .from("billing_collection_events")
    .select("id,created_at")
    .eq("stable_id", stableId)
    .eq("kind", "snapshot")
    .order("created_at", { ascending: false })
    .limit(1);
  const latest = ((data ?? []) as Row[])[0];
  if (latest && text(latest.created_at).slice(0, 10) === today) return;
  await supabase.from("billing_collection_events").insert({
    stable_id: stableId,
    kind: "snapshot",
    amount_cents: outstanding,
    body: "",
  });
}

export async function collectionBoard(stableId: string, now = new Date()) {
  const today = denverToday(now);
  const invoices = await loadStableInvoices(stableId);
  const totals = aging(invoices, today);
  const chase = rankClients(invoices, today, historyFrom(invoices, today));
  const attention = chase.filter((row) => row.risk !== "on_time").length;
  const sentence = summarySentence(totals.outstanding, totals.clients, attention);
  const prior = await priorOutstanding(stableId, today).catch(() => null);
  await rememberSnapshot(stableId, totals.outstanding, today).catch(() => undefined);
  const settings = await readSettings(stableId).catch(() => ({ ...DEFAULT_SETTINGS, cadenceDays: [...DEFAULT_SETTINGS.cadenceDays] }));
  return {
    summary: { outstandingCents: totals.outstanding, clients: totals.clients, attention, sentence },
    aging: totals.buckets,
    trend: trendLabel(totals.outstanding, prior),
    chase,
    settings: { ...settings, sms: smsAvailable() },
    digest: sentence,
  };
}

export async function activityFor(stableId: string, clientId: string | null) {
  let query = supabase.from("billing_collection_events").select("id,kind,client_id,invoice_id,channel,amount_cents,promised_on,body,created_at").eq("stable_id", stableId).order("created_at", { ascending: false }).limit(40);
  if (clientId) query = query.eq("client_id", clientId);
  const { data, error } = await query;
  if (error) throw error;
  return ((data ?? []) as Row[])
    .filter((row) => row.kind !== "snapshot")
    .map((row) => ({
      id: text(row.id),
      kind: text(row.kind),
      clientId: text(row.client_id) || null,
      invoiceId: text(row.invoice_id) || null,
      channel: text(row.channel) || null,
      amountCents: row.amount_cents == null ? null : Number(row.amount_cents),
      on: text(row.promised_on) || null,
      detail: text(row.body).slice(0, 280),
      at: text(row.created_at),
    }));
}

const KINDS = new Set(["sent", "opened", "promised", "paid", "note", "task", "digest"]);

export async function addEvent(input: {
  stableId: string;
  clientId?: string | null;
  invoiceId?: string | null;
  kind: string;
  channel?: string | null;
  amountCents?: number | null;
  on?: string | null;
  body?: string;
  actorId?: string | null;
}) {
  if (!KINDS.has(input.kind)) throw Object.assign(new Error("Unknown collection event."), { code: "bad_kind" });
  const { error } = await supabase.from("billing_collection_events").insert({
    stable_id: input.stableId,
    client_id: input.clientId || null,
    invoice_id: input.invoiceId || null,
    kind: input.kind,
    channel: input.channel || null,
    amount_cents: input.amountCents ?? null,
    promised_on: input.on || null,
    body: (input.body ?? "").slice(0, 2000),
    created_by: input.actorId || null,
  });
  if (error) throw error;
}

export async function draftForClient(stableId: string, clientId: string, tone: Tone, complete?: (prompt: string) => Promise<string>) {
  const invoices = (await loadStableInvoices(stableId)).filter((invoice) => invoice.clientId === clientId && invoice.status === "open" && balanceCents(invoice) > 0);
  if (!invoices.length) return null;
  const draft = draftFromFacts({
    tone,
    clientName: invoices[0]?.clientName || "Client",
    invoices: invoices.map((invoice) => ({
      number: invoice.number || "Invoice",
      dueOn: invoice.dueOn,
      balanceCents: balanceCents(invoice),
      payPath: invoice.payPath,
    })),
  });
  const polished = await rewriteCollections({
    stableId,
    draft: draft.body,
    allowedAmounts: draft.amounts,
    instruction: `Rewrite this ${tone} payment reminder in a ${tone === "friendly" ? "warm" : tone === "firm" ? "direct" : "serious"} tone. Keep every invoice number, date, amount, and pay link.`,
    complete,
  });
  return { ...draft, body: polished.text, usedModel: polished.usedModel, clientId, invoiceIds: invoices.map((invoice) => invoice.id) };
}

export async function answerQuestion(stableId: string, question: string, complete?: (prompt: string) => Promise<string>) {
  const board = await collectionBoard(stableId);
  const lines = board.chase.slice(0, 12).map((row) => `${row.clientName}: ${money(row.balanceCents)} open, ${row.days} days, ${row.reason}`);
  const facts = [`Outstanding ${money(board.summary.outstandingCents)} across ${board.summary.clients} clients.`, ...lines].join("\n");
  const fallback = [board.summary.sentence + ".", board.trend + ".", lines[0] ? `First to chase: ${lines[0]}` : "No open balance to chase."].join(" ");
  const polished = await rewriteCollections({
    stableId,
    draft: fallback,
    allowedAmounts: [money(board.summary.outstandingCents), ...board.chase.slice(0, 12).map((row) => money(row.balanceCents))],
    instruction: `Answer this question about the barn's receivables using only the facts below. Question: ${question.slice(0, 500)}\nFacts:\n${facts}`,
    complete,
  });
  return { answer: polished.usedModel ? polished.text : fallback };
}

const autopilotInflight = new Set<string>();

/** Texting refusals that happen before a message leaves. #490 adds campaign, registration, and client-consent codes. */
const SMS_PRE_SEND_REFUSAL = new Set([
  "sms_off",
  "SMS_NUMBER_REQUIRED",
  "bad_phone",
  "opted_out",
  "PAYMENT_METHOD_REQUIRED",
  "FEATURE_CONSENT_REQUIRED",
  "consent_unavailable",
  "campaign_pending",
  "texting_not_live",
  "client_consent_required",
  "not_found",
]);

function smsPreSendRefusal(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  return SMS_PRE_SEND_REFUSAL.has(code);
}

function schemaMissing(error: { code?: string; message?: string } | null | undefined) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01" || error?.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(message);
}

function uniqueViolation(error: { code?: string; message?: string } | null | undefined) {
  return error?.code === "23505" || /duplicate key|unique/i.test(String(error?.message ?? ""));
}

async function alreadySentToday(stableId: string, invoiceId: string, today: string) {
  const start = `${today}T00:00:00.000Z`;
  const { data, error } = await supabase
    .from("billing_collection_events")
    .select("id,created_at")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .eq("kind", "sent")
    .gte("created_at", start)
    .limit(8);
  if (error) return { sent: false, error: true };
  const sent = ((data ?? []) as Row[]).some((row) => denverToday(new Date(text(row.created_at))) === today);
  return { sent, error: false };
}

async function claimAutopilotSend(stableId: string, invoiceId: string, today: string) {
  const { error } = await supabase.from("billing_collection_autopilot_claims").insert({
    stable_id: stableId,
    invoice_id: invoiceId,
    sent_on: today,
  });
  if (!error) return "claimed" as const;
  if (uniqueViolation(error)) return "already" as const;
  if (schemaMissing(error)) return "missing" as const;
  return "error" as const;
}

async function releaseAutopilotClaim(stableId: string, invoiceId: string, today: string) {
  await supabase.from("billing_collection_autopilot_claims").delete().eq("stable_id", stableId).eq("invoice_id", invoiceId).eq("sent_on", today);
}

export async function runAutopilot(stableId: string, now = new Date(), actorId?: string | null) {
  const today = denverToday(now);
  const hour = denverHour(now);
  const settings = await readSettings(stableId);
  const invoices = await loadStableInvoices(stableId);
  const payments = await loadPayments(stableId, invoices.map((invoice) => invoice.id));
  const sent: string[] = [];
  const skipped: { invoiceId: string; reason: string }[] = [];
  for (const invoice of invoices) {
    if (invoice.status !== "open" && invoice.status !== "paid") continue;
    const decision = shouldAutopilotSend(invoice, payments, settings, today, hour);
    if (!decision.send) {
      if (invoice.status === "open" && balanceCents(invoice) > 0) skipped.push({ invoiceId: invoice.id, reason: decision.reason || "skipped" });
      continue;
    }
    const todayKey = `${stableId}:${invoice.id}:${today}`;
    if (autopilotInflight.has(todayKey)) {
      skipped.push({ invoiceId: invoice.id, reason: "send_in_progress" });
      continue;
    }
    autopilotInflight.add(todayKey);
    let claimed = false;
    try {
      const already = await alreadySentToday(stableId, invoice.id, today);
      if (already.error) {
        skipped.push({ invoiceId: invoice.id, reason: "lookup_failed" });
        continue;
      }
      if (already.sent) {
        skipped.push({ invoiceId: invoice.id, reason: "already_sent" });
        continue;
      }
      const claim = await claimAutopilotSend(stableId, invoice.id, today);
      if (claim === "already") {
        skipped.push({ invoiceId: invoice.id, reason: "already_sent" });
        continue;
      }
      if (claim === "error") {
        skipped.push({ invoiceId: invoice.id, reason: "claim_failed" });
        continue;
      }
      claimed = claim === "claimed";
      await ensureOpenPayTokens(stableId, [invoice]);
      const draft = draftFromFacts({
        tone: daysOverdue(invoice.dueOn, today) >= 30 ? "final" : daysOverdue(invoice.dueOn, today) >= 7 ? "firm" : "friendly",
        clientName: invoice.clientName,
        invoices: [{ number: invoice.number || "Invoice", dueOn: invoice.dueOn, balanceCents: balanceCents(invoice), payPath: invoice.payPath }],
      });
      const body = withPayLinks(draft.body, [invoice]);
      // Autopilot records a chase event. It emails only after this barn stores a fresh opt-in.
      let channel = "email";
      if (smsAvailable()) {
        const phone = await clientPhone(stableId, invoice.clientId);
        const payer = actorId || (await stableOwner(stableId));
        if (phone && payer) {
          try {
            await textClient({ stableId, accountId: payer, clientId: invoice.clientId, invoiceId: invoice.id, text: body });
            channel = "sms";
          } catch (error) {
            if (smsPreSendRefusal(error)) {
              channel = "email";
            } else if (error instanceof SmsError) {
              if (claimed) await releaseAutopilotClaim(stableId, invoice.id, today);
              skipped.push({ invoiceId: invoice.id, reason: error.code });
              continue;
            } else throw error;
          }
        }
      }
      if (channel === "email" && settings.emailOptIn && settings.emailOptInReady) {
        const delivery = await deliverAutopilotEmail({
          stableId,
          clientId: invoice.clientId,
          invoiceId: invoice.id,
        });
        if (!delivery.delivered) {
          if (claimed) await releaseAutopilotClaim(stableId, invoice.id, today);
          skipped.push({ invoiceId: invoice.id, reason: delivery.deliveryNote || "email_failed" });
          continue;
        }
      }
      try {
        await addEvent({
          stableId,
          clientId: invoice.clientId,
          invoiceId: invoice.id,
          kind: "sent",
          channel,
          amountCents: balanceCents(invoice),
          body,
          actorId,
        });
      } catch {
        console.error("[collections] history was not recorded after the autopilot send");
      }
      sent.push(invoice.id);
    } finally {
      autopilotInflight.delete(todayKey);
    }
  }
  return { sent, skipped };
}

async function clientPhone(stableId: string, clientId: string) {
  const { data } = await supabase.from("billing_clients").select("phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return typeof data?.phone === "string" ? data.phone : "";
}

async function stableOwner(stableId: string) {
  const { data } = await supabase.from("member_stables").select("owner_id").eq("id", stableId).maybeSingle();
  return typeof data?.owner_id === "string" ? data.owner_id : "";
}

function validEmail(value: unknown) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) && raw.length <= 254 ? raw : "";
}

async function ensureOpenPayTokens(stableId: string, invoices: CollectionInvoice[]) {
  for (const invoice of invoices) {
    if (invoice.status !== "open" || invoice.payPath) continue;
    const token = await issuePayToken();
    const { data } = await supabase
      .from("billing_invoices")
      .update({ pay_token: token, updated_at: new Date().toISOString() })
      .eq("id", invoice.id)
      .eq("stable_id", stableId)
      .eq("status", "open")
      .is("pay_token", null)
      .select("pay_token")
      .maybeSingle();
    if (isPayToken(data?.pay_token)) {
      invoice.payPath = `/pay/${data.pay_token}`;
      continue;
    }
    const { data: stored } = await supabase.from("billing_invoices").select("pay_token").eq("id", invoice.id).eq("stable_id", stableId).maybeSingle();
    if (isPayToken(stored?.pay_token)) invoice.payPath = `/pay/${stored.pay_token}`;
  }
}

function withPayLinks(body: string, invoices: CollectionInvoice[]) {
  const origin = siteOrigin();
  let text = body;
  for (const invoice of invoices) {
    if (!invoice.payPath) continue;
    const path = invoice.payPath.startsWith("/") ? invoice.payPath : `/${invoice.payPath}`;
    const url = `${origin}${path}`;
    if (!text.includes(url) && !text.includes(path)) text += `\nPay ${invoice.number || "invoice"}: ${url}`;
    else text = text.split(path).join(url);
  }
  return text;
}

const COLLECTION_DOUBLE_SEND_MS = 120_000;
const collectionInflight = new Set<string>();

export async function sendManualCollectionEmail(input: {
  stableId: string;
  actorId: string;
  clientId: string;
  body: string;
}) {
  const key = `${input.stableId}:${input.clientId}:email`;
  if (collectionInflight.has(key)) throw new BillingError(409, "send_in_progress", "This email is already being sent. Wait for it to finish.");
  collectionInflight.add(key);
  try {
    const invoices = (await loadStableInvoices(input.stableId)).filter((invoice) => invoice.clientId === input.clientId);
    if (!invoices.length) throw new BillingError(404, "not_found", "That client is not in this barn.");
    const open = invoices.filter((invoice) => invoice.status === "open" && balanceCents(invoice) > 0);
    if (!open.length) throw new BillingError(409, "invoice_not_open", "That client has no open balance to remind.");
    const { data: client } = await supabase.from("billing_clients").select("id,name,email").eq("id", input.clientId).eq("stable_id", input.stableId).maybeSingle();
    const { data: billed } = await supabase.from("billing_invoices").select("bill_to").eq("stable_id", input.stableId).eq("client_id", input.clientId).eq("issuer", "stable").limit(8);
    const invoiceEmail = ((billed ?? []) as { bill_to?: { email?: string } }[]).map((row) => validEmail(row.bill_to?.email)).find(Boolean) || "";
    const to = validEmail(client?.email) || invoiceEmail;
    if (!to) throw new BillingError(409, "client_email_missing", "This client has no email address on file.", { delivered: false });

    const since = new Date(Date.now() - COLLECTION_DOUBLE_SEND_MS).toISOString();
    const { data: recent } = await supabase
      .from("billing_collection_events")
      .select("id,created_at,channel,kind")
      .eq("stable_id", input.stableId)
      .eq("client_id", input.clientId)
      .eq("kind", "sent")
      .eq("channel", "email")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1);
    if ((recent ?? []).length) {
      throw new BillingError(409, "already_sent", "This reminder was just sent. Wait a couple of minutes before sending it again.", { delivered: false });
    }

    await ensureOpenPayTokens(input.stableId, open);
    const text = withPayLinks(input.body, open).slice(0, 4000);
    const subject = `${open[0]?.clientName || "Payment reminder"}: open balance`.slice(0, 160);
    const html = stayblzEmailHtml({
      preview: subject,
      kicker: "Payment reminder",
      title: "Open balance",
      bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">${escapeHtml(text).replace(/\n/g, "<br>")}</p>`,
      buttonLabel: open[0]?.payPath ? "Pay this invoice" : "Open Stayblz",
      buttonUrl: open[0]?.payPath ? `${siteOrigin()}${open[0].payPath}` : `${siteOrigin()}/billing`,
      footer: "If you already paid, you can ignore this email. Questions go to the barn that sent this note.",
    });
    const sent = await sendTransactionalEmail({ to, subject, text, html });
    if (!sent.sent) {
      if (sent.reason === "off" || sent.reason === "test") {
        throw new BillingError(503, "email_unavailable", "Email isn't set up. The reminder was not sent.", { delivered: false });
      }
      throw new BillingError(502, "email_failed", "The reminder email could not be sent.", { delivered: false });
    }
    try {
      await addEvent({
        stableId: input.stableId,
        clientId: input.clientId,
        invoiceId: open[0]?.id ?? null,
        kind: "sent",
        channel: "email",
        amountCents: open.reduce((sum, invoice) => sum + balanceCents(invoice), 0),
        body: text,
        actorId: input.actorId,
      });
    } catch {
      console.error("[collections] history was not recorded after the email left");
    }
    return { sent: true as const, delivered: true as const, channel: "email" as const, deliveryNote: "Reminder emailed to the client.", sms: smsAvailable() };
  } finally {
    collectionInflight.delete(key);
  }
}

export async function weeklyDigest(stableId: string, actorId: string) {
  const board = await collectionBoard(stableId);
  await addEvent({ stableId, kind: "digest", body: board.digest, amountCents: board.summary.outstandingCents, actorId });
  notify({
    kind: "stable",
    to: [actorId],
    actor: null,
    title: "Collections this week",
    body: board.digest,
    link: "/workspace/billing/invoices",
    ref: `collections-digest:${stableId}:${denverToday()}`,
  });
  return board.digest;
}
