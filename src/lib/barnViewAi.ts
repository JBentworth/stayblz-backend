/**
 * Multi-mode Barn View vision. Same Gemini key and timeout convention as the
 * earlier foaling camera watch, with a prompt and confidence floor per mode.
 */
import { AI_VISION_TIMEOUT_MS, barnViewTimeouts, withTimeout } from "./barnViewTimeout";
import { BARN_VIEW_DISCLAIMER } from "./barnViewFlag";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";

export const WATCH_MODES = ["foaling", "sick_colic", "stall_safety", "training", "custom", "off"] as const;
export type WatchMode = (typeof WATCH_MODES)[number];
export const ACTIVE_WATCH_MODES = ["foaling", "sick_colic", "stall_safety", "training", "custom"] as const;
export type ActiveWatchMode = (typeof ACTIVE_WATCH_MODES)[number];

export const SEVERITIES = ["info", "warning", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type BarnVision = {
  watch_mode: ActiveWatchMode;
  state: string;
  confidence: number;
  summary: string;
  signs: string[];
  severity: Severity;
  alert: boolean;
};

const MODE_SET = new Set<string>(ACTIVE_WATCH_MODES);

export const MODE_PROMPTS: Record<ActiveWatchMode, string> = {
  foaling:
    "You are watching an equine foaling stall camera. Look for labor: restlessness, pacing, pawing, flank watching, raised tail, water breaking, a foal, or a mare lying flat. critical if active foaling or a foal is visible. warning if early labor or prolonged distress.",
  sick_colic:
    "You are watching a horse that may be sick or colicky. Look for pawing, rolling, looking at the flank, getting up and down, stretching as if to urinate, sweating, or standing dull. critical if rolling or violent colic signs. warning if repeated pain signs.",
  stall_safety:
    "You are watching stall safety. Look for a cast horse, a horse stuck in webbing or a blanket, a down horse that cannot rise, flooding, fire/smoke, an open stall door with a loose horse, or a person in distress. critical for cast, trapped, loose, fire, or collapse.",
  training:
    "You are watching a training session. Note gait, rider/handler presence, falls, and whether the horse looks sound. This mode records observations. Do not raise emergency alerts unless a horse or person is down.",
  custom:
    "Follow the barn's custom watch instructions. Report only what is visible. Use warning or critical only when the custom instructions say the scene needs a person now.",
};

export const CONFIDENCE_FLOOR: Record<ActiveWatchMode, number> = {
  foaling: 0.55,
  sick_colic: 0.58,
  stall_safety: 0.5,
  training: 0.7,
  custom: 0.6,
};

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useBarnViewAiFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

type Analyzer = (input: {
  imageBase64: string;
  mimeType: string;
  watchMode: ActiveWatchMode;
  horseName?: string | null;
  customPrompt?: string | null;
}) => Promise<BarnVision | { error: "unconfigured" | "failed" | "malformed" }>;

let analyzeOverride: Analyzer | null = null;
export function useBarnViewAiAnalyzer(next: Analyzer | null) {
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

export function promptForMode(mode: ActiveWatchMode, customPrompt?: string | null, horseName?: string | null) {
  return [
    MODE_PROMPTS[mode],
    "Return JSON only. Keys: state (short snake_case), confidence (0-1), summary (1-2 plain sentences), signs (string array), severity (info|warning|critical), alert (boolean).",
    `Confidence floor for alerts in this mode is ${CONFIDENCE_FLOOR[mode]}.`,
    BARN_VIEW_DISCLAIMER,
    "Do not invent a finding you cannot see. Decision support only, not a veterinary diagnosis.",
    horseName ? `Horse name: ${clip(horseName, 80)}` : "",
    mode === "custom" && customPrompt ? `Custom watch instructions: ${clip(customPrompt, 800)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function normalizeBarnVision(raw: Record<string, unknown> | null, mode: ActiveWatchMode): BarnVision | null {
  if (!raw) return null;
  const state = clip(String(raw.state ?? raw.ai_state ?? raw.aiState ?? "observed"), 80) || "observed";
  const confidenceRaw = raw.confidence;
  let confidence = typeof confidenceRaw === "number" ? confidenceRaw : typeof confidenceRaw === "string" ? Number(confidenceRaw) : 0;
  if (!Number.isFinite(confidence)) confidence = 0;
  confidence = Math.max(0, Math.min(1, confidence));
  const signs = Array.isArray(raw.signs)
    ? raw.signs.map((item) => clip(String(item), 80)).filter(Boolean).slice(0, 12)
    : Array.isArray(raw.indicators)
      ? raw.indicators.map((item) => clip(String(item), 80)).filter(Boolean).slice(0, 12)
      : [];
  const summary = clip(String(raw.summary ?? ""), 400) || "The camera frame was checked.";
  const severityRaw = String(raw.severity ?? "info");
  let severity: Severity = severityRaw === "critical" || severityRaw === "warning" ? severityRaw : "info";
  if (severityRaw === "urgent" || severityRaw === "watch") severity = "warning";
  const floor = CONFIDENCE_FLOOR[mode];
  let alert = raw.alert === true || severity === "critical" || severity === "warning";
  if (mode === "training" && severity !== "critical") {
    severity = "info";
    alert = false;
  }
  if (confidence < floor && severity !== "info") {
    severity = "info";
    alert = false;
  }
  return {
    watch_mode: mode,
    state,
    confidence: Math.round(confidence * 1000) / 1000,
    summary,
    signs,
    severity,
    alert,
  };
}

export function isActiveWatchMode(value: unknown): value is ActiveWatchMode {
  return typeof value === "string" && MODE_SET.has(value);
}

export function shouldRunAi(camera: { ai_enabled?: unknown; watch_mode?: unknown }) {
  return camera.ai_enabled === true && isActiveWatchMode(camera.watch_mode) && camera.watch_mode !== "training";
}

export async function analyzeBarnFrame(input: {
  imageBase64: string;
  mimeType: string;
  watchMode: ActiveWatchMode;
  horseName?: string | null;
  customPrompt?: string | null;
}): Promise<BarnVision | { error: "unconfigured" | "failed" | "malformed" }> {
  if (analyzeOverride) {
    try {
      return await withTimeout(analyzeOverride(input), barnViewTimeouts().aiTimeoutMs, "AI vision");
    } catch {
      return { error: "failed" };
    }
  }
  const key = geminiKey();
  if (!key) return { error: "unconfigured" };
  const timeoutMs = barnViewTimeouts().aiTimeoutMs || AI_VISION_TIMEOUT_MS;
  const prompt = promptForMode(input.watchMode, input.customPrompt, input.horseName);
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
    const vision = normalizeBarnVision(parseJsonObject(text), input.watchMode);
    if (!vision) return { error: "malformed" };
    return vision;
  } catch {
    return { error: "failed" };
  }
}
