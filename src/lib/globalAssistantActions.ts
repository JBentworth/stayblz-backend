/**
 * In-app customer actions for the global Stayblz assistant.
 * Reads and reminder writes run immediately. Horse and billing writes return a
 * confirm card. Every barn query stays on a stable the signed-in member owns or
 * manages. Supreme Q Racing and LG Racing stay separate barns.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { BillingError, rpc } from "./billing/errors";
import { utahToday } from "./appTime";
import { horseInput as inventoryHorseInput, trackingInput } from "./workspace";
import { horseInput as ownerHorseInput, InputError } from "./communityInput";
import { noteHorseAdded } from "./alertTriggers";
import {
  formatReminderWhen,
  parseReminderDueAt,
  reminderTimeSpecified,
  reminderTitle,
} from "./globalAssistantReminders";
import { lookupHorseRace } from "./globalAssistantRacing";
import { isPlaceholderHorseName } from "./inventoryMares";
import type { PendingCard } from "./barnAssistant";
import type { AssistantChip } from "./globalAssistantNav";
import type { User } from "../types";

export type AssistantBarnChoice = {
  label: string;
  prompt: string;
  barnId: string;
};

type Row = Record<string, unknown>;

export type CustomerActionKind = "add_stable_horse" | "register_horse" | "create_invoice";

type CustomerPending = {
  id: string;
  userId: string;
  stableId: string | null;
  kind: CustomerActionKind;
  title: string;
  summary: string;
  confirmLabel: string;
  payload: Record<string, unknown>;
  expiresAt: number;
};

export type CustomerActionTurn = {
  reply: string;
  navigateTo: string | null;
  highlight: string | null;
  chips: AssistantChip[];
  choices?: AssistantBarnChoice[];
  pendingAction: PendingCard | null;
  facts: Record<string, unknown> | null;
  reminder: {
    id: string;
    title: string;
    body: string | null;
    dueAt: string;
    status: "open" | "completed" | "snoozed" | "dismissed";
    entityType: "invoice" | "owner" | "horse" | "nomination" | "race" | "general";
    entityId: string | null;
    actionRoute: string | null;
    snoozedUntil: string | null;
  } | null;
  unanswered: boolean;
  migrationPending?: boolean;
};

const ACTION_TTL_MS = 30 * 60_000;
const pending = new Map<string, CustomerPending>();
const settled = new Map<string, {
  userId: string;
  status: "confirmed" | "canceled";
  kind: CustomerActionKind;
  reply: string;
  result: unknown;
}>();
const inflight = new Map<string, Promise<unknown>>();

function text(value: unknown, max = 200) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function prunePending(now = Date.now()) {
  for (const [id, row] of pending) {
    if (row.expiresAt <= now) pending.delete(id);
  }
}

export function resetCustomerPendingForTests() {
  pending.clear();
  settled.clear();
  inflight.clear();
}

function rememberPending(row: CustomerPending) {
  prunePending();
  pending.set(row.id, row);
}

function cardFrom(row: CustomerPending): PendingCard {
  return { id: row.id, kind: row.kind, title: row.title, summary: row.summary, confirmLabel: row.confirmLabel };
}

async function managedStables(userId: string) {
  const { data, error } = await supabase.from("stable_memberships").select("stable_id,role").eq("user_id", userId);
  if (error || !data) return [] as { id: string; name: string; role: "owner" | "manager" }[];
  const managed = (data as Row[]).filter((row) => row.role === "owner" || row.role === "manager");
  if (!managed.length) return [];
  const ids = managed.map((row) => String(row.stable_id));
  const stables = await supabase.from("member_stables").select("id,name").in("id", ids);
  const names = new Map(((stables.data ?? []) as Row[]).map((row) => [String(row.id), text(row.name, 120) || "Barn"]));
  return managed.map((row) => ({
    id: String(row.stable_id),
    name: names.get(String(row.stable_id)) || "Barn",
    role: row.role as "owner" | "manager",
  }));
}

function barnNamedInMessage(message: string, stables: { id: string; name: string; role: "owner" | "manager" }[]) {
  const hay = message.toLowerCase();
  const matches = stables.filter((row) => row.name && hay.includes(row.name.toLowerCase()));
  return matches.length === 1 ? matches[0]! : null;
}

async function resolveBarn(userId: string, stableId: string | null, message = "") {
  const stables = await managedStables(userId);
  const named = barnNamedInMessage(message, stables);
  if (named) return { barn: named, stables, ambiguous: false as const };
  if (stableId) {
    const match = stables.find((row) => row.id === stableId);
    if (!match) throw new BillingError(403, "stable_access_denied", "Choose a barn you own or manage.");
    return { barn: match, stables, ambiguous: false as const };
  }
  if (stables.length === 1) return { barn: stables[0]!, stables, ambiguous: false as const };
  if (stables.length === 0) return { barn: null, stables, ambiguous: false as const };
  return { barn: null, stables, ambiguous: true as const };
}

function barnChoices(stables: { id: string; name: string }[], original: string): AssistantBarnChoice[] {
  const trimmed = original.replace(/\s+/g, " ").trim();
  return stables.map((barn) => ({
    label: barn.name,
    prompt: new RegExp(`\\bin\\s+${barn.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i").test(trimmed)
      ? trimmed
      : `${trimmed} in ${barn.name}`,
    barnId: barn.id,
  }));
}

function barnChoiceReply(stables: { name: string }[]) {
  const names = stables.map((row) => row.name).join(", ");
  return `You have more than one barn (${names}). Tap the barn for this action so each barn stays separate.`;
}

function barnChoiceTurn(stables: { id: string; name: string }[], original: string): CustomerActionTurn {
  return {
    reply: barnChoiceReply(stables),
    navigateTo: null,
    highlight: null,
    chips: [],
    choices: barnChoices(stables, original),
    pendingAction: null,
    facts: { stables: stables.map((row) => ({ id: row.id, name: row.name })), choices: barnChoices(stables, original) },
    reminder: null,
    unanswered: false,
  };
}

function cleanName(value: string) {
  return text(value, 80)
    .replace(/\$.*$/, "")
    .replace(/\b(?:to|as|in|on|for|with|from)\b.*$/i, "")
    .replace(/[?.!,]+$/g, "")
    .trim();
}

function extractQuotedOrNamed(message: string, patterns: RegExp[]) {
  for (const pattern of patterns) {
    const match = message.match(pattern);
    const name = cleanName(match?.[1] ?? "");
    if (name && !/^(a|an|the|my|our|this|that|horse|client|invoice)$/i.test(name)) return name;
  }
  return "";
}

function horseNameFrom(message: string) {
  return extractQuotedOrNamed(message, [
    /\b(?:named|called)\s+["']?([A-Za-z0-9][A-Za-z0-9 .'-]{1,78})["']?/i,
    /\b(?:add|register)\s+(?:a\s+horse\s+)?(?:named\s+)?["']?([A-Z][A-Za-z0-9 .'-]{1,78})["']?/,
    /\bhorse\s+["']([A-Za-z0-9][A-Za-z0-9 .'-]{1,78})["']/i,
  ]);
}

function clientNameFrom(message: string) {
  return extractQuotedOrNamed(message, [
    /\bclient\s+["']?([A-Za-z][A-Za-z0-9 .'-]{1,78})["']?/i,
    /\b(?:bill|invoice|charge)\s+["']?([A-Za-z][A-Za-z0-9 .'-]{1,78})["']?/i,
  ]);
}

function amountCentsFrom(message: string) {
  const match = message.match(/\$\s*(\d{1,7}(?:\.\d{1,2})?)|\b(\d{1,7}(?:\.\d{1,2})?)\s*(?:dollars|usd)\b/i);
  const raw = match?.[1] ?? match?.[2];
  if (!raw) return null;
  const cents = Math.round(Number(raw) * 100);
  return Number.isInteger(cents) && cents > 0 && cents <= 100_000_000 ? cents : null;
}

function breedFrom(message: string) {
  const hay = text(message, 200);
  if (/\bquarter horses?\b/i.test(hay) || /\bqh\b/i.test(hay)) return "Quarter Horse";
  if (/\bthoroughbreds?\b/i.test(hay) || /\btb\b/i.test(hay)) return "Thoroughbred";
  const match = hay.match(/\b(?:breed(?: is)?|a)\s+(Quarter Horse|Thoroughbred|Paint|Appaloosa)\b/i);
  return match?.[1] ?? "";
}

type ActionHistoryTurn = { role: string; content?: string; body?: string };

function historyContent(turn: ActionHistoryTurn) {
  return text(turn.content ?? turn.body ?? "", 4000);
}

function priorActionTurns(history: ActionHistoryTurn[] | undefined) {
  if (!history?.length) return null;
  let lastUser = "";
  let lastAssistant = "";
  for (const turn of history) {
    const content = historyContent(turn);
    if (!content) continue;
    if (turn.role === "assistant") lastAssistant = content;
    else if (turn.role === "user") lastUser = content;
  }
  if (!lastAssistant) return null;
  return { lastUser, lastAssistant };
}

function isFreshCustomerAction(message: string) {
  return isAddStableHorse(message) || isRegisterHorse(message) || isBillClient(message)
    || isListHorses(message) || isListClients(message) || isListInvoices(message) || isListReminders(message);
}

function shortSlotAnswer(message: string) {
  const value = text(message, 200);
  return !!value && value.length <= 80 && !isFreshCustomerAction(value);
}

function horseNameAnswer(message: string) {
  const stripped = text(message, 80)
    .replace(/^(?:it's|it is|named|called|the horse is)\s+/i, "")
    .replace(/[?.!,]+$/g, "")
    .trim();
  const name = cleanName(stripped);
  if (!name || name.split(" ").length > 6) return "";
  if (/^(yes|no|ok|okay|thanks|thank you|please)$/i.test(name)) return "";
  return name;
}

function amountAnswerCents(message: string) {
  const direct = amountCentsFrom(message);
  if (direct) return direct;
  const bare = text(message, 40).match(/^\$?\s*(\d{1,7}(?:\.\d{1,2})?)\s*$/);
  if (!bare) return null;
  return amountCentsFrom(`$${bare[1]}`);
}

/** Rebuild the original customer action when the member answers a missing-slot question. */
export function continueCustomerActionMessage(message: string, history?: ActionHistoryTurn[]) {
  const prior = priorActionTurns(history);
  if (!prior || !shortSlotAnswer(message)) return null;
  const current = text(message, 200);

  const breedAsk = prior.lastAssistant.match(/What breed is ([^?]+)\?/i);
  if (breedAsk) {
    const breed = breedFrom(current);
    if (!breed) return null;
    if (prior.lastUser && (isAddStableHorse(prior.lastUser) || isRegisterHorse(prior.lastUser))) {
      return `${prior.lastUser} ${breed}`;
    }
    const horseName = text(breedAsk[1], 80);
    if (/register/i.test(prior.lastAssistant)) return `Register a horse named ${horseName} as a ${breed}`;
    const barn = prior.lastAssistant.match(/add the horse to ([^.]+)\./i)?.[1]?.trim();
    return barn
      ? `Add a horse named ${horseName} to my stable in ${barn} as a ${breed}`
      : `Add a horse named ${horseName} to my stable as a ${breed}`;
  }

  if (/\bwhat(?:'s| is) the horse's name\?/i.test(prior.lastAssistant)) {
    const name = horseNameAnswer(current);
    if (!name) return null;
    const breed = breedFrom(current);
    if (/register/i.test(prior.lastAssistant) || (prior.lastUser && isRegisterHorse(prior.lastUser))) {
      return breed ? `Register a horse named ${name} as a ${breed}` : `Register a horse named ${name}`;
    }
    const barn = prior.lastAssistant.match(/I'll add it to ([^.]+) after you confirm/i)?.[1]?.trim()
      || (prior.lastUser ? prior.lastUser.match(/\bin\s+(.+)$/i)?.[1]?.trim() : "");
    const named = barn
      ? `Add a horse named ${name} to my stable in ${barn}`
      : `Add a horse named ${name} to my stable`;
    return breed ? `${named} as a ${breed}` : named;
  }

  if (/more than one barn/i.test(prior.lastAssistant) || /tap the barn/i.test(prior.lastAssistant)) {
    if (!prior.lastUser || !isFreshCustomerAction(prior.lastUser)) return null;
    if (new RegExp(`\\bin\\s+${current.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i").test(prior.lastUser)) {
      return prior.lastUser;
    }
    return `${prior.lastUser} in ${current}`;
  }

  if (/which .+ client should i bill\?/i.test(prior.lastAssistant)) {
    const client = horseNameAnswer(current) || cleanName(current);
    if (!client) return null;
    const amount = amountCentsFrom(prior.lastUser) ?? amountAnswerCents(current);
    return amount ? `Bill my client ${client} $${(amount / 100).toFixed(2)}` : `Bill my client ${client}`;
  }

  const amountAsk = prior.lastAssistant.match(/How much should I put on the draft invoice for ([^?]+)\?/i);
  if (amountAsk) {
    const amount = amountAnswerCents(current);
    const client = text(amountAsk[1], 80);
    if (!amount || !client) return null;
    return `Bill my client ${client} $${(amount / 100).toFixed(amount % 100 === 0 ? 0 : 2)}`;
  }

  return null;
}

export function isCustomerActionSlotFollowUp(history: ActionHistoryTurn[] | undefined, message: string) {
  return !!continueCustomerActionMessage(message, history);
}

function money(cents: number) {
  return `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

function dueOnInDays(days: number) {
  const today = utahToday();
  const [year, month, day] = today.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
}

function isAddStableHorse(message: string) {
  return /\b(add|put)\b.+\b(horse|stable|barn|inventory)\b/i.test(message) && !/\bregister\b/i.test(message);
}

function isRegisterHorse(message: string) {
  return /\bregister\b.+\bhorse\b|\badd (?:a |this )?horse to (?:my )?(?:horses|account|profile)\b/i.test(message);
}

function isBillClient(message: string) {
  return /\b(bill my client|bill (?:the )?client|create (?:a )?(?:draft )?invoice|draft invoice|invoice (?:my )?client)\b/i.test(message);
}

/** Advice, recommendations, and open-ended questions belong to the model, not a list dump. */
export function isAdviceOrOpenAsk(message: string) {
  return /\b(should i|recommend(?:ation|ed|s)?|breed(?:ing)?|mate|mating|nick(?:ing)?|stallions?|mares?|how do i|how can i|how to|why|when|best|compare)\b/i.test(message)
    || /\bwhat horse should i\b/i.test(message);
}

function isListHorses(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b(?:list|show|display)\b.+\b(?:horses?|stable|barn|inventory)\b/i.test(message)
    || /\bwhat horses do i have\b/i.test(message)
    || /\bwhich horses (?:do i have|are (?:in|on) (?:my )?(?:stable|barn|account))\b/i.test(message)
    || /\bwho is in my (?:stable|barn)\b/i.test(message)
    || /^(?:my horses|horses)\??$/i.test(message.trim());
}

function isListClients(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b(?:list|show|display)\b.+\b(?:clients?|owners?)\b/i.test(message)
    || /\bwhat (?:clients?|owners?) do i have\b/i.test(message)
    || /\bmy clients\b/i.test(message);
}

function isListInvoices(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b(?:list|show|display)\b.+\binvoices?\b/i.test(message)
    || /\bwhat invoices do i have\b/i.test(message)
    || /\b(?:my invoices|open invoices)\b/i.test(message);
}

function isListReminders(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b(?:list|show|display)\b.+\breminders?\b/i.test(message)
    || /\bwhat reminders do i have\b/i.test(message)
    || /\bmy reminders\b/i.test(message);
}

function isUpcoming(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b(upcoming deadlines?|what(?:'s| is) coming up|deadlines)\b/i.test(message);
}

function summarizeHorseNames(horses: { name: string }[]) {
  const named = horses.map((horse) => horse.name).filter((name) => !isPlaceholderHorseName(name));
  const pending = horses.length - named.length;
  const bits = [...named];
  if (pending === 1) bits.push("+ 1 pending horse");
  else if (pending > 1) bits.push(`+ ${pending} pending horses`);
  return bits.join(", ");
}

function isRaceCards(message: string) {
  if (isAdviceOrOpenAsk(message)) return false;
  return /\b((?:list|show)\b.+\brace cards?|today'?s races|entries today|race cards?)\b/i.test(message);
}

function reminderMutation(message: string): { kind: "complete" | "snooze" | "delete"; title: string } | null {
  const complete = message.match(/\b(?:complete|finish|mark done|done with)\b(?:\s+(?:the\s+)?reminder)?\s+(.+)$/i);
  if (complete) return { kind: "complete", title: text(complete[1], 200) };
  const snooze = message.match(/\bsnooze\b(?:\s+(?:the\s+)?reminder)?\s+(.+)$/i);
  if (snooze) return { kind: "snooze", title: text(snooze[1], 200) };
  const remove = message.match(/\b(?:delete|cancel|remove)\b(?:\s+(?:the\s+)?reminder)?\s+(.+)$/i);
  if (remove && /\breminder\b/i.test(message)) return { kind: "delete", title: text(remove[1], 200) };
  return null;
}

function isSetReminder(message: string) {
  return /\b(set|create|add)\s+(?:a\s+)?reminder\b/i.test(message);
}

type ReminderRow = NonNullable<CustomerActionTurn["reminder"]>;

function reminderFrom(row: Row): ReminderRow {
  return {
    id: String(row.id),
    title: text(row.title, 200),
    body: text(row.body, 2000) || null,
    dueAt: String(row.due_at),
    status: (["open", "completed", "snoozed", "dismissed"].includes(String(row.status)) ? String(row.status) : "open") as ReminderRow["status"],
    entityType: (["invoice", "owner", "horse", "nomination", "race", "general"].includes(String(row.entity_type)) ? String(row.entity_type) : "general") as ReminderRow["entityType"],
    entityId: text(row.entity_id, 80) || null,
    actionRoute: text(row.action_route, 240) || null,
    snoozedUntil: row.snoozed_until ? String(row.snoozed_until) : null,
  };
}

async function listReminderRows(userId: string) {
  const { data, error } = await supabase
    .from("global_assistant_reminders")
    .select("id,title,body,due_at,status,entity_type,entity_id,action_route,snoozed_until")
    .eq("user_id", userId)
    .order("due_at", { ascending: true })
    .limit(100);
  if (error) return { reminders: [] as ReminderRow[], migrationPending: true };
  return { reminders: ((data ?? []) as Row[]).map(reminderFrom), migrationPending: false };
}

async function findReminder(userId: string, title: string) {
  const listed = await listReminderRows(userId);
  const needle = title.toLowerCase().replace(/\b(reminder|please|for me)\b/g, "").trim();
  return listed.reminders.find((row) => row.title.toLowerCase().includes(needle) || needle.includes(row.title.toLowerCase())) ?? null;
}

async function listOwnerHorses(userId: string) {
  const { data } = await supabase.from("owner_horses").select("id,name,breed,registry,registration_number").eq("owner_id", userId).order("name").limit(50);
  return ((data ?? []) as Row[]).map((row) => ({
    id: String(row.id),
    name: text(row.name, 80),
    breed: text(row.breed, 60) || null,
    registrationNumber: text(row.registration_number, 40) || null,
  }));
}

async function listBarnHorses(stableId: string) {
  const { data } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).order("created_at").limit(80);
  return ((data ?? []) as Row[]).map((row) => {
    const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as Row) : {};
    return { id: String(row.id), name: text(inventory.horseName, 120) || "Horse", breed: text(inventory.breed, 80) || null };
  });
}

async function listClients(stableId: string) {
  const { data } = await supabase.from("billing_clients").select("id,name,email,archived").eq("stable_id", stableId).eq("archived", false).order("name").limit(100);
  return ((data ?? []) as Row[]).map((row) => ({ id: String(row.id), name: text(row.name, 120), email: text(row.email, 160) || null }));
}

async function listInvoices(stableId: string) {
  const { data } = await supabase
    .from("billing_invoices")
    .select("id,number,status,total_cents,amount_paid_cents,due_on,client_id,bill_to")
    .eq("stable_id", stableId)
    .eq("issuer", "stable")
    .order("created_at", { ascending: false })
    .limit(40);
  return ((data ?? []) as Row[]).map((row) => {
    const bill = row.bill_to && typeof row.bill_to === "object" ? (row.bill_to as Row) : {};
    return {
      id: String(row.id),
      number: text(row.number, 40) || null,
      status: text(row.status, 20),
      totalCents: Number(row.total_cents) || 0,
      dueOn: text(row.due_on, 12) || null,
      clientName: text(bill.name, 120) || "Client",
    };
  });
}

function propose(input: Omit<CustomerPending, "id" | "expiresAt">): CustomerActionTurn {
  const row: CustomerPending = { ...input, id: randomUUID(), expiresAt: Date.now() + ACTION_TTL_MS };
  rememberPending(row);
  return {
    reply: `${row.summary} Confirm and I'll do it.`,
    navigateTo: row.kind === "create_invoice" ? "/workspace/billing/invoices" : row.kind === "add_stable_horse" ? "/inventory" : "/account/horses",
    highlight: row.kind === "create_invoice" ? "invoices" : "horses",
    chips: [],
    choices: [],
    pendingAction: cardFrom(row),
    facts: { customerAction: { kind: row.kind, stableId: row.stableId, payload: row.payload, status: "pending" } },
    reminder: null,
    unanswered: false,
  };
}

export async function runCustomerActionTurn(input: {
  user: User;
  message: string;
  spoken: string;
  stableId: string | null;
  history?: ActionHistoryTurn[];
}): Promise<CustomerActionTurn | null> {
  const continued = continueCustomerActionMessage(input.spoken || input.message, input.history)
    || continueCustomerActionMessage(input.message, input.history);
  const message = continued || input.spoken || input.message;
  if (!continued && /\b(how do i|how can i|how to|where do i|what is|what's|whats|explain)\b/i.test(message)) return null;

  if (isListHorses(message)) {
    const horses = await listOwnerHorses(input.user.id);
    const barn = await resolveBarn(input.user.id, input.stableId, message);
    const barnHorses = barn.barn ? await listBarnHorses(barn.barn.id) : [];
    const horseSummary = summarizeHorseNames(horses);
    const barnSummary = summarizeHorseNames(barnHorses);
    const lines = [
      horses.length ? `Your horses: ${horseSummary}.` : "You don't have a registered horse on Stayblz yet.",
      barn.barn ? (barnHorses.length ? `${barn.barn.name} barn horses: ${barnSummary}.` : `${barn.barn.name} doesn't have a barn horse saved yet.`) : null,
    ].filter(Boolean);
    return {
      reply: lines.join(" "),
      navigateTo: "/account/horses",
      highlight: "horses",
      chips: [{ label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" }],
      pendingAction: null,
      facts: { horses, barnHorses, barn: barn.barn },
      reminder: null,
      unanswered: false,
    };
  }

  if (isListReminders(message) || isUpcoming(message)) {
    const listed = await listReminderRows(input.user.id);
    const open = listed.reminders.filter((row) => row.status === "open" || row.status === "snoozed").slice(0, 8);
    const barn = await resolveBarn(input.user.id, input.stableId, message);
    const invoices = barn.barn ? (await listInvoices(barn.barn.id)).filter((row) => row.status === "open" || row.status === "draft") : [];
    const reminderLines = open.length
      ? open.map((row) => `${row.title} (${formatReminderWhen(new Date(row.dueAt))})`).join("; ")
      : "You have no open reminders.";
    const invoiceLines = invoices.length ? ` Open or draft invoices: ${invoices.map((row) => `${row.number || "Invoice"} for ${row.clientName}`).join(", ")}.` : "";
    return {
      reply: `${reminderLines}${invoiceLines} Times are America/Denver.`,
      navigateTo: "/dashboard",
      highlight: "dashboard",
      chips: [],
      pendingAction: null,
      facts: { reminders: open, invoices },
      reminder: null,
      unanswered: false,
      migrationPending: listed.migrationPending,
    };
  }

  const mutation = reminderMutation(message);
  if (mutation) {
    const found = await findReminder(input.user.id, mutation.title);
    if (!found) {
      return {
        reply: `I couldn't find an open reminder matching "${mutation.title}". Ask me to list your reminders if you want the current titles.`,
        navigateTo: null,
        highlight: null,
        chips: [],
        pendingAction: null,
        facts: null,
        reminder: null,
        unanswered: false,
      };
    }
    if (mutation.kind === "delete") {
      await supabase.from("global_assistant_reminders").delete().eq("id", found.id).eq("user_id", input.user.id);
      return { reply: `Deleted the reminder "${found.title}".`, navigateTo: null, highlight: null, chips: [], pendingAction: null, facts: { reminderId: found.id }, reminder: null, unanswered: false };
    }
    const patch =
      mutation.kind === "complete"
        ? { status: "completed", updated_at: new Date().toISOString() }
        : { status: "snoozed", snoozed_until: new Date(Date.now() + 24 * 60 * 60_000).toISOString(), due_at: new Date(Date.now() + 24 * 60 * 60_000).toISOString(), updated_at: new Date().toISOString() };
    const saved = await supabase.from("global_assistant_reminders").update(patch).eq("id", found.id).eq("user_id", input.user.id).select("*").maybeSingle();
    const reminder = saved.data ? reminderFrom(saved.data as Row) : found;
    return {
      reply: mutation.kind === "complete" ? `Marked "${found.title}" completed.` : `Snoozed "${found.title}" until tomorrow.`,
      navigateTo: null,
      highlight: null,
      chips: [],
      pendingAction: null,
      facts: { reminder },
      reminder,
      unanswered: false,
      migrationPending: !!saved.error,
    };
  }

  if (isSetReminder(message)) {
    const title = reminderTitle(message.replace(/\b(?:set|create|add)\s+(?:a\s+)?reminder\s+(?:to\s+)?/i, "remind me "));
    const due = parseReminderDueAt(message);
    const saved = await supabase
      .from("global_assistant_reminders")
      .insert({ user_id: input.user.id, title, body: text(input.message, 2000) || null, due_at: due.toISOString(), entity_type: "general" })
      .select("*")
      .single();
    const reminder = saved.data ? reminderFrom(saved.data as Row) : null;
    const when = formatReminderWhen(due);
    const labeled = reminderTimeSpecified(message) ? when : `${when} (change anytime)`;
    return {
      reply: reminder ? `I'll remind you ${labeled} to ${title}.` : `Reminders are almost ready on this account. I can still note ${title} for ${labeled}.`,
      navigateTo: null,
      highlight: null,
      chips: [],
      pendingAction: null,
      facts: null,
      reminder,
      unanswered: false,
      migrationPending: !reminder,
    };
  }

  if (isRaceCards(message)) {
    const horses = await listOwnerHorses(input.user.id);
    const first = horses[0];
    if (!first) {
      return {
        reply: "Add a horse first, then I can look up a stored race card. Stayblz Data is the screen for today's cards.",
        navigateTo: "/stayblz-data",
        highlight: "stayblz-data",
        chips: [{ label: "Open Stayblz Data", navigateTo: "/stayblz-data", highlight: "stayblz-data" }],
        pendingAction: null,
        facts: { horses },
        reminder: null,
        unanswered: false,
      };
    }
    const found = await lookupHorseRace(first.name);
    const upcoming = found.upcoming;
    return {
      reply: upcoming
        ? `${found.horseName || first.name} is entered at ${upcoming.track} on ${upcoming.raceDate}${upcoming.raceNumber != null ? `, race ${upcoming.raceNumber}` : ""}.`
        : `${first.name} doesn't have an upcoming entry listed yet. Open Stayblz Data for today's race cards.`,
      navigateTo: upcoming?.raceCardPath ?? "/stayblz-data",
      highlight: "race-card",
      chips: [{ label: "Open Stayblz Data", navigateTo: "/stayblz-data", highlight: "stayblz-data" }],
      pendingAction: null,
      facts: { horse: first.name, upcoming },
      reminder: null,
      unanswered: false,
    };
  }

  if (isListClients(message) || isListInvoices(message) || isBillClient(message) || isAddStableHorse(message)) {
    const barn = await resolveBarn(input.user.id, input.stableId, message);
    if (barn.ambiguous) {
      return barnChoiceTurn(barn.stables, input.message || message);
    }
    if (!barn.barn) {
      return {
        reply: "That barn action needs a stable you own or manage. Choose the barn, then ask again.",
        navigateTo: null,
        highlight: null,
        chips: [],
        choices: [],
        pendingAction: null,
        facts: null,
        reminder: null,
        unanswered: true,
      };
    }

    if (isListClients(message)) {
      const clients = await listClients(barn.barn.id);
      return {
        reply: clients.length ? `${barn.barn.name} clients: ${clients.map((row) => row.name).join(", ")}.` : `${barn.barn.name} doesn't have a billing client saved yet.`,
        navigateTo: "/workspace/billing/clients",
        highlight: "clients",
        chips: [{ label: "Open clients", navigateTo: "/workspace/billing/clients", highlight: "clients" }],
        pendingAction: null,
        facts: { barn: barn.barn.name, clients },
        reminder: null,
        unanswered: false,
      };
    }

    if (isListInvoices(message)) {
      const invoices = await listInvoices(barn.barn.id);
      return {
        reply: invoices.length
          ? `${barn.barn.name} invoices: ${invoices.slice(0, 8).map((row) => `${row.number || "Draft"} ${row.clientName} ${money(row.totalCents)} (${row.status})`).join("; ")}.`
          : `${barn.barn.name} doesn't have a barn invoice yet.`,
        navigateTo: "/workspace/billing/invoices",
        highlight: "invoices",
        chips: [{ label: "Open invoices", navigateTo: "/workspace/billing/invoices", highlight: "invoices" }],
        pendingAction: null,
        facts: { barn: barn.barn.name, invoices },
        reminder: null,
        unanswered: false,
      };
    }

    if (isAddStableHorse(message)) {
      const horseName = horseNameFrom(message);
      if (!horseName) {
        return {
          reply: `What's the horse's name? I'll add it to ${barn.barn.name} after you confirm.`,
          navigateTo: "/inventory",
          highlight: "inventory",
          chips: [{ label: "Open inventory", navigateTo: "/inventory", highlight: "inventory" }],
          pendingAction: null,
          facts: { barn: barn.barn.name },
          reminder: null,
          unanswered: false,
        };
      }
      const breed = breedFrom(message);
      if (!breed) {
        return {
          reply: `What breed is ${horseName}? Quarter Horse or Thoroughbred is enough to add the horse to ${barn.barn.name}.`,
          navigateTo: "/inventory",
          highlight: "inventory",
          chips: [{ label: "Open inventory", navigateTo: "/inventory", highlight: "inventory" }],
          pendingAction: null,
          facts: { barn: barn.barn.name, horseName },
          reminder: null,
          unanswered: false,
        };
      }
      return propose({
        userId: input.user.id,
        stableId: barn.barn.id,
        kind: "add_stable_horse",
        title: `Add ${horseName} to ${barn.barn.name}`,
        summary: `Add ${horseName} (${breed}) to the ${barn.barn.name} barn. This stays on ${barn.barn.name} only.`,
        confirmLabel: "Add horse",
        payload: { horseName, breed },
      });
    }

    if (isBillClient(message)) {
      const clients = await listClients(barn.barn.id);
      const asked = clientNameFrom(message);
      const client = asked ? clients.find((row) => row.name.toLowerCase() === asked.toLowerCase() || row.name.toLowerCase().includes(asked.toLowerCase())) : clients.length === 1 ? clients[0] : null;
      const amountCents = amountCentsFrom(message);
      if (!client) {
        const names = clients.map((row) => row.name).join(", ");
        return {
          reply: names
            ? `Which ${barn.barn.name} client should I bill? I have ${names}. Stayblz keeps 1% of a barn invoice, and a credit-card fee can be passed to the client, capped at 3%.`
            : `${barn.barn.name} doesn't have a billing client yet. Add the client in Barn Office first.`,
          navigateTo: "/workspace/billing/clients",
          highlight: "clients",
          chips: [{ label: "Open clients", navigateTo: "/workspace/billing/clients", highlight: "clients" }],
          pendingAction: null,
          facts: { barn: barn.barn.name, clients },
          reminder: null,
          unanswered: false,
        };
      }
      if (!amountCents) {
        return {
          reply: `How much should I put on the draft invoice for ${client.name}? Stayblz keeps 1% of the barn invoice. A credit-card fee can be passed to the client, capped at 3%. This draft stays on ${barn.barn.name} and is not sent until you send it.`,
          navigateTo: "/workspace/billing/invoices",
          highlight: "invoices",
          chips: [],
          pendingAction: null,
          facts: { barn: barn.barn.name, client },
          reminder: null,
          unanswered: false,
        };
      }
      return propose({
        userId: input.user.id,
        stableId: barn.barn.id,
        kind: "create_invoice",
        title: `Draft invoice for ${client.name}`,
        summary: `Create a draft ${money(amountCents)} invoice for ${client.name} on ${barn.barn.name}. Stayblz keeps 1%. A credit-card fee can be passed to the client, capped at 3%. The invoice is not sent until you send it.`,
        confirmLabel: "Create draft invoice",
        payload: { clientId: client.id, clientName: client.name, amountCents, description: `Barn charges for ${client.name}` },
      });
    }
  }

  if (isRegisterHorse(message)) {
    const name = horseNameFrom(message);
    const breed = breedFrom(message);
    if (!name) {
      return {
        reply: "What's the horse's name? I'll register it on your Stayblz horses after you confirm.",
        navigateTo: "/account/horses",
        highlight: "horses",
        chips: [{ label: "Open my horses", navigateTo: "/account/horses", highlight: "horses" }],
        pendingAction: null,
        facts: null,
        reminder: null,
        unanswered: false,
      };
    }
    if (!breed) {
      return {
        reply: `What breed is ${name}? Quarter Horse or Thoroughbred is enough to register the horse.`,
        navigateTo: "/account/horses",
        highlight: "horses",
        chips: [],
        pendingAction: null,
        facts: { name },
        reminder: null,
        unanswered: false,
      };
    }
    return propose({
      userId: input.user.id,
      stableId: null,
      kind: "register_horse",
      title: `Register ${name}`,
      summary: `Register ${name} (${breed}) on your Stayblz horses.`,
      confirmLabel: "Register horse",
      payload: { name, breed },
    });
  }

  return null;
}

type StoredCustomerAction = {
  messageId: string | null;
  payload: Row;
  pending: CustomerPending;
  status: "pending" | "confirmed" | "canceled";
  reply: string;
  result: unknown;
};

function actionStatus(card: Row | null, stored: Row | null): "pending" | "confirmed" | "canceled" {
  const raw = String(card?.status ?? stored?.status ?? "pending");
  if (raw === "confirmed" || raw === "canceled") return raw;
  return "pending";
}

async function storedFromMessages(userId: string, actionId: string): Promise<StoredCustomerAction | null> {
  const { data, error } = await supabase
    .from("global_assistant_messages")
    .select("id,payload")
    .eq("user_id", userId)
    .eq("role", "assistant")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error || !data) return null;
  for (const row of data as Row[]) {
    const payload = row.payload && typeof row.payload === "object" ? (row.payload as Row) : {};
    const card = payload.pendingAction && typeof payload.pendingAction === "object" ? (payload.pendingAction as Row) : null;
    const stored = payload.customerAction && typeof payload.customerAction === "object" ? (payload.customerAction as Row) : null;
    if (!card || String(card.id) !== actionId || !stored) continue;
    const kind = stored.kind;
    if (kind !== "add_stable_horse" && kind !== "register_horse" && kind !== "create_invoice") continue;
    const settledRow = payload.confirmResult && typeof payload.confirmResult === "object" ? (payload.confirmResult as Row) : {};
    return {
      messageId: typeof row.id === "string" ? row.id : null,
      payload,
      pending: {
        id: actionId,
        userId,
        stableId: typeof stored.stableId === "string" ? stored.stableId : null,
        kind,
        title: text(card.title, 160),
        summary: text(card.summary, 2000),
        confirmLabel: text(card.confirmLabel, 80) || "Confirm",
        payload: stored.payload && typeof stored.payload === "object" ? (stored.payload as Record<string, unknown>) : {},
        expiresAt: Date.now() + ACTION_TTL_MS,
      },
      status: actionStatus(card, stored),
      reply: text(settledRow.reply, 2000),
      result: settledRow.result ?? null,
    };
  }
  return null;
}

async function persistActionStatus(
  userId: string,
  actionId: string,
  status: "confirmed" | "canceled",
  done?: { reply: string; result: unknown },
) {
  const stored = await storedFromMessages(userId, actionId);
  if (!stored?.messageId) return;
  const card = stored.payload.pendingAction && typeof stored.payload.pendingAction === "object"
    ? { ...(stored.payload.pendingAction as Row), status }
    : stored.payload.pendingAction;
  const customerAction = stored.payload.customerAction && typeof stored.payload.customerAction === "object"
    ? { ...(stored.payload.customerAction as Row), status }
    : stored.payload.customerAction;
  const next = {
    ...stored.payload,
    pendingAction: card,
    customerAction,
    confirmResult: done ? { status, reply: done.reply, result: done.result ?? null } : { status },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const saved = await supabase.from("global_assistant_messages").update({ payload: next }).eq("id", stored.messageId).eq("user_id", userId);
    if (!saved.error) return true;
  }
  console.warn("[global-assistant] could not persist confirm-card status");
  return false;
}

async function loadPending(userId: string, actionId: string) {
  prunePending();
  const memory = pending.get(actionId);
  if (memory && memory.userId === userId) return memory;
  const stored = await storedFromMessages(userId, actionId);
  if (!stored || stored.status !== "pending") return null;
  return stored.pending;
}

async function executePending(user: User, row: CustomerPending) {
  if (row.kind === "register_horse") {
    const { count } = await supabase.from("owner_horses").select("id", { count: "exact", head: true }).eq("owner_id", user.id);
    if ((count ?? 0) >= 500) throw new BillingError(409, "horse_limit", "You can register up to 500 horses.");
    let input;
    try {
      input = ownerHorseInput({ name: row.payload.name, breed: row.payload.breed, sex: row.payload.sex });
    } catch (error) {
      throw new BillingError(400, "invalid_horse", error instanceof InputError ? error.message : "Enter a horse name and breed.");
    }
    const saved = await supabase.from("owner_horses").insert({ ...input, owner_id: user.id }).select("id,name,breed").single();
    if (saved.error || !saved.data) throw saved.error ?? new BillingError(503, "assistant_unavailable", "The horse couldn't be saved.");
    void noteHorseAdded(user.id, { id: String(saved.data.id), name: String(saved.data.name) }).catch(() => undefined);
    return { reply: `${saved.data.name} is registered on your Stayblz horses.`, result: { horse: saved.data } };
  }

  if (!row.stableId) throw new BillingError(403, "stable_required", "Choose a barn you own or manage.");
  const barn = await resolveBarn(user.id, row.stableId);
  if (!barn.barn || barn.barn.id !== row.stableId) throw new BillingError(403, "stable_access_denied", "Choose a barn you own or manage.");

  if (row.kind === "add_stable_horse") {
    let inventory;
    try {
      inventory = inventoryHorseInput({ horseName: row.payload.horseName, breed: text(row.payload.breed, 80) || "Not recorded" });
    } catch {
      throw new BillingError(400, "invalid_horse", "Enter a horse name and valid horse details.");
    }
    const saved = await supabase
      .from("member_horses")
      .insert({ stable_id: barn.barn.id, created_by: user.id, inventory, tracking: trackingInput({}) })
      .select("id,inventory")
      .single();
    if (saved.error || !saved.data) throw saved.error ?? new BillingError(503, "assistant_unavailable", "The barn horse couldn't be saved.");
    return { reply: `${inventory.horseName} is now in the ${barn.barn.name} barn.`, result: { horseId: saved.data.id, barn: barn.barn.name } };
  }

  const clientId = text(row.payload.clientId, 80);
  const amountCents = Number(row.payload.amountCents);
  const description = text(row.payload.description, 200) || "Barn charges";
  const { data: client } = await supabase.from("billing_clients").select("id,name").eq("id", clientId).eq("stable_id", barn.barn.id).maybeSingle();
  if (!client) throw new BillingError(404, "client_not_found", "That client wasn't found in this barn.");
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new BillingError(400, "invalid_amount", "Give the invoice amount.");
  const invoice = await rpc(supabase, "billing_invoice_save", {
    p_stable: barn.barn.id,
    p_actor: user.id,
    p_invoice: null,
    p_client: clientId,
    p_lines: [{ category: "other", description, quantity: 1, unitCents: amountCents, taxable: false }],
    p_memo: `Drafted by Stayblz AI for ${barn.barn.name}. Stayblz fee 1%. Card fee passed to the client is capped at 3%.`,
    p_due_on: dueOnInDays(14),
    p_tax_bps: 0,
    p_allow_card: true,
    p_allow_bank: true,
  });
  return {
    reply: `Draft invoice for ${client.name} is saved on ${barn.barn.name}. It is not sent yet. Stayblz keeps 1%, and a credit-card fee passed to the client is capped at 3%.`,
    result: { invoice, barn: barn.barn.name },
  };
}

function alreadyDone(row: { status: "confirmed" | "canceled"; kind: CustomerActionKind; reply: string; result: unknown }) {
  if (row.status === "canceled") {
    return { ok: true, alreadyCompleted: true, cancelled: true, kind: row.kind, reply: row.reply || "That card was already canceled.", result: row.result ?? null };
  }
  return {
    ok: true,
    alreadyCompleted: true,
    kind: row.kind,
    reply: row.reply || "That card was already confirmed.",
    result: row.result ?? null,
  };
}

async function confirmCustomerActionOnce(user: User, actionId: string) {
  const memoryDone = settled.get(actionId);
  if (memoryDone && memoryDone.userId === user.id) return alreadyDone(memoryDone);
  const stored = await storedFromMessages(user.id, actionId);
  if (stored && stored.pending.userId === user.id && stored.status !== "pending") {
    const done = { userId: user.id, status: stored.status, kind: stored.pending.kind, reply: stored.reply, result: stored.result };
    settled.set(actionId, done);
    return alreadyDone(done);
  }
  const row = await loadPending(user.id, actionId);
  if (!row) return stored && stored.status !== "pending" ? alreadyDone({ status: stored.status, kind: stored.pending.kind, reply: stored.reply, result: stored.result }) : null;
  pending.delete(actionId);
  try {
    const done = await executePending(user, row);
    const finished = { userId: user.id, status: "confirmed" as const, kind: row.kind, reply: done.reply, result: done.result };
    settled.set(actionId, finished);
    await persistActionStatus(user.id, actionId, "confirmed", done);
    return { ok: true, kind: row.kind, reply: done.reply, result: done.result };
  } catch (error) {
    rememberPending({ ...row, expiresAt: Date.now() + ACTION_TTL_MS });
    throw error;
  }
}

export async function confirmCustomerAction(user: User, actionId: string) {
  const running = inflight.get(actionId);
  if (running) {
    await running.catch(() => undefined);
    const memoryDone = settled.get(actionId);
    if (memoryDone && memoryDone.userId === user.id) return alreadyDone(memoryDone);
    const stored = await storedFromMessages(user.id, actionId);
    if (stored && stored.pending.userId === user.id && stored.status !== "pending") {
      return alreadyDone({ status: stored.status, kind: stored.pending.kind, reply: stored.reply, result: stored.result });
    }
  }
  let release: (value?: unknown) => void = () => undefined;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  inflight.set(actionId, gate);
  try {
    return await confirmCustomerActionOnce(user, actionId);
  } finally {
    if (inflight.get(actionId) === gate) inflight.delete(actionId);
    release();
  }
}

export async function cancelCustomerAction(user: User, actionId: string) {
  const memoryDone = settled.get(actionId);
  if (memoryDone && memoryDone.userId === user.id) {
    return { ok: true, cancelled: true, alreadyCompleted: true, kind: memoryDone.kind };
  }
  const stored = await storedFromMessages(user.id, actionId);
  if (stored && stored.status !== "pending") {
    settled.set(actionId, { userId: user.id, status: stored.status, kind: stored.pending.kind, reply: stored.reply, result: stored.result });
    return { ok: true, cancelled: stored.status === "canceled", alreadyCompleted: true, kind: stored.pending.kind };
  }
  const running = inflight.get(actionId);
  if (running) await running.catch(() => undefined);
  const afterWait = settled.get(actionId);
  if (afterWait && afterWait.userId === user.id) {
    return { ok: true, cancelled: afterWait.status === "canceled", alreadyCompleted: true, kind: afterWait.kind };
  }
  const row = await loadPending(user.id, actionId);
  if (!row) return null;
  pending.delete(actionId);
  settled.set(actionId, { userId: user.id, status: "canceled", kind: row.kind, reply: "That card was canceled.", result: null });
  await persistActionStatus(user.id, actionId, "canceled", { reply: "That card was canceled.", result: null });
  return { ok: true, cancelled: true, kind: row.kind };
}

export function customerActionPayload(facts: Record<string, unknown> | null) {
  const stored = facts?.customerAction;
  if (!stored || typeof stored !== "object") return stored ?? null;
  return { ...(stored as Record<string, unknown>), status: (stored as Record<string, unknown>).status ?? "pending" };
}

