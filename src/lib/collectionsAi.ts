/**
 * Collections writing help. Reuses ANTHROPIC_API_KEY, the same key stallion writing already reads.
 * Without that key the factual draft is returned unchanged. Tests never call Anthropic.
 * The model may only rephrase a draft the server already filled. If a dollar amount is missing
 * or a new dollar amount appears, the model's text is thrown away.
 */
import Anthropic from "@anthropic-ai/sdk";

const MODEL = process.env.COLLECTIONS_AI_MODEL || "claude-haiku-5-5";
const LIMIT = 20;
const WINDOW_MS = 60 * 60_000;

const hits = new Map<string, number[]>();

export function collectionsAiAvailable() {
  return !!process.env.ANTHROPIC_API_KEY && (process.env.NODE_ENV !== "test" || process.env.COLLECTIONS_AI_IN_TESTS === "1");
}

/** True when this stable still has room. A refusal is a rate limit, not a model error. */
export function allowCollectionsAi(stableId: string, now = Date.now()) {
  const recent = (hits.get(stableId) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= LIMIT) {
    hits.set(stableId, recent);
    return false;
  }
  recent.push(now);
  hits.set(stableId, recent);
  return true;
}

export function resetCollectionsAiLimits() {
  hits.clear();
}

let client: Anthropic | null = null;
const api = () => (client ??= new Anthropic({ maxRetries: 1 }));

async function anthropicComplete(prompt: string) {
  const message = await api().messages.create({
    model: MODEL,
    max_tokens: 500,
    messages: [{ role: "user", content: prompt }],
  });
  const block = message.content.find((part) => part.type === "text");
  return block && block.type === "text" ? block.text.trim() : "";
}

const DOLLARS = /\$\d[\d,]*(?:\.\d{2})?/g;

/** Keep the model's words only when every allowed amount is still there and no new amount was added. */
export function acceptRewrite(draft: string, rewrite: string, allowed: string[]) {
  const text = rewrite.trim();
  if (!text || text.length > 2000) return draft;
  if (!allowed.every((amount) => text.includes(amount))) return draft;
  const extras = text.match(DOLLARS) ?? [];
  if (extras.some((amount) => !allowed.includes(amount))) return draft;
  return text;
}

export async function rewriteCollections(input: {
  stableId: string;
  draft: string;
  allowedAmounts: string[];
  instruction: string;
  complete?: (prompt: string) => Promise<string>;
}) {
  if (!allowCollectionsAi(input.stableId)) {
    const error = new Error("Collections help is busy. Try again in an hour.");
    (error as Error & { code: string }).code = "rate_limited";
    throw error;
  }
  const complete = input.complete ?? (collectionsAiAvailable() ? anthropicComplete : null);
  if (!complete) return { text: input.draft, usedModel: false };
  const prompt = [
    input.instruction,
    "Use only the amounts already in the draft. Do not add a fee, a late charge, a phone number, or an email address.",
    "Draft:",
    input.draft,
  ].join("\n");
  try {
    const rewrite = await complete(prompt);
    const text = acceptRewrite(input.draft, rewrite, input.allowedAmounts);
    return { text, usedModel: text !== input.draft };
  } catch (error) {
    if ((error as { code?: string }).code === "rate_limited") throw error;
    console.error("[collections] writing help failed");
    return { text: input.draft, usedModel: false };
  }
}
