/**
 * Recent Stayblz AI and race-briefing health for GET /api/status.
 * A timeout, a provider payment error, or a failed briefing marks the public status degraded.
 */

export type AiProviderState = "ok" | "checking" | "payment_required" | "quota" | "failing" | "off";

export type RaceBriefingHealth = {
  state: "ok" | "checking" | "failing";
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  timeouts: number;
  errors: number;
};

export type AiProviderHealth = {
  state: AiProviderState;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  host: string | null;
};

const RECENT_MS = 15 * 60_000;

let lastBriefingOkAt: string | null = null;
let lastBriefingErrorAt: string | null = null;
let lastBriefingError: string | null = null;
let briefingTimeouts = 0;
let briefingErrors = 0;

let lastProviderOkAt: string | null = null;
let lastProviderErrorAt: string | null = null;
let lastProviderError: string | null = null;
let lastProviderHost: string | null = null;
let providerState: AiProviderState = "checking";

function nowIso() {
  return new Date().toISOString();
}

function recent(at: string | null) {
  if (!at) return false;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && Date.now() - ms <= RECENT_MS;
}

export function noteBriefingOk() {
  lastBriefingOkAt = nowIso();
  lastBriefingError = null;
}

export function noteBriefingTimeout() {
  lastBriefingErrorAt = nowIso();
  lastBriefingError = "briefing_timeout";
  briefingTimeouts += 1;
}

export function noteBriefingError(reason = "briefing_error") {
  lastBriefingErrorAt = nowIso();
  lastBriefingError = reason.slice(0, 80);
  briefingErrors += 1;
}

export function noteAiProviderOk(host?: string | null) {
  lastProviderOkAt = nowIso();
  lastProviderError = null;
  lastProviderHost = host ?? lastProviderHost;
  providerState = "ok";
}

export function noteAiProviderFailure(status: number | null, host?: string | null, detail?: string | null) {
  lastProviderErrorAt = nowIso();
  lastProviderHost = host ?? lastProviderHost;
  if (status === 402) {
    providerState = "payment_required";
    lastProviderError = "payment_required";
    return;
  }
  if (status === 401 || status === 403) {
    providerState = /quota|billing|payment/i.test(detail ?? "") || status === 403 ? "quota" : "failing";
    lastProviderError = providerState;
    return;
  }
  providerState = "failing";
  lastProviderError = detail?.slice(0, 80) || (status != null ? `http_${status}` : "upstream");
}

export function raceBriefingHealth(): RaceBriefingHealth {
  const failing = recent(lastBriefingErrorAt) && (!lastBriefingOkAt || lastBriefingErrorAt! > lastBriefingOkAt);
  return {
    state: failing ? "failing" : lastBriefingOkAt ? "ok" : "checking",
    lastOkAt: lastBriefingOkAt,
    lastErrorAt: lastBriefingErrorAt,
    lastError: lastBriefingError,
    timeouts: briefingTimeouts,
    errors: briefingErrors,
  };
}

export function aiProviderHealth(): AiProviderHealth {
  if (providerState === "checking" && !lastProviderOkAt && !lastProviderErrorAt) {
    return { state: "checking", lastOkAt: null, lastErrorAt: null, lastError: null, host: lastProviderHost };
  }
  const failing = providerState !== "ok" && providerState !== "checking" && recent(lastProviderErrorAt)
    && (!lastProviderOkAt || lastProviderErrorAt! > lastProviderOkAt);
  return {
    state: failing ? providerState : lastProviderOkAt ? "ok" : providerState,
    lastOkAt: lastProviderOkAt,
    lastErrorAt: lastProviderErrorAt,
    lastError: lastProviderError,
    host: lastProviderHost,
  };
}

export function resetAiHealthForTests() {
  lastBriefingOkAt = null;
  lastBriefingErrorAt = null;
  lastBriefingError = null;
  briefingTimeouts = 0;
  briefingErrors = 0;
  lastProviderOkAt = null;
  lastProviderErrorAt = null;
  lastProviderError = null;
  lastProviderHost = null;
  providerState = "checking";
}
