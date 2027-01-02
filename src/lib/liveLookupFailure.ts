/**
 * Classify a live Gemini or xAI lookup failure the same way Stayblz AI
 * degrades stakes questions: billing/auth, rate limit, provider error, timeout.
 * A classified failure is never a true "no public records" miss.
 */

export type LiveLookupFailureCode =
  | "provider_payment_required"
  | "rate_limited"
  | "provider_error"
  | "timeout";

export type LiveLookupSource = "stayblz_records" | "public_records" | "none";

export type LiveLookupProviderFailure = {
  provider: "gemini" | "xai" | "stored" | "none";
  reason: string;
  code: LiveLookupFailureCode | "not_found" | "unconfigured";
};

export function statusFromReason(reason: string | null | undefined) {
  const match = /HTTP\s+(\d{3})/i.exec(reason ?? "");
  return match ? Number(match[1]) : null;
}

export function classifyLiveLookupFailure(input: {
  status?: number | null;
  timedOut?: boolean;
  reason?: string | null;
}): LiveLookupFailureCode | null {
  if (input.timedOut) return "timeout";
  const status = input.status ?? statusFromReason(input.reason);
  if (status === 408) return "timeout";
  if (status === 401 || status === 402 || status === 403) return "provider_payment_required";
  if (status === 429) return "rate_limited";
  if (status != null && status >= 500) return "provider_error";
  const reason = input.reason ?? "";
  if (/timed out|timeout/i.test(reason)) return "timeout";
  if (/HTTP\s+5\d\d/i.test(reason) || /request failed|lookup failed/i.test(reason)) return "provider_error";
  return null;
}

export function liveLookupUnavailable(failures: Array<{ code?: string | null }>) {
  return failures.some((row) =>
    row.code === "provider_payment_required" ||
    row.code === "rate_limited" ||
    row.code === "provider_error" ||
    row.code === "timeout",
  );
}

export function healthErrorCode(status: number | null, reason?: string | null) {
  const classified = classifyLiveLookupFailure({ status, reason });
  if (classified === "provider_payment_required") return "payment_required";
  if (classified) return classified;
  if (status != null) return String(status);
  if (/not set|off/i.test(reason ?? "")) return "unconfigured";
  return "error";
}
