/**
 * Non-blocking Gemini and xAI spend meter.
 * FEATURE_AI_SPEND_METERING must be exactly "on". Off means this file never wraps fetch
 * and never writes. A meter failure never slows or fails the caller.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response as ExpressResponse } from "express";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { runAsBackground } from "./dbGate";
import { estimateAiCostUsd, normalizeModelId, type AiPriceProvider } from "./aiProviderPrices";
import { noteStayblzAiProvider, outcomeFromHttp } from "./stayblzAiProviderStatus";

export type AiSpendFeatureContext = {
  feature?: string;
  userId?: string | null;
  workspaceId?: string | null;
};

export type AiSpendEvent = {
  createdAt: string;
  provider: AiPriceProvider;
  model: string;
  feature: string;
  userId: string | null;
  workspaceId: string | null;
  inputTokens: number;
  outputTokens: number;
  groundingCalls: number;
  searchCalls: number;
  ttsCharacters: number;
  ttsSeconds: number;
  estimatedUsd: number;
  httpStatus: number | null;
  ok: boolean;
  priceKnown: boolean;
};

type Row = Record<string, unknown>;

const requestStore = new AsyncLocalStorage<Request>();
const jobStore = new AsyncLocalStorage<AiSpendFeatureContext>();
const MEMORY_CAP = 5_000;
const BATCH_SIZE = 20;
const FLUSH_MS = 200;

const memoryEvents: AiSpendEvent[] = [];
const pending: AiSpendEvent[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let flushing: Promise<void> | null = null;
let installed = false;
let originalFetch: typeof fetch | null = null;
let writeImpl: ((rows: AiSpendEvent[]) => Promise<void>) | null = null;
let observeDelayMs = 0;

export function aiSpendMeteringOn() {
  return (process.env.FEATURE_AI_SPEND_METERING ?? "").trim() === "on";
}

export function aiSpendRequestContext(req: Request, _res: ExpressResponse, next: NextFunction) {
  if (!aiSpendMeteringOn()) return next();
  installAiSpendMetering();
  requestStore.run(req, next);
}

export function withAiSpendContext<T>(context: AiSpendFeatureContext, work: () => Promise<T>): Promise<T> {
  return jobStore.run(context, work);
}

export function installAiSpendMetering() {
  if (!aiSpendMeteringOn() || installed) return false;
  originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch!(input, init);
    try {
      void observeAiProviderHttp(input, init, response);
    } catch {
      // Metering never changes the provider response.
    }
    return response;
  }) as typeof fetch;
  installed = true;
  return true;
}

export function setAiSpendWriteForTests(fn: ((rows: AiSpendEvent[]) => Promise<void>) | null) {
  if (process.env.NODE_ENV !== "test") return;
  writeImpl = fn;
}

export function setAiSpendObserveDelayForTests(ms: number) {
  if (process.env.NODE_ENV !== "test") return;
  observeDelayMs = Math.max(0, ms);
}

export function resetAiSpendMeterForTests() {
  if (process.env.NODE_ENV !== "test") return;
  memoryEvents.length = 0;
  pending.length = 0;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  flushing = null;
  writeImpl = null;
  observeDelayMs = 0;
  if (installed && originalFetch) {
    globalThis.fetch = originalFetch;
    installed = false;
    originalFetch = null;
  }
}

export function memoryAiSpendEvents() {
  return memoryEvents.slice();
}

function requestUrl(input: RequestInfo | URL) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && "url" in input) return String((input as { url?: string }).url ?? "");
  return "";
}

function providerFromUrl(url: string): AiPriceProvider | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "generativelanguage.googleapis.com" || host.endsWith(".generativelanguage.googleapis.com")) return "gemini";
    if (host === "api.x.ai" || host.endsWith(".x.ai") || host === "api.grok.com" || host.endsWith(".grok.com")) return "xai";
    return null;
  } catch {
    return null;
  }
}

function modelFromUrl(url: string) {
  const match = url.match(/\/models\/([^/:?]+)/i);
  return match?.[1] ? decodeURIComponent(match[1]) : "";
}

function bodyText(init?: RequestInit) {
  const body = init?.body;
  if (!body) return "";
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return "";
}

function parseJson(text: string): Row | null {
  if (!text.trim()) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Row) : null;
  } catch {
    return null;
  }
}

function asNumber(value: unknown) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function featureFromPath(path: string) {
  const p = path.toLowerCase();
  if (p.includes("/chat/stream")) return "stream";
  if (p.includes("/assistant/speech") || p.endsWith("/speech")) return "speech";
  if (p.includes("/assistant/chat")) return "chat";
  if (p.includes("/horses/ai-fill") || p.includes("/ai-fill")) return "ai_fill";
  if (p.includes("stallion-match") || p.includes("stallion_match")) return "stallion";
  if (p.includes("stakes")) return "stakes";
  if (p.includes("race-brief") || p.includes("race_brief")) return "briefing";
  if (p.includes("invoice") || p.includes("note-to-invoice")) return "invoice";
  if (p.includes("horse-public-backfill") || p.includes("lookup-public")) return "horse_lookup";
  if (p.includes("/api/ai/")) return p.split("/api/ai/")[1]?.split("/")[0] || "stayblz_ai";
  return "unknown";
}

function currentContext(): AiSpendFeatureContext {
  const job = jobStore.getStore();
  const req = requestStore.getStore();
  const user = req && "user" in req ? (req as Request & { user?: { id?: string } }).user : undefined;
  const workspace =
    (typeof req?.get === "function" ? req.get("X-Stayblz-Stable") : null) ||
    (typeof req?.body?.stableId === "string" ? req.body.stableId : null);
  return {
    feature: job?.feature || (req ? featureFromPath(req.originalUrl || req.path || "") : "background"),
    userId: job?.userId ?? user?.id ?? null,
    workspaceId: job?.workspaceId ?? (workspace && /^[0-9a-f-]{36}$/i.test(workspace) ? workspace : null),
  };
}

function geminiUsage(payload: Row | null) {
  const usage = payload?.usageMetadata && typeof payload.usageMetadata === "object" ? (payload.usageMetadata as Row) : {};
  const inputTokens = asNumber(usage.promptTokenCount ?? usage.prompt_token_count);
  const outputTokens =
    asNumber(usage.candidatesTokenCount ?? usage.candidates_token_count) +
    asNumber(usage.thoughtsTokenCount ?? usage.thoughts_token_count);
  let groundingCalls = 0;
  const candidates = Array.isArray(payload?.candidates) ? payload!.candidates : [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const meta = (candidate as Row).groundingMetadata ?? (candidate as Row).grounding_metadata;
    if (!meta || typeof meta !== "object") continue;
    const queries = (meta as Row).webSearchQueries ?? (meta as Row).web_search_queries;
    if (Array.isArray(queries) && queries.length) groundingCalls += queries.length;
    else groundingCalls += 1;
  }
  return { inputTokens, outputTokens, groundingCalls, searchCalls: 0 };
}

function xaiUsage(payload: Row | null) {
  const usage = payload?.usage && typeof payload.usage === "object" ? (payload.usage as Row) : {};
  const inputTokens = asNumber(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens);
  const outputTokens = asNumber(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens);
  let searchCalls = 0;
  const tools = payload?.server_side_tool_usage ?? usage.server_side_tool_usage;
  if (tools && typeof tools === "object") {
    for (const value of Object.values(tools as Row)) searchCalls += asNumber(value);
  }
  const output = Array.isArray(payload?.output) ? payload!.output : [];
  for (const item of output) {
    if (item && typeof item === "object" && /search/i.test(String((item as Row).type ?? ""))) searchCalls += 1;
  }
  return { inputTokens, outputTokens, groundingCalls: 0, searchCalls };
}

function usageFromText(provider: AiPriceProvider, text: string) {
  const trimmed = text.trim();
  if (!trimmed) return { inputTokens: 0, outputTokens: 0, groundingCalls: 0, searchCalls: 0 };
  if (trimmed.startsWith("{")) {
    const payload = parseJson(trimmed);
    return provider === "gemini" ? geminiUsage(payload) : xaiUsage(payload);
  }
  let last: Row | null = null;
  let groundingCalls = 0;
  let searchCalls = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const piece = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!piece || piece === "[DONE]") continue;
    const payload = parseJson(piece);
    if (!payload) continue;
    last = payload;
    const usage = provider === "gemini" ? geminiUsage(payload) : xaiUsage(payload);
    groundingCalls = Math.max(groundingCalls, usage.groundingCalls);
    searchCalls = Math.max(searchCalls, usage.searchCalls);
  }
  const usage = provider === "gemini" ? geminiUsage(last) : xaiUsage(last);
  return { ...usage, groundingCalls: Math.max(usage.groundingCalls, groundingCalls), searchCalls: Math.max(usage.searchCalls, searchCalls) };
}

function ttsCharactersFromRequest(provider: AiPriceProvider, url: string, requestBody: Row | null) {
  if (!requestBody) return 0;
  if (provider === "xai" && /\/tts\b/i.test(url)) return String(requestBody.text ?? requestBody.input ?? "").length;
  if (provider === "gemini" && /tts/i.test(url + String(requestBody.model ?? ""))) {
    const contents = Array.isArray(requestBody.contents) ? requestBody.contents : [];
    let chars = 0;
    for (const content of contents) {
      const parts = content && typeof content === "object" && Array.isArray((content as Row).parts) ? ((content as Row).parts as unknown[]) : [];
      for (const part of parts) {
        if (part && typeof part === "object" && typeof (part as Row).text === "string") chars += String((part as Row).text).length;
      }
    }
    return chars;
  }
  return 0;
}

function remember(event: AiSpendEvent) {
  memoryEvents.push(event);
  if (memoryEvents.length > MEMORY_CAP) memoryEvents.splice(0, memoryEvents.length - MEMORY_CAP);
}

async function defaultWrite(rows: AiSpendEvent[]) {
  const payload = rows.map((row) => ({
    created_at: row.createdAt,
    provider: row.provider,
    model: row.model.slice(0, 120),
    feature: row.feature.slice(0, 80),
    user_id: row.userId,
    workspace_id: row.workspaceId,
    input_tokens: Math.min(100_000_000, Math.round(row.inputTokens)),
    output_tokens: Math.min(100_000_000, Math.round(row.outputTokens)),
    grounding_calls: Math.min(100_000, Math.round(row.groundingCalls)),
    search_calls: Math.min(100_000, Math.round(row.searchCalls)),
    tts_characters: Math.min(2_000_000, Math.round(row.ttsCharacters)),
    tts_seconds: row.ttsSeconds,
    estimated_usd: row.estimatedUsd,
    http_status: row.httpStatus,
    ok: row.ok,
    price_known: row.priceKnown,
  }));
  const { error } = await supabase.from("ai_provider_spend_events").insert(payload);
  if (error && !schemaMissing(error)) throw error;
  if (error && schemaMissing(error)) warnOnce("ai-spend-meter", "[ai-spend] meter table is not on this database yet.");
}

async function flushNow() {
  if (!pending.length) return;
  const rows = pending.splice(0, pending.length);
  try {
    await runAsBackground(() => (writeImpl ?? defaultWrite)(rows));
  } catch {
    warnOnce("ai-spend-write", "[ai-spend] a meter write failed.");
  }
  try {
    const { evaluateAiSpendAlerts } = await import("./aiSpendAlerts.js");
    await evaluateAiSpendAlerts();
  } catch {
    // Alerts never affect metering or the user request.
  }
}

export function flushAiSpendWrites() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushing = (flushing ?? Promise.resolve()).then(flushNow, flushNow);
  return flushing;
}

function scheduleFlush() {
  if (pending.length >= BATCH_SIZE) {
    void flushAiSpendWrites();
    return;
  }
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAiSpendWrites();
  }, FLUSH_MS);
  flushTimer.unref?.();
}

export function recordAiProviderCall(input: {
  provider: AiPriceProvider;
  model: string;
  feature?: string;
  userId?: string | null;
  workspaceId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  groundingCalls?: number;
  searchCalls?: number;
  ttsCharacters?: number;
  ttsSeconds?: number;
  httpStatus?: number | null;
  ok?: boolean;
  createdAt?: string;
}) {
  if (!aiSpendMeteringOn()) return null;
  try {
    const context = currentContext();
    const cost = estimateAiCostUsd({
      provider: input.provider,
      model: input.model,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      groundingCalls: input.groundingCalls,
      searchCalls: input.searchCalls,
      ttsCharacters: input.ttsCharacters,
    });
    const event: AiSpendEvent = {
      createdAt: input.createdAt ?? new Date().toISOString(),
      provider: input.provider,
      model: normalizeModelId(input.model) || "unknown",
      feature: (input.feature || context.feature || "unknown").slice(0, 80),
      userId: input.userId ?? context.userId ?? null,
      workspaceId: input.workspaceId ?? context.workspaceId ?? null,
      inputTokens: Math.max(0, Number(input.inputTokens ?? 0) || 0),
      outputTokens: Math.max(0, Number(input.outputTokens ?? 0) || 0),
      groundingCalls: Math.max(0, Number(input.groundingCalls ?? 0) || 0),
      searchCalls: Math.max(0, Number(input.searchCalls ?? 0) || 0),
      ttsCharacters: Math.max(0, Number(input.ttsCharacters ?? 0) || 0),
      ttsSeconds: Math.max(0, Number(input.ttsSeconds ?? 0) || 0),
      estimatedUsd: cost.estimatedUsd,
      httpStatus: input.httpStatus ?? null,
      ok: input.ok ?? ((input.httpStatus ?? 200) >= 200 && (input.httpStatus ?? 200) < 300),
      priceKnown: cost.priceKnown,
    };
    remember(event);
    pending.push(event);
    scheduleFlush();
    return event;
  } catch {
    return null;
  }
}

export async function observeAiProviderHttp(input: RequestInfo | URL, init: RequestInit | undefined, response: Response) {
  if (!aiSpendMeteringOn()) return;
  const url = requestUrl(input);
  const provider = providerFromUrl(url);
  if (!provider) return;
  noteStayblzAiProvider(provider, outcomeFromHttp(response.status), response.status);
  if (response.status === 402 || response.status === 429) {
    void import("./aiSpendAlerts.js")
      .then(({ alertProviderHttp }) => alertProviderHttp(provider, response.status))
      .catch(() => undefined);
  }
  const requestBody = parseJson(bodyText(init));
  const model = normalizeModelId(String(requestBody?.model ?? modelFromUrl(url) ?? "unknown")) || "unknown";
  const ttsCharacters = ttsCharactersFromRequest(provider, url, requestBody);
  const clone = typeof response.clone === "function" ? response.clone() : null;
  void (async () => {
    try {
      if (observeDelayMs) await new Promise((resolve) => setTimeout(resolve, observeDelayMs));
      let usage = { inputTokens: 0, outputTokens: 0, groundingCalls: 0, searchCalls: 0 };
      if (clone) {
        const text = await clone.text().catch(() => "");
        usage = usageFromText(provider, text);
      }
      const ttsSeconds = /tts/i.test(model + url) && usage.outputTokens ? Number((usage.outputTokens / 25).toFixed(3)) : 0;
      recordAiProviderCall({
        provider,
        model: provider === "xai" && /\/tts\b/i.test(url) ? "xai-tts" : model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        groundingCalls: usage.groundingCalls,
        searchCalls: usage.searchCalls,
        ttsCharacters,
        ttsSeconds,
        httpStatus: response.status,
        ok: response.ok,
      });
    } catch {
      recordAiProviderCall({
        provider,
        model,
        ttsCharacters,
        httpStatus: response.status,
        ok: response.ok,
      });
    }
  })();
}

export async function loadAiSpendEvents(sinceIso?: string) {
  const since = sinceIso ?? new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  try {
    const { data, error } = await supabase
      .from("ai_provider_spend_events")
      .select("created_at,provider,model,feature,user_id,workspace_id,input_tokens,output_tokens,grounding_calls,search_calls,tts_characters,tts_seconds,estimated_usd,http_status,ok,price_known")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(20_000);
    if (error) {
      if (!schemaMissing(error)) warnOnce("ai-spend-read", "[ai-spend] meter rows could not be read.");
      return memoryEvents.filter((row) => row.createdAt >= since);
    }
    const rows = (data ?? []).map((row) => ({
      createdAt: String(row.created_at),
      provider: row.provider as AiPriceProvider,
      model: String(row.model),
      feature: String(row.feature),
      userId: row.user_id ? String(row.user_id) : null,
      workspaceId: row.workspace_id ? String(row.workspace_id) : null,
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0),
      groundingCalls: Number(row.grounding_calls ?? 0),
      searchCalls: Number(row.search_calls ?? 0),
      ttsCharacters: Number(row.tts_characters ?? 0),
      ttsSeconds: Number(row.tts_seconds ?? 0),
      estimatedUsd: Number(row.estimated_usd ?? 0),
      httpStatus: row.http_status == null ? null : Number(row.http_status),
      ok: row.ok !== false,
      priceKnown: row.price_known !== false,
    }));
    const seen = new Set(rows.map((row) => `${row.createdAt}|${row.provider}|${row.model}|${row.estimatedUsd}`));
    for (const event of memoryEvents) {
      if (event.createdAt < since) continue;
      const key = `${event.createdAt}|${event.provider}|${event.model}|${event.estimatedUsd}`;
      if (!seen.has(key)) rows.push(event);
    }
    return rows;
  } catch {
    return memoryEvents.filter((row) => row.createdAt >= since);
  }
}
