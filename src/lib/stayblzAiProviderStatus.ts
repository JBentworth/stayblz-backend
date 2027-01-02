/**
 * Last Stayblz AI provider outcomes for GET /api/status.
 * Records Gemini, xAI, and OpenAI results from invoice drafts, other
 * runStayblzAi tools, and assistant speech. Keys and prompts are never stored.
 */

export type StayblzAiProviderName = "gemini" | "xai" | "openai";

export type StayblzAiProviderOutcomeStatus =
  | "ok"
  | "payment_required"
  | "quota"
  | "error"
  | "timeout"
  | "unknown";

export type StayblzAiProviderOutcome = {
  status: StayblzAiProviderOutcomeStatus;
  at: string | null;
  httpStatus: number | null;
};

const lastOutcome: Record<StayblzAiProviderName, StayblzAiProviderOutcome> = {
  gemini: { status: "unknown", at: null, httpStatus: null },
  xai: { status: "unknown", at: null, httpStatus: null },
  openai: { status: "unknown", at: null, httpStatus: null },
};

export function outcomeFromHttp(status: number): StayblzAiProviderOutcomeStatus {
  if (status === 402) return "payment_required";
  if (status === 403 || status === 429) return "quota";
  if (status === 408) return "timeout";
  if (status >= 200 && status < 300) return "ok";
  return "error";
}

export function noteStayblzAiProvider(
  provider: StayblzAiProviderName,
  status: StayblzAiProviderOutcomeStatus,
  httpStatus: number | null,
) {
  lastOutcome[provider] = { status, at: new Date().toISOString(), httpStatus };
}

export function stayblzAiProviderStatus() {
  return {
    gemini: lastOutcome.gemini.status,
    geminiAt: lastOutcome.gemini.at,
    geminiHttpStatus: lastOutcome.gemini.httpStatus,
    xai: lastOutcome.xai.status,
    xaiAt: lastOutcome.xai.at,
    xaiHttpStatus: lastOutcome.xai.httpStatus,
    openai: lastOutcome.openai.status,
    openaiAt: lastOutcome.openai.at,
    openaiHttpStatus: lastOutcome.openai.httpStatus,
    last: {
      gemini: { ...lastOutcome.gemini },
      xai: { ...lastOutcome.xai },
      openai: { ...lastOutcome.openai },
    },
  };
}

export function resetStayblzAiProviderStatusForTests() {
  if (process.env.NODE_ENV !== "test") return;
  lastOutcome.gemini = { status: "unknown", at: null, httpStatus: null };
  lastOutcome.xai = { status: "unknown", at: null, httpStatus: null };
  lastOutcome.openai = { status: "unknown", at: null, httpStatus: null };
}
