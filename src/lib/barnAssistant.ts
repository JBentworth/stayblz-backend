/**
 * Barn Office assistant. Reads and writes stay inside the signed-in owner's stable.
 * A send, a charge, a new invoice, or a schedule change is stored as a pending action
 * and runs only after the owner confirms that card. Tests never call a model.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError, rpc } from "./billing/errors";
import { denverToday, daysOverdue, money, aging, balanceCents, type CollectionInvoice } from "./collectionsMath";
import { loadStableInvoices, addEvent, draftForClient } from "./collectionsStore";
import { deliverClientNotice } from "./barnAssistantSend";
import { planAssistantTurn, shouldContinueSetupWalkthrough, SUGGESTED_PROMPTS, type AssistantIntent } from "./barnAssistantPlan";
import { annaHelpCatalog, findAnnaArticle } from "./annaKnowledge";
import { barnAssistantOffer, requirePaidFeatureConsent } from "./paidFeatures";
import { recordUserBillingConsent } from "./billing/consents";
import { executeScheduleRun, listSchedules, saveSchedule } from "./barnAssistantSchedules";
import { nominationDues, nominationReply, sendNominationReminders } from "./barnAssistantNominations";
import { applySetup, continueSetup, inviteDraftClients, loadSetup, savedSetup, setupReviewSummary, stripeHandoff, type SetupDraft } from "./barnAssistantSetup";
import { aiConnection, geminiAssistantConnection } from "./stayblzAiEngine";
import { deliverInvoiceEmail } from "./invoiceEmail";
import { preferShortPayToken } from "./billing/payToken";
import { accrueDayRates, explainDayRates, loadDayRates, monthBounds, previewDayRates, recordHorseStatus, saveDayRates, statusFromWords } from "./barnDayRates";
import { categoryFromBill, parseBillText, passThroughSummary, savePassThrough } from "./barnPassThrough";
import { applyLateFees, previewLateFees, saveLateFeeRule } from "./barnLateFees";
import { invoiceEditReady } from "./billing/invoiceEdit";
import { photoLooksLikeBill, readBarnPhotoText } from "./barnPhotoRead";
import type { AssistantImageAttachment } from "./globalAssistantVision";
import { billingPushSaved } from "./billing/alerts";
import type { InvoiceJson } from "./billing/engine";
import { utahToday } from "./appTime";

type Row = Record<string, unknown>;

export type PendingCard = {
  id: string;
  kind: string;
  title: string;
  summary: string;
  confirmLabel: string;
};

export type AssistantTurn = {
  threadId: string;
  reply: string;
  pendingAction: PendingCard | null;
  facts: Record<string, unknown> | null;
  suggestedPrompts: readonly string[];
  navigateTo: string | null;
  highlight: string | null;
  speaker: "Anna";
};

const HOURLY_CAP = () => cap("BARN_ASSISTANT_HOURLY_CAP", 40);
const DAILY_CAP = () => cap("BARN_ASSISTANT_DAILY_CAP", 200);
const ACTION_TTL_MS = 30 * 60_000;

function cap(name: string, fallback: number) {
  const raw = (process.env[name] ?? "").trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= 1 && value <= 5000 ? value : fallback;
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("barn-assistant-schema", "[barn-assistant] tables are not available yet.");
  return true;
}

function unavailable() {
  return new BillingError(503, "assistant_unavailable", "The barn assistant isn't ready yet.");
}

const hourHits = new Map<string, number[]>();

export function resetBarnAssistantLimits() {
  hourHits.clear();
}

function allowHour(stableId: string, now = Date.now()) {
  const recent = (hourHits.get(stableId) ?? []).filter((at) => now - at < 60 * 60_000);
  if (recent.length >= HOURLY_CAP()) {
    hourHits.set(stableId, recent);
    return false;
  }
  recent.push(now);
  hourHits.set(stableId, recent);
  return true;
}

async function bumpUsage(stableId: string, model: boolean) {
  const day = utahToday();
  const { data, error } = await supabase.from("barn_assistant_usage").select("turns,model_calls").eq("stable_id", stableId).eq("day", day).maybeSingle();
  if (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
  const turns = Number(data?.turns ?? 0) + 1;
  const modelCalls = Number(data?.model_calls ?? 0) + (model ? 1 : 0);
  if (turns > DAILY_CAP()) {
    throw new BillingError(429, "rate_limited", "This barn has used today's assistant turns. Try again tomorrow.");
  }
  const saved = await supabase.from("barn_assistant_usage").upsert(
    { stable_id: stableId, day, turns, model_calls: modelCalls },
    { onConflict: "stable_id,day" },
  );
  if (saved.error) {
    if (missing(saved.error)) throw unavailable();
    throw saved.error;
  }
}

async function audit(
  stableId: string,
  userId: string | null,
  kind: string,
  detail: Record<string, unknown>,
  actionId?: string | null,
  required = false,
) {
  const { error } = await supabase.from("barn_assistant_audit").insert({
    stable_id: stableId,
    user_id: userId,
    action_id: actionId ?? null,
    kind,
    detail,
  });
  if (error) {
    if (missing(error) && !required) return;
    if (required) throw new BillingError(503, "audit_unavailable", "The confirm couldn't be recorded. Nothing was treated as finished.");
    console.error("[barn-assistant] audit skipped");
  }
}

const WRITE_INTENTS = new Set([
  "remind_late",
  "bill_owners",
  "monthly_schedule",
  "promise",
  "day_rate",
  "pass_through",
  "late_fee",
]);

async function threadFor(stableId: string, userId: string, threadId?: string | null) {
  if (threadId) {
    const { data, error } = await supabase.from("barn_assistant_threads").select("id").eq("id", threadId).eq("stable_id", stableId).eq("user_id", userId).maybeSingle();
    if (error) {
      if (missing(error)) throw unavailable();
      throw error;
    }
    if (data?.id) return String(data.id);
  }
  const created = await supabase.from("barn_assistant_threads").insert({ stable_id: stableId, user_id: userId }).select("id").single();
  if (created.error || !created.data) {
    if (missing(created.error)) throw unavailable();
    throw created.error ?? unavailable();
  }
  return String(created.data.id);
}

async function saveMessage(threadId: string, stableId: string, role: "owner" | "assistant", body: string, pendingActionId?: string | null) {
  const { error } = await supabase.from("barn_assistant_messages").insert({
    thread_id: threadId,
    stable_id: stableId,
    role,
    body: body.slice(0, 4000),
    pending_action_id: pendingActionId ?? null,
  });
  if (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
  await supabase.from("barn_assistant_threads").update({ updated_at: new Date().toISOString() }).eq("id", threadId).eq("stable_id", stableId);
}

async function horseNamesFor(invoiceIds: string[]) {
  const names = new Map<string, string[]>();
  if (!invoiceIds.length) return names;
  const { data } = await supabase.from("billing_invoice_lines").select("invoice_id,horse_name").in("invoice_id", invoiceIds);
  for (const row of data ?? []) {
    const id = text((row as Row).invoice_id);
    const horse = text((row as Row).horse_name).trim();
    if (!id || !horse) continue;
    const list = names.get(id) ?? [];
    if (!list.includes(horse)) list.push(horse);
    names.set(id, list);
  }
  return names;
}

async function receivables(stableId: string) {
  const today = denverToday();
  const invoices = (await loadStableInvoices(stableId)).filter((invoice) => invoice.status === "open" && balanceCents(invoice) > 0);
  const totals = aging(invoices, today);
  const horses = await horseNamesFor(invoices.map((invoice) => invoice.id));
  const lines = invoices
    .slice()
    .sort((a, b) => daysOverdue(b.dueOn, today) - daysOverdue(a.dueOn, today))
    .slice(0, 12)
    .map((invoice) => {
      const days = daysOverdue(invoice.dueOn, today);
      const late = days > 0 ? `${days} days late` : "not yet due";
      const horse = (horses.get(invoice.id) ?? []).join(", ");
      const forHorse = horse ? ` for ${horse}` : "";
      return `${invoice.clientName}: ${money(balanceCents(invoice))} on ${invoice.number || "an invoice"}${forHorse} (${late})`;
    });
  const reply = invoices.length
    ? [`You're owed ${money(totals.outstanding)} across ${totals.clients} owner${totals.clients === 1 ? "" : "s"}.`, ...lines].join("\n")
    : "No open balances. Nobody owes this barn money right now.";
  return { reply, facts: { outstandingCents: totals.outstanding, clients: totals.clients, aging: totals.buckets, invoices } };
}

export type BarnBillingSummary = {
  stableId: string;
  outstandingCents: number;
  outstanding: string;
  clientsOwing: number;
  overdueClients: { name: string; balance: string; daysLate: number; invoices: string[] }[];
  recentInvoices: { number: string; clientName: string; status: string; balance: string; dueOn: string | null }[];
  schedules: { dayOfMonth: number; category: string; amount: string }[];
  dayRates: { dayRate: string | null; layupRate: string | null };
  setup: { done: number; total: number; steps: { id: string; label: string; done: boolean }[] };
};

function barnAssistantModelAllowed() {
  return !(process.env.NODE_ENV === "test" && process.env.BARN_ASSISTANT_AI_IN_TESTS !== "1");
}

export async function loadBarnBillingSummary(stableId: string): Promise<BarnBillingSummary> {
  const today = denverToday();
  const [board, invoices, schedules, rates, setup] = await Promise.all([
    receivables(stableId),
    loadStableInvoices(stableId).catch(() => [] as CollectionInvoice[]),
    listSchedules(stableId).catch(() => []),
    loadDayRates(stableId).catch(() => null),
    setupChecklist(stableId).catch(() => ({ steps: [], done: 0, total: 0 })),
  ]);
  const open = invoices.filter((invoice) => invoice.status === "open" && balanceCents(invoice) > 0);
  const overdueByClient = new Map<string, { name: string; balanceCents: number; daysLate: number; invoices: string[] }>();
  for (const invoice of open) {
    const daysLate = daysOverdue(invoice.dueOn, today);
    if (daysLate <= 0) continue;
    const row = overdueByClient.get(invoice.clientId) ?? { name: invoice.clientName, balanceCents: 0, daysLate: 0, invoices: [] };
    row.balanceCents += balanceCents(invoice);
    row.daysLate = Math.max(row.daysLate, daysLate);
    if (invoice.number) row.invoices.push(invoice.number);
    overdueByClient.set(invoice.clientId, row);
  }
  const recentInvoices = invoices
    .slice()
    .sort((a, b) => String(b.dueOn ?? "").localeCompare(String(a.dueOn ?? "")))
    .slice(0, 8)
    .map((invoice) => ({
      number: invoice.number || "invoice",
      clientName: invoice.clientName,
      status: invoice.status,
      balance: money(balanceCents(invoice)),
      dueOn: invoice.dueOn,
    }));
  return {
    stableId,
    outstandingCents: board.facts.outstandingCents as number,
    outstanding: money(Number(board.facts.outstandingCents) || 0),
    clientsOwing: Number(board.facts.clients) || 0,
    overdueClients: [...overdueByClient.values()]
      .sort((a, b) => b.daysLate - a.daysLate)
      .slice(0, 12)
      .map((row) => ({ name: row.name, balance: money(row.balanceCents), daysLate: row.daysLate, invoices: row.invoices })),
    recentInvoices,
    schedules: (schedules as Row[]).slice(0, 8).map((row) => ({
      dayOfMonth: Number(row.day_of_month) || 1,
      category: text(row.category) || "board",
      amount: money(Number(row.unit_cents) || 0),
    })),
    dayRates: {
      dayRate: rates ? money(Number(rates.day_rate_cents) || 0) : null,
      layupRate: rates && rates.layup_rate_cents != null ? money(Number(rates.layup_rate_cents) || 0) : null,
    },
    setup: {
      done: setup.done,
      total: setup.total,
      steps: setup.steps.map((step) => ({ id: step.id, label: step.label, done: step.done })),
    },
  };
}

export function isNaturalBillingAsk(message: string, intent: AssistantIntent) {
  if (intent.kind === "receivables" || intent.kind === "help" || intent.kind === "billing_status") return true;
  if (intent.kind === "day_rate" && intent.explain && !intent.amountCents && !intent.accrue && !intent.status) return true;
  if (intent.kind === "teach" && /\b(get(?:ting)? started|setup status|how far|checklist)\b/i.test(message)) return true;
  if (intent.kind === "setup" && /\b(status|progress|checklist|how far|get(?:ting)? started)\b/i.test(message) && !/\b(set up my barn|invite|finish stripe)\b/i.test(message)) {
    return true;
  }
  return /\b(who owes|what(?:'s| is) our balance|setup status|get(?:ting)? started|overdue clients?|recent invoices?)\b/i.test(message);
}

function deterministicBillingReply(summary: BarnBillingSummary, fallback: string, message: string) {
  const lines = [fallback];
  if (/\b(setup|started|checklist|progress)\b/i.test(message) || summary.setup.total) {
    const remaining = summary.setup.steps.filter((step) => !step.done).map((step) => step.label);
    lines.push(
      summary.setup.total
        ? `Barn Office setup is ${summary.setup.done}/${summary.setup.total}.${remaining.length ? ` Still open: ${remaining.join("; ")}.` : " The Barn Office checklist is complete."}`
        : "",
    );
  }
  if (summary.dayRates.dayRate && /\b(day rate|balance|setup|started)\b/i.test(message)) {
    lines.push(`The saved day rate is ${summary.dayRates.dayRate}${summary.dayRates.layupRate ? `, laid-up ${summary.dayRates.layupRate}` : ""}.`);
  }
  if (summary.schedules.length && /\b(schedule|monthly|setup|started)\b/i.test(message)) {
    lines.push(
      `Monthly schedules: ${summary.schedules.map((row) => `${row.category} ${row.amount} on day ${row.dayOfMonth}`).join("; ")}.`,
    );
  }
  return lines.filter(Boolean).join("\n");
}

async function answerBillingWithGemini(message: string, summary: BarnBillingSummary) {
  const connection = geminiAssistantConnection();
  if (!connection) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(connection.model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": connection.apiKey,
        "User-Agent": "StayblzBarnAssistant/1.0",
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{
            text: "You are Anna, the barn billing helper. Answer only from the barn billing summary. Use the live numbers. Do not invent clients, invoices, or amounts. Do not send messages or move money. If the owner asked to send or bill, say a confirm card is required. Write a clear, concise, helpful answer.",
          }],
        },
        contents: [{ role: "user", parts: [{ text: `Question: ${message.slice(0, 500)}\nBarn billing summary:\n${JSON.stringify(summary)}` }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 700 },
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const reply = body.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim() ?? "";
    return reply || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function answerBillingWithChatModel(message: string, summary: BarnBillingSummary) {
  const connection = aiConnection();
  if (!connection) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzBarnAssistant/1.0",
      },
      body: JSON.stringify({
        model: connection.model,
        temperature: 0.3,
        messages: [
          {
            role: "system",
            content:
              "You are Anna, the barn billing helper. Answer only from the barn billing summary. Use the live numbers. Do not invent clients, invoices, or amounts. Do not send messages or move money. If the owner asked to send or bill, say a confirm card is required. Write a clear, concise, helpful answer.",
          },
          { role: "user", content: `Question: ${message.slice(0, 500)}\nBarn billing summary:\n${JSON.stringify(summary)}` },
        ],
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    return text(body.choices?.[0]?.message?.content).trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function naturalBillingAnswer(stableId: string, message: string) {
  const [board, summary] = await Promise.all([receivables(stableId), loadBarnBillingSummary(stableId)]);
  const fallback = deterministicBillingReply(summary, board.reply, message);
  if (!barnAssistantModelAllowed()) return { reply: fallback, facts: { ...board.facts, billingSummary: summary }, usedModel: false };
  const modeled = (await answerBillingWithGemini(message, summary)) ?? (await answerBillingWithChatModel(message, summary));
  if (modeled) return { reply: modeled, facts: { ...board.facts, billingSummary: summary, grounded: true }, usedModel: true };
  return { reply: fallback, facts: { ...board.facts, billingSummary: summary }, usedModel: false };
}

export async function setupChecklist(stableId: string) {
  const [{ data: merchant }, horses, clients, charges, invoices] = await Promise.all([
    supabase.from("billing_merchants").select("status,charges_enabled").eq("stable_id", stableId).maybeSingle(),
    supabase.from("member_horses").select("id").eq("stable_id", stableId).limit(1),
    supabase.from("billing_clients").select("id").eq("stable_id", stableId).eq("archived", false).limit(1),
    supabase.from("billing_charges").select("id").eq("stable_id", stableId).limit(1),
    supabase.from("billing_invoices").select("id").eq("stable_id", stableId).eq("issuer", "stable").limit(1),
  ]);
  const steps = [
    { id: "stripe", label: "Finish Stripe setup so owners can pay by card", done: merchant?.charges_enabled === true, path: "/workspace/billing/settings", highlight: "settings" },
    { id: "horses", label: "Add the horses in this barn", done: (horses.data ?? []).length > 0, path: "/inventory?new=1", highlight: "inventory" },
    { id: "clients", label: "Add the horse owners you bill", done: (clients.data ?? []).length > 0, path: "/workspace/billing/clients", highlight: "clients" },
    { id: "charges", label: "Add a board, training, vet, or farrier charge", done: (charges.data ?? []).length > 0 || (invoices.data ?? []).length > 0, path: "/workspace/billing/charges", highlight: "charges" },
    { id: "bill", label: "Bill owners and send the first invoice", done: (invoices.data ?? []).length > 0, path: "/workspace/billing/invoices", highlight: "invoices" },
    { id: "schedule", label: "Set a monthly billing day with Anna", done: (await listSchedules(stableId)).length > 0, path: "/workspace/billing", highlight: "anna" },
  ];
  return { steps, done: steps.filter((step) => step.done).length, total: steps.length };
}

async function pendingAction(input: {
  stableId: string;
  userId: string;
  threadId: string;
  kind: string;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  confirmLabel: string;
}): Promise<PendingCard> {
  const expires = new Date(Date.now() + ACTION_TTL_MS).toISOString();
  const { data, error } = await supabase
    .from("barn_assistant_actions")
    .insert({
      stable_id: input.stableId,
      user_id: input.userId,
      thread_id: input.threadId,
      kind: input.kind,
      title: input.title.slice(0, 160),
      summary: input.summary.slice(0, 2000),
      payload: input.payload,
      expires_at: expires,
    })
    .select("id,kind,title,summary")
    .single();
  if (error || !data) {
    if (missing(error)) throw unavailable();
    throw error ?? unavailable();
  }
  await audit(input.stableId, input.userId, "action.proposed", { kind: input.kind }, String(data.id));
  return { id: String(data.id), kind: String(data.kind), title: String(data.title), summary: String(data.summary), confirmLabel: input.confirmLabel };
}

type InvoiceLineRow = {
  position: number;
  category: string;
  description: string;
  quantity: number;
  unitCents: number;
  amountCents: number;
  shareBps: number | null;
  taxable: boolean;
  horseId: string | null;
  horseName: string;
  serviceOn: string | null;
  chargeId: string | null;
};

function invoiceReadFailed(message: string) {
  return new BillingError(503, "invoice_unavailable", message);
}

async function invoiceLinesForEdit(invoiceId: string): Promise<InvoiceLineRow[]> {
  const { data, error } = await supabase
    .from("billing_invoice_lines")
    .select("position,category,description,quantity,unit_cents,amount_cents,share_bps,taxable,horse_id,horse_name,service_on,charge_id")
    .eq("invoice_id", invoiceId)
    .order("position");
  if (error || !Array.isArray(data)) {
    throw invoiceReadFailed("The invoice lines couldn't be read. Nothing was changed.");
  }
  return data.map((line) => ({
    position: Number(line.position) || 0,
    category: String(line.category || "other"),
    description: String(line.description || "Charge"),
    quantity: Number(line.quantity) || 1,
    unitCents: Number(line.unit_cents) || 0,
    amountCents: Number(line.amount_cents) || 0,
    shareBps: line.share_bps == null ? null : Number(line.share_bps),
    taxable: line.taxable === true,
    horseId: line.horse_id ? String(line.horse_id) : null,
    horseName: line.horse_name ? String(line.horse_name) : "",
    serviceOn: line.service_on ? String(line.service_on).slice(0, 10) : null,
    chargeId: line.charge_id ? String(line.charge_id) : null,
  }));
}

async function loadInvoiceForLateFee(stableId: string, invoiceId: string) {
  const current = await supabase
    .from("billing_invoices")
    .select("id,status,client_id,memo,due_on,updated_at,amount_paid_cents,tax_rate_bps,allow_card,allow_bank,total_cents")
    .eq("id", invoiceId)
    .eq("stable_id", stableId)
    .maybeSingle();
  if (current.error) throw invoiceReadFailed("The invoice couldn't be read. Nothing was changed.");
  if (!current.data) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
  return current.data;
}

async function sentInvoiceEditable(invoiceId: string) {
  if (!(await invoiceEditReady())) return false;
  const payments = await supabase.from("billing_payments").select("status").eq("invoice_id", invoiceId);
  if (payments.error || !Array.isArray(payments.data)) {
    throw invoiceReadFailed("The invoice payments couldn't be read. Nothing was changed.");
  }
  if (payments.data.some((row) => row.status === "pending" || row.status === "processing" || row.status === "succeeded")) return false;
  const disputes = await supabase.from("billing_disputes").select("status").eq("invoice_id", invoiceId);
  if (disputes.error && !schemaMissing(disputes.error)) {
    throw invoiceReadFailed("The invoice disputes couldn't be read. Nothing was changed.");
  }
  if ((disputes.data ?? []).some((row) => row.status === "needs_response" || row.status === "under_review")) return false;
  return true;
}

function foldClientName(value: string) {
  return value
    .trim()
    .replace(/[''`´’]s\b/gi, "")
    .replace(/[''`´’]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function clientNameTokens(value: string) {
  return foldClientName(value).split(" ").filter(Boolean);
}

async function clientsInStable(stableId: string) {
  const { data, error } = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).limit(500);
  if (error || !Array.isArray(data)) throw invoiceReadFailed("The barn clients couldn't be read. Nothing was changed.");
  return (data as { id: string; name: string }[]).map((row) => ({ id: String(row.id), name: String(row.name ?? "").trim() })).filter((row) => row.name);
}

function clientClarifyReply(asked: string | null, clients: { name: string }[], reason: "missing" | "ambiguous" | "unnamed") {
  const names = clients.map((row) => row.name).filter(Boolean).slice(0, 12);
  const listed = names.length ? names.join(", ") : "none on file";
  if (reason === "ambiguous") {
    const unique = [...new Set(names)];
    if (unique.length === 2) return `${unique[0]} or ${unique[1]}?`;
    return `More than one client matches ${asked}. Which client did you mean: ${listed}?`;
  }
  if (reason === "unnamed") {
    return `Name the client on the invoice. Clients in this barn: ${listed}.`;
  }
  return `No client named ${asked} in this barn.`;
}

function partialClientMatches(clients: { id: string; name: string }[], asked: string) {
  const needle = foldClientName(asked);
  const tokens = clientNameTokens(asked);
  if (!needle) return [] as { id: string; name: string }[];
  return clients.filter((row) => {
    const folded = foldClientName(row.name);
    const parts = clientNameTokens(row.name);
    if (folded === needle) return true;
    if (folded.includes(needle) || needle.includes(folded)) return true;
    return tokens.length > 0 && tokens.every((token) => parts.includes(token) || folded.includes(token));
  });
}

async function resolveInvoiceClient(stableId: string, asked: string | null) {
  const clients = await clientsInStable(stableId);
  if (!asked) return { client: null as { id: string; name: string } | null, reply: clientClarifyReply(null, clients, "unnamed") };
  const needle = foldClientName(asked);
  const matches = clients.filter((row) => foldClientName(row.name) === needle);
  if (matches.length === 1) return { client: matches[0], reply: null as string | null };
  if (matches.length > 1) return { client: null, reply: clientClarifyReply(asked, matches, "ambiguous") };
  const partial = partialClientMatches(clients, asked);
  if (partial.length === 1) return { client: partial[0], reply: null as string | null };
  if (partial.length > 1) return { client: null, reply: clientClarifyReply(asked, partial, "ambiguous") };
  return { client: null, reply: clientClarifyReply(asked, [], "missing") };
}

async function mostRecentUnpaidInvoice(stableId: string, clientId: string) {
  const query = supabase
    .from("billing_invoices")
    .select("id,number,status,client_id,total_cents,amount_paid_cents,due_on,memo,updated_at,created_at,bill_to,tax_rate_bps,allow_card,allow_bank")
    .eq("stable_id", stableId)
    .eq("issuer", "stable")
    .eq("client_id", clientId)
    .in("status", ["open", "draft"])
    .order("created_at", { ascending: false })
    .limit(20);
  const { data, error } = await query;
  if (error || !Array.isArray(data)) throw invoiceReadFailed("The unpaid invoices couldn't be read. Nothing was changed.");
  const unpaid = (data as Row[]).filter((row) => Math.max(0, Number(row.total_cents) - Number(row.amount_paid_cents)) > 0);
  const latest = unpaid[0] ?? null;
  if (!latest) return { invoice: null, sentBlocked: false };
  if (latest.status === "draft") return { invoice: latest, sentBlocked: false };
  if (latest.status === "open" && (await sentInvoiceEditable(String(latest.id)))) return { invoice: latest, sentBlocked: false };
  const draft = unpaid.find((row) => row.status === "draft") ?? null;
  if (draft) return { invoice: draft, sentBlocked: false };
  return { invoice: null, sentBlocked: latest.status === "open" };
}

async function appendLateFeeLine(stableId: string, invoiceId: string, amountCents: number, description: string, clientId: string) {
  const invoice = await loadInvoiceForLateFee(stableId, invoiceId);
  if (!clientId || String(invoice.client_id) !== clientId) {
    throw new BillingError(409, "invoice_client_mismatch", "That invoice does not belong to the client on this card. Nothing was changed.");
  }
  if (Number(invoice.amount_paid_cents) > 0 || (invoice.status !== "open" && invoice.status !== "draft")) {
    throw new BillingError(409, "invoice_not_editable", "That invoice can't take a late fee line.");
  }
  if (invoice.status === "open" && !(await sentInvoiceEditable(invoiceId))) {
    throw new BillingError(503, "schema_pending", "Adding a late fee to a sent invoice isn't available yet.");
  }
  const existing = await invoiceLinesForEdit(invoiceId);
  const nextPosition = existing.reduce((max, line) => Math.max(max, line.position), -1) + 1;
  const inserted = await supabase
    .from("billing_invoice_lines")
    .insert({
      invoice_id: invoiceId,
      position: nextPosition,
      category: "late_fee",
      description: description.slice(0, 200) || "Late fee",
      quantity: 1,
      unit_cents: amountCents,
      amount_cents: amountCents,
      taxable: false,
      horse_name: "",
    })
    .select("id")
    .single();
  if (inserted.error || !inserted.data?.id) {
    throw invoiceReadFailed("The late fee line couldn't be added. Nothing was changed.");
  }
  try {
    await rpc(supabase, "billing_invoice_recalc", { p_invoice: invoiceId });
  } catch (error) {
    await supabase.from("billing_invoice_lines").delete().eq("id", inserted.data.id).eq("invoice_id", invoiceId);
    throw error instanceof BillingError ? error : invoiceReadFailed("The invoice total couldn't be updated. Nothing was changed.");
  }
  const saved = await loadInvoiceForLateFee(stableId, invoiceId);
  const lines = await invoiceLinesForEdit(invoiceId);
  const kept = existing.every((before) =>
    lines.some(
      (after) =>
        after.position === before.position &&
        after.description === before.description &&
        after.amountCents === before.amountCents &&
        after.shareBps === before.shareBps &&
        after.serviceOn === before.serviceOn &&
        after.chargeId === before.chargeId &&
        after.horseId === before.horseId,
    ),
  );
  if (!kept || Number(saved.tax_rate_bps) !== Number(invoice.tax_rate_bps) || saved.allow_card !== invoice.allow_card || saved.allow_bank !== invoice.allow_bank) {
    await supabase.from("billing_invoice_lines").delete().eq("id", inserted.data.id).eq("invoice_id", invoiceId);
    await rpc(supabase, "billing_invoice_recalc", { p_invoice: invoiceId }).catch(() => undefined);
    throw invoiceReadFailed("The existing invoice lines couldn't be kept. Nothing was changed.");
  }
  return saved;
}

async function lateClients(stableId: string, minDays: number) {
  const today = denverToday();
  const invoices = (await loadStableInvoices(stableId)).filter((invoice) => invoice.status === "open" && balanceCents(invoice) > 0 && daysOverdue(invoice.dueOn, today) >= minDays);
  const byClient = new Map<string, { clientId: string; clientName: string; balanceCents: number; invoiceIds: string[] }>();
  for (const invoice of invoices) {
    const row = byClient.get(invoice.clientId) ?? { clientId: invoice.clientId, clientName: invoice.clientName, balanceCents: 0, invoiceIds: [] };
    row.balanceCents += balanceCents(invoice);
    row.invoiceIds.push(invoice.id);
    byClient.set(invoice.clientId, row);
  }
  return [...byClient.values()];
}

async function classifyWithModel(message: string): Promise<AssistantIntent | null> {
  if (process.env.NODE_ENV === "test" && process.env.BARN_ASSISTANT_AI_IN_TESTS !== "1") return null;
  const connection = aiConnection();
  if (!connection) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzBarnAssistant/1.0",
      },
      body: JSON.stringify({
        model: connection.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "Classify a barn owner's billing request. Return JSON only: { kind: receivables|remind_late|bill_owners|monthly_schedule|nomination_due|promise|help, minDays?: number, day?: number, category?: board|training|other, horseName?: string }. Do not invent amounts or send anything.",
          },
          { role: "user", content: message.slice(0, 500) },
        ],
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    const raw = body.choices?.[0]?.message?.content;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const kind = text(parsed.kind);
    if (kind === "receivables") return { kind: "receivables" };
    if (kind === "bill_owners") return { kind: "bill_owners" };
    if (kind === "remind_late") return { kind: "remind_late", minDays: Number(parsed.minDays) >= 1 ? Math.min(365, Number(parsed.minDays)) : 15 };
    if (kind === "monthly_schedule") {
      const day = Number(parsed.day);
      const category = parsed.category === "training" || parsed.category === "other" ? parsed.category : "board";
      return { kind: "monthly_schedule", day: day >= 1 && day <= 28 ? day : 1, category, amountCents: Number.isInteger(parsed.amountCents) ? Number(parsed.amountCents) : null };
    }
    if (kind === "nomination_due") return { kind: "nomination_due", horseName: text(parsed.horseName) || null };
    if (kind === "promise") return { kind: "promise", clientName: text(parsed.clientName) || null, on: text(parsed.on) || null, amountCents: Number.isInteger(parsed.amountCents) ? Number(parsed.amountCents) : null };
    return { kind: "help" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function assistantStatus(stableId: string) {
  const checklist = await setupChecklist(stableId).catch(() => ({ steps: [], done: 0, total: 0 }));
  return {
    name: "Anna",
    persona: "Anna is the barn's billing helper. She talks like someone who knows horses, owners, and the books.",
    welcome: "Hi, I'm Anna. I can tell you who owes money, set a monthly board bill, remind owners, and walk you through Barn Office.",
    suggestedPrompts: SUGGESTED_PROMPTS,
    hourlyCap: HOURLY_CAP(),
    dailyCap: DAILY_CAP(),
    modelReady: !!aiConnection(),
    help: annaHelpCatalog(),
    checklist,
    offer: barnAssistantOffer(),
    stableId,
  };
}

export async function runAssistantTurn(input: {
  stableId: string;
  userId: string;
  user?: { id: string; role: string };
  message: string;
  threadId?: string | null;
  attachments?: AssistantImageAttachment[];
  /** Kept for older callers. Paid writes still need the barn's Anna approval. */
  betaFree?: boolean;
}): Promise<AssistantTurn> {
  let message = input.message.trim().slice(0, 4000);
  const attachments = input.attachments ?? [];
  if (!message && attachments.length) message = "Please read this photo.";
  if (!message) throw new BillingError(400, "message_required", "Type or say what you want Anna to do.");
  if (!allowHour(input.stableId)) throw new BillingError(429, "rate_limited", "Anna is busy. Try again in a little while.");

  const existingSetup = await savedSetup(input.stableId).catch(() => null);
  let intent = planAssistantTurn(message);
  const setupInProgress = !!(existingSetup && existingSetup.step && existingSetup.step !== "stripe" && existingSetup.step !== "done");
  if (setupInProgress && shouldContinueSetupWalkthrough(message, intent)) {
    intent = { kind: "setup" };
  }
  if (/\bset up my barn\b/i.test(message) || /\binvite (?:the )?(?:clients|owners)\b/i.test(message) || /\bfinish stripe\b/i.test(message)) {
    intent = { kind: "setup" };
  }
  let usedModel = false;
  if (intent.kind === "help") {
    const classified = await classifyWithModel(message);
    if (classified) {
      intent = classified;
      usedModel = true;
    }
  }
  if (isNaturalBillingAsk(message, intent) && barnAssistantModelAllowed() && (geminiAssistantConnection() || aiConnection())) {
    usedModel = true;
  }
  if ((WRITE_INTENTS.has(intent.kind) || attachments.length > 0) && input.user) {
    await requirePaidFeatureConsent(input.user, "barn_assistant", input.stableId);
  }
  await bumpUsage(input.stableId, usedModel);

  const threadId = await threadFor(input.stableId, input.userId, input.threadId);
  await saveMessage(threadId, input.stableId, "owner", message);
  await audit(input.stableId, input.userId, "chat", { intent: intent.kind });

  let reply = "";
  let pending: PendingCard | null = null;
  let facts: Record<string, unknown> | null = null;
  let navigateTo: string | null = null;
  let highlight: string | null = null;

  if (attachments.length) {
    const photoText = await readBarnPhotoText(attachments);
    if (!photoText) {
      reply = "I couldn't read that photo. Try a clearer picture of the whiteboard or the bill, or type the names and amounts.";
    } else if (photoLooksLikeBill(photoText)) {
      const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", input.stableId).limit(500);
      const named = (horses ?? []).map((row) => ({ id: String(row.id), name: String((row.inventory as { horseName?: string } | null)?.horseName ?? "") })).filter((row) => row.name);
      const lines = parseBillText(photoText, named);
      if (!lines.length) {
        reply = "I read the photo, but I couldn't find a horse and an amount. Type the bill, one line per horse, and I'll show a confirm card.";
      } else {
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "save_pass_through",
          title: "Save pass-through charges",
          summary: `${passThroughSummary(lines, 0)}\nI read this from the photo. Owner shares are applied when you bill owners. Nothing is saved until you confirm.`,
          payload: { category: categoryFromBill(photoText), lines, markupBps: 0 },
          confirmLabel: "Save pass-through charges",
        });
        reply = `I read the bill from the photo.\n${passThroughSummary(lines, 0)}\nConfirm the card to save these charges.`;
        facts = { photoText, lines };
      }
    } else {
      const { data: account } = await supabase.from("accounts").select("email").eq("id", input.userId).maybeSingle();
      const setup = await continueSetup({
        stableId: input.stableId,
        userId: input.userId,
        email: text(account?.email),
        message: `Whiteboard photo\n${photoText}`,
      });
      reply = setup.reply;
      facts = { photoText, horses: setup.draft.horses };
      navigateTo = setup.navigateTo;
    }
  } else if (isNaturalBillingAsk(message, intent) && intent.kind !== "remind_late" && intent.kind !== "bill_owners" && intent.kind !== "monthly_schedule" && intent.kind !== "promise") {
    const answered = await naturalBillingAnswer(input.stableId, message);
    reply = answered.reply;
    facts = answered.facts;
    if (answered.usedModel) usedModel = true;
  } else if (intent.kind === "receivables") {
    const board = await receivables(input.stableId);
    reply = board.reply;
    facts = board.facts;
  } else if (intent.kind === "billing_status") {
    const checklist = await setupChecklist(input.stableId);
    const board = await receivables(input.stableId);
    const open = checklist.steps.filter((step) => !step.done).map((step) => step.label);
    reply = [
      `Barn Office setup is ${checklist.done}/${checklist.total}.`,
      open.length ? `Still open: ${open.join("; ")}.` : "The Barn Office checklist is complete.",
      board.reply,
    ].join("\n");
    facts = { checklist, outstandingCents: board.facts.outstandingCents, clients: board.facts.clients, invoices: board.facts.invoices };
  } else if (intent.kind === "remind_late") {
    const clients = await lateClients(input.stableId, intent.minDays);
    if (!clients.length) {
      reply = `No client is ${intent.minDays} or more days late.`;
    } else {
      const summary = clients.map((row) => `${row.clientName}: ${money(row.balanceCents)}`).join("\n");
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "send_reminders",
        title: `Send reminders to ${clients.length} client${clients.length === 1 ? "" : "s"}`,
        summary: `These clients are ${intent.minDays}+ days late. Nothing is sent until you confirm.\n${summary}`,
        payload: { minDays: intent.minDays, clients },
        confirmLabel: "Send reminders",
      });
      reply = `I can remind ${clients.length} client${clients.length === 1 ? "" : "s"} who ${clients.length === 1 ? "is" : "are"} ${intent.minDays}+ days late. Review the card and confirm before anything is sent.`;
    }
  } else if (intent.kind === "bill_owners") {
    pending = await pendingAction({
      stableId: input.stableId,
      userId: input.userId,
      threadId,
      kind: "bill_owners",
      title: "Bill owners for unbilled charges",
      summary: "This creates one draft invoice per owner from unbilled charges, split by horse shares. Drafts are not sent until you confirm a send.",
      payload: {},
      confirmLabel: "Create draft invoices",
    });
    reply = "I can turn unbilled charges into draft invoices for each owner. Confirm the card to create the drafts. Nothing is sent yet.";
  } else if (intent.kind === "monthly_schedule") {
    if (!intent.amountCents) {
      reply = `I can bill owners on day ${intent.day} of every month for ${intent.category}. Tell me the monthly amount for each horse, such as $800.`;
    } else {
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "save_schedule",
        title: `Bill owners on day ${intent.day} of each month`,
        summary: `Standing rule: on day ${intent.day} of each month, create ${intent.category} charges of ${money(intent.amountCents)} per horse and draft invoices. Invoices are not sent unless you also approve sending on that schedule.`,
        payload: { dayOfMonth: intent.day, category: intent.category, unitCents: intent.amountCents, sendInvoices: false },
        confirmLabel: "Save this monthly schedule",
      });
      reply = `I can bill owners ${money(intent.amountCents)} per horse on day ${intent.day} of every month for ${intent.category}. Confirm the card to save that standing rule.`;
    }
  } else if (intent.kind === "nomination_due") {
    const found = await nominationDues(input.userId, input.stableId, intent.horseName);
    facts = found;
    navigateTo = "/nominations";
    highlight = "nominations";
    if (!found.available) {
      reply = found.note;
    } else if (!found.dues.length) {
      reply = `${found.note} ${nominationReply(found.dues, intent.horseName)}`.trim();
    } else {
      const summary = nominationReply(found.dues, intent.horseName);
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "send_nomination_reminders",
        title: "Remind owners about nomination payments",
        summary: `These nomination payments are still open. Nothing is sent until you confirm.\n${summary}`,
        payload: { dues: found.dues },
        confirmLabel: "Send nomination reminders",
      });
      reply = `${summary}\nI can remind the horse owners. Confirm the card before anything is sent. Stayblz does not pay the track from this reminder.`;
    }
  } else if (intent.kind === "setup") {
    const { data: account } = await supabase.from("accounts").select("email").eq("id", input.userId).maybeSingle();
    if (/\bfinish stripe\b/i.test(message)) {
      const handoff = await stripeHandoff(input.stableId);
      reply = handoff.note;
      facts = handoff;
      navigateTo = handoff.url && handoff.url.startsWith("/") ? handoff.url : "/workspace/billing/settings";
      highlight = "settings";
    } else if (/\binvite (?:the )?(?:clients|owners)\b/i.test(message)) {
      const draft = await loadSetup(input.stableId, input.userId, text(account?.email));
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "send_invites",
        title: "Send client invites",
        summary: `This emails or prepares Stayblz invites only for the clients on the setup review card: ${draft.clients.map((client) => client.name).filter(Boolean).join(", ") || "none"}. Nothing is sent until you confirm.`,
        payload: { draft, clients: draft.clients },
        confirmLabel: "Send invites",
      });
      reply = "I can invite the clients. Confirm the card before anything is sent.";
    } else {
      const next = await continueSetup({
        stableId: input.stableId,
        userId: input.userId,
        email: text(account?.email),
        message,
      });
      reply = next.reply;
      facts = next.draft as unknown as Record<string, unknown>;
      navigateTo = next.navigateTo;
      if (next.review) {
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "apply_setup",
          title: "Apply this barn setup",
          summary: setupReviewSummary(next.draft),
          payload: { draft: next.draft },
          confirmLabel: "Create this setup",
        });
      }
    }
  } else if (intent.kind === "teach") {
    const article = findAnnaArticle(intent.topic);
    if (article) {
      reply = article.id === "invoices" && /\bsend\b/i.test(intent.topic)
        ? `${article.body}`
        : `${article.title}. ${article.body}`;
      navigateTo = article.path;
      highlight = article.highlight;
      facts = { articleId: article.id, path: article.path };
    } else {
      reply = "I can walk you through clients, horses, charges, invoices, pay links, Stripe setup, payouts, nominations, and late payments. Ask about one of those.";
    }
  } else if (intent.kind === "promise") {
    reply = "To record a promise to pay, name the client, the date, and the amount. I will show a confirm card before it is saved.";
    if (intent.clientName && intent.on && intent.amountCents && intent.amountCents > 0) {
      const { data: clients } = await supabase.from("billing_clients").select("id,name").eq("stable_id", input.stableId).ilike("name", intent.clientName).limit(2);
      const client = (clients ?? [])[0] as { id: string; name: string } | undefined;
      if (client) {
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "record_promise",
          title: `Record ${client.name}'s promise to pay`,
          summary: `${client.name} promised ${money(intent.amountCents)} on ${intent.on}. This is a note on the collections board. No money is charged.`,
          payload: { clientId: client.id, on: intent.on, amountCents: intent.amountCents },
          confirmLabel: "Save promise",
        });
        reply = `I can record that ${client.name} promised ${money(intent.amountCents)} on ${intent.on}. Confirm the card to save it.`;
      }
    }
  } else if (intent.kind === "late_fee") {
    if (intent.target === "invoice") {
      const resolved = await resolveInvoiceClient(input.stableId, intent.clientName);
      if (!resolved.client) {
        reply = resolved.reply || "Name the client on the invoice.";
      } else if (!intent.amountCents) {
        reply = `Tell me the late fee amount to add to ${resolved.client.name}'s invoice, such as $25.`;
      } else {
          const found = await mostRecentUnpaidInvoice(input.stableId, resolved.client.id);
          if (!found.invoice) {
            reply = found.sentBlocked
              ? "Adding a late fee to a sent invoice isn't available yet. Save a draft invoice first, or add the fee on the invoice page after sent-invoice editing is available."
              : `${resolved.client.name} doesn't have an unpaid invoice to add that late fee to.`;
          } else {
            const invoice = found.invoice;
            if (String(invoice.client_id) !== resolved.client.id) {
              reply = `${resolved.client.name} doesn't have an unpaid invoice to add that late fee to.`;
            } else {
              const invoiceClient = resolved.client.name;
              const invoiceLabel = text(invoice.number) || "the unpaid invoice";
              pending = await pendingAction({
                stableId: input.stableId,
                userId: input.userId,
                threadId,
                kind: "apply_late_fees",
                title: `Add a ${money(intent.amountCents)} late fee`,
                summary: `Add a ${money(intent.amountCents)} late fee line to ${invoiceClient}'s invoice ${invoiceLabel}. Nothing changes until you confirm.`,
                payload: {
                  invoiceId: String(invoice.id),
                  clientId: resolved.client.id,
                  amountCents: intent.amountCents,
                  description: `Late fee`,
                },
                confirmLabel: "Add late fee",
              });
              reply = `I can add a ${money(intent.amountCents)} late fee to ${invoiceClient}'s ${invoiceLabel}. Confirm the card to add that line. This is not a barn-wide late-fee rule.`;
              facts = { invoiceId: String(invoice.id), clientId: resolved.client.id, amountCents: intent.amountCents, clientName: invoiceClient };
            }
          }
      }
    } else if (intent.apply) {
      try {
        const preview = await previewLateFees(input.stableId);
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "apply_late_fees",
          title: "Apply late fees",
          summary: `${preview.rows.length} late fee${preview.rows.length === 1 ? "" : "s"} ready. Nothing is invoiced until you confirm.`,
          payload: {},
          confirmLabel: "Apply late fees",
        });
        reply = "I can apply the late fees. Confirm the card before any invoice is created.";
      } catch (error) {
        if (!(error instanceof BillingError) || error.code !== "late_fee_missing" || !intent.amountCents) throw error;
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "save_late_fee_rule",
          title: "Save the late-fee rule",
          summary: `Flat late fee of ${money(intent.amountCents)} after ${intent.graceDays} days. Saving the rule does not apply fees.`,
          payload: { kind: "flat", amountCents: intent.amountCents, graceDays: intent.graceDays, standingRule: false },
          confirmLabel: "Save late-fee rule",
        });
        reply = "I can save that late-fee rule. Confirm the card first. Applying fees is a separate confirm.";
      }
    } else if (!intent.amountCents) {
      reply = "Tell me the late fee, such as $25 after 5 days.";
    } else {
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "save_late_fee_rule",
        title: "Save the late-fee rule",
        summary: `Flat late fee of ${money(intent.amountCents)} after ${intent.graceDays} days. Saving the rule does not apply fees.`,
        payload: { kind: "flat", amountCents: intent.amountCents, graceDays: intent.graceDays, standingRule: false },
        confirmLabel: "Save late-fee rule",
      });
      reply = "I can save that late-fee rule. Confirm the card first. Applying fees is a separate confirm.";
    }
  } else if (intent.kind === "pass_through") {
    const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", input.stableId).limit(500);
    const named = (horses ?? []).map((row) => ({ id: String(row.id), name: String((row.inventory as { horseName?: string } | null)?.horseName ?? "") })).filter((row) => row.name);
    const lines = parseBillText(intent.text, named);
    if (!lines.length) {
      reply = "Paste the vet, farrier, or shipping bill, one line per horse with the amount. I can also read a photo after you upload it on Charges. Nothing is saved until you confirm.";
    } else {
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "save_pass_through",
        title: "Save pass-through charges",
        summary: `${passThroughSummary(lines, 0)}\nOwner shares are applied when you bill owners. Nothing is saved until you confirm.`,
        payload: { category: categoryFromBill(intent.text), lines, markupBps: 0 },
        confirmLabel: "Save pass-through charges",
      });
      reply = "I read the bill. Confirm the card to save the pass-through charges. Markup stays off unless you add it.";
    }
  } else if (intent.kind === "day_rate") {
    if (intent.status) {
      const status = statusFromWords(intent.status);
      const horseName = intent.horseName;
      const { data: horses } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", input.stableId).limit(500);
      const horse = (horses ?? []).find((row) => String((row.inventory as { horseName?: string } | null)?.horseName ?? "").toLowerCase() === (horseName || "").toLowerCase())
        ?? (horses ?? []).find((row) => horseName && String((row.inventory as { horseName?: string } | null)?.horseName ?? "").toLowerCase().includes(horseName.toLowerCase()));
      if (!status || !horse) {
        reply = "Tell me the horse and the status: laid up, shipped out, claimed, sold, returned, or in the barn.";
      } else {
        const startedOn = denverToday();
        pending = await pendingAction({
          stableId: input.stableId,
          userId: input.userId,
          threadId,
          kind: "set_horse_status",
          title: `Mark ${String((horse.inventory as { horseName?: string }).horseName)} ${status.replace("_", " ")}`,
          summary: `Day-rate billing changes from ${startedOn}. Nothing is saved until you confirm.`,
          payload: { horseId: horse.id, status, startedOn },
          confirmLabel: "Save horse status",
        });
        reply = `I can mark that horse ${status.replace("_", " ")} from ${startedOn}. Confirm the card to change day-rate billing.`;
      }
    } else if (intent.accrue) {
      const bounds = monthBounds();
      const preview = await previewDayRates(input.stableId, bounds.from, bounds.through);
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "accrue_day_rates",
        title: "Create day-rate charges",
        summary: preview.lines.map((line) => `${line.horseName}: ${line.days} days, ${money(line.amountCents)}`).join("\n") || "No billable days.",
        payload: bounds,
        confirmLabel: "Create day-rate charges",
      });
      reply = `I can create day-rate charges for ${bounds.from} through ${bounds.through}. Confirm the card first.`;
    } else if (intent.amountCents) {
      pending = await pendingAction({
        stableId: input.stableId,
        userId: input.userId,
        threadId,
        kind: "save_day_rate",
        title: "Save the day rate",
        summary: `Day rate ${money(intent.amountCents)}${intent.layupCents != null ? `. Laid-up rate ${money(intent.layupCents)}` : ""}. Nothing is saved until you confirm.`,
        payload: { dayRateCents: intent.amountCents, layupRateCents: intent.layupCents },
        confirmLabel: "Save day rate",
      });
      reply = `I can save a ${money(intent.amountCents)} day rate. Confirm the card first.`;
    } else {
      reply = await explainDayRates(input.stableId);
    }
  } else {
    reply = "I'm Anna. I can tell you who owes money, draft late reminders, bill owners, set a monthly billing day, record a promise to pay, help with nomination payments, and walk you through Barn Office. Try one of the suggestions.";
  }

  if (setupInProgress && intent.kind !== "setup" && reply && !/\bsetup is still in progress\b/i.test(reply)) {
    reply = `${reply}\nBarn setup is still in progress. Send the next setup answer when you want to continue.`;
  }

  await saveMessage(threadId, input.stableId, "assistant", reply, pending?.id ?? null);
  return { threadId, reply, pendingAction: pending, facts, suggestedPrompts: SUGGESTED_PROMPTS, navigateTo, highlight, speaker: "Anna" };
}

async function loadAction(stableId: string, userId: string, actionId: string) {
  const { data, error } = await supabase
    .from("barn_assistant_actions")
    .select("*")
    .eq("id", actionId)
    .eq("stable_id", stableId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
  if (!data) throw new BillingError(404, "not_found", "That confirm card wasn't found.");
  return data as Row;
}

export async function cancelAssistantAction(stableId: string, userId: string, actionId: string) {
  const action = await loadAction(stableId, userId, actionId);
  if (text(action.status) !== "pending") throw new BillingError(409, "already_answered", "That card was already answered.");
  const { error } = await supabase.from("barn_assistant_actions").update({ status: "cancelled" }).eq("id", actionId).eq("stable_id", stableId).eq("status", "pending");
  if (error) throw error;
  await audit(stableId, userId, "action.cancelled", { kind: text(action.kind) }, actionId);
  return { ok: true };
}

async function claimPendingAction(stableId: string, userId: string, actionId: string) {
  const action = await loadAction(stableId, userId, actionId);
  if (text(action.status) !== "pending") throw new BillingError(409, "already_answered", "That card was already answered.");
  if (Date.parse(text(action.expires_at)) < Date.now()) {
    await supabase
      .from("barn_assistant_actions")
      .update({ status: "expired" })
      .eq("id", actionId)
      .eq("stable_id", stableId)
      .eq("user_id", userId)
      .eq("status", "pending");
    throw new BillingError(409, "expired", "That confirm card expired. Ask again.");
  }
  const { data, error } = await supabase
    .from("barn_assistant_actions")
    .update({ status: "in_progress" })
    .eq("id", actionId)
    .eq("stable_id", stableId)
    .eq("user_id", userId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();
  if (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
  if (!data) throw new BillingError(409, "already_answered", "That card was already answered.");
  return data as Row;
}

async function finishClaimedAction(
  stableId: string,
  userId: string,
  actionId: string,
  kind: string,
  status: "confirmed" | "failed",
  result: Record<string, unknown>,
  payload: Record<string, unknown> = {},
) {
  const patch =
    status === "confirmed"
      ? { status, confirmed_at: new Date().toISOString(), result }
      : { status, result };
  const { error } = await supabase
    .from("barn_assistant_actions")
    .update(patch)
    .eq("id", actionId)
    .eq("stable_id", stableId)
    .eq("status", "in_progress");
  if (error) throw error;
  if (status === "failed") await audit(stableId, userId, "action.failed", { kind }, actionId);
}

function confirmAuditDetail(kind: string, payload: Record<string, unknown>, result: Record<string, unknown>) {
  const clients = Array.isArray(payload.clients) ? (payload.clients as { clientId?: string; clientName?: string; balanceCents?: number; invoiceIds?: string[] }[]) : [];
  const invoiceIds = [
    ...(typeof payload.invoiceId === "string" ? [payload.invoiceId] : []),
    ...clients.flatMap((client) => (Array.isArray(client.invoiceIds) ? client.invoiceIds : [])),
  ];
  const recipients = clients.map((client) => ({
    name: client.clientName ?? "",
    amountCents: typeof client.balanceCents === "number" ? client.balanceCents : undefined,
  }));
  const amountCents =
    typeof payload.amountCents === "number"
      ? payload.amountCents
      : typeof payload.unitCents === "number"
        ? payload.unitCents
        : typeof payload.dayRateCents === "number"
          ? payload.dayRateCents
          : clients.reduce((sum, client) => sum + (typeof client.balanceCents === "number" ? client.balanceCents : 0), 0) || null;
  return {
    kind,
    amountCents,
    invoiceIds,
    recipients,
    invoices: clients.map((client) => ({
      clientName: client.clientName ?? "",
      amountCents: client.balanceCents ?? null,
      invoiceIds: client.invoiceIds ?? [],
    })),
    result,
  };
}

export async function confirmAssistantAction(
  stableId: string,
  userId: string,
  actionId: string,
  meta?: { ip?: string | null; userAgent?: string | null },
) {
  const action = await claimPendingAction(stableId, userId, actionId);
  const kind = text(action.kind);
  const payload = action.payload && typeof action.payload === "object" ? (action.payload as Record<string, unknown>) : {};
  let result: Record<string, unknown> = {};

  try {
    await audit(stableId, userId, "action.confirmed", confirmAuditDetail(kind, payload, {}), actionId, true);
  } catch (error) {
    await supabase.from("barn_assistant_actions").update({ status: "pending" }).eq("id", actionId).eq("status", "in_progress");
    throw error;
  }

  try {
    if (kind === "send_reminders") {
      const clients = Array.isArray(payload.clients) ? (payload.clients as { clientId: string; clientName: string }[]) : [];
      const sent: { clientId: string; delivered: boolean; note: string }[] = [];
      for (const client of clients) {
        if (!client?.clientId) continue;
        const draft = await draftForClient(stableId, client.clientId, "firm");
        const body = draft?.body || `${client.clientName}, a payment is still open with the barn.`;
        const notice = await deliverClientNotice({
          stableId,
          accountId: userId,
          clientId: client.clientId,
          invoiceId: draft?.invoiceIds[0] ?? null,
          subject: draft?.subject || "Payment reminder",
          body,
          channel: "email",
        });
        await addEvent({
          stableId,
          clientId: client.clientId,
          invoiceId: draft?.invoiceIds[0] ?? null,
          kind: "sent",
          channel: notice.channel,
          body,
          actorId: userId,
        }).catch(() => undefined);
        sent.push({ clientId: client.clientId, delivered: notice.delivered, note: notice.deliveryNote });
      }
      result = { sent };
    } else if (kind === "bill_owners") {
      const billed = await rpc(supabase, "billing_bill_owners", { p_stable: stableId, p_actor: userId, p_through: null, p_horses: [] });
      result = { billed };
    } else if (kind === "record_promise") {
      const clientId = text(payload.clientId);
      const on = text(payload.on);
      const amountCents = Number(payload.amountCents);
      if (!clientId || !/^\d{4}-\d{2}-\d{2}$/.test(on) || !Number.isInteger(amountCents) || amountCents < 0) {
        throw new BillingError(400, "bad_promise", "A promise needs a client, a date, and an amount.");
      }
      const { data: client } = await supabase.from("billing_clients").select("id").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
      if (!client) throw new BillingError(404, "not_found", "That client is not in this barn.");
      await addEvent({ stableId, clientId, kind: "promised", amountCents, on, body: "", actorId: userId });
      result = { ok: true };
    } else if (kind === "create_invoice") {
      throw new BillingError(400, "not_ready", "Creating a one-off invoice from chat needs the invoice lines on the confirm card.");
    } else if (kind === "send_invoice") {
      const invoiceId = text(payload.invoiceId);
      const sent = await rpc<{ invoice: InvoiceJson & { payToken?: string }; notify: unknown }>(supabase, "billing_invoice_send", {
        p_stable: stableId,
        p_invoice: invoiceId,
        p_actor: userId,
      });
      sent.invoice.payToken = await preferShortPayToken(sent.invoice.id, sent.invoice.payToken);
      billingPushSaved(sent.notify as never);
      const delivery = await deliverInvoiceEmail(sent.invoice);
      result = { invoice: sent.invoice, delivered: delivery.delivered, deliveryNote: delivery.deliveryNote };
    } else if (kind === "run_schedule") {
      const scheduleId = text(payload.scheduleId);
      const runOn = text(payload.runOn);
      if (!scheduleId || !/^\d{4}-\d{2}-\d{2}$/.test(runOn)) {
        throw new BillingError(400, "bad_schedule_run", "That schedule run is missing its schedule or date.");
      }
      result = await executeScheduleRun(stableId, userId, scheduleId, runOn);
    } else if (kind === "send_nomination_reminders") {
      const dues = Array.isArray(payload.dues) ? payload.dues : [];
      result = await sendNominationReminders({ stableId, userId, dues: dues as never });
    } else if (kind === "save_schedule") {
      const saved = await saveSchedule({
        stableId,
        userId,
        dayOfMonth: Number(payload.dayOfMonth),
        category: text(payload.category) || "board",
        unitCents: Number(payload.unitCents),
        sendInvoices: payload.sendInvoices === true,
      });
      result = { schedule: saved };
    } else if (kind === "apply_setup") {
      const draft = payload.draft as SetupDraft;
      const created = await applySetup(stableId, userId, draft);
      const handoff = await stripeHandoff(stableId);
      result = { created, stripe: handoff };
    } else if (kind === "send_invites") {
      const draft = (payload.draft as SetupDraft) || (await loadSetup(stableId, userId, ""));
      result = await inviteDraftClients(stableId, userId, draft);
    } else if (kind === "save_day_rate") {
      result = await saveDayRates(stableId, userId, Number(payload.dayRateCents), payload.layupRateCents == null ? null : Number(payload.layupRateCents));
    } else if (kind === "set_horse_status") {
      result = await recordHorseStatus(stableId, userId, text(payload.horseId), text(payload.status) as never, text(payload.startedOn));
    } else if (kind === "accrue_day_rates") {
      result = await accrueDayRates(stableId, userId, text(payload.from), text(payload.through));
    } else if (kind === "save_pass_through") {
      const lines = Array.isArray(payload.lines) ? payload.lines as { horseId?: string; horseName?: string; description?: string; costCents?: number }[] : [];
      const saved = [];
      for (const line of lines) {
        saved.push(await savePassThrough({
          stableId,
          userId,
          horseId: text(line.horseId) || null,
          horseName: text(line.horseName),
          category: text(payload.category) || "vet",
          description: text(line.description) || "Pass-through charge",
          costCents: Number(line.costCents),
          markupBps: Number(payload.markupBps) || 0,
        }));
      }
      result = { saved };
    } else if (kind === "save_late_fee_rule") {
      result = { rule: await saveLateFeeRule(stableId, userId, {
        kind: text(payload.kind) || "flat",
        amountCents: payload.amountCents == null ? null : Number(payload.amountCents),
        percentBps: payload.percentBps == null ? null : Number(payload.percentBps),
        graceDays: Number(payload.graceDays) || 0,
        standingRule: payload.standingRule === true,
      }) };
    } else if (kind === "apply_late_fees" && payload.invoiceId) {
      const invoiceId = text(payload.invoiceId);
      const clientId = text(payload.clientId);
      const amountCents = Number(payload.amountCents);
      if (!invoiceId || !clientId || !Number.isInteger(amountCents) || amountCents < 1) {
        throw new BillingError(400, "invalid_input", "That late fee card is missing the invoice, client, or amount.");
      }
      const invoice = await loadInvoiceForLateFee(stableId, invoiceId);
      if (String(invoice.client_id) !== clientId) {
        throw new BillingError(409, "invoice_client_mismatch", "That invoice does not belong to the client on this card. Nothing was changed.");
      }
      const client = await supabase.from("billing_clients").select("id,stable_id").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
      if (client.error || !client.data) {
        throw new BillingError(409, "invoice_client_mismatch", "That client is not in this barn. Nothing was changed.");
      }
      const saved = await appendLateFeeLine(stableId, invoiceId, amountCents, text(payload.description) || "Late fee", clientId);
      result = { invoice: saved, amountCents };
    } else if (kind === "apply_late_fees") {
      result = await applyLateFees(stableId, userId, true);
    } else {
      throw new BillingError(400, "unknown_action", "That confirm card can't be run.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "The confirm card could not be run.";
    await finishClaimedAction(stableId, userId, actionId, kind, "failed", { error: message }).catch(() => undefined);
    throw error;
  }

  await finishClaimedAction(stableId, userId, actionId, kind, "confirmed", result, payload);
  await recordUserBillingConsent({
    userId,
    stableId,
    consentKind: "anna_action",
    featureKey: "barn_assistant",
    disclosureSummary: `Confirmed Anna action ${kind}.`,
    amountCents: typeof payload.amountCents === "number" ? payload.amountCents : typeof payload.unitCents === "number" ? payload.unitCents : null,
    ip: meta?.ip ?? null,
    userAgent: meta?.userAgent ?? null,
    metadata: confirmAuditDetail(kind, payload, result),
  });
  return { ok: true, kind, result };
}

export async function assistantAudit(stableId: string) {
  const { data, error } = await supabase
    .from("barn_assistant_audit")
    .select("id,kind,detail,created_at,action_id")
    .eq("stable_id", stableId)
    .order("created_at", { ascending: false })
    .limit(40);
  if (error) {
    if (missing(error)) throw unavailable();
    throw error;
  }
  return { events: data ?? [] };
}
