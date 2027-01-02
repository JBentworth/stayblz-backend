/**
 * Global Stayblz AI assistant. One signed-in member's chat, reminders, and
 * feedback. Barn Office billing intents reuse Anna. Missing tables degrade
 * instead of throwing. Beta routes are free for signed-in members.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { forgetUserPrefix, rememberUser } from "./userCache";
import { APP_ZONE } from "./appTime";
import { BillingError } from "./billing/errors";
import { requirePaidFeatureConsent } from "./paidFeatures";
import { aiConnection, assistantChatConfigured, assistantQuestionNeedsWebSearch, bumpUnloggedAssistantRun, geminiAssistantConnection, loadStatus, resetAssistantChatUsageMemory as resetEngineAssistantChatUsageMemory, visionModelFor } from "./stayblzAiEngine";
import { forgetUserKey } from "./userCache";
import { noteAiProviderHttp, noteAiProviderOutcome } from "./aiProviderOutcomes";
import { appendGeminiSources, callGeminiAssistant, type GeminiGroundingSource } from "./stayblzAiGeminiChat";
import { assistantNowFacts, emptyLiveStayblzFacts, emptyStakesReply, filterWeekendStakesForMessage, foldStallionName, groundedDirectoryReply, groundedWeekendStakesReply, loadLiveStayblzFacts, parseStallionAsk, parseStallionComparisonNames, stallionComparisonAsk, stallionNamesMatch, stakesWindowForMessage, type LiveStayblzFacts } from "./globalAssistantGrounding";
import { assistantAnswerCacheKey, assistantAnswerIsPublicCacheable, readAssistantAnswerCache, STAKES_ANSWER_TTL_MS, STALLION_COMPARISON_TTL_MS, writeAssistantAnswerCache } from "./aiAnswerCache";
import { AI_BUDGET_MESSAGE, takeAiDailyBudget } from "./aiSpendGuard";
import { stripAssistantMarkdownFences } from "./globalAssistantStream";
import { assistantDirectoryLookupMs, assistantLookupMs, assistantModelTimeoutMs, boundLookup, raceAbort } from "./globalAssistantTimeouts";
import { withDatabaseDeadline } from "./dbGate";
import { searchPublicAssistantContext } from "./stayblzAiSearch";
import {
  cancelCustomerAction,
  confirmCustomerAction,
  customerActionPayload,
  isAdviceOrOpenAsk,
  runCustomerActionTurn,
} from "./globalAssistantActions";
import {
  multimodalUserContent,
  parseAssistantAttachments,
  type AssistantImageAttachment,
} from "./globalAssistantVision";
import { planAssistantTurn } from "./barnAssistantPlan";
import { runAssistantTurn, confirmAssistantAction, cancelAssistantAction, type PendingCard } from "./barnAssistant";
import { ownerAnnaTurn, clientsForOwner } from "./ownerAnna";
import { findAnnaArticle, annaHelpCatalog } from "./annaKnowledge";
import {
  askedToNavigate,
  assistantNavHowTo,
  destinationFromMessage,
  isBarnOfficeRoute,
  normalizeRoute,
  pageForRoute,
  walkthroughFor,
  type AssistantChip,
} from "./globalAssistantNav";
import { applyAssistantFormat, askedTableColumnsMatch, assistantAsksStrictFormat, formatDirectoryTable, parseAssistantFormatAsk } from "./globalAssistantFormat";
import {
  extractHorseNameFromRaceAsk,
  formatReminderWhen,
  isEventTiedReminder,
  isRaceRunAsk,
  isReminderRequest,
  parseReminderDueAt,
  reminderDueOnRaceDay,
  reminderEntity,
  reminderTimeSpecified,
  reminderTitle,
} from "./globalAssistantReminders";
import { formatRaceDate, lookupHorseRace } from "./globalAssistantRacing";
import { loadAssistantAccountContext, type AssistantAccountContext } from "./globalAssistantContext";
import {
  fallbackAssistantReply,
  formatAssistantText,
  globalAssistantModelMessages,
  groundedAccountAnswer,
  isSpokenAssistantTurn,
  assistantUserTurnText,
  modelUserPayload,
  sanitizeAssistantReply,
  spokenAssistantText,
  stripAssistantRoutePaths,
  normalizeAssistantTableCells,
  type AssistantReplyMode,
} from "./globalAssistantPrompt";
import { normalizeAssistantSpeech } from "./globalAssistantVoice";
import { expertAssistantAnswer, isSubstantiveAssistantAsk } from "./globalAssistantKnowledge";
import {
  assistantConversationId,
  historyFromStoredTurns,
  isAssistantFollowUp,
  readAssistantConversation,
  rememberAssistantConversationAliases,
  sanitizeAssistantHistory,
  type AssistantChatTurn,
} from "./globalAssistantMemory";
import {
  AssistantStreamAborted,
  isAssistantStreamAborted,
  nextReplyDelta,
  readChatCompletionStream,
  throwIfAborted,
  type AssistantChatStream,
} from "./globalAssistantStream";
import type { User } from "../types";

type Row = Record<string, unknown>;

export type ReminderStatus = "open" | "completed" | "snoozed" | "dismissed";
export type ReminderEntity = "invoice" | "owner" | "horse" | "nomination" | "race" | "general";

export type AssistantReminder = {
  id: string;
  title: string;
  body: string | null;
  dueAt: string;
  status: ReminderStatus;
  entityType: ReminderEntity;
  entityId: string | null;
  actionRoute: string | null;
  snoozedUntil: string | null;
};

export type AssistantChoice = {
  label: string;
  prompt: string;
  barnId: string;
};

export type GlobalChatTurn = {
  threadId: string | null;
  messageId: string | null;
  reply: string;
  speaker: "Stayblz" | "Anna";
  route: string;
  navigateTo: string | null;
  highlight: string | null;
  chips: AssistantChip[];
  choices: AssistantChoice[];
  pendingAction: PendingCard | null;
  facts: Record<string, unknown> | null;
  reminder: AssistantReminder | null;
  migrationPending: boolean;
  beta: true;
  unanswered: boolean;
  usage: { used: number; included: number; remaining: number | null; creditsUsed: number; creditsRemaining: number | null } | null;
  degraded: boolean;
  notice: string | null;
  partial?: boolean;
  meta?: { provider: string; model: string } | null;
};

export const LIVE_SEARCH_UNAVAILABLE_NOTICE = "Live search unavailable — showing Stayblz data";

type PendingReminder = {
  id: string;
  userId: string;
  title: string;
  body: string;
  dueAt: string;
  entityType: ReminderEntity;
  actionRoute: string | null;
  expiresAt: number;
};

const pendingReminders = new Map<string, PendingReminder>();
const REMINDER_PENDING_MS = 30 * 60_000;

function prunePendingReminders(now = Date.now()) {
  for (const [id, row] of pendingReminders) {
    if (row.expiresAt <= now) pendingReminders.delete(id);
  }
}

export function resetAssistantReminderPendingForTests() {
  pendingReminders.clear();
}

const ENTITY_TYPES = new Set<ReminderEntity>(["invoice", "owner", "horse", "nomination", "race", "general"]);
const STATUSES = new Set<ReminderStatus>(["open", "completed", "snoozed", "dismissed"]);

function text(value: unknown, max = 4000) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

const SCHEMA_TTL_MS = 60_000;
let schemaReady: { at: number; ready: boolean } | null = null;

function missing(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  warnOnce("global-assistant-schema", "[global-assistant] tables are not available yet.");
  schemaReady = { at: Date.now(), ready: false };
  return true;
}

function rememberSchema(ready: boolean) {
  schemaReady = { at: Date.now(), ready };
}

/** Tests drop assistant tables in-process; forget the last probe so the next read sees the new schema. */
export function resetAssistantSchemaCache() {
  schemaReady = null;
}

export function forgetAssistantProactive(userId: string) {
  forgetUserPrefix(userId, "assistant-proactive");
  forgetUserPrefix(userId, "assistant-reminders");
}

function schemaKnownMissing() {
  return !!schemaReady && !schemaReady.ready && Date.now() - schemaReady.at < SCHEMA_TTL_MS;
}

export async function globalAssistantTablesReady() {
  if (schemaKnownMissing()) return false;
  const { error } = await supabase.from("global_assistant_threads").select("id").limit(1);
  if (!error) {
    rememberSchema(true);
    return true;
  }
  if (missing(error)) return false;
  warnOnce("global-assistant-probe", "[global-assistant] table probe failed.");
  return false;
}

function reminderFrom(row: Row): AssistantReminder {
  return {
    id: String(row.id),
    title: text(row.title, 200),
    body: text(row.body, 2000) || null,
    dueAt: String(row.due_at),
    status: STATUSES.has(row.status as ReminderStatus) ? (row.status as ReminderStatus) : "open",
    entityType: ENTITY_TYPES.has(row.entity_type as ReminderEntity) ? (row.entity_type as ReminderEntity) : "general",
    entityId: text(row.entity_id, 80) || null,
    actionRoute: text(row.action_route, 240) || null,
    snoozedUntil: row.snoozed_until ? String(row.snoozed_until) : null,
  };
}

async function membership(userId: string, stableId: string | null) {
  if (!stableId) return null;
  const { data, error } = await supabase
    .from("stable_memberships")
    .select("role,display_name")
    .eq("stable_id", stableId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return null;
  const role = String(data.role);
  if (!["owner", "manager", "member"].includes(role)) return null;
  return { stableId, role: role as "owner" | "manager" | "member" };
}

async function ownedStableIds(userId: string) {
  const { data } = await supabase.from("stable_memberships").select("stable_id,role").eq("user_id", userId);
  return ((data ?? []) as Row[])
    .filter((row) => row.role === "owner" || row.role === "manager")
    .map((row) => String(row.stable_id));
}

function barnBillingAsk(message: string) {
  return /\b(anna|barn office|who owes|invoice|bill owners|receivable|payout|stripe setup|bill all|setup status|get(?:ting)? started|our balance|day rates?)\b/i.test(message);
}

function billingIntent(message: string, route: string) {
  if (isAdviceOrOpenAsk(message) && !barnBillingAsk(message)) {
    return false;
  }
  if (isBarnOfficeRoute(route)) return true;
  if (/\b(how do i|how can i|how to|where do i|what is|what's|whats|explain)\b/i.test(message) && !barnBillingAsk(message)) {
    return false;
  }
  if (barnBillingAsk(message)) return true;
  const planned = planAssistantTurn(message);
  return planned.kind !== "help" && planned.kind !== "teach";
}

async function loadApprovedKnowledge(route: string, message: string) {
  const { data, error } = await supabase
    .from("global_assistant_knowledge")
    .select("id,title,body,route,keywords")
    .eq("status", "approved")
    .order("updated_at", { ascending: false })
    .limit(40);
  if (error) {
    missing(error);
    return [] as { title: string; body: string }[];
  }
  const hay = `${route} ${message}`.toLowerCase();
  return ((data ?? []) as Row[])
    .filter((row) => {
      const rowRoute = text(row.route, 240);
      if (rowRoute && route.startsWith(rowRoute)) return true;
      const keywords = Array.isArray(row.keywords) ? row.keywords.map((item) => String(item).toLowerCase()) : [];
      return keywords.some((word) => word && hay.includes(word)) || hay.includes(text(row.title, 160).toLowerCase());
    })
    .slice(0, 6)
    .map((row) => ({ title: text(row.title, 160), body: text(row.body, 4000) }));
}

async function loadThreadTurns(userId: string, threadId: string | null): Promise<AssistantChatTurn[]> {
  if (!threadId) return [];
  const thread = await supabase.from("global_assistant_threads").select("id").eq("id", threadId).eq("user_id", userId).maybeSingle();
  if (thread.error) {
    missing(thread.error);
    return [];
  }
  if (!thread.data) return [];
  const messages = await supabase
    .from("global_assistant_messages")
    .select("role,body")
    .eq("thread_id", threadId)
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(16);
  if (messages.error) {
    missing(messages.error);
    return [];
  }
  return historyFromStoredTurns(((messages.data ?? []) as Row[]).map((row) => ({ role: String(row.role), body: formatAssistantText(String(row.body ?? ""), 4000) })));
}

async function ensureThread(userId: string, threadId: string | null, route: string, ready: boolean) {
  if (!ready) return null;
  if (threadId) {
    const existing = await supabase.from("global_assistant_threads").select("id").eq("id", threadId).eq("user_id", userId).maybeSingle();
    if (existing.error) {
      if (missing(existing.error)) return null;
      throw existing.error;
    }
    if (existing.data) {
      await supabase.from("global_assistant_threads").update({ route, updated_at: new Date().toISOString() }).eq("id", threadId).eq("user_id", userId);
      return threadId;
    }
  }
  const created = await supabase.from("global_assistant_threads").insert({ user_id: userId, route }).select("id").single();
  if (created.error) {
    if (missing(created.error)) return null;
    throw created.error;
  }
  return String(created.data.id);
}

async function saveTurn(input: {
  ready: boolean;
  threadId: string | null;
  userId: string;
  route: string;
  userBody: string;
  reply: string;
  payload: Record<string, unknown>;
  unanswered: boolean;
}) {
  if (!input.ready || !input.threadId) return { messageId: null as string | null };
  const userMsg = await supabase.from("global_assistant_messages").insert({
    thread_id: input.threadId,
    user_id: input.userId,
    role: "user",
    body: input.userBody.slice(0, 8000),
    route: input.route,
  });
  if (userMsg.error) {
    missing(userMsg.error);
    return { messageId: null };
  }
  const assistant = await supabase
    .from("global_assistant_messages")
    .insert({
      thread_id: input.threadId,
      user_id: input.userId,
      role: "assistant",
      body: input.reply.slice(0, 8000),
      route: input.route,
      payload: input.payload,
      unanswered: input.unanswered,
    })
    .select("id")
    .single();
  if (assistant.error) {
    missing(assistant.error);
    return { messageId: null };
  }
  return { messageId: String(assistant.data.id) };
}

async function createReminderRow(userId: string, input: {
  title: string;
  body?: string | null;
  dueAt: string;
  entityType?: ReminderEntity;
  entityId?: string | null;
  actionRoute?: string | null;
}): Promise<{ reminder: AssistantReminder | null; migrationPending: boolean }> {
  const title = text(input.title, 200);
  if (!title) throw new BillingError(400, "title_required", "Give the reminder a short title.");
  const due = new Date(input.dueAt);
  if (Number.isNaN(due.getTime())) throw new BillingError(400, "due_required", "Give the reminder a due time.");
  const entityType = input.entityType && ENTITY_TYPES.has(input.entityType) ? input.entityType : "general";
  const saved = await supabase
    .from("global_assistant_reminders")
    .insert({
      user_id: userId,
      title,
      body: input.body ? text(input.body, 2000) : null,
      due_at: due.toISOString(),
      entity_type: entityType,
      entity_id: input.entityId ? text(input.entityId, 80) : null,
      action_route: input.actionRoute ? text(input.actionRoute, 240) : null,
    })
    .select("*")
    .single();
  if (saved.error) {
    if (missing(saved.error)) return { reminder: null, migrationPending: true };
    throw saved.error;
  }
  forgetAssistantProactive(userId);
  return { reminder: reminderFrom(saved.data as Row), migrationPending: false };
}

async function listRemindersUncached(userId: string) {
  if (schemaKnownMissing()) {
    return { reminders: [] as AssistantReminder[], migrationPending: true };
  }
  const { data, error } = await supabase
    .from("global_assistant_reminders")
    .select("id,title,body,due_at,status,entity_type,entity_id,action_route,snoozed_until")
    .eq("user_id", userId)
    .order("due_at", { ascending: true })
    .limit(100);
  if (error) {
    if (missing(error)) return { reminders: [] as AssistantReminder[], migrationPending: true };
    throw error;
  }
  rememberSchema(true);
  return { reminders: ((data ?? []) as Row[]).map(reminderFrom), migrationPending: false };
}

export async function listReminders(userId: string) {
  return rememberUser(userId, "assistant-reminders", () => listRemindersUncached(userId));
}

export async function createReminder(userId: string, body: Record<string, unknown>) {
  return createReminderRow(userId, {
    title: text(body.title, 200),
    body: text(body.body, 2000) || null,
    dueAt: text(body.dueAt ?? body.due_at, 40),
    entityType: ENTITY_TYPES.has(body.entityType as ReminderEntity) ? (body.entityType as ReminderEntity) : ENTITY_TYPES.has(body.entity_type as ReminderEntity) ? (body.entity_type as ReminderEntity) : "general",
    entityId: text(body.entityId ?? body.entity_id, 80) || null,
    actionRoute: text(body.actionRoute ?? body.action_route, 240) || null,
  });
}

export async function patchReminder(userId: string, id: string, body: Record<string, unknown>) {
  const current = await supabase.from("global_assistant_reminders").select("*").eq("id", id).eq("user_id", userId).maybeSingle();
  if (current.error) {
    if (missing(current.error)) return { reminder: null, migrationPending: true };
    throw current.error;
  }
  if (!current.data) throw new BillingError(404, "not_found", "That reminder wasn't found.");
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (typeof body.title === "string") patch.title = text(body.title, 200);
  if (typeof body.body === "string") patch.body = text(body.body, 2000) || null;
  if (typeof body.dueAt === "string" || typeof body.due_at === "string") {
    const due = new Date(String(body.dueAt ?? body.due_at));
    if (Number.isNaN(due.getTime())) throw new BillingError(400, "due_required", "Give the reminder a due time.");
    patch.due_at = due.toISOString();
  }
  if (typeof body.actionRoute === "string" || typeof body.action_route === "string") {
    patch.action_route = text(body.actionRoute ?? body.action_route, 240) || null;
  }
  const status = text(body.status, 20) as ReminderStatus;
  if (status) {
    if (!STATUSES.has(status)) throw new BillingError(400, "invalid_status", "Use open, completed, snoozed, or dismissed.");
    patch.status = status;
    if (status === "snoozed") {
      const until = text(body.snoozeUntil ?? body.snoozedUntil ?? body.snoozed_until, 40);
      const when = until ? new Date(until) : new Date(Date.now() + 24 * 60 * 60_000);
      if (Number.isNaN(when.getTime())) throw new BillingError(400, "snooze_required", "Give a snooze time.");
      patch.snoozed_until = when.toISOString();
      patch.due_at = when.toISOString();
    }
  }
  const saved = await supabase.from("global_assistant_reminders").update(patch).eq("id", id).eq("user_id", userId).select("*").single();
  if (saved.error) {
    if (missing(saved.error)) return { reminder: null, migrationPending: true };
    throw saved.error;
  }
  forgetAssistantProactive(userId);
  return { reminder: reminderFrom(saved.data as Row), migrationPending: false };
}

export async function deleteReminder(userId: string, id: string) {
  const current = await supabase.from("global_assistant_reminders").select("id").eq("id", id).eq("user_id", userId).maybeSingle();
  if (current.error) {
    if (missing(current.error)) return { ok: true, migrationPending: true };
    throw current.error;
  }
  if (!current.data) throw new BillingError(404, "not_found", "That reminder wasn't found.");
  const removed = await supabase.from("global_assistant_reminders").delete().eq("id", id).eq("user_id", userId);
  if (removed.error) {
    if (missing(removed.error)) return { ok: true, migrationPending: true };
    throw removed.error;
  }
  forgetAssistantProactive(userId);
  return { ok: true, migrationPending: false };
}

async function automaticNudges(user: User, stableId: string | null) {
  const nudges: { id: string; title: string; body: string; actionRoute: string | null; kind: string }[] = [];
  const stables = stableId
    ? [stableId]
    : await rememberUser(user.id, "assistant-owned-stables", () => ownedStableIds(user.id), 45_000);
  if (stables.length) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: APP_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const invoices = await supabase
      .from("billing_invoices")
      .select("id,number,due_on,status,stable_id")
      .in("stable_id", stables)
      .eq("issuer", "stable")
      .eq("status", "open")
      .lt("due_on", today)
      .limit(8);
    if (!invoices.error) {
      for (const row of (invoices.data ?? []) as Row[]) {
        nudges.push({
          id: `invoice:${row.id}`,
          title: `Invoice ${text(row.number, 40) || "open"} is overdue`,
          body: "An open barn invoice is past its due date.",
          actionRoute: "/workspace/billing/invoices",
          kind: "overdue_invoice",
        });
      }
    }
  }
  return nudges.slice(0, 5);
}

const EMPTY_PROACTIVE = {
  reminders: [] as AssistantReminder[],
  nudges: [] as { id: string; title: string; body: string; actionRoute: string | null; kind: string }[],
  speech: null as string | null,
  migrationPending: true,
  beta: true as const,
};

export async function proactiveAssistant(user: User, stableId: string | null) {
  if (schemaKnownMissing()) {
    return { ...EMPTY_PROACTIVE, reminders: [], nudges: [] };
  }
  const [listed, nudges] = await Promise.all([
    listReminders(user.id),
    automaticNudges(user, stableId),
  ]);
  if (listed.migrationPending) {
    return { ...EMPTY_PROACTIVE, reminders: [], nudges: [] };
  }
  const now = Date.now();
  const soon = now + 48 * 60 * 60_000;
  const due = listed.reminders
    .filter((row) => {
      if (row.status === "completed" || row.status === "dismissed") return false;
      if (row.status === "snoozed" && row.snoozedUntil && new Date(row.snoozedUntil).getTime() > now) return false;
      return new Date(row.dueAt).getTime() <= soon;
    })
    .slice(0, 5);
  const top = due[0] ?? null;
  const speech = top
    ? top.title
    : nudges[0]
      ? nudges[0].title
      : due.length
        ? "You have reminders coming up."
        : null;
  return {
    reminders: due,
    nudges,
    speech,
    migrationPending: false,
    beta: true as const,
  };
}

const PROACTIVE_TTL_MS = 45_000;

export async function loadProactiveAssistant(user: User, stableId: string | null) {
  return rememberUser(user.id, `assistant-proactive:${stableId ?? ""}`, () => proactiveAssistant(user, stableId), PROACTIVE_TTL_MS);
}

function unwrapModelText(raw: string) {
  const trimmed = raw.trim();
  const whole = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (whole) return whole[1].trim();
  const inner = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (inner) return inner[1].trim();
  return trimmed;
}

function modeledFromParsed(parsed: Record<string, unknown>, spoken: string, context: AssistantAccountContext, mode: AssistantReplyMode = {}) {
  const replySource = typeof parsed.reply === "string" || typeof parsed.reply === "number" ? String(parsed.reply) : "";
  const reply = sanitizeAssistantReply(formatAssistantText(replySource, 8000), spoken, context, mode);
  if (!reply) return null;
  const chips = Array.isArray(parsed.chips)
    ? parsed.chips
        .slice(0, 4)
        .map((chip) => {
          const row = chip && typeof chip === "object" ? (chip as Record<string, unknown>) : {};
          return {
            label: text(row.label, 80),
            navigateTo: text(row.navigateTo, 240),
            highlight: text(row.highlight, 80) || null,
          };
        })
        .filter((chip) => chip.label && chip.navigateTo.startsWith("/"))
    : [];
  const navigateTo = text(parsed.navigateTo, 240);
  return {
    reply,
    navigateTo: navigateTo.startsWith("/") ? navigateTo : null,
    highlight: text(parsed.highlight, 80) || null,
    chips,
    unanswered: parsed.unanswered === true,
  };
}

export function modeledReply(raw: string, spoken: string, context: AssistantAccountContext, mode: AssistantReplyMode = {}) {
  const unwrapped = unwrapModelText(raw);
  if (!unwrapped) return null;
  try {
    const parsed = JSON.parse(unwrapped) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const reply = sanitizeAssistantReply(formatAssistantText(unwrapped, 8000), spoken, context, mode);
      return reply ? { reply, navigateTo: null, highlight: null, chips: [], unanswered: false } : null;
    }
    return modeledFromParsed(parsed as Record<string, unknown>, spoken, context, mode);
  } catch {
    const reply = sanitizeAssistantReply(formatAssistantText(unwrapped, 8000), spoken, context, mode);
    if (!reply) return null;
    return {
      reply,
      navigateTo: null,
      highlight: null,
      chips: [],
      unanswered: false,
    };
  }
}

type ModelCallFailure = {
  errorType: "timeout" | "non-2xx" | "json-parse" | "empty" | "network";
  status?: number;
  retryable: boolean;
};

function providerHostname(baseUrl: string) {
  try {
    return new URL(baseUrl).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

function logModelFailure(
  level: "warn" | "error",
  failure: ModelCallFailure,
  host: string,
  model: string,
) {
  const status = failure.status != null ? ` status=${failure.status}` : "";
  const line = `[global-assistant] model ${failure.errorType}${status} host=${host} model=${model}`;
  if (level === "error") console.error(line);
  else console.warn(line);
}

function isRetryableStatus(status: number) {
  return status === 429 || status >= 500;
}

async function callGlobalModelOnce(input: {
  message: string;
  spoken: string;
  route: string;
  pageContext: unknown;
  history: AssistantChatTurn[];
  knowledge: { title: string; body: string }[];
  context: AssistantAccountContext;
  stream?: AssistantChatStream;
  connection: { apiKey: string; baseUrl: string; model: string };
  attachments?: AssistantImageAttachment[];
  liveVision?: boolean;
  voiceMode?: boolean;
  model?: string;
  liveStayblzFacts?: unknown;
  webSearchNotes?: string | null;
  now?: unknown;
  gemini?: boolean;
  search?: boolean;
}): Promise<{ reply: ReturnType<typeof modeledReply>; failure: ModelCallFailure | null; emitted: boolean; sources: GeminiGroundingSource[]; partial: string; model: string }> {
  const streaming = !!input.stream?.onDelta;
  const spokenTurn = isSpokenAssistantTurn(input);
  const attachments = input.attachments ?? [];
  const mode: AssistantReplyMode = { liveVision: input.liveVision, voiceMode: input.voiceMode, hasImages: attachments.length > 0 };
  const controller = new AbortController();
  let timedOut = false;
  let partialText = "";
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, assistantModelTimeoutMs());
  const onParentAbort = () => controller.abort();
  input.stream?.signal?.addEventListener("abort", onParentAbort, { once: true });
  let emitted = false;
  const payloadInput = {
    message: input.message,
    spoken: input.spoken,
    route: input.route,
    pageContext: input.pageContext,
    history: input.history,
    knowledge: input.knowledge,
    context: input.context,
    liveVision: input.liveVision,
    voiceMode: input.voiceMode,
    attachmentCount: attachments.length,
    liveStayblzFacts: input.liveStayblzFacts,
    webSearchNotes: input.webSearchNotes,
    now: input.now,
  };
  const userText = attachments.length
    ? `${assistantUserTurnText(payloadInput)}\nThe member attached ${attachments.length} photo${attachments.length === 1 ? "" : "s"}. Describe what you can see and answer the question.`
    : assistantUserTurnText(payloadInput);
  const messages = globalAssistantModelMessages({
    ...payloadInput,
    userContent: multimodalUserContent(userText, attachments),
  });
  try {
    throwIfAborted(input.stream?.signal);
    if (input.gemini) {
      let seen = "";
      const gemini = await callGeminiAssistant({
        messages,
        attachments,
        spoken: spokenTurn,
        stream: true,
        search: input.search === true,
        message: input.message,
        userId: input.context.userId,
        liveVision: input.liveVision,
        signal: controller.signal,
        onDeltaContent: streaming
          ? (full) => {
              const next = nextReplyDelta(full, seen);
              seen = next.emitted;
              if (next.delta) {
                emitted = true;
                partialText = next.emitted;
                input.stream?.onDelta?.(next.delta);
              }
            }
          : undefined,
      });
      if (!gemini.ok) {
        return {
          reply: null,
          failure: {
            errorType: gemini.status ? "non-2xx" : "empty",
            status: gemini.status,
            retryable: gemini.retryable,
          },
          emitted,
          sources: [],
          partial: partialText || "",
          model: gemini.model,
        };
      }
      const modeled = modeledReply(gemini.raw, input.spoken, input.context, mode);
      if (!modeled) return { reply: null, failure: { errorType: "empty", retryable: false }, emitted, sources: gemini.sources ?? [], partial: gemini.raw || partialText, model: gemini.model };
      return {
        reply: {
          ...modeled,
          reply: assistantAsksStrictFormat(input.spoken) ? modeled.reply : appendGeminiSources(modeled.reply, gemini.sources ?? []),
        },
        failure: null,
        emitted,
        sources: gemini.sources ?? [],
        partial: modeled.reply,
        model: gemini.model,
      };
    }
    const response = await fetch(`${input.connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${input.connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzGlobalAssistant/1.0",
      },
      body: JSON.stringify({
        model: input.model ?? input.connection.model,
        temperature: spokenTurn ? 0.3 : 0.4,
        max_tokens: spokenTurn ? 320 : 4096,
        response_format: { type: "json_object" },
        ...(streaming ? { stream: true } : {}),
        messages,
      }),
    });
    if (!response.ok) {
      noteAiProviderHttp(input.gemini ? "gemini" : "xai", response.status);
      return {
        reply: null,
        failure: { errorType: "non-2xx", status: response.status, retryable: isRetryableStatus(response.status) },
        emitted,
        sources: [],
        partial: "",
        model: input.model ?? input.connection.model,
      };
    }
    noteAiProviderHttp(input.gemini ? "gemini" : "xai", response.status);
    let raw = "";
    try {
      if (streaming) {
        let seen = "";
        raw = await readChatCompletionStream(
          response,
          (full) => {
            const next = nextReplyDelta(full, seen);
            seen = next.emitted;
            if (next.delta) {
              emitted = true;
              partialText = next.emitted;
              input.stream?.onDelta?.(next.delta);
            }
          },
          input.stream?.signal,
        );
      } else {
        const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
        raw = body.choices?.[0]?.message?.content ?? "";
      }
    } catch (error) {
      if (input.stream?.signal?.aborted || isAssistantStreamAborted(error)) throw error;
      if (timedOut || (error instanceof Error && error.name === "AbortError")) {
        noteAiProviderOutcome(input.gemini ? "gemini" : "xai", "timeout", 408);
        return { reply: null, failure: { errorType: "timeout", retryable: true }, emitted, sources: [], partial: partialText || raw, model: input.model ?? input.connection.model };
      }
      return { reply: null, failure: { errorType: "json-parse", retryable: false }, emitted, sources: [], partial: partialText || raw, model: input.model ?? input.connection.model };
    }
    if (!raw) return { reply: null, failure: { errorType: "empty", retryable: false }, emitted, sources: [], partial: partialText, model: input.model ?? input.connection.model };
    const modeled = modeledReply(raw, input.spoken, input.context, mode);
    if (!modeled) return { reply: null, failure: { errorType: "empty", retryable: false }, emitted, sources: [], partial: raw, model: input.model ?? input.connection.model };
    return { reply: modeled, failure: null, emitted, sources: [], partial: modeled.reply, model: input.model ?? input.connection.model };
  } catch (error) {
    if (input.stream?.signal?.aborted || isAssistantStreamAborted(error)) throw new AssistantStreamAborted();
    if (timedOut || (error instanceof Error && error.name === "AbortError")) {
      noteAiProviderOutcome(input.gemini ? "gemini" : "xai", "timeout", 408);
      return { reply: null, failure: { errorType: "timeout", retryable: true }, emitted, sources: [], partial: partialText, model: input.model ?? input.connection.model };
    }
    return { reply: null, failure: { errorType: "network", retryable: true }, emitted, sources: [], partial: partialText, model: input.model ?? input.connection.model };
  } finally {
    clearTimeout(timer);
    input.stream?.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function callGlobalModel(input: {
  message: string;
  spoken: string;
  route: string;
  pageContext: unknown;
  history: AssistantChatTurn[];
  knowledge: { title: string; body: string }[];
  context: AssistantAccountContext;
  stream?: AssistantChatStream;
  attachments?: AssistantImageAttachment[];
  liveVision?: boolean;
  voiceMode?: boolean;
  liveStayblzFacts?: unknown;
  webSearchNotes?: string | null;
  now?: unknown;
}) {
  if (process.env.NODE_ENV === "test" && process.env.GLOBAL_ASSISTANT_AI_IN_TESTS !== "1") return null;
  const gemini = geminiAssistantConnection();
  const connection = aiConnection() ?? (gemini ? { apiKey: gemini.apiKey, baseUrl: `https://${gemini.host}`, model: gemini.model, source: "stayblz" as const } : null);
  if (!connection) {
    console.warn("[global-assistant] model empty host=none model=none");
    return null;
  }
  const host = gemini ? gemini.host : providerHostname(connection.baseUrl);
  const attachments = input.attachments ?? [];
  const visionModel = gemini ? gemini.model : attachments.length ? visionModelFor(connection) : connection.model;
  const search = assistantQuestionNeedsWebSearch(input.message);
  const first = await callGlobalModelOnce({ ...input, connection, model: visionModel, gemini: !!gemini, search });
  if (first.reply) return { ...first.reply, provider: gemini ? "gemini" : "xai", model: first.model };
  if (first.failure) logModelFailure("warn", first.failure, host, visionModel);
  if (!gemini && attachments.length && first.failure?.errorType === "non-2xx" && visionModel !== connection.model) {
    console.warn(`[global-assistant] vision model rejected host=${host} model=${visionModel} status=${first.failure.status ?? "none"}`);
    const fallback = await callGlobalModelOnce({ ...input, connection, model: connection.model, search });
    if (fallback.reply) return { ...fallback.reply, provider: "xai", model: fallback.model };
    if (fallback.failure) logModelFailure("error", fallback.failure, host, connection.model);
    if (usablePartialReply(fallback.partial)) return { reply: fallback.partial, navigateTo: null, highlight: null, chips: [], unanswered: false, partial: true, provider: "xai", model: fallback.model };
    return null;
  }
  if (first.failure?.retryable && first.failure.errorType !== "timeout" && !first.emitted && !input.stream?.signal?.aborted) {
    const second = await callGlobalModelOnce({ ...input, connection, model: visionModel, gemini: !!gemini, search });
    if (second.reply) return { ...second.reply, provider: gemini ? "gemini" : "xai", model: second.model };
    if (second.failure) logModelFailure("error", second.failure, host, visionModel);
    if (usablePartialReply(second.partial)) return { reply: second.partial, navigateTo: null, highlight: null, chips: [], unanswered: false, partial: true, provider: gemini ? "gemini" : "xai", model: second.model };
    return null;
  }
  if (first.failure) logModelFailure("error", first.failure, host, visionModel);
  if (usablePartialReply(first.partial)) return { reply: first.partial, navigateTo: null, highlight: null, chips: [], unanswered: false, partial: true, provider: gemini ? "gemini" : "xai", model: first.model };
  return null;
}

function assistantModelReady() {
  if (process.env.NODE_ENV === "test" && process.env.GLOBAL_ASSISTANT_AI_IN_TESTS !== "1") return false;
  return assistantChatConfigured();
}

function relevantAssistantChips(message: string, chips: AssistantChip[]) {
  const hay = message.toLowerCase();
  return chips.filter((chip) => {
    const path = chip.navigateTo;
    if (path.startsWith("/stallions")) return /\bstallion|stud fee|sire|mating|directory\b/.test(hay);
    if (path.startsWith("/claim-game")) return /\bclaim/.test(hay);
    if (path.startsWith("/stayblz-data") || path.startsWith("/my-racing")) return /\b(race|stakes|entry|entries|weekend|runs?)\b/.test(hay);
    if (path.startsWith("/account/horses") || path.startsWith("/horses") || path.startsWith("/community/horses")) return /\bhorse|mare|registration|equibase\b/.test(hay);
    if (path.startsWith("/workspace/billing")) return /\b(barn|invoice|bill|client|anna)\b/.test(hay);
    return true;
  }).slice(0, 4);
}

function reinforceGroundedReply(reply: string, message: string, facts: LiveStayblzFacts, todayLabel: string) {
  if (assistantAsksStrictFormat(message)) return reply;
  if (assistantQuestionNeedsWebSearch(message) && /\b(stakes|schedule|purse|cite sources?|graded)\b/i.test(message)) {
    return reply;
  }
  let next = reply;
  if (parseStallionAsk(message).directory) {
    const named = facts.stallions.some((row) => next.toLowerCase().includes(String(row.name ?? "").toLowerCase()));
    const ownedNamed = (facts.ownedStallions ?? []).some((row) => next.toLowerCase().includes(String(row.name ?? "").toLowerCase()));
    const emptyReported = /no public Stayblz Stallion Directory/i.test(next);
    const extra = groundedDirectoryReply(facts);
    if (extra && ((!facts.stallions.length && !emptyReported) || (facts.stallions.length && !named) || ((facts.ownedStallions?.length ?? 0) > 0 && !ownedNamed))) {
      next = `${next}\n\n${extra}`.trim();
    }
  }
  const weekendStakes = filterWeekendStakesForMessage(facts.weekendStakes, message);
  if (/\bstakes|weekend\b/i.test(message) && weekendStakes.length) {
    const named = weekendStakes.some((row) => next.toLowerCase().includes(String(row.raceName ?? "").toLowerCase()) && String(row.raceName ?? ""));
    const extra = groundedWeekendStakesReply({ ...facts, weekendStakes }, todayLabel, message);
    if (!named && extra) next = `${next}\n\n${extra}`.trim();
  }
  return next;
}

export function resetAssistantChatUsageMemory() {
  resetEngineAssistantChatUsageMemory();
}

async function recordAssistantChatUsage(user: User, model: string, creditsUsed = 1) {
  try {
    const { error } = await supabase.from("stayblz_ai_usage_logs").insert({
      user_id: user.id,
      feature: "global_assistant",
      credits_used: Math.max(1, creditsUsed),
      overage_cents: 0,
      input_tokens: 0,
      output_tokens: 0,
      model: model.slice(0, 80) || "global-assistant",
      status: "succeeded",
    });
    if (!error) {
      forgetUserKey(user.id, "ai-status");
      return;
    }
    // Production still rejects feature=global_assistant until a later migration.
    // Count the successful chat in this process so remaining quota still decrements.
    bumpUnloggedAssistantRun(user.id);
    forgetUserKey(user.id, "ai-status");
    if (!schemaMissing(error)) console.warn("[stayblz-ai] assistant chat usage log skipped");
  } catch {
    bumpUnloggedAssistantRun(user.id);
    forgetUserKey(user.id, "ai-status");
    console.warn("[stayblz-ai] assistant chat usage log skipped");
  }
}

async function assistantUsageSnapshot(user: User) {
  try {
    const status = await loadStatus(user);
    const remaining = status.complimentary ? null : status.creditsRemaining ?? Math.max(0, status.includedCredits - status.creditsUsed);
    return {
      used: status.creditsUsed,
      included: status.includedCredits,
      remaining,
      creditsUsed: status.creditsUsed,
      creditsRemaining: remaining,
    };
  } catch {
    return null;
  }
}

function assistantDebugMeta(user: User, provider: string | null, model: string | null) {
  const admin = user.role === "admin" || user.role === "superadmin" || user.platformRole === "admin" || user.platformRole === "superadmin";
  const debug = process.env.RACING_FEED_DEBUG === "1" || process.env.STAYBLZ_AI_DEBUG === "1";
  if (!admin && !debug) return null;
  if (!provider && !model) return null;
  return { provider: provider || "unknown", model: model || "unknown" };
}

function usablePartialReply(text: string) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length < 40) return false;
  if (/couldn't reach the AI service|Live search unavailable/i.test(clean)) return false;
  return true;
}

function stakesQuestion(message: string) {
  return /\b(stakes|graded|purse|schedule)\b/i.test(message);
}

function degradedStakesReply(facts: LiveStayblzFacts, todayLabel: string, message: string) {
  const weekendStakes = filterWeekendStakesForMessage(facts.weekendStakes, message);
  const card = groundedWeekendStakesReply({ ...facts, weekendStakes }, todayLabel, message);
  const body = card || emptyStakesReply(message);
  return `${LIVE_SEARCH_UNAVAILABLE_NOTICE}\n\n${body}`;
}

function stallionWhy(row: Record<string, unknown>, spoken: string) {
  const bits = [row.farm, row.location, parseStallionAsk(spoken).speed ? "speed / sprint fit" : null].filter(Boolean);
  return bits.join(", ") || "Listed Quarter Horse stallion";
}

function comparisonColumns(spoken: string) {
  const asked = parseAssistantFormatAsk(spoken);
  if (asked.columns.length) return asked.columns;
  if (/\bpros?\s*\/\s*cons?\b/i.test(spoken) || (/\bpros?\b/i.test(spoken) && /\bcons?\b/i.test(spoken))) return ["Stallion", "Pros", "Cons"];
  return ["Stallion", "Stud Fee", "Pros", "Cons"];
}

function namedComparisonRows(spoken: string, facts: LiveStayblzFacts) {
  const rows = facts.stallions.length ? facts.stallions : facts.publicStallions;
  const names = parseStallionComparisonNames(spoken);
  const ordered: Record<string, unknown>[] = [];
  for (const name of names) {
    const found = rows.find((row) => stallionNamesMatch(String(row.name ?? ""), name) || foldStallionName(String(row.name ?? "")) === foldStallionName(name));
    if (found && !ordered.some((row) => foldStallionName(String(row.name ?? "")) === foldStallionName(String(found.name ?? "")))) ordered.push(found);
  }
  return ordered.length ? ordered : names.length ? [] : rows;
}

function degradedStallionComparisonReply(spoken: string, facts: LiveStayblzFacts) {
  const rows = namedComparisonRows(spoken, facts);
  if (!rows.length) {
    return `${LIVE_SEARCH_UNAVAILABLE_NOTICE}\n\nNo stored stallion data is on file for that comparison.`;
  }
  const columns = comparisonColumns(spoken);
  const table = formatDirectoryTable(rows, { bullets: null, table: true, columns, noOtherText: false, maxWords: null, strict: true }, (row) => stallionWhy(row, spoken));
  return `${LIVE_SEARCH_UNAVAILABLE_NOTICE}\n\n${table}`;
}

function enforceAskedStallionTable(reply: string, spoken: string, facts: LiveStayblzFacts) {
  const formatAsk = parseAssistantFormatAsk(spoken);
  if (!formatAsk.table || !formatAsk.columns.length) return reply;
  if (askedTableColumnsMatch(reply, formatAsk.columns)) return reply;
  const directoryRows = parseStallionAsk(spoken).directory ? (facts.publicStallions.length ? facts.publicStallions : facts.stallions) : [];
  if (!directoryRows.length) return reply;
  const countMatch = spoken.match(/\brecommend\s+(\d{1,2})\b/i);
  const count = countMatch ? Math.min(directoryRows.length, Math.max(1, Number(countMatch[1]))) : Math.min(3, directoryRows.length);
  return formatDirectoryTable(directoryRows.slice(0, count), formatAsk, (row) => stallionWhy(row, spoken));
}

async function stableIdForAssistantAction(user: User, actionId: string, requested: string | null) {
  if (requested) return requested;
  const found = await supabase.from("barn_assistant_actions").select("stable_id,user_id").eq("id", actionId).eq("user_id", user.id).maybeSingle();
  const stableId = found.data && typeof found.data.stable_id === "string" ? found.data.stable_id : null;
  return stableId;
}

async function ownedBarnChoices(userId: string, message: string): Promise<AssistantChoice[]> {
  const ids = await ownedStableIds(userId);
  if (ids.length < 2) return [];
  const { data } = await supabase.from("member_stables").select("id,name").in("id", ids);
  const names = new Map(((data ?? []) as Row[]).map((row) => [String(row.id), text(row.name, 80) || "Barn"]));
  return ids.map((id) => {
    const label = names.get(id) || "Barn";
    return { label, prompt: `${message} in ${label}`, barnId: id };
  });
}

async function annaTurn(input: {
  user: User;
  message: string;
  route: string;
  stableId: string | null;
  role: "owner" | "manager" | "member" | null;
  attachments?: AssistantImageAttachment[];
}): Promise<Pick<GlobalChatTurn, "reply" | "speaker" | "navigateTo" | "highlight" | "chips" | "choices" | "pendingAction" | "facts" | "unanswered"> | null> {
  if (input.stableId && (input.role === "owner" || input.role === "manager")) {
    try {
      const turn = await runAssistantTurn({
        stableId: input.stableId,
        userId: input.user.id,
        user: { id: input.user.id, role: input.user.role },
        message: input.message,
        threadId: null,
        attachments: input.attachments,
      });
      return {
        reply: turn.reply,
        speaker: "Anna",
        navigateTo: turn.navigateTo,
        highlight: turn.highlight,
        chips: pageForRoute("/workspace/billing").chips,
        choices: [],
        pendingAction: turn.pendingAction,
        facts: turn.facts,
        unanswered: false,
      };
    } catch (error) {
      if (error instanceof BillingError && (error.status === 429 || error.status === 400 || error.status === 402 || error.code === "consent_unavailable")) throw error;
      const article = findAnnaArticle(input.message);
      const page = pageForRoute("/workspace/billing");
      return {
        reply: article
          ? `${article.title}: ${article.body}`
          : "Anna can help with Barn Office in a moment. I can still walk you through Overview, Clients, Charges, and Invoices.",
        speaker: "Anna",
        navigateTo: article?.path ?? page.path,
        highlight: article?.highlight ?? page.highlight,
        chips: page.chips,
        choices: [],
        pendingAction: null,
        facts: { help: annaHelpCatalog().slice(0, 4) },
        unanswered: !article,
      };
    }
  }
  try {
    const clients = await clientsForOwner(input.user.id, input.user.email ?? "");
    if (clients.length && /\b(owe|bill|invoice|pay|horse|nominat|anna)\b/i.test(input.message)) {
      const turn = await ownerAnnaTurn(input.user.id, input.user.email ?? "", input.message);
      return {
        reply: turn.reply,
        speaker: "Anna",
        navigateTo: turn.payPath,
        highlight: turn.payPath ? "pay" : null,
        chips: turn.payPath ? [{ label: "Open pay link", navigateTo: turn.payPath, highlight: "pay" }] : [],
        choices: [],
        pendingAction: null,
        facts: null,
        unanswered: false,
      };
    }
  } catch {
    // Owner Anna is optional when no barn bill is linked.
  }
  if (billingIntent(input.message, input.route)) {
    const choices = await ownedBarnChoices(input.user.id, input.message).catch(() => [] as AssistantChoice[]);
    return {
      reply: "Barn Office billing answers need a stable you own or manage. Choose that stable, then ask again.",
      speaker: "Anna",
      navigateTo: "/workspace/billing",
      highlight: "overview",
      chips: pageForRoute("/workspace/billing").chips,
      choices,
      pendingAction: null,
      facts: choices.length ? { choices } : null,
      unanswered: true,
    };
  }
  return null;
}

function resolvePriorTurns(input: {
  userId: string;
  dbHistory: AssistantChatTurn[];
  conversationId: string | null;
  clientSentId: boolean;
  bodyHistory: unknown;
  message: string;
}): AssistantChatTurn[] {
  if (input.dbHistory.length) return input.dbHistory;
  const memory = readAssistantConversation(input.userId, input.conversationId);
  if (memory.length) return memory;
  if (!input.clientSentId) {
    const fallback = readAssistantConversation(input.userId, "default");
    if (fallback.length) return fallback;
  }
  return sanitizeAssistantHistory(input.bodyHistory, input.message);
}

export async function runGlobalChat(input: {
  user: User;
  message: string;
  route?: unknown;
  threadId?: string | null;
  conversationId?: string | null;
  history?: unknown;
  pageContext?: unknown;
  stableId?: string | null;
  stream?: AssistantChatStream;
  attachments?: unknown;
  liveVision?: boolean;
  voiceMode?: boolean;
}): Promise<GlobalChatTurn> {
  const attachments = parseAssistantAttachments(input.attachments);
  const liveVision = input.liveVision === true;
  const voiceMode = input.voiceMode === true;
  const replyMode: AssistantReplyMode = { liveVision, voiceMode, hasImages: attachments.length > 0 };
  let message = text(input.message, 4000);
  if (!message && attachments.length) message = liveVision ? "What do you see?" : "What do you see in this photo?";
  if (!message) throw new BillingError(400, "message_required", "Type or say what you want Stayblz to do.");
  const spoken = normalizeAssistantSpeech(message);
  const { aiPaidRunsOn, aiRunWeight } = await import("./aiPaidRunsConfig.js");
  const paidRuns = aiPaidRunsOn();
  const assistantWeight = assistantQuestionNeedsWebSearch(spoken) || stakesQuestion(spoken)
    ? aiRunWeight("web_grounded_chat")
    : aiRunWeight("global_assistant");
  let reservedPaidRun = false;
  if (paidRuns) {
    const { isHelpAsk } = await import("./globalAssistantKnowledge.js");
    const builtinLikely = isHelpAsk(spoken) && !assistantQuestionNeedsWebSearch(spoken) && !stakesQuestion(spoken);
    if (!builtinLikely && assistantWeight > 0) {
      const { assertPaidAiRunAllowed, reserveAiRuns } = await import("./aiCreditLedger.js");
      await assertPaidAiRunAllowed(input.user, "global_assistant", assistantWeight);
      await reserveAiRuns(input.user, "global_assistant", assistantWeight);
      reservedPaidRun = true;
    }
  }
  const pageContext = input.pageContext && typeof input.pageContext === "object" ? (input.pageContext as Record<string, unknown>) : null;
  const route = normalizeRoute(input.route ?? pageContext?.route ?? pageContext?.pathname);
  const stream = input.stream;
  throwIfAborted(stream?.signal);
  stream?.onStatus?.({ phase: "thinking" });
  const lookupMs = assistantLookupMs();
  let requestedStableId = input.stableId ?? null;
  if (!requestedStableId) {
    const owned = await boundLookup(
      () => withDatabaseDeadline(lookupMs, () => ownedStableIds(input.user.id)),
      [] as string[],
      lookupMs,
    );
    if (owned.length === 1) requestedStableId = owned[0];
  }
  const [ready, member] = await Promise.all([
    boundLookup(() => withDatabaseDeadline(lookupMs, () => globalAssistantTablesReady()), false, lookupMs),
    boundLookup(() => withDatabaseDeadline(lookupMs, () => membership(input.user.id, requestedStableId)), null, lookupMs),
  ]);
  throwIfAborted(stream?.signal);
  const clientConversationId = assistantConversationId(input.conversationId ?? input.threadId ?? null);
  const clientSentId = !!clientConversationId;
  const dbHistory = ready ? await boundLookup(() => withDatabaseDeadline(lookupMs, () => loadThreadTurns(input.user.id, input.threadId ?? null)), [] as AssistantChatTurn[], lookupMs) : [];
  const history = resolvePriorTurns({
    userId: input.user.id,
    dbHistory,
    conversationId: clientConversationId,
    clientSentId,
    bodyHistory: input.history,
    message,
  });
  const followUp = history.length > 0 && isAssistantFollowUp(spoken);
  const threadReady = ensureThread(input.user.id, input.threadId ?? null, route, ready);
  const page = pageForRoute(route);

  let reply = "";
  let speaker: "Stayblz" | "Anna" = "Stayblz";
  let navigateTo: string | null = null;
  let highlight: string | null = null;
  let chips: AssistantChip[] = [];
  let choices: AssistantChoice[] = [];
  let pendingAction: PendingCard | null = null;
  let facts: Record<string, unknown> | null = null;
  let reminder: AssistantReminder | null = null;
  let unanswered = false;
  let degraded = false;
  let notice: string | null = null;
  let modelSucceeded = false;
  let partial = false;
  let modelProvider: string | null = null;
  let modelName: string | null = null;
  let liveStayblzFacts = emptyLiveStayblzFacts();
  let migrationPending = !ready;
  let emittedDelta = false;
  let streamedReply = "";
  const emitDelta = (delta: string) => {
    if (!delta || !stream?.onDelta) return;
    const clean = stripAssistantMarkdownFences(delta);
    if (!clean) return;
    emittedDelta = true;
    streamedReply += clean;
    stream.onDelta(clean);
  };

  if (!followUp && (isRaceRunAsk(spoken) || isRaceRunAsk(message))) {
    stream?.onStatus?.({ phase: "searching", kind: "race" });
    throwIfAborted(stream?.signal);
    const asked = extractHorseNameFromRaceAsk(spoken) ?? extractHorseNameFromRaceAsk(message) ?? "";
    const found = await boundLookup(
      () => withDatabaseDeadline(lookupMs, () => lookupHorseRace(asked)),
      { askedName: asked, horseName: asked, found: false, horseKey: null, code: null, profilePath: null, upcoming: null },
      lookupMs,
    );
    const horse = found.horseName || asked;
    const wantsReminder = isReminderRequest(spoken) || isReminderRequest(message);
    const horseChip = found.profilePath
      ? { label: `Open ${horse}`, navigateTo: found.profilePath, highlight: "horse" }
      : null;
    const watchChip = { label: "Open Race Watch", navigateTo: "/my-racing", highlight: "race-watch" };
    if (found.upcoming) {
      const entry = found.upcoming;
      const raceBits = [
        entry.track,
        formatRaceDate(entry.raceDate),
        entry.raceNumber != null ? `race ${entry.raceNumber}` : null,
        entry.postTimeLabel ? `post time ${entry.postTimeLabel}` : "post time isn't listed yet",
      ].filter(Boolean);
      const due = reminderDueOnRaceDay(entry.raceDate, entry.postTime);
      if (wantsReminder) {
        const created = await createReminderRow(input.user.id, {
          title: `${horse} runs`,
          body: `${horse} is entered at ${raceBits.join(", ")}.`,
          dueAt: due.toISOString(),
          entityType: "race",
          entityId: found.horseKey,
          actionRoute: entry.raceCardPath,
        });
        reminder = created.reminder;
        migrationPending = created.migrationPending || migrationPending;
        reply = created.reminder
          ? `${horse} is entered at ${raceBits.join(", ")}. I'll remind you then.`
          : `Reminders are almost ready on this account—in the meantime, ${horse} is entered at ${raceBits.join(", ")}.`;
      } else {
        reply = `${horse} is entered at ${raceBits.join(", ")}.`;
      }
      navigateTo = entry.raceCardPath;
      highlight = "race";
      chips = [
        { label: "Open race card", navigateTo: entry.raceCardPath, highlight: "race-card" },
        ...(horseChip ? [horseChip] : []),
        watchChip,
      ];
      facts = { horse, upcoming: entry };
    } else {
      reply = `${horse} doesn't have an upcoming entry listed yet. I can open Race Watch or ${horse}'s page, and I can watch for an entry once she's listed.`;
      navigateTo = found.profilePath ?? "/my-racing";
      highlight = "horse";
      chips = [...(horseChip ? [horseChip] : []), watchChip, { label: "Open Stayblz Data", navigateTo: "/stayblz-data", highlight: "stayblz-data" }];
      facts = { horse, upcoming: null, found: found.found };
    }
    unanswered = false;
  } else if (!followUp && (isReminderRequest(spoken) || isReminderRequest(message))) {
    const title = reminderTitle(message);
    const specified = reminderTimeSpecified(spoken) || reminderTimeSpecified(message);
    if (!specified && (isEventTiedReminder(spoken) || isEventTiedReminder(message))) {
      reply = `When should I remind you about ${title}? I don't have a date on file for that yet.`;
      unanswered = false;
    } else {
      const due = parseReminderDueAt(spoken);
      const entity = reminderEntity(message);
      const when = formatReminderWhen(due);
      const labeled = specified ? when : "tomorrow at 9:00 AM (change anytime)";
      prunePendingReminders();
      const pendingId = randomUUID();
      pendingReminders.set(pendingId, {
        id: pendingId,
        userId: input.user.id,
        title,
        body: message,
        dueAt: due.toISOString(),
        entityType: entity.entityType,
        actionRoute: entity.actionRoute,
        expiresAt: Date.now() + REMINDER_PENDING_MS,
      });
      pendingAction = {
        id: pendingId,
        kind: "create_reminder",
        title: "Save this reminder?",
        summary: `${title} · ${labeled}`,
        confirmLabel: "Save reminder",
      };
      reply = `I can remind you ${labeled} to ${title}. Confirm the card to save it.`;
      navigateTo = entity.actionRoute;
      highlight = entity.entityType === "general" ? page.highlight : entity.entityType;
      chips = [];
      facts = { pendingReminder: { title, dueAt: due.toISOString() } };
      unanswered = false;
    }
  } else if (!followUp && !attachments.length) {
    const action = await raceAbort(
      stream?.signal,
      boundLookup(
        () =>
          withDatabaseDeadline(lookupMs, () =>
            runCustomerActionTurn({
              user: input.user,
              message,
              spoken,
              stableId: member?.stableId ?? requestedStableId ?? null,
            }),
          ),
        null,
        lookupMs,
      ),
    );
    if (action) {
      reply = action.reply;
      navigateTo = action.navigateTo;
      highlight = action.highlight;
      chips = action.chips.length ? action.chips : chips;
      choices = action.choices ?? [];
      pendingAction = action.pendingAction;
      facts = action.facts;
      reminder = action.reminder;
      unanswered = action.unanswered;
      if (action.migrationPending) migrationPending = true;
    }
  }

  if (!reply && !followUp && !attachments.length && !liveVision) {
    const howTo = assistantNavHowTo(spoken) ?? assistantNavHowTo(message);
    if (howTo) {
      reply = howTo.reply;
      navigateTo = howTo.navigateTo;
      highlight = howTo.highlight;
      chips = howTo.chips;
    }
  }

  if (!reply && !followUp && (billingIntent(spoken, route) || billingIntent(message, route))) {
    stream?.onStatus?.({ phase: "searching", kind: "billing" });
    throwIfAborted(stream?.signal);
    const anna = await annaTurn({
      user: input.user,
      message: spoken,
      route,
      stableId: member?.stableId ?? requestedStableId ?? null,
      role: member?.role ?? null,
      attachments,
    });
    if (anna) {
      reply = anna.reply;
      speaker = anna.speaker;
      navigateTo = anna.navigateTo;
      highlight = anna.highlight;
      chips = anna.chips.length ? anna.chips : chips;
      choices = anna.choices.length ? anna.choices : choices;
      pendingAction = anna.pendingAction;
      facts = anna.facts;
      unanswered = anna.unanswered;
    }
  }

  if (!reply && !followUp && !attachments.length && !liveVision) {
    const howTo = assistantNavHowTo(spoken) ?? assistantNavHowTo(message);
    if (howTo) {
      reply = howTo.reply;
      navigateTo = howTo.navigateTo;
      highlight = howTo.highlight;
      chips = howTo.chips;
    }
  }

  if (!reply && !followUp && !attachments.length && !liveVision && !assistantModelReady()) {
    const walk = walkthroughFor(route, spoken);
    if (walk) {
      reply = walk.reply;
      navigateTo = walk.navigateTo;
      highlight = walk.highlight;
      chips = walk.chips;
    }
  }

  if (!reply && !followUp && !attachments.length && !liveVision && !assistantModelReady()) {
    const dest = destinationFromMessage(spoken);
    if (dest) {
      reply = `Opening ${dest.title}.`;
      navigateTo = dest.path;
      highlight = dest.highlight;
    }
  }

  if (!reply) {
    stream?.onStatus?.({ phase: "searching", kind: "account" });
    throwIfAborted(stream?.signal);
    const context = await raceAbort(
      stream?.signal,
      loadAssistantAccountContext(input.user, route, input.pageContext, member?.stableId ?? requestedStableId ?? null),
    );
    const grounded = followUp || attachments.length ? null : groundedAccountAnswer(spoken, context);
    if (grounded) {
      reply = grounded.reply;
      navigateTo = grounded.navigateTo;
      highlight = grounded.highlight;
      chips = grounded.chips;
      unanswered = grounded.unanswered;
      facts = {
        horses: context.horses.map((horse) => ({ name: horse.name, registrationNumber: horse.registrationNumber, registry: horse.registry })),
        stallions: context.stallions.map((stallion) => ({ name: stallion.name, registration: stallion.registration, registry: stallion.registry })),
      };
    } else if (!followUp && !attachments.length && !assistantModelReady() && !isSubstantiveAssistantAsk(spoken)) {
      const expert = expertAssistantAnswer(spoken, route);
      if (expert) {
        reply = expert.reply;
        navigateTo = expert.navigateTo;
        highlight = expert.highlight;
        chips = expert.chips;
        unanswered = expert.unanswered;
      }
    }
    if (!reply) {
      if (ready) stream?.onStatus?.({ phase: "searching", kind: "knowledge" });
      throwIfAborted(stream?.signal);
      const now = assistantNowFacts();
      const directoryAsk = parseStallionAsk(spoken).directory;
      const comparisonAsk = stallionComparisonAsk(spoken) || stallionComparisonAsk(message);
      const stakesAsk = stakesQuestion(spoken) || stakesQuestion(message);
      const cacheKind = stakesAsk ? "stakes" as const : comparisonAsk ? "stallion" as const : null;
      const cacheWindow = stakesAsk ? stakesWindowForMessage(spoken) : null;
      const cacheStableId = member?.stableId ?? requestedStableId ?? context.selectedStableId ?? "";
      const cacheAllowed = !!cacheKind && assistantAnswerIsPublicCacheable({
        historyLength: history.length,
        followUp,
        attachmentCount: attachments.length,
        liveVision,
        accountHorseCount: context.horses.length,
        accountStallionCount: context.stallions.length,
        ownedStallionCount: 0,
        barnPresent: !!context.selectedStableId || context.stables.length > 0,
        stableId: cacheStableId,
      });
      const cacheKey = cacheAllowed
        ? assistantAnswerCacheKey(cacheKind, spoken, cacheWindow ? `${cacheWindow.from}|${cacheWindow.to}` : "", input.user.id, cacheStableId)
        : "";
      const cachedAnswer = cacheKey ? readAssistantAnswerCache(cacheKey) : null;
      if (cachedAnswer) {
        reply = cachedAnswer;
      }
      const needsSearch = assistantQuestionNeedsWebSearch(spoken);
      const shortNoTool = spoken.length <= 180 && !needsSearch && !directoryAsk && !comparisonAsk && !attachments.length;
      if (!reply) {
      const budget = takeAiDailyBudget(input.user.id);
      if (!budget.ok) {
        reply = AI_BUDGET_MESSAGE;
        notice = AI_BUDGET_MESSAGE;
        degraded = true;
      } else {
      const settled = await raceAbort(
        stream?.signal,
        Promise.allSettled([
          ready && !shortNoTool
            ? boundLookup(() => withDatabaseDeadline(lookupMs, () => loadApprovedKnowledge(route, spoken)), [] as { title: string; body: string }[], lookupMs)
            : Promise.resolve([] as { title: string; body: string }[]),
          shortNoTool
            ? Promise.resolve(emptyLiveStayblzFacts())
            : boundLookup(
            () =>
              loadLiveStayblzFacts({
                userId: input.user.id,
                message: spoken,
                context,
                stableId: member?.stableId ?? requestedStableId ?? null,
                route,
                signal: stream?.signal,
              }),
            emptyLiveStayblzFacts(),
            parseStallionAsk(spoken).directory || stallionComparisonAsk(spoken) || stallionComparisonAsk(message) ? assistantDirectoryLookupMs() : lookupMs,
          ),
          needsSearch
            ? boundLookup(() => searchPublicAssistantContext(spoken), null as string | null, Math.min(lookupMs, 2_500))
            : Promise.resolve(null as string | null),
        ]),
      );
      const knowledge = settled[0].status === "fulfilled" ? settled[0].value : [];
      liveStayblzFacts = settled[1].status === "fulfilled" ? settled[1].value : emptyLiveStayblzFacts();
      const webSearchNotes = settled[2].status === "fulfilled" ? settled[2].value : null;
      const modeled = await raceAbort(stream?.signal, callGlobalModel({
        message,
        spoken,
        route,
        pageContext: input.pageContext,
        history,
        knowledge,
        context,
        attachments,
        liveVision,
        voiceMode,
        liveStayblzFacts,
        webSearchNotes,
        now,
        stream: stream
          ? {
              signal: stream.signal,
              onDelta: stream.onDelta ? emitDelta : undefined,
            }
          : undefined,
      }));
      if (modeled) {
        modelSucceeded = !modeled.partial;
        partial = modeled.partial === true;
        modelProvider = modeled.provider ?? null;
        modelName = modeled.model ?? null;
        reply = modeled.reply;
        navigateTo = modeled.navigateTo;
        highlight = modeled.highlight;
        chips = relevantAssistantChips(spoken, modeled.chips);
        unanswered = modeled.unanswered;
        if (!partial) {
          reply = reinforceGroundedReply(reply, spoken, liveStayblzFacts, now.label);
          reply = enforceAskedStallionTable(reply, spoken, liveStayblzFacts);
          if (cacheKey && reply && assistantAnswerIsPublicCacheable({
            historyLength: history.length,
            followUp,
            attachmentCount: attachments.length,
            liveVision,
            accountHorseCount: context.horses.length,
            accountStallionCount: context.stallions.length,
            ownedStallionCount: liveStayblzFacts.ownedStallions.length,
            barnPresent: !!liveStayblzFacts.barn || !!context.selectedStableId || context.stables.length > 0,
            stableId: cacheStableId,
          })) {
            writeAssistantAnswerCache(cacheKey, reply, cacheKind === "stallion" ? STALLION_COMPARISON_TTL_MS : STAKES_ANSWER_TTL_MS);
          }
        }
      } else {
        const formatAsk = parseAssistantFormatAsk(spoken);
        const directoryRows = parseStallionAsk(spoken).directory ? (liveStayblzFacts.publicStallions.length ? liveStayblzFacts.publicStallions : liveStayblzFacts.stallions) : [];
        const directory = parseStallionAsk(spoken).directory ? groundedDirectoryReply(liveStayblzFacts) : null;
        const known = knowledge[0];
        const howTo = assistantNavHowTo(spoken);
        if (howTo) {
          reply = howTo.reply;
          navigateTo = howTo.navigateTo;
          highlight = howTo.highlight;
          chips = howTo.chips;
        } else if (stakesQuestion(spoken) || stakesQuestion(message)) {
          degraded = true;
          notice = LIVE_SEARCH_UNAVAILABLE_NOTICE;
          reply = degradedStakesReply(liveStayblzFacts, now.label, spoken);
          unanswered = false;
        } else if (stallionComparisonAsk(spoken) || stallionComparisonAsk(message)) {
          degraded = true;
          notice = LIVE_SEARCH_UNAVAILABLE_NOTICE;
          reply = degradedStallionComparisonReply(spoken, liveStayblzFacts);
          unanswered = false;
          navigateTo = "/stallions";
          highlight = "stallions";
        } else if (formatAsk.table && directoryRows.length) {
          const countMatch = spoken.match(/\brecommend\s+(\d{1,2})\b/i);
          const count = countMatch ? Math.min(directoryRows.length, Math.max(1, Number(countMatch[1]))) : Math.min(3, directoryRows.length);
          reply = formatDirectoryTable(directoryRows.slice(0, count), formatAsk, (row) => stallionWhy(row, spoken));
          navigateTo = "/stallions";
          highlight = "stallions";
        } else if (directory && !assistantQuestionNeedsWebSearch(spoken)) {
          reply = directory;
          navigateTo = "/stallions";
          highlight = "stallions";
          chips = [{ label: "Open Stallions", navigateTo: "/stallions", highlight: "stallions" }];
        } else if (known) {
          reply = sanitizeAssistantReply(known.body, spoken, context, replyMode);
        } else {
          const fallback = fallbackAssistantReply(spoken, context);
          reply = fallback.reply;
          navigateTo = fallback.navigateTo;
          highlight = fallback.highlight;
          chips = fallback.chips;
          unanswered = fallback.unanswered;
        }
      }
      }
      }
    }
  }

  throwIfAborted(stream?.signal);
  if (reply) reply = stripAssistantMarkdownFences(reply) || reply;
  if (reply) reply = normalizeAssistantTableCells(reply) || reply;
  if (reply) reply = stripAssistantRoutePaths(reply) || reply;
  if (reply && isSpokenAssistantTurn(replyMode)) reply = spokenAssistantText(reply) || reply;
  if (reply) reply = applyAssistantFormat(reply, spoken) || reply;
  if (reply) reply = enforceAskedStallionTable(reply, spoken, liveStayblzFacts) || reply;
  if (reply) reply = normalizeAssistantTableCells(reply) || reply;
  if (!askedToNavigate(spoken) && !askedToNavigate(message)) {
    navigateTo = null;
    highlight = null;
    chips = [];
  }
  if (!reply) {
    const fallback = fallbackAssistantReply(spoken, await loadAssistantAccountContext(input.user, route, input.pageContext, member?.stableId ?? requestedStableId ?? null));
    reply = fallback.reply;
    unanswered = true;
  }
  if (reply && streamedReply && reply.startsWith(streamedReply) && reply.length > streamedReply.length) {
    emitDelta(reply.slice(streamedReply.length));
  } else if (reply && !emittedDelta) emitDelta(reply);

  // Only a successful model reply counts. Failed, retry, and degraded stored-data replies do not.
  const chargedReply = !!(reply && modelSucceeded && !degraded && !/couldn't reach the AI service/i.test(reply));
  if (paidRuns && reservedPaidRun && !chargedReply) {
    const { releaseAiReservation } = await import("./aiCreditLedger.js");
    await releaseAiReservation(input.user, "global_assistant");
    reservedPaidRun = false;
  }
  if (chargedReply) {
    if (paidRuns) {
      const { settleAiReservation, chargeAiRuns } = await import("./aiCreditLedger.js");
      const reserved = await settleAiReservation(input.user, "global_assistant");
      reservedPaidRun = false;
      if (!reserved && assistantWeight > 0) {
        await chargeAiRuns(input.user.id, assistantWeight, "global_assistant", `usage:${input.user.id}:global_assistant:${Date.now()}`);
      }
    }
    await recordAssistantChatUsage(input.user, "global-assistant", paidRuns ? assistantWeight : 1);
  }
  if (paidRuns && reservedPaidRun) {
    const { releaseAiReservation } = await import("./aiCreditLedger.js");
    await releaseAiReservation(input.user, "global_assistant");
    reservedPaidRun = false;
  }
  const usage = await assistantUsageSnapshot(input.user);
  const threadId = await threadReady;
  const saved = await saveTurn({
    ready,
    threadId,
    userId: input.user.id,
    route,
    userBody: message,
    reply,
    payload: {
      navigateTo,
      highlight,
      chips,
      choices,
      pendingAction: pendingAction ? { ...pendingAction, status: "pending" } : null,
      speaker,
      customerAction: customerActionPayload(facts),
    },
    unanswered,
  });

  throwIfAborted(stream?.signal);
  rememberAssistantConversationAliases(
    input.user.id,
    [clientConversationId, clientSentId ? null : "default", threadId],
    message,
    reply,
  );

  return {
    threadId,
    messageId: saved.messageId,
    reply,
    speaker,
    route,
    navigateTo,
    highlight,
    chips,
    choices,
    pendingAction,
    facts,
    reminder,
    migrationPending,
    beta: true,
    unanswered,
    usage,
    degraded,
    notice,
    partial,
    meta: assistantDebugMeta(input.user, modelProvider, modelName),
  };
}

export async function saveFeedback(user: User, body: Record<string, unknown>) {
  const rating = text(body.rating, 8);
  if (rating !== "up" && rating !== "down") throw new BillingError(400, "rating_required", "Send thumbs up or thumbs down.");
  const messageId = text(body.messageId ?? body.message_id, 80) || null;
  let question: string | null = text(body.question, 4000) || null;
  let reply: string | null = text(body.reply, 8000) || null;
  let threadId: string | null = text(body.threadId ?? body.thread_id, 80) || null;
  let route: string | null = text(body.route, 240) || null;
  if (messageId) {
    const found = await supabase
      .from("global_assistant_messages")
      .select("id,thread_id,user_id,body,route")
      .eq("id", messageId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (found.error) {
      if (missing(found.error)) return { saved: false, migrationPending: true };
      throw found.error;
    }
    if (!found.data) throw new BillingError(404, "not_found", "That assistant reply wasn't found.");
    reply = reply || text(found.data.body, 8000);
    threadId = threadId || String(found.data.thread_id);
    route = route || text(found.data.route, 240) || null;
    if (!question && threadId) {
      const prior = await supabase
        .from("global_assistant_messages")
        .select("body")
        .eq("thread_id", threadId)
        .eq("user_id", user.id)
        .eq("role", "user")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      question = text(prior.data?.body, 4000) || null;
    }
  }
  const saved = await supabase.from("global_assistant_feedback").insert({
    user_id: user.id,
    message_id: messageId,
    thread_id: threadId,
    rating,
    correction: text(body.correction ?? body.note, 2000) || null,
    question,
    reply,
    route,
  }).select("id").single();
  if (saved.error) {
    if (missing(saved.error)) return { saved: false, migrationPending: true };
    throw saved.error;
  }
  return { saved: true, id: String(saved.data.id), migrationPending: false };
}

export async function listKnowledge(status?: string | null) {
  const base = supabase.from("global_assistant_knowledge").select("*").order("created_at", { ascending: false }).limit(100);
  const filtered = status === "draft" || status === "approved" || status === "rejected" ? base.eq("status", status) : base;
  const { data, error } = await filtered;
  if (error) {
    if (missing(error)) return { entries: [], migrationPending: true };
    throw error;
  }
  return { entries: data ?? [], migrationPending: false };
}

export async function reviewKnowledge(adminId: string, id: string, body: Record<string, unknown>) {
  const status = text(body.status, 20);
  if (status !== "approved" && status !== "rejected" && status !== "draft") {
    throw new BillingError(400, "invalid_status", "Use approved, rejected, or draft.");
  }
  const patch: Record<string, unknown> = {
    status,
    reviewed_by: adminId,
    reviewed_at: new Date().toISOString(),
    review_note: text(body.reviewNote ?? body.review_note, 2000) || null,
    updated_at: new Date().toISOString(),
  };
  if (typeof body.title === "string") patch.title = text(body.title, 160);
  if (typeof body.body === "string") patch.body = text(body.body, 4000);
  const saved = await supabase.from("global_assistant_knowledge").update(patch).eq("id", id).select("*").maybeSingle();
  if (saved.error) {
    if (missing(saved.error)) return { entry: null, migrationPending: true };
    throw saved.error;
  }
  if (!saved.data) throw new BillingError(404, "not_found", "That knowledge entry wasn't found.");
  return { entry: saved.data, migrationPending: false };
}

async function confirmPendingReminder(user: User, actionId: string) {
  prunePendingReminders();
  const row = pendingReminders.get(actionId);
  if (!row || row.userId !== user.id) return null;
  pendingReminders.delete(actionId);
  const created = await createReminderRow(user.id, {
    title: row.title,
    body: row.body,
    dueAt: row.dueAt,
    entityType: row.entityType,
    actionRoute: row.actionRoute,
  });
  if (!created.reminder) {
    pendingReminders.set(actionId, { ...row, expiresAt: Date.now() + REMINDER_PENDING_MS });
    throw new BillingError(503, "reminders_unavailable", "Reminders aren't ready on this account yet.");
  }
  return {
    ok: true,
    kind: "create_reminder",
    reply: `Saved. I'll remind you ${formatReminderWhen(new Date(created.reminder.dueAt))} to ${created.reminder.title}.`,
    reminder: created.reminder,
  };
}

function cancelPendingReminder(user: User, actionId: string) {
  prunePendingReminders();
  const row = pendingReminders.get(actionId);
  if (!row || row.userId !== user.id) return null;
  pendingReminders.delete(actionId);
  return { ok: true, cancelled: true, kind: "create_reminder" };
}

export async function confirmGlobalAssistantAction(
  user: User,
  actionId: string,
  stableId: string | null,
  meta: { ip: string | null; userAgent: string | null },
) {
  const reminder = await confirmPendingReminder(user, actionId);
  if (reminder) return reminder;
  const customer = await confirmCustomerAction(user, actionId);
  if (customer) return customer;
  const resolved = await stableIdForAssistantAction(user, actionId, stableId);
  if (!resolved) throw new BillingError(403, "stable_required", "Choose a stable you belong to.");
  return confirmGlobalAnnaAction(user, resolved, actionId, meta);
}

export async function cancelGlobalAssistantAction(user: User, actionId: string, stableId: string | null) {
  const reminder = cancelPendingReminder(user, actionId);
  if (reminder) return reminder;
  const customer = await cancelCustomerAction(user, actionId);
  if (customer) return customer;
  const resolved = await stableIdForAssistantAction(user, actionId, stableId);
  if (!resolved) throw new BillingError(403, "stable_required", "Choose a stable you belong to.");
  return cancelGlobalAnnaAction(user, resolved, actionId);
}

export async function confirmGlobalAnnaAction(user: User, stableId: string, actionId: string, meta: { ip: string | null; userAgent: string | null }) {
  const member = await membership(user.id, stableId);
  if (!member || (member.role !== "owner" && member.role !== "manager")) {
    throw new BillingError(403, "stable_access_denied", "Only this stable's owner or managers can confirm that card.");
  }
  await requirePaidFeatureConsent(user, "barn_assistant", stableId);
  return confirmAssistantAction(stableId, user.id, actionId, meta);
}

export async function cancelGlobalAnnaAction(user: User, stableId: string, actionId: string) {
  const member = await membership(user.id, stableId);
  if (!member || (member.role !== "owner" && member.role !== "manager")) {
    throw new BillingError(403, "stable_access_denied", "Only this stable's owner or managers can cancel that card.");
  }
  return cancelAssistantAction(stableId, user.id, actionId);
}
