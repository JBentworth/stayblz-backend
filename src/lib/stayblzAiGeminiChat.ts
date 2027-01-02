/**
 * Reusable Gemini Flash client for Stayblz AI.
 * Loop 1 wires this into globalAssistant chat. Loop 2 can call the same
 * helper from stayblzAiEngine workflows and Barn Office / Anna.
 * Uses generateContent / streamGenerateContent. The key stays in x-goog-api-key.
 * Tests stay offline unless a test sets GEMINI_API_KEY and mocks fetch.
 */
import { assistantWebSearchEnabled, geminiAssistantConnection, geminiFlashConnection, routeGeminiTier, type GeminiRoute } from "./stayblzAiEngine";
import { noteAiProviderHttp, noteAiProviderOutcome } from "./aiProviderOutcomes";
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

export type GeminiGroundingSource = { title: string; url: string };

function httpsUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function isVertexRedirect(url: string) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "vertexaisearch.cloud.google.com" || host.endsWith(".vertexaisearch.cloud.google.com");
  } catch {
    return /vertexaisearch/i.test(url);
  }
}

function domainFromTitle(title: unknown) {
  if (typeof title !== "string") return null;
  const folded = title.trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").split("/")[0] ?? "";
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(folded)) return null;
  return folded.toLowerCase();
}

function publicSourceUrl(url: string, title: unknown) {
  if (!isVertexRedirect(url)) return url;
  const domain = domainFromTitle(title);
  return domain ? `https://${domain}` : null;
}

function sourceHost(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

function normalizeSourceUrl(url: string) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    let href = parsed.toString();
    if (parsed.pathname !== "/" && href.endsWith("/")) href = href.slice(0, -1);
    return href;
  } catch {
    return url;
  }
}

const SOURCE_HOST_TITLES: Record<string, string> = {
  "coolmore.com": "Coolmore",
  "bloodhorse.com": "BloodHorse",
  "spendthriftfarm.com": "Spendthrift",
  "spendthrift.com": "Spendthrift",
  "santa-anita.com": "Santa Anita",
  "drf.com": "DRF",
  "equibase.com": "Equibase",
  "twinspires.com": "TwinSpires",
  "brisnet.com": "BRISNET",
};

function readableHostTitle(url: string) {
  const host = sourceHost(url);
  if (!host) return "Source";
  if (SOURCE_HOST_TITLES[host]) return SOURCE_HOST_TITLES[host];
  const stem = host.split(".")[0] ?? host;
  return stem
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim() || "Source";
}

function isBareDomainTitle(title: string, url: string) {
  const host = sourceHost(url);
  const folded = title.toLowerCase().replace(/^www\./, "").replace(/\/+$/, "").trim();
  if (!folded) return true;
  if (folded === host) return true;
  const stem = host.split(".")[0] ?? "";
  if (folded === stem) return true;
  if (stem.startsWith(folded) && folded.length >= 4) return true;
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(folded);
}

function sourceTitle(value: unknown, url: string) {
  const title = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 120).replace(/[\[\]]/g, "") : "";
  if (title && !isBareDomainTitle(title, url)) return title;
  return readableHostTitle(url);
}

function titleScore(title: string, url: string) {
  if (!title) return 0;
  if (title === readableHostTitle(url)) return 1;
  return isBareDomainTitle(title, url) ? 0 : 2;
}

function preferSource(current: GeminiGroundingSource | undefined, next: GeminiGroundingSource) {
  if (!current) return next;
  if (titleScore(current.title, current.url) === 0 && titleScore(next.title, next.url) > 0) return next;
  return current;
}

export function dedupeGeminiGroundingSources(sources: GeminiGroundingSource[]) {
  const byUrl = new Map<string, GeminiGroundingSource>();
  for (const row of sources) {
    const url = httpsUrl(row.url);
    if (!url) continue;
    const key = normalizeSourceUrl(url);
    const title = sourceTitle(row.title, url);
    byUrl.set(key, preferSource(byUrl.get(key), { title, url: byUrl.get(key)?.url ?? url }));
  }
  const byDomain = new Map<string, GeminiGroundingSource>();
  for (const row of byUrl.values()) {
    const domain = sourceHost(row.url) || normalizeSourceUrl(row.url);
    byDomain.set(domain, preferSource(byDomain.get(domain), row));
  }
  return [...byDomain.values()];
}

function groundingChunksFrom(meta: unknown) {
  if (!meta || typeof meta !== "object") return [] as unknown[];
  const chunks = (meta as Row).groundingChunks;
  return Array.isArray(chunks) ? chunks : [];
}

export function geminiGroundingSources(body: unknown): GeminiGroundingSource[] {
  if (!body || typeof body !== "object") return [];
  const record = body as Row;
  const candidates = Array.isArray(record.candidates) ? (record.candidates as unknown[]) : [];
  const sources: GeminiGroundingSource[] = [];
  const takeMeta = (meta: unknown) => {
    for (const chunk of groundingChunksFrom(meta)) {
      if (!chunk || typeof chunk !== "object") continue;
      const row = chunk as Row;
      const web = row.web && typeof row.web === "object" ? (row.web as Row) : row;
      const rawUrl = httpsUrl(web.uri ?? web.url ?? row.uri ?? row.url);
      if (!rawUrl) continue;
      const url = publicSourceUrl(rawUrl, web.title ?? row.title);
      if (!url) continue;
      sources.push({ title: sourceTitle(web.title ?? row.title, url), url });
    }
  };
  takeMeta(record.groundingMetadata);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    takeMeta((candidate as Row).groundingMetadata);
  }
  return dedupeGeminiGroundingSources(sources);
}

export function mergeGeminiGroundingSources(current: GeminiGroundingSource[], next: GeminiGroundingSource[]) {
  return dedupeGeminiGroundingSources([...current, ...next]);
}

export function formatGeminiSourcesLine(sources: GeminiGroundingSource[]) {
  const clean = dedupeGeminiGroundingSources(sources);
  if (!clean.length) return "";
  return `Sources: ${clean.map((row) => `[${row.title}](${row.url})`).join(", ")}`;
}

export function appendGeminiSources(reply: string, sources: GeminiGroundingSource[]) {
  const clean = dedupeGeminiGroundingSources(sources);
  const missing = clean.filter((row) => row.url && !reply.includes(row.url));
  if (!missing.length) return reply;
  const line = formatGeminiSourcesLine(missing);
  return line ? `${reply.trim()}\n\n${line}` : reply;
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
  if (!search) generationConfig.thinkingConfig = geminiChatThinkingConfig(input.model);
  const body: Row = {
    contents,
    generationConfig,
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (search) body.tools = [{ google_search: {} }];
  return body;
}

export function geminiChatThinkingConfig(model?: string) {
  if (/gemini-3/i.test(model ?? "")) return { thinkingLevel: "minimal" };
  return { thinkingBudget: 0 };
}

function geminiThinkingFallbacks(model: string, current: unknown) {
  const started = current && typeof current === "object" ? (current as Row) : geminiChatThinkingConfig(model);
  const secondary = "thinkingLevel" in started ? { thinkingBudget: 0 } : { thinkingLevel: "minimal" };
  return [secondary, null] as Array<Row | null>;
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
  onSources?: (sources: GeminiGroundingSource[]) => void,
) {
  const reader = response.body?.getReader?.();
  let sources: GeminiGroundingSource[] = [];
  const takeSources = (body: unknown) => {
    sources = mergeGeminiGroundingSources(sources, geminiGroundingSources(body));
    if (sources.length) onSources?.(sources);
  };
  if (!reader) {
    const body = ((await response.json?.()) ?? {}) as Row;
    takeSources(body);
    const raw = geminiTexts(body).join("");
    if (raw) onContent(raw);
    return { raw, sources };
  }
  const decoder = new TextDecoder();
  let pending = "";
  let content = "";
  const takeLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const parsed = JSON.parse(data) as Row;
      takeSources(parsed);
      const piece = geminiTexts(parsed).join("");
      if (!piece) return;
      content += piece;
      onContent(content);
    } catch {
      // A partial SSE line is ignored until the next chunk completes it.
    }
  };
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) takeLine(line);
    }
    if (pending.trim()) takeLine(pending);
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
  return { raw: content, sources };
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
}): Promise<{ ok: true; raw: string; model: string; status: number; inputTokens: number; outputTokens: number; search: boolean; tier: number; sources: GeminiGroundingSource[] } | { ok: false; status?: number; retryable: boolean; model: string }> {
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
      for (const fallback of geminiThinkingFallbacks(model, (body.generationConfig as Row).thinkingConfig)) {
        const retryBody = { ...body, generationConfig: { ...(body.generationConfig as Row) } };
        if (fallback) (retryBody.generationConfig as Row).thinkingConfig = fallback;
        else delete (retryBody.generationConfig as Row).thinkingConfig;
        response = await postGemini(model, connection.apiKey, retryBody, input.stream === true, input.signal);
        if (response.status !== 400) break;
      }
    }
    if (response.status === 404 && model !== GEMINI_NOT_FOUND_FALLBACK) continue;
    if (!response.ok) {
      noteAiProviderHttp("gemini", response.status);
      return { ok: false, status: response.status, retryable: response.status === 429 || response.status >= 500, model };
    }
    noteAiProviderHttp("gemini", response.status);
    let raw = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let sources: GeminiGroundingSource[] = [];
    if (input.stream) {
      const streamed = await readGeminiGenerateStream(response, (full) => input.onDeltaContent?.(full), input.signal);
      raw = streamed.raw;
      sources = streamed.sources;
    } else {
      const payload = (await response.json()) as Row;
      raw = geminiTexts(payload).join("\n");
      sources = geminiGroundingSources(payload);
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
    return { ok: true, raw, model, status: response.status, inputTokens, outputTokens, search, tier: route.tier, sources };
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
  const search = input.search === true || route.search;
  return callGeminiFlash({ ...input, route: { ...route, search }, search, json: search !== true, feature: "global_assistant" });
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
  const allowed = new Set(["barn_copilot", "sale_hip_analyze", "stallion_match", "race_briefing", "invoice_draft", "listing_writer", "claiming_value", "global_assistant"]);
  if (!input.feature || !allowed.has(input.feature)) return;
  // Chat quota is recorded once by the assistant after a successful reply.
  if (input.feature === "global_assistant") return;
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
