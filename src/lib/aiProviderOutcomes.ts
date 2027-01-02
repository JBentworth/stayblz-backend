/**
 * Last Gemini and xAI call outcomes for /api/status.
 * Horse lookup, chat, stream, briefing, invoice, speech, and other Stayblz AI
 * calls all record here so a later successful chat is not hidden behind an
 * older lookup 402.
 */

export type AiProviderName = "gemini" | "xai";

export type AiProviderOutcomeStatus = "ok" | "payment_required" | "quota" | "error" | "timeout" | "unknown";

export type AiProviderOutcome = {
  status: AiProviderOutcomeStatus;
  at: string | null;
  httpStatus: number | null;
};

const lastOutcome: Record<AiProviderName, AiProviderOutcome> = {
  gemini: { status: "unknown", at: null, httpStatus: null },
  xai: { status: "unknown", at: null, httpStatus: null },
};

export function outcomeFromHttp(status: number): AiProviderOutcomeStatus {
  if (status === 402) return "payment_required";
  if (status === 403) return "quota";
  if (status === 408) return "timeout";
  if (status >= 200 && status < 300) return "ok";
  return "error";
}

export function noteAiProviderOutcome(provider: AiProviderName, status: AiProviderOutcomeStatus, httpStatus: number | null) {
  lastOutcome[provider] = { status, at: new Date().toISOString(), httpStatus };
}

export function noteAiProviderHttp(provider: AiProviderName, httpStatus: number) {
  noteAiProviderOutcome(provider, outcomeFromHttp(httpStatus), httpStatus);
}

export function aiProviderStatus() {
  return {
    gemini: lastOutcome.gemini.status,
    geminiAt: lastOutcome.gemini.at,
    geminiHttpStatus: lastOutcome.gemini.httpStatus,
    xai: lastOutcome.xai.status,
    xaiAt: lastOutcome.xai.at,
    xaiHttpStatus: lastOutcome.xai.httpStatus,
    last: {
      gemini: { ...lastOutcome.gemini },
      xai: { ...lastOutcome.xai },
    },
  };
}

export function resetAiProviderOutcomesForTests() {
  if (process.env.NODE_ENV !== "test") return;
  lastOutcome.gemini = { status: "unknown", at: null, httpStatus: null };
  lastOutcome.xai = { status: "unknown", at: null, httpStatus: null };
}
