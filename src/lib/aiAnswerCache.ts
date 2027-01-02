/**
 * Short-lived reuse of identical Stayblz AI answers.
 * Only purely public answers are stored: no account horses/stallions/barn,
 * no conversation history, and no attachments. Keys include userId and stableId
 * so two members never share a cached reply.
 * Stakes windows stay fresh for 30 minutes. Stallion comparisons stay for 6 hours.
 * Race briefings use their own per-race cache.
 */

export const STAKES_ANSWER_TTL_MS = 30 * 60_000;
export const STALLION_COMPARISON_TTL_MS = 6 * 60 * 60_000;

type CacheRow = { at: number; ttl: number; reply: string };

const answers = new Map<string, CacheRow>();

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function assistantAnswerCacheKey(
  kind: "stakes" | "stallion",
  message: string,
  windowKey = "",
  userId = "",
  stableId = "",
) {
  return `${userId}|${stableId}|${kind}|${windowKey}|${fold(message).slice(0, 240)}`;
}

export function assistantAnswerIsPublicCacheable(input: {
  historyLength: number;
  followUp: boolean;
  attachmentCount: number;
  liveVision?: boolean;
  accountHorseCount: number;
  accountStallionCount: number;
  ownedStallionCount: number;
  barnPresent?: boolean;
  stableId?: string | null;
}) {
  if (input.followUp || input.historyLength > 0 || input.attachmentCount > 0 || input.liveVision) return false;
  if (input.accountHorseCount > 0 || input.accountStallionCount > 0 || input.ownedStallionCount > 0) return false;
  if (input.barnPresent || input.stableId) return false;
  return true;
}

export function readAssistantAnswerCache(key: string, now = Date.now()) {
  const row = answers.get(key);
  if (!row) return null;
  if (now - row.at >= row.ttl) {
    answers.delete(key);
    return null;
  }
  return row.reply;
}

export function writeAssistantAnswerCache(key: string, reply: string, ttl: number, now = Date.now()) {
  const text = reply.trim();
  if (!key || !text) return;
  answers.set(key, { at: now, ttl, reply: text });
}

export function clearAssistantAnswerCache() {
  answers.clear();
}

export function assistantAnswerCacheSize() {
  return answers.size;
}
