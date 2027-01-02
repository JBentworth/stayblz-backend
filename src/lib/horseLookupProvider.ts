/**
 * Shared horse-lookup provider gate. Gemini and xAI calls from AI Fill,
 * lookup-public, and the public horse lookup go through this breaker so one
 * 401, 402, or 429 stops the other stacks from calling the same dead provider.
 * A tripped provider stays closed for about 15 minutes. There is no retry on
 * that same request.
 */

export type HorseLookupProviderName = "gemini" | "xai";
export type HorseLookupBreakerReason = "payment_required" | "auth" | "rate_limited";

type BreakerRow = {
  reason: HorseLookupBreakerReason;
  until: number;
  httpStatus: number;
};

const breakers: Record<HorseLookupProviderName, BreakerRow | null> = {
  gemini: null,
  xai: null,
};

const DEFAULT_BREAKER_MS = 15 * 60 * 1000;

export function horseLookupBreakerMs() {
  const shared = Number(process.env.HORSE_LOOKUP_BREAKER_MS);
  if (Number.isFinite(shared) && shared >= 0 && shared <= 24 * 60 * 60 * 1000) return Math.floor(shared);
  const legacy = Number(process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS);
  if (Number.isFinite(legacy) && legacy >= 0 && legacy <= 24 * 60 * 60 * 1000) return Math.floor(legacy);
  return DEFAULT_BREAKER_MS;
}

function reasonFor(status: number): HorseLookupBreakerReason | null {
  if (status === 402) return "payment_required";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  return null;
}

function statusFor(reason: HorseLookupBreakerReason) {
  if (reason === "rate_limited") return 429;
  if (reason === "auth") return 401;
  return 402;
}

export function noteHorseLookupProvider(provider: HorseLookupProviderName, status: number) {
  const reason = reasonFor(status);
  if (!reason) return;
  const ms = horseLookupBreakerMs();
  if (ms <= 0) {
    breakers[provider] = null;
    return;
  }
  breakers[provider] = { reason, until: Date.now() + ms, httpStatus: status };
}

export function horseLookupProviderOpen(provider: HorseLookupProviderName): HorseLookupBreakerReason | null {
  const row = breakers[provider];
  if (!row) return null;
  if (row.until <= Date.now()) {
    breakers[provider] = null;
    return null;
  }
  return row.reason;
}

export function horseLookupBreakerSnapshot() {
  const one = (provider: HorseLookupProviderName) => {
    const open = horseLookupProviderOpen(provider);
    const row = breakers[provider];
    return {
      open: !!open,
      reason: open,
      httpStatus: open && row ? row.httpStatus : null,
      until: open && row ? new Date(row.until).toISOString() : null,
    };
  };
  return { gemini: one("gemini"), xai: one("xai") };
}

/** One provider call. An open breaker returns the stored status and does not send. */
export async function callHorseLookupProvider(
  provider: HorseLookupProviderName,
  send: () => Promise<Response>,
): Promise<Response> {
  const open = horseLookupProviderOpen(provider);
  if (open) return new Response("", { status: statusFor(open) });
  const started = Date.now();
  const response = await send();
  noteHorseLookupProvider(provider, response.status);
  console.info("[horse-lookup-provider]", JSON.stringify({ provider, status: response.status, ms: Date.now() - started }));
  return response;
}

export function resetHorseLookupBreakerForTests() {
  if (process.env.NODE_ENV !== "test") return;
  breakers.gemini = null;
  breakers.xai = null;
}
