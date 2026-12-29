/**
 * High-reasoning explanation for paper-ticket coaching.
 * The model may explain and structure. It may not invent odds, probabilities, EV, or Kelly stakes.
 * Tests never call a real provider unless they mock fetch.
 */
import { aiConnection, geminiFlashConnection } from "./stayblzAiEngine";
import { PROMPT_VERSION } from "./paperTicketMath";

export const COACH_TIMEOUT_MS = 25_000;

export type CoachAiResult = {
  model: string;
  promptVersion: string;
  explanation: string;
  structure: Record<string, unknown>;
  inputTokens: number;
  outputTokens: number;
  usedAi: boolean;
};

const SYSTEM = [
  "You are Stayblz paper-ticket coaching.",
  "Educational and entertainment use only. Not financial, investment, or gambling advice.",
  "Simulated paper tickets only. Never tell anyone to deposit money, open a wagering account, or follow a link to place a real bet.",
  "All EV, takeout, overlay, and Kelly numbers in the facts were computed by Stayblz. Repeat those numbers. Do not recalculate them and do not invent missing ones.",
  "If a probability or odds price is missing, say it is missing.",
  "Return one JSON object with keys explanation (plain English, at most 1200 characters) and structure (object with betType, selections, stakeCents, why).",
].join(" ");

function envValue(name: string) {
  const value = (process.env[name] ?? "").trim();
  return value || null;
}

export function paperTicketAiModel() {
  return (
    envValue("PAPER_TICKET_AI_MODEL") ||
    envValue("STAYBLZ_AI_GEMINI_TIER4_MODEL") ||
    envValue("STAYBLZ_AI_MODEL") ||
    (envValue("GEMINI_API_KEY") ? "gemini-2.5-pro" : null) ||
    aiConnection()?.model ||
    "none"
  );
}

export function paperTicketAiConfigured() {
  if (process.env.NODE_ENV === "test" && process.env.PAPER_TICKET_AI_IN_TESTS !== "1") return false;
  return !!(envValue("GEMINI_API_KEY") || aiConnection());
}

function fallbackExplanation(facts: Record<string, unknown>): CoachAiResult {
  const notes = Array.isArray(facts.notes) ? facts.notes.map(String).join(" ") : "";
  return {
    model: "deterministic",
    promptVersion: PROMPT_VERSION,
    explanation:
      "Stayblz computed the overlay, takeout, expected value, and fractional Kelly figures in this response. " +
      (notes || "Use only the prices and probabilities that are on file.") +
      " This is paper-ticket coaching for education and entertainment, not a real wager.",
    structure: {
      betType: facts.suggestedBetType ?? "win",
      selections: facts.suggestedSelections ?? [],
      stakeCents: facts.suggestedStakeCents ?? 0,
      why: "Structured from the deterministic math. No model explanation was available.",
    },
    inputTokens: 0,
    outputTokens: 0,
    usedAi: false,
  };
}

async function geminiExplain(facts: unknown, model: string): Promise<CoachAiResult> {
  const key = envValue("GEMINI_API_KEY");
  if (!key) throw new Error("no_gemini");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COACH_TIMEOUT_MS);
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM }] },
          contents: [{ role: "user", parts: [{ text: JSON.stringify(facts) }] }],
          generationConfig: { temperature: 0.2, responseMimeType: "application/json", maxOutputTokens: 800 },
        }),
      },
    );
    if (!response.ok) throw new Error("gemini_unavailable");
    const body = (await response.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const text = body.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
    const parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
    return {
      model,
      promptVersion: PROMPT_VERSION,
      explanation: String(parsed.explanation ?? "").slice(0, 1200),
      structure: parsed.structure && typeof parsed.structure === "object" && !Array.isArray(parsed.structure) ? (parsed.structure as Record<string, unknown>) : {},
      inputTokens: Math.max(0, Number(body.usageMetadata?.promptTokenCount ?? 0) || 0),
      outputTokens: Math.max(0, Number(body.usageMetadata?.candidatesTokenCount ?? 0) || 0),
      usedAi: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function chatExplain(facts: unknown, model: string): Promise<CoachAiResult> {
  const connection = aiConnection();
  if (!connection) throw new Error("no_chat");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COACH_TIMEOUT_MS);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${connection.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "StayblzPaperTicket/1.0",
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 800,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: JSON.stringify(facts) },
        ],
      }),
    });
    if (!response.ok) throw new Error("chat_unavailable");
    const body = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = body.choices?.[0]?.message?.content ?? "";
    const parsed = JSON.parse(content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as Record<string, unknown>;
    return {
      model,
      promptVersion: PROMPT_VERSION,
      explanation: String(parsed.explanation ?? "").slice(0, 1200),
      structure: parsed.structure && typeof parsed.structure === "object" && !Array.isArray(parsed.structure) ? (parsed.structure as Record<string, unknown>) : {},
      inputTokens: Math.max(0, Number(body.usage?.prompt_tokens ?? 0) || 0),
      outputTokens: Math.max(0, Number(body.usage?.completion_tokens ?? 0) || 0),
      usedAi: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function explainPaperTicket(facts: Record<string, unknown>): Promise<CoachAiResult> {
  if (!paperTicketAiConfigured()) return fallbackExplanation(facts);
  const model = paperTicketAiModel();
  try {
    if (envValue("GEMINI_API_KEY") && /^gemini-/i.test(model)) return await geminiExplain(facts, model);
    if (aiConnection()) return await chatExplain(facts, model === "none" ? aiConnection()!.model : model);
    if (geminiFlashConnection()) return await geminiExplain(facts, model);
  } catch {
    return fallbackExplanation(facts);
  }
  return fallbackExplanation(facts);
}

export function userDailyCap() {
  const raw = Number(process.env.PAPER_TICKET_AI_USER_DAILY_CAP ?? 20);
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, 100) : 20;
}

export function globalDailyCap() {
  const raw = Number(process.env.PAPER_TICKET_AI_GLOBAL_DAILY_CAP ?? 400);
  return Number.isInteger(raw) && raw > 0 ? Math.min(raw, 5000) : 400;
}
