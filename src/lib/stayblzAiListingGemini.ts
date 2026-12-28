/**
 * Fast Gemini draft for Marketplace listings and Feed updates.
 * Thinking is off so a Feed tap stays inside the website timeout.
 * Tests stay offline unless GEMINI_API_KEY is set.
 */

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = "gemini-3.8-flash";

type Row = Record<string, unknown>;

export type ListingGeminiDraft = {
  json: Row;
  inputTokens: number;
  outputTokens: number;
  model: string;
};

function envValue(name: string) {
  const value = (process.env[name] ?? "").trim();
  return value || null;
}

export function listingGeminiKey() {
  return envValue("GEMINI_API_KEY");
}

export function listingGeminiModel() {
  return envValue("GEMINI_LISTING_MODEL") ?? envValue("GEMINI_MODEL") ?? DEFAULT_GEMINI_MODEL;
}

function geminiTexts(body: Row) {
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  const texts: string[] = [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as Row).content : null;
    const parts = content && typeof content === "object" && Array.isArray((content as Row).parts) ? ((content as Row).parts as unknown[]) : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const row = part as Row;
      if (row.thought === true) continue;
      if (typeof row.text === "string" && row.text.trim()) texts.push(row.text);
    }
  }
  return texts;
}

function parseJson(raw: string): Row | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Row;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      return parsed as Row;
    } catch {
      return null;
    }
  }
}

async function postGemini(model: string, key: string, prompt: string, facts: unknown, timeoutMs: number, thinking: boolean) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, timeoutMs));
  try {
    const generationConfig: Row = {
      maxOutputTokens: 1024,
      temperature: 0.2,
      responseMimeType: "application/json",
    };
    if (thinking) generationConfig.thinkingConfig = { thinkingBudget: 0 };
    const response = await fetch(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key,
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${prompt}\n\nFacts:\n${JSON.stringify(facts)}` }] }],
        generationConfig,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as Row;
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function draftListingWithGemini(
  instructions: string,
  facts: unknown,
  timeoutMs: number,
): Promise<ListingGeminiDraft | null> {
  const key = listingGeminiKey();
  if (!key) return null;
  const models = [listingGeminiModel(), GEMINI_FALLBACK_MODEL].filter((model, index, list) => list.indexOf(model) === index);
  const started = Date.now();
  for (const model of models) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining < 50) break;
    let attempt = await postGemini(model, key, instructions, facts, remaining, true);
    if (attempt.status === 400) {
      const retryLeft = timeoutMs - (Date.now() - started);
      if (retryLeft >= 50) attempt = await postGemini(model, key, instructions, facts, retryLeft, false);
    }
    if (attempt.status === 404) continue;
    if (attempt.status !== 200) return null;
    const raw = geminiTexts(attempt.body).join("\n");
    const json = parseJson(raw);
    if (!json) return null;
    const usage = attempt.body.usageMetadata && typeof attempt.body.usageMetadata === "object" ? (attempt.body.usageMetadata as Row) : {};
    return {
      json,
      inputTokens: Math.max(0, Number(usage.promptTokenCount ?? 0) || 0),
      outputTokens: Math.max(0, Number(usage.candidatesTokenCount ?? 0) || 0),
      model,
    };
  }
  return null;
}
