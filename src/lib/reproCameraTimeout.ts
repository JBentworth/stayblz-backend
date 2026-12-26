/** Hard timeouts so one stall or one channel cannot stall the overnight watch. */

export const FRAME_GRAB_TIMEOUT_MS = 10_000;
export const AI_VISION_TIMEOUT_MS = 20_000;
export const CHANNEL_TIMEOUT_MS = 10_000;
export const CHANNEL_RETRY_BACKOFF_MS = 400;
export const CRITICAL_REPEAT_MS = 3 * 60_000;
export const URGENT_COOLDOWN_MS = 5 * 60_000;
export const WATCHDOG_COOLDOWN_MS = 5 * 60_000;

let frameTimeoutMs = FRAME_GRAB_TIMEOUT_MS;
let aiTimeoutMs = AI_VISION_TIMEOUT_MS;
let channelTimeoutMs = CHANNEL_TIMEOUT_MS;
let retryBackoffMs = CHANNEL_RETRY_BACKOFF_MS;

export function cameraTimeouts() {
  return { frameTimeoutMs, aiTimeoutMs, channelTimeoutMs, retryBackoffMs };
}

/** Tests may shorten timeouts. Production always uses the life-safety defaults. */
export function setCameraTimeoutsForTests(next: Partial<{ frameTimeoutMs: number; aiTimeoutMs: number; channelTimeoutMs: number; retryBackoffMs: number }> | null) {
  frameTimeoutMs = next?.frameTimeoutMs ?? FRAME_GRAB_TIMEOUT_MS;
  aiTimeoutMs = next?.aiTimeoutMs ?? AI_VISION_TIMEOUT_MS;
  channelTimeoutMs = next?.channelTimeoutMs ?? CHANNEL_TIMEOUT_MS;
  retryBackoffMs = next?.retryBackoffMs ?? CHANNEL_RETRY_BACKOFF_MS;
}

export async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
