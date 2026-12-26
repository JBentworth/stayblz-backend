/**
 * Bounded in-memory conversation turns for the global Stayblz assistant.
 * Used when assistant_messages tables are missing or empty. pm2 stays fork
 * mode with 1 instance, so this process-local buffer is enough.
 */

export type AssistantChatTurn = { role: "user" | "assistant"; content: string };

export const ASSISTANT_MEMORY_MAX_MESSAGES = 12;
export const ASSISTANT_MEMORY_MAX_CHARS = 4000;
export const ASSISTANT_MEMORY_TTL_MS = 2 * 60 * 60_000;
export const ASSISTANT_MEMORY_MAX_CONVERSATIONS = 500;

type Slot = { turns: AssistantChatTurn[]; updatedAt: number };

const slots = new Map<string, Slot>();
let nowFn = () => Date.now();

function now() {
  return nowFn();
}

function clip(value: unknown, max = ASSISTANT_MEMORY_MAX_CHARS) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

export function assistantConversationId(raw: unknown) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 80);
  return trimmed || null;
}

export function assistantConversationKey(userId: string, conversationId?: string | null) {
  return `${userId}:${assistantConversationId(conversationId) ?? "default"}`;
}

function pruneExpired(at: number) {
  for (const [key, slot] of slots) {
    if (at - slot.updatedAt > ASSISTANT_MEMORY_TTL_MS) slots.delete(key);
  }
}

function touch(key: string, slot: Slot) {
  slots.delete(key);
  slots.set(key, slot);
  while (slots.size > ASSISTANT_MEMORY_MAX_CONVERSATIONS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

function capTurns(turns: AssistantChatTurn[]) {
  return turns.slice(-ASSISTANT_MEMORY_MAX_MESSAGES);
}

export function sanitizeAssistantHistory(raw: unknown, currentMessage?: string): AssistantChatTurn[] {
  if (!Array.isArray(raw)) return [];
  const turns: AssistantChatTurn[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const role = row.role === "assistant" ? "assistant" : row.role === "user" ? "user" : null;
    if (!role) continue;
    const content = clip(row.content ?? row.body ?? row.text);
    if (!content) continue;
    turns.push({ role, content });
  }
  let capped = capTurns(turns);
  const current = clip(currentMessage);
  const last = capped[capped.length - 1];
  if (current && last?.role === "user" && last.content === current) capped = capped.slice(0, -1);
  return capped;
}

export function historyFromStoredTurns(rows: { role: string; body?: string; content?: string }[]) {
  return sanitizeAssistantHistory(
    rows.map((row) => ({ role: row.role, content: row.content ?? row.body ?? "" })),
  );
}

export function readAssistantConversation(userId: string, conversationId?: string | null): AssistantChatTurn[] {
  const at = now();
  pruneExpired(at);
  const key = assistantConversationKey(userId, conversationId);
  const slot = slots.get(key);
  if (!slot) return [];
  if (at - slot.updatedAt > ASSISTANT_MEMORY_TTL_MS) {
    slots.delete(key);
    return [];
  }
  touch(key, slot);
  return slot.turns.map((turn) => ({ ...turn }));
}

export function rememberAssistantConversation(
  userId: string,
  conversationId: string | null | undefined,
  userMessage: string,
  reply: string,
) {
  const user = clip(userMessage);
  const assistant = clip(reply);
  if (!userId || !user || !assistant) return;
  const at = now();
  pruneExpired(at);
  const key = assistantConversationKey(userId, conversationId);
  const prior = slots.get(key)?.turns ?? [];
  const turns = capTurns([...prior, { role: "user", content: user }, { role: "assistant", content: assistant }]);
  touch(key, { turns, updatedAt: at });
}

export function rememberAssistantConversationAliases(
  userId: string,
  conversationIds: Array<string | null | undefined>,
  userMessage: string,
  reply: string,
) {
  const seen = new Set<string>();
  for (const conversationId of conversationIds) {
    const key = assistantConversationKey(userId, conversationId);
    if (seen.has(key)) continue;
    seen.add(key);
    rememberAssistantConversation(userId, conversationId, userMessage, reply);
  }
}

export function assistantConversationCount() {
  pruneExpired(now());
  return slots.size;
}

export function resetAssistantConversationMemory() {
  slots.clear();
}

export function setAssistantConversationNowForTests(next: (() => number) | null) {
  nowFn = next ?? (() => Date.now());
}

export function isAssistantFollowUp(message: string) {
  const text = clip(message, 400);
  if (!text) return false;
  if (/\b(open|go to|take me|walk me|remind(?:er| me)?|who owes|how do i|how can i|how to|where do i)\b/i.test(text)) return false;
  if (/\b(equibase|sire ids?|claiming race|nomination payment|barn office|stayblz data|formfav)\b/i.test(text)) return false;
  if (/\b(when|what time).{0,40}\b(run|runs|race|entered)\b/i.test(text)) return false;
  if (/\b(it|that|those|they|them|this|those ones|the same)\b/i.test(text)) return true;
  if (/^(how many|how much|how often|and\b|what about)\b/i.test(text)) return true;
  return false;
}
