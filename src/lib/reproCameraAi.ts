/**
 * Equine foaling vision. Same Gemini key and model convention as ultrasound AI.
 * Hard 20s timeout. Malformed or empty model JSON is a recoverable AI failure.
 */
import { AI_VISION_TIMEOUT_MS, cameraTimeouts, withTimeout } from "./reproCameraTimeout";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";

export const AI_STATES = [
  "calm_standing",
  "calm_lying",
  "restless",
  "early_labor",
  "active_foaling",
  "foal_born",
  "obstructed_or_dark",
  "empty_stall",
] as const;
export type AiState = (typeof AI_STATES)[number];

export const ALERT_SENSITIVITIES = ["standard", "high", "maximum"] as const;
export type AlertSensitivity = (typeof ALERT_SENSITIVITIES)[number];

export const EVENT_TYPES = [
  "routine_check",
  "restlessness",
  "prolonged_lying",
  "early_labor",
  "active_foaling",
  "foal_born",
  "camera_offline",
  "camera_obstructed",
  "ai_unavailable",
  "test_alert",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const SEVERITIES = ["info", "watch", "urgent", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type FoalingVision = {
  ai_state: AiState;
  confidence: number;
  summary: string;
  indicators: string[];
};

export type Escalation = {
  eventType: EventType;
  severity: Severity;
  alertEveryone: boolean;
  consecutiveLyingMinutes: number;
};

const STATE_SET = new Set<string>(AI_STATES);
const INDICATORS = new Set([
  "lateral_recumbency_flat_out",
  "pacing_or_circling",
  "pawing",
  "flank_watching",
  "tail_raised_or_sweating",
  "water_breaking_or_sac_visible",
  "foal_visible",
]);

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useReproCameraAiFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

let analyzeOverride: ((input: { imageBase64: string; mimeType: string; mareName?: string | null }) => Promise<FoalingVision | { error: "unconfigured" | "failed" | "malformed" }>) | null = null;
export function useReproCameraAiAnalyzer(next: typeof analyzeOverride) {
  analyzeOverride = next;
}

function geminiKey() {
  return (process.env.GEMINI_API_KEY ?? "").trim() || null;
}

function geminiModel() {
  return (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;
}

function explicitModel() {
  return Boolean((process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim());
}

function clip(text: string, max: number) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "…" : flat;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function geminiText(payload: unknown): string {
  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const candidates = Array.isArray(root.candidates) ? root.candidates : [];
  const parts: string[] = [];
  for (const candidate of candidates) {
    const content = candidate && typeof candidate === "object" ? (candidate as { content?: { parts?: unknown } }).content : null;
    const list = Array.isArray(content?.parts) ? content!.parts : [];
    for (const part of list) {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        parts.push((part as { text: string }).text);
      }
    }
  }
  return parts.join("\n");
}

async function callGemini(parts: unknown[], model: string, key: string, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key,
        "User-Agent": "StayblzAI/1.0",
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
      }),
    });
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeFoalingVision(raw: Record<string, unknown> | null): FoalingVision | null {
  if (!raw) return null;
  const stateRaw = String(raw.ai_state ?? raw.aiState ?? "");
  if (!STATE_SET.has(stateRaw)) return null;
  const confidenceRaw = raw.confidence;
  let confidence = typeof confidenceRaw === "number" ? confidenceRaw : typeof confidenceRaw === "string" ? Number(confidenceRaw) : 0;
  if (!Number.isFinite(confidence)) confidence = 0;
  confidence = Math.max(0, Math.min(1, confidence));
  const indicators = Array.isArray(raw.indicators)
    ? raw.indicators.map((item) => String(item)).filter((item) => INDICATORS.has(item)).slice(0, 12)
    : [];
  const summary = clip(String(raw.summary ?? ""), 400) || "The stall camera frame was checked.";
  return { ai_state: stateRaw as AiState, confidence: Math.round(confidence * 1000) / 1000, summary, indicators };
}

export function lyingThresholdMinutes(sensitivity: AlertSensitivity) {
  if (sensitivity === "maximum") return 10;
  if (sensitivity === "standard") return 25;
  return 15;
}

export function nextLyingMinutes(input: {
  previousMinutes: number;
  aiState: AiState;
  indicators: string[];
  pollIntervalSeconds: number;
}) {
  const flatOut = input.indicators.includes("lateral_recumbency_flat_out");
  const lying = input.aiState === "calm_lying" || (input.aiState === "restless" && flatOut);
  if (!lying) return 0;
  const add = Math.max(1, Math.round(input.pollIntervalSeconds / 60) || 1);
  return Math.max(0, input.previousMinutes) + add;
}

export function escalateFoaling(input: {
  aiState: AiState;
  indicators: string[];
  consecutiveLyingMinutes: number;
  sensitivity: AlertSensitivity;
  previousAiState?: string | null;
}): Escalation {
  const lyingMinutes = input.consecutiveLyingMinutes;
  if (input.aiState === "active_foaling") {
    return { eventType: "active_foaling", severity: "critical", alertEveryone: true, consecutiveLyingMinutes: lyingMinutes };
  }
  if (input.aiState === "foal_born") {
    return { eventType: "foal_born", severity: "critical", alertEveryone: true, consecutiveLyingMinutes: 0 };
  }
  if (input.aiState === "early_labor") {
    return { eventType: "early_labor", severity: "urgent", alertEveryone: true, consecutiveLyingMinutes: lyingMinutes };
  }
  if (lyingMinutes >= lyingThresholdMinutes(input.sensitivity) && (input.aiState === "calm_lying" || input.aiState === "restless")) {
    return { eventType: "prolonged_lying", severity: "urgent", alertEveryone: true, consecutiveLyingMinutes: lyingMinutes };
  }
  if (input.aiState === "restless") {
    const repeated = input.previousAiState === "restless";
    return {
      eventType: "restlessness",
      severity: "watch",
      alertEveryone: input.sensitivity === "maximum" || repeated,
      consecutiveLyingMinutes: lyingMinutes,
    };
  }
  return { eventType: "routine_check", severity: "info", alertEveryone: false, consecutiveLyingMinutes: lyingMinutes };
}

export function severityRank(severity: string | null | undefined) {
  if (severity === "critical") return 4;
  if (severity === "urgent") return 3;
  if (severity === "watch") return 2;
  if (severity === "info") return 1;
  return 0;
}

export async function analyzeFoalingFrame(input: {
  imageBase64: string;
  mimeType: string;
  mareName?: string | null;
}): Promise<FoalingVision | { error: "unconfigured" | "failed" | "malformed" }> {
  if (analyzeOverride) {
    try {
      return await withTimeout(analyzeOverride(input), cameraTimeouts().aiTimeoutMs, "AI vision");
    } catch {
      return { error: "failed" };
    }
  }
  const key = geminiKey();
  if (!key) return { error: "unconfigured" };
  const timeoutMs = cameraTimeouts().aiTimeoutMs || AI_VISION_TIMEOUT_MS;
  const prompt = [
    "You are watching an overnight equine foaling stall camera. Return JSON only.",
    "Keys: ai_state (calm_standing|calm_lying|restless|early_labor|active_foaling|foal_born|obstructed_or_dark|empty_stall), confidence (0-1), summary (1-2 plain sentences for a sleepy barn manager), indicators (array from: lateral_recumbency_flat_out, pacing_or_circling, pawing, flank_watching, tail_raised_or_sweating, water_breaking_or_sac_visible, foal_visible).",
    "active_foaling means the mare is delivering now. foal_born means a foal is visible on the stall floor. early_labor means clear labor signs before delivery.",
    "If the stall is too dark, the lens is blocked, or IR night vision failed, use obstructed_or_dark.",
    "Do not invent a foal or labor you cannot see. Decision support only, not a veterinary diagnosis.",
    input.mareName ? `Mare name: ${clip(input.mareName, 80)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const image = { inline_data: { mime_type: input.mimeType, data: input.imageBase64.replace(/^data:[^;]+;base64,/, "") } };
  try {
    const primary = geminiModel();
    let response = await withTimeout(callGemini([{ text: prompt }, image], primary, key, timeoutMs), timeoutMs, "AI vision");
    if (response.status === 404 && !explicitModel() && primary === DEFAULT_GEMINI_MODEL) {
      response = await withTimeout(callGemini([{ text: prompt }, image], GEMINI_NOT_FOUND_FALLBACK, key, timeoutMs), timeoutMs, "AI vision");
    }
    if (!response.ok) return { error: "failed" };
    const payload = await response.json().catch(() => null);
    const text = geminiText(payload);
    if (!text.trim()) return { error: "malformed" };
    const parsed = parseJsonObject(text);
    const vision = normalizeFoalingVision(parsed);
    if (!vision) return { error: "malformed" };
    return vision;
  } catch {
    return { error: "failed" };
  }
}
