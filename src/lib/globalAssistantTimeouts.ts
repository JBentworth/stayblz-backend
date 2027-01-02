/**
 * Shared Stayblz AI chat deadlines. Lookups stay short, each model attempt is
 * bounded, and the whole request ends before a reverse proxy idle timeout.
 */

export const ASSISTANT_LOOKUP_MS = 2_500;
export const ASSISTANT_DIRECTORY_LOOKUP_MS = 2_000;
export const ASSISTANT_MODEL_TIMEOUT_MS = 18_000;
export const ASSISTANT_LIVE_SEARCH_TIMEOUT_MS = 18_000;
export const ASSISTANT_REQUEST_DEADLINE_MS = 22_000;
export const ASSISTANT_SSE_KEEPALIVE_MS = 4_500;

function envMs(name: string, fallback: number, max: number) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.floor(raw), max);
}

export function assistantLookupMs() {
  return envMs("ASSISTANT_LOOKUP_MS", ASSISTANT_LOOKUP_MS, ASSISTANT_LOOKUP_MS);
}

export function assistantDirectoryLookupMs() {
  return envMs("ASSISTANT_DIRECTORY_LOOKUP_MS", ASSISTANT_DIRECTORY_LOOKUP_MS, ASSISTANT_DIRECTORY_LOOKUP_MS);
}

export function assistantModelTimeoutMs() {
  return envMs("ASSISTANT_MODEL_TIMEOUT_MS", ASSISTANT_MODEL_TIMEOUT_MS, 20_000);
}

export function assistantRequestDeadlineMs() {
  return envMs("ASSISTANT_REQUEST_DEADLINE_MS", ASSISTANT_REQUEST_DEADLINE_MS, 22_000);
}

export function assistantSseKeepaliveMs() {
  return envMs("ASSISTANT_SSE_KEEPALIVE_MS", ASSISTANT_SSE_KEEPALIVE_MS, 5_000);
}

export async function boundLookup<T>(work: (signal: AbortSignal) => Promise<T>, fallback: T, ms = assistantLookupMs()): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work(controller.signal).catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(fallback);
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (!controller.signal.aborted) controller.abort();
  }
}

export function abortError() {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

export async function raceAbort<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) throw abortError();
  return await Promise.race([
    work,
    new Promise<T>((_, reject) => {
      const onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
}
