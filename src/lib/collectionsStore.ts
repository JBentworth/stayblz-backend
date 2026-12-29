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
    payPath: token ? `/pay/${token}` : null,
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
    const draft = draftFromFacts({
      tone: daysOverdue(invoice.dueOn, today) >= 30 ? "final" : daysOverdue(invoice.dueOn, today) >= 7 ? "firm" : "friendly",
      clientName: invoice.clientName,
      invoices: [{ number: invoice.number || "Invoice", dueOn: invoice.dueOn, balanceCents: balanceCents(invoice), payPath: invoice.payPath }],
    });
    let channel = "email";
    if (smsAvailable()) {
      const phone = await clientPhone(stableId, invoice.clientId);
      const payer = actorId || (await stableOwner(stableId));
      if (phone && payer) {
        try {
          await textClient({ stableId, accountId: payer, clientId: invoice.clientId, invoiceId: invoice.id, text: draft.body });
          channel = "sms";
        } catch (error) {
          if (error instanceof BillingError && (error.code === "FEATURE_CONSENT_REQUIRED" || error.code === "PAYMENT_METHOD_REQUIRED")) {
            channel = "email";
          } else if (error instanceof SmsError) {
            skipped.push({ invoiceId: invoice.id, reason: error.code });
            continue;
          } else throw error;
        }
      }
    }
    const todayKey = `${stableId}:${invoice.id}:${today}`;
    if (autopilotInflight.has(todayKey)) {
      skipped.push({ invoiceId: invoice.id, reason: "send_in_progress" });
      continue;
    }
    if (await alreadySentToday(stableId, invoice.id, today)) {
      skipped.push({ invoiceId: invoice.id, reason: "already_sent" });
      continue;
    }
    autopilotInflight.add(todayKey);
    try {
      if (channel === "email" && settings.emailOptIn && settings.emailOptInReady) {
        const delivery = await deliverAutopilotEmail({
          stableId,
          clientId: invoice.clientId,
          subject: draft.subject,
          body: draft.body,
        });
        if (!delivery.delivered) {
          skipped.push({ invoiceId: invoice.id, reason: delivery.deliveryNote || "email_failed" });
          continue;
        }
      }
      await addEvent({
        stableId,
        clientId: invoice.clientId,
        invoiceId: invoice.id,
        kind: "sent",
        channel,
        amountCents: balanceCents(invoice),
        body: draft.body,
        actorId,
      });
      sent.push(invoice.id);
    } finally {
      autopilotInflight.delete(todayKey);
    }
  }
  return { sent, skipped };
}

const autopilotInflight = new Set<string>();

async function alreadySentToday(stableId: string, invoiceId: string, today: string) {
  const start = `${today}T00:00:00.000Z`;
  const { data } = await supabase
    .from("billing_collection_events")
    .select("id,created_at")
    .eq("stable_id", stableId)
    .eq("invoice_id", invoiceId)
    .eq("kind", "sent")
    .gte("created_at", start)
    .limit(8);
  return ((data ?? []) as Row[]).some((row) => denverToday(new Date(text(row.created_at))) === today);
}

async function clientPhone(stableId: string, clientId: string) {
  const { data } = await supabase.from("billing_clients").select("phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return typeof data?.phone === "string" ? data.phone : "";
}

async function stableOwner(stableId: string) {
  const { data } = await supabase.from("member_stables").select("owner_id").eq("id", stableId).maybeSingle();
  return typeof data?.owner_id === "string" ? data.owner_id : "";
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
