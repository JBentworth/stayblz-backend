/**
 * Background jobs share a small PostgREST slice. A busy pool or a timeout should
 * wait with jitter and then stop, instead of retrying in a tight parallel loop.
 */
import { DatabaseBusyError } from "./dbGate";

export function isDatabaseBusy(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof DatabaseBusyError) return true;
  const name = typeof error === "object" && error && "name" in error ? String((error as { name?: string }).name ?? "") : "";
  const message =
    typeof error === "object" && error && "message" in error
      ? String((error as { message?: string }).message ?? "")
      : String(error);
  return (
    name === "DatabaseBusyError" ||
    name === "TimeoutError" ||
    name === "AbortError" ||
    /database_busy/i.test(message) ||
    /aborted due to timeout/i.test(message)
  );
}

/** 200–500ms on the first retry, then a short extra wait. Tests can pass a tiny cap. */
export function busyBackoffMs(attempt: number, capMs = 1_200): number {
  const base = Math.min(capMs, 200 * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * 180);
  return Math.min(capMs, base + jitter);
}

export function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Try `work`. On database_busy or timeout, wait with jitter and try once more.
 * A second busy result is thrown so the caller can bail out.
 */
export async function withBusyBackoff<T>(work: () => Promise<T>, attempts = 2): Promise<T> {
  let last: unknown;
  const tries = Math.max(1, attempts);
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      return await work();
    } catch (error) {
      last = error;
      if (!isDatabaseBusy(error) || attempt === tries - 1) throw error;
      await sleep(busyBackoffMs(attempt));
    }
  }
  throw last;
}
