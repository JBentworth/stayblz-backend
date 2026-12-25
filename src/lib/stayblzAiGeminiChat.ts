/**
 * Reusable Gemini Flash client for Stayblz AI.
 * Loop 1 wires this into globalAssistant chat. Loop 2 can call the same
 * helper from stayblzAiEngine workflows and Barn Office / Anna.
 * Uses generateContent / streamGenerateContent. The key stays in x-goog-api-key.
 * Tests stay offline unless a test sets GEMINI_API_KEY and mocks fetch.
 */
import { assistantWebSearchEnabled, geminiAssistantConnection, geminiFlashConnection, routeGeminiTier, type GeminiRoute } from "./stayblzAiEngine";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import type { AssistantImageAttachment } from "./globalAssistantVision";
import type { AssistantChatTurn } from "./globalAssistantMemory";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";

type Row = Record<string, unknown>;

export type GeminiChatMessage = {
  role: "system" | "user" | "assistant";
  content: unknown;
};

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
      if (typeof row.text === "string" && row.text) texts.push(row.text);
    }
  }
  return texts;
}

function dataUrlParts(dataUrl: string) {
  const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) return null;
  const mime = (match[1] ?? "image/jpeg").toLowerCase().replace("image/jpg", "image/jpeg");
  return { mimeType: mime, data: (match[2] ?? "").replace(/\s+/g, "") };
}

function textFromContent(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      const row = item as Row;
      return typeof row.text === "string" ? row.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function imagePartsFromContent(content: unknown, attachments: AssistantImageAttachment[]) {
  const parts: Row[] = [];
  const seen = new Set<string>();
  const add = (dataUrl: string) => {
    const parsed = dataUrlParts(dataUrl);
    if (!parsed || seen.has(parsed.data)) return;
    seen.add(parsed.data);
    parts.push({ inlineData: parsed });
  };
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const row = item as Row;
      const image = row.image_url && typeof row.image_url === "object" ? (row.image_url as Row) : null;
      if (typeof image?.url === "string") add(image.url);
    }
  }
  for (const attachment of attachments) add(attachment.dataUrl);
  return parts;
}

export function geminiChatBody(input: {
  messages: GeminiChatMessage[];
  attachments?: AssistantImageAttachment[];
  spoken?: boolean;
  search?: boolean;
  model?: string;
}) {
  const attachments = input.attachments ?? [];
  const system = input.messages.filter((row) => row.role === "system").map((row) => textFromContent(row.content)).filter(Boolean).join("\n");
  const contents: Row[] = [];
  const turns = input.messages.filter((row) => row.role !== "system");
  turns.forEach((row, index) => {
    const last = index === turns.length - 1;
    const text = textFromContent(row.content);
    const parts: Row[] = [];
    if (text) parts.push({ text });
    if (last && row.role === "user") parts.push(...imagePartsFromContent(row.content, attachments));
    if (!parts.length) return;
    contents.push({ role: row.role === "assistant" ? "model" : "user", parts });
  });
  const search = input.search === true;
  const generationConfig: Row = {
    temperature: input.spoken ? 0.3 : 0.4,
    maxOutputTokens: input.spoken ? 320 : 4096,
  };
  if (!search) generationConfig.responseMimeType = "application/json";
  if (/flash/i.test(input.model ?? "")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const body: Row = {
    contents,
    generationConfig,
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (search) body.tools = [{ google_search: {} }];
  return body;
}

function geminiUrl(model: string, stream: boolean) {
  const method = stream ? "streamGenerateContent" : "generateContent";
  const url = new URL(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:${method}`);
  if (stream) url.searchParams.set("alt", "sse");
  return url.toString();
}

export async function readGeminiGenerateStream(
  response: { body?: ReadableStream<Uint8Array> | null; json?: () => Promise<unknown> },
  onContent: (full: string) => void,
  signal?: AbortSignal,
) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const body = ((await response.json?.()) ?? {}) as Row;
    const raw = geminiTexts(body).join("");
    if (raw) onContent(raw);
    return raw;
  }
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const piece = geminiTexts(JSON.parse(data) as Row).join("");
          if (!piece) continue;
          content += piece;
          onContent(content);
        } catch {
          // A partial SSE line is ignored until the next chunk completes it.
        }
      }
    }
    const tail = pending.trim();
    if (tail.startsWith("data:")) {
      try {
        const piece = geminiTexts(JSON.parse(tail.slice(5).trim()) as Row).join("");
        if (piece) {
          content += piece;
          onContent(content);
        }
      } catch {
        // The last incomplete event is dropped.
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader is already released after cancel.
    }
  }
  return content;
}

async function postGemini(model: string, key: string, body: Row, stream: boolean, signal: AbortSignal) {
  return fetch(geminiUrl(model, stream), {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
      "User-Agent": "StayblzGlobalAssistant/1.0",
    },
    body: JSON.stringify(body),
  });
}

export async function callGeminiFlash(input: {
  messages: GeminiChatMessage[];
  attachments?: AssistantImageAttachment[];
  spoken?: boolean;
  stream?: boolean;
  signal: AbortSignal;
  onDeltaContent?: (full: string) => void;
  search?: boolean;
  json?: boolean;
  route?: GeminiRoute;
  message?: string;
  feature?: string;
  userId?: string;
}): Promise<{ ok: true; raw: string; model: string; status: number; inputTokens: number; outputTokens: number; search: boolean; tier: number } | { ok: false; status?: number; retryable: boolean; model: string }> {
  const connection = geminiFlashConnection();
  if (!connection) return { ok: false, retryable: false, model: "none" };
  const route = input.route ?? routeGeminiTier({
    message: input.message ?? "",
    feature: input.feature,
    hasImages: (input.attachments ?? []).length > 0,
  });
  const search = (input.search === true || route.search) && assistantWebSearchEnabled();
  const models = [route.model, connection.model, "gemini-3.8-flash", GEMINI_NOT_FOUND_FALLBACK].filter((model, index, list) => list.indexOf(model) === index);
  for (const model of models) {
    const body = geminiChatBody({
      messages: input.messages,
      attachments: input.attachments,
      spoken: input.spoken,
      search,
      model,
    });
    if (input.json === true && !search) {
      (body.generationConfig as Row).responseMimeType = "application/json";
    }
    let response = await postGemini(model, connection.apiKey, body, input.stream === true, input.signal);
    if (response.status === 400 && body.generationConfig && typeof body.generationConfig === "object" && "thinkingConfig" in (body.generationConfig as Row)) {
      const retryBody = { ...body, generationConfig: { ...(body.generationConfig as Row) } };
      delete (retryBody.generationConfig as Row).thinkingConfig;
      response = await postGemini(model, connection.apiKey, retryBody, input.stream === true, input.signal);
    }
    if (response.status === 404 && model !== GEMINI_NOT_FOUND_FALLBACK) continue;
    if (!response.ok) {
      return { ok: false, status: response.status, retryable: response.status === 429 || response.status >= 500, model };
    }
    let raw = "";
    let inputTokens = 0;
    let outputTokens = 0;
    if (input.stream) {
      raw = await readGeminiGenerateStream(response, (full) => input.onDeltaContent?.(full), input.signal);
    } else {
      const payload = (await response.json()) as Row;
      raw = geminiTexts(payload).join("\n");
      const usage = payload.usageMetadata && typeof payload.usageMetadata === "object" ? (payload.usageMetadata as Row) : {};
      inputTokens = Math.max(0, Number(usage.promptTokenCount ?? 0) || 0);
      outputTokens = Math.max(0, Number(usage.candidatesTokenCount ?? 0) || 0);
    }
    if (!raw.trim()) return { ok: false, status: response.status, retryable: false, model };
    await recordGeminiUsage({
      userId: input.userId,
      feature: input.feature,
      model: `${model}|t${route.tier}|gs${search ? 1 : 0}`.slice(0, 80),
      inputTokens,
      outputTokens,
      search,
      tier: route.tier,
    });
    return { ok: true, raw, model, status: response.status, inputTokens, outputTokens, search, tier: route.tier };
  }
  return { ok: false, status: 404, retryable: false, model: connection.model };
}

/** Loop 1 chat entry. Uses the shared Flash client after the Gemini chat switch. */
export async function callGeminiAssistant(input: {
  messages: GeminiChatMessage[];
  attachments?: AssistantImageAttachment[];
  spoken?: boolean;
  stream?: boolean;
  signal: AbortSignal;
  onDeltaContent?: (full: string) => void;
  search?: boolean;
  message?: string;
  userId?: string;
  liveVision?: boolean;
}) {
  if (!geminiAssistantConnection()) return { ok: false as const, retryable: false, model: "none" };
  const route = routeGeminiTier({
    message: input.message ?? "",
    hasImages: (input.attachments ?? []).length > 0,
    liveVision: input.liveVision,
  });
  return callGeminiFlash({ ...input, route, search: route.search, json: route.search !== true, feature: "global_assistant" });
}

async function recordGeminiUsage(input: {
  userId?: string;
  feature?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  search: boolean;
  tier: number;
}) {
  console.info(`[stayblz-ai] gemini tier=${input.tier} model=${input.model} input=${input.inputTokens} output=${input.outputTokens} search=${input.search ? 1 : 0}`);
  if (!input.userId) return;
  const allowed = new Set(["barn_copilot", "sale_hip_analyze", "stallion_match", "race_briefing", "invoice_draft", "listing_writer", "claiming_value"]);
  if (!input.feature || !allowed.has(input.feature)) return;
  const { error } = await supabase.from("stayblz_ai_usage_logs").insert({
    user_id: input.userId,
    feature: input.feature,
    credits_used: 1,
    overage_cents: 0,
    input_tokens: input.inputTokens,
    output_tokens: input.outputTokens,
    model: input.model,
    status: "succeeded",
  });
  if (error && !schemaMissing(error)) {
    console.warn("[stayblz-ai] gemini usage log skipped");
  }
}

export function geminiHistoryTurns(history: AssistantChatTurn[]) {
  return history.map((turn) => ({ role: turn.role, content: turn.content }));
}
