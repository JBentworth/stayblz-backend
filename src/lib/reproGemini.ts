/**
 * Gemini multimodal ultrasound analysis and barn walkthrough.
 * Key: GEMINI_API_KEY. Model: GEMINI_HORSE_SEARCH_MODEL, else GEMINI_MODEL, else gemini-3.8-flash.
 * A 404 on that default tries gemini-3.5-flash-lite once. Tests stay offline unless a stub fetch is set.
 */
import { recommendTiming, timingDisclaimer, type BreedingMethod, type InductionPref } from "./reproTiming";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const TIMEOUT_MS = 40_000;

export type UltrasoundAnalysis = {
  summary: string;
  scan_type: "ovarian_follicle" | "uterine_edema" | "pregnancy" | "unknown";
  estimated_follicle_mm: number | null;
  estimated_edema_grade: number | null;
  pregnancy_detected: boolean | null;
  estimated_gestational_days: number | null;
  twin_risk: boolean;
  breeding_timing_recommendation: string;
  confidence: "low" | "medium" | "high";
  disclaimer: string;
};

export type WalkthroughFindings = {
  left_follicle_mm: number | null;
  right_follicle_mm: number | null;
  uterine_edema_grade: number | null;
  pregnancy_status: "unknown" | "open" | "pregnant" | "twin" | "reabsorbed" | null;
  gestational_days: number | null;
  vesicle_size_mm: number | null;
  ovulation_detected: boolean | null;
  recommended_action: string;
};

export type WalkthroughReply = {
  spokenReply: string;
  extractedFindings: WalkthroughFindings;
};

export type MareAiContext = {
  mareName?: string | null;
  leftFollicleMm?: number | null;
  rightFollicleMm?: number | null;
  edemaGrade?: number | null;
  breedingMethod?: BreedingMethod | null;
  inductionPreference?: InductionPref | null;
  lastBreedingAt?: string | null;
  ovulationAt?: string | null;
  deslorelinAt?: string | null;
  pregnancyStatus?: string | null;
  gestationalDays?: number | null;
  stallionName?: string | null;
  recentChecks?: unknown;
};

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useReproGeminiFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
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

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function asBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  return null;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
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

async function callGemini(parts: unknown[], model: string, key: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const endpoint = `${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetchImpl(endpoint, {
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
    return response;
  } finally {
    clearTimeout(timer);
  }
}

async function generate(parts: unknown[]): Promise<string | null> {
  const key = geminiKey();
  if (!key) return null;
  const primary = geminiModel();
  let response = await callGemini(parts, primary, key);
  if (response.status === 404 && !explicitModel() && primary === DEFAULT_GEMINI_MODEL) {
    response = await callGemini(parts, GEMINI_NOT_FOUND_FALLBACK, key);
  }
  if (!response.ok) {
    console.warn(`[repro-ai] Gemini returned HTTP ${response.status}`);
    return null;
  }
  const payload = await response.json().catch(() => null);
  return geminiText(payload) || null;
}

function imagePart(imageBase64: string, mimeType: string) {
  return { inline_data: { mime_type: mimeType, data: imageBase64.replace(/^data:[^;]+;base64,/, "") } };
}

function timingLine(context: MareAiContext, follicle: number | null, edema: number | null) {
  const method = context.breedingMethod && ["live_cover", "cooled_ai", "frozen_ai", "embryo_transfer"].includes(context.breedingMethod)
    ? context.breedingMethod
    : "cooled_ai";
  const pref = context.inductionPreference && ["deslorelin", "natural", "hcg"].includes(context.inductionPreference)
    ? context.inductionPreference
    : "deslorelin";
  const rec = recommendTiming({
    follicleMm: follicle,
    leftFollicleMm: context.leftFollicleMm,
    rightFollicleMm: context.rightFollicleMm,
    uterineEdemaGrade: edema ?? context.edemaGrade ?? null,
    breedingMethod: method,
    inductionPreference: pref,
  });
  return `${rec.deslorelin.reason} ${rec.breedingWindow.summary} Next check: ${rec.nextCheckReason}`;
}

export function normalizeAnalysis(raw: Record<string, unknown> | null, context: MareAiContext): UltrasoundAnalysis {
  const scan = String(raw?.scan_type ?? raw?.scanType ?? "unknown");
  const scan_type = (["ovarian_follicle", "uterine_edema", "pregnancy", "unknown"] as const).includes(scan as UltrasoundAnalysis["scan_type"])
    ? (scan as UltrasoundAnalysis["scan_type"])
    : "unknown";
  const follicle = asNumber(raw?.estimated_follicle_mm ?? raw?.estimatedFollicleMm);
  const edema = asNumber(raw?.estimated_edema_grade ?? raw?.estimatedEdemaGrade);
  const confidenceRaw = String(raw?.confidence ?? "low");
  const confidence = (["low", "medium", "high"] as const).includes(confidenceRaw as UltrasoundAnalysis["confidence"])
    ? (confidenceRaw as UltrasoundAnalysis["confidence"])
    : "low";
  const recommendation =
    typeof raw?.breeding_timing_recommendation === "string" && raw.breeding_timing_recommendation.trim()
      ? clip(raw.breeding_timing_recommendation, 800)
      : timingLine(context, follicle, edema);
  return {
    summary: clip(String(raw?.summary ?? "The scan could not be read clearly."), 800),
    scan_type,
    estimated_follicle_mm: follicle,
    estimated_edema_grade: edema != null ? Math.max(0, Math.min(5, Math.round(edema))) : null,
    pregnancy_detected: asBool(raw?.pregnancy_detected ?? raw?.pregnancyDetected),
    estimated_gestational_days: asNumber(raw?.estimated_gestational_days ?? raw?.estimatedGestationalDays),
    twin_risk: raw?.twin_risk === true || raw?.twinRisk === true,
    breeding_timing_recommendation: recommendation,
    confidence,
    disclaimer: clip(String(raw?.disclaimer ?? timingDisclaimer()), 300),
  };
}

export async function analyzeUltrasoundImage(input: {
  imageBase64: string;
  mimeType: string;
  context: MareAiContext;
}): Promise<UltrasoundAnalysis | { error: "unconfigured" | "failed" }> {
  if (!geminiKey()) return { error: "unconfigured" };
  const prompt = [
    "You are assisting barn staff reading an equine reproductive ultrasound. Return JSON only.",
    "Keys: summary, scan_type (ovarian_follicle|uterine_edema|pregnancy|unknown), estimated_follicle_mm, estimated_edema_grade (0-5), pregnancy_detected, estimated_gestational_days, twin_risk, breeding_timing_recommendation, confidence (low|medium|high), disclaimer.",
    "Do not invent measurements you cannot see. This is decision support, not a veterinary diagnosis.",
    `Mare context: ${JSON.stringify(input.context)}`,
  ].join("\n");
  try {
    const text = await generate([{ text: prompt }, imagePart(input.imageBase64, input.mimeType)]);
    if (!text) return { error: "failed" };
    return normalizeAnalysis(parseJsonObject(text), input.context);
  } catch {
    return { error: "failed" };
  }
}

function emptyFindings(): WalkthroughFindings {
  return {
    left_follicle_mm: null,
    right_follicle_mm: null,
    uterine_edema_grade: null,
    pregnancy_status: null,
    gestational_days: null,
    vesicle_size_mm: null,
    ovulation_detected: null,
    recommended_action: "",
  };
}

export function normalizeWalkthrough(raw: Record<string, unknown> | null, fallbackSpoken: string): WalkthroughReply {
  const findingsRaw = raw?.extractedFindings && typeof raw.extractedFindings === "object"
    ? (raw.extractedFindings as Record<string, unknown>)
    : raw ?? {};
  const status = String(findingsRaw.pregnancy_status ?? findingsRaw.pregnancyStatus ?? "");
  const pregnancy_status = (["unknown", "open", "pregnant", "twin", "reabsorbed"] as const).includes(status as WalkthroughFindings["pregnancy_status"] & string)
    ? (status as WalkthroughFindings["pregnancy_status"])
    : null;
  return {
    spokenReply: clip(String(raw?.spokenReply ?? raw?.spoken_reply ?? fallbackSpoken), 700),
    extractedFindings: {
      left_follicle_mm: asNumber(findingsRaw.left_follicle_mm ?? findingsRaw.leftFollicleMm),
      right_follicle_mm: asNumber(findingsRaw.right_follicle_mm ?? findingsRaw.rightFollicleMm),
      uterine_edema_grade: asNumber(findingsRaw.uterine_edema_grade ?? findingsRaw.uterineEdemaGrade),
      pregnancy_status,
      gestational_days: asNumber(findingsRaw.gestational_days ?? findingsRaw.gestationalDays),
      vesicle_size_mm: asNumber(findingsRaw.vesicle_size_mm ?? findingsRaw.vesicleSizeMm),
      ovulation_detected: asBool(findingsRaw.ovulation_detected ?? findingsRaw.ovulationDetected),
      recommended_action: clip(String(findingsRaw.recommended_action ?? findingsRaw.recommendedAction ?? ""), 400),
    },
  };
}

export async function walkthroughTurn(input: {
  imageBase64?: string | null;
  mimeType?: string | null;
  message: string;
  history: { role: string; text: string }[];
  context: MareAiContext;
}): Promise<WalkthroughReply | { error: "unconfigured" | "failed" }> {
  if (!geminiKey()) return { error: "unconfigured" };
  const history = input.history
    .slice(-8)
    .map((turn) => `${turn.role}: ${clip(turn.text, 400)}`)
    .join("\n");
  const prompt = [
    "You are a hands-free barn coach for equine palpation and ultrasound. Reply JSON only.",
    "Keys: spokenReply (short, speakable, 2-4 sentences), extractedFindings { left_follicle_mm, right_follicle_mm, uterine_edema_grade, pregnancy_status, gestational_days, vesicle_size_mm, ovulation_detected, recommended_action }.",
    "Use null when a finding is not visible. Decision support only.",
    `Mare context: ${JSON.stringify(input.context)}`,
    history ? `Recent turns:\n${history}` : "",
    `Staff said: ${clip(input.message, 800)}`,
  ]
    .filter(Boolean)
    .join("\n");
  const parts: unknown[] = [{ text: prompt }];
  if (input.imageBase64 && input.mimeType) parts.push(imagePart(input.imageBase64, input.mimeType));
  try {
    const text = await generate(parts);
    if (!text) return { error: "failed" };
    const parsed = parseJsonObject(text);
    if (!parsed) {
      return {
        spokenReply: clip(text, 700),
        extractedFindings: emptyFindings(),
      };
    }
    return normalizeWalkthrough(parsed, clip(text, 700));
  } catch {
    return { error: "failed" };
  }
}
