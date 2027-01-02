/**
 * Per-model provider prices used to estimate USD spend.
 * lastVerified is the date these list prices were checked against the source pages.
 * Free monthly grounding allotments are not subtracted, so the estimate stays conservative.
 */

export const AI_PRICE_LAST_VERIFIED = "2027-01-02";

export const AI_PRICE_SOURCES = [
  "https://ai.google.dev/gemini-api/docs/pricing",
  "https://docs.grok.com/developers/pricing",
  "https://docs.grok.com/developers/models",
] as const;

export type AiPriceProvider = "gemini" | "xai";

export type AiModelPrice = {
  provider: AiPriceProvider;
  inputPerMillion: number;
  outputPerMillion: number;
  groundingUsd?: number;
  searchUsd?: number;
  ttsUsdPerMillionChars?: number;
  longContextInputTokens?: number;
  longInputPerMillion?: number;
  longOutputPerMillion?: number;
  priceKnown: boolean;
};

const GEMINI_SEARCH_USD = 14 / 1000;
const GEMINI_25_GROUNDING_USD = 35 / 1000;
const XAI_SEARCH_USD = 5 / 1000;
const XAI_TTS_PER_MILLION_CHARS = 15;

const PRICES: Record<string, AiModelPrice> = {
  "gemini-3.8-flash": { provider: "gemini", inputPerMillion: 1.5, outputPerMillion: 7.5, groundingUsd: GEMINI_SEARCH_USD, priceKnown: true },
  "gemini-3.6-flash": { provider: "gemini", inputPerMillion: 1.5, outputPerMillion: 7.5, groundingUsd: GEMINI_SEARCH_USD, priceKnown: true },
  "gemini-3.5-flash-lite": { provider: "gemini", inputPerMillion: 0.3, outputPerMillion: 2.5, groundingUsd: GEMINI_SEARCH_USD, priceKnown: true },
  "gemini-3.1-flash-lite": { provider: "gemini", inputPerMillion: 0.3, outputPerMillion: 2.5, groundingUsd: GEMINI_SEARCH_USD, priceKnown: true },
  "gemini-3-flash-preview": { provider: "gemini", inputPerMillion: 0.5, outputPerMillion: 3, groundingUsd: GEMINI_SEARCH_USD, priceKnown: true },
  "gemini-2.5-pro": {
    provider: "gemini",
    inputPerMillion: 1.25,
    outputPerMillion: 10,
    longContextInputTokens: 200_000,
    longInputPerMillion: 2.5,
    longOutputPerMillion: 15,
    groundingUsd: GEMINI_25_GROUNDING_USD,
    priceKnown: true,
  },
  "gemini-2.5-flash": { provider: "gemini", inputPerMillion: 0.3, outputPerMillion: 2.5, groundingUsd: GEMINI_25_GROUNDING_USD, priceKnown: true },
  "gemini-2.5-flash-lite": { provider: "gemini", inputPerMillion: 0.1, outputPerMillion: 0.4, groundingUsd: GEMINI_25_GROUNDING_USD, priceKnown: true },
  "gemini-2.5-flash-preview-tts": { provider: "gemini", inputPerMillion: 0.5, outputPerMillion: 10, priceKnown: true },
  "gemini-2.5-pro-preview-tts": { provider: "gemini", inputPerMillion: 1, outputPerMillion: 20, priceKnown: true },
  "gemini-3.8-flash-tts": { provider: "gemini", inputPerMillion: 0.5, outputPerMillion: 10, priceKnown: true },
  "grok-4.7": { provider: "xai", inputPerMillion: 2, outputPerMillion: 6, searchUsd: XAI_SEARCH_USD, longContextInputTokens: 200_000, longInputPerMillion: 4, longOutputPerMillion: 12, priceKnown: true },
  "grok-4.6": { provider: "xai", inputPerMillion: 2, outputPerMillion: 6, searchUsd: XAI_SEARCH_USD, longContextInputTokens: 200_000, longInputPerMillion: 4, longOutputPerMillion: 12, priceKnown: true },
  "grok-4.5": { provider: "xai", inputPerMillion: 2, outputPerMillion: 6, searchUsd: XAI_SEARCH_USD, longContextInputTokens: 200_000, longInputPerMillion: 4, longOutputPerMillion: 12, priceKnown: true },
  "grok-4.3": { provider: "xai", inputPerMillion: 1.25, outputPerMillion: 2.5, searchUsd: XAI_SEARCH_USD, longContextInputTokens: 200_000, longInputPerMillion: 2.5, longOutputPerMillion: 5, priceKnown: true },
  "grok-4-fast-non-reasoning": { provider: "xai", inputPerMillion: 1.25, outputPerMillion: 2.5, searchUsd: XAI_SEARCH_USD, priceKnown: true },
  "grok-4-fast-reasoning": { provider: "xai", inputPerMillion: 1.25, outputPerMillion: 2.5, searchUsd: XAI_SEARCH_USD, priceKnown: true },
  "grok-3-mini": { provider: "xai", inputPerMillion: 1.25, outputPerMillion: 2.5, searchUsd: XAI_SEARCH_USD, priceKnown: true },
  "grok-2-vision-1212": { provider: "xai", inputPerMillion: 2, outputPerMillion: 10, searchUsd: XAI_SEARCH_USD, priceKnown: true },
  "xai-tts": { provider: "xai", inputPerMillion: 0, outputPerMillion: 0, ttsUsdPerMillionChars: XAI_TTS_PER_MILLION_CHARS, priceKnown: true },
};

const FALLBACK: Record<AiPriceProvider, AiModelPrice> = {
  gemini: { provider: "gemini", inputPerMillion: 1.5, outputPerMillion: 7.5, groundingUsd: GEMINI_SEARCH_USD, priceKnown: false },
  xai: { provider: "xai", inputPerMillion: 2, outputPerMillion: 6, searchUsd: XAI_SEARCH_USD, ttsUsdPerMillionChars: XAI_TTS_PER_MILLION_CHARS, priceKnown: false },
};

export function normalizeModelId(model: string) {
  return String(model ?? "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .split("|")[0]!
    .slice(0, 120);
}

export function priceForModel(provider: AiPriceProvider, model: string): AiModelPrice {
  const id = normalizeModelId(model);
  if (PRICES[id]) return PRICES[id]!;
  if (provider === "xai" && /tts/.test(id)) return PRICES["xai-tts"]!;
  if (provider === "gemini" && /tts/.test(id)) return PRICES["gemini-2.5-flash-preview-tts"]!;
  const prefix = Object.keys(PRICES).find((key) => id.startsWith(key));
  if (prefix) return PRICES[prefix]!;
  return FALLBACK[provider];
}

export type AiCostInput = {
  provider: AiPriceProvider;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  groundingCalls?: number;
  searchCalls?: number;
  ttsCharacters?: number;
};

export function estimateAiCostUsd(input: AiCostInput) {
  const price = priceForModel(input.provider, input.model);
  const inputTokens = Math.max(0, Number(input.inputTokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(input.outputTokens ?? 0) || 0);
  const groundingCalls = Math.max(0, Number(input.groundingCalls ?? 0) || 0);
  const searchCalls = Math.max(0, Number(input.searchCalls ?? 0) || 0);
  const ttsCharacters = Math.max(0, Number(input.ttsCharacters ?? 0) || 0);
  const long = price.longContextInputTokens != null && inputTokens >= price.longContextInputTokens;
  const inputRate = long ? (price.longInputPerMillion ?? price.inputPerMillion) : price.inputPerMillion;
  const outputRate = long ? (price.longOutputPerMillion ?? price.outputPerMillion) : price.outputPerMillion;
  const tokenUsd = (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000;
  const groundingUsd = groundingCalls * (price.groundingUsd ?? 0);
  const searchUsd = searchCalls * (price.searchUsd ?? 0);
  const ttsUsd = ttsCharacters * ((price.ttsUsdPerMillionChars ?? 0) / 1_000_000);
  const estimatedUsd = Number((tokenUsd + groundingUsd + searchUsd + ttsUsd).toFixed(8));
  return { estimatedUsd, priceKnown: price.priceKnown, price, lastVerified: AI_PRICE_LAST_VERIFIED };
}

export function listedModelPrices() {
  return Object.entries(PRICES).map(([model, price]) => ({ model, ...price, lastVerified: AI_PRICE_LAST_VERIFIED }));
}
