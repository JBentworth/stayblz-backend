/**
 * One process, one PostgREST pool. A horse page used to open a handful of reads, and opening a few
 * horses also asked for posts, notifications and updates. The pool answers 503 when it is full, and
 * the routes say "temporarily unavailable".
 *
 * The cap and the read retry run only when `DB_REQUEST_GATE` is exactly `on`.
 * Unset, empty, `off`, or `ON` leaves every call through. `DB_REQUEST_GATE_LIMIT` is how many
 * database calls may be in flight once the gate is on (default 16). It is turned on separately, after approval.
 */

type Fetch = typeof globalThis.fetch;

function limit() {
  if ((process.env.DB_REQUEST_GATE ?? "").trim() !== "on") return 0;
  const n = Number(process.env.DB_REQUEST_GATE_LIMIT ?? 16);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 16;
}

let active = 0;
const waiters: Array<() => void> = [];

function acquire(): Promise<void> {
  const max = limit();
  if (max <= 0) return Promise.resolve();
  if (active < max) {
    active += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waiters.push(() => {
      active += 1;
      resolve();
    });
  });
}

function release() {
  if (limit() <= 0) return;
  active = Math.max(0, active - 1);
  const next = waiters.shift();
  if (next) next();
}

function methodOf(input: RequestInfo | URL, init?: RequestInit) {
  const raw = init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
  return String(raw || "GET").toUpperCase();
}

const read = (method: string) => method === "GET" || method === "HEAD";

/** A 15s abort that is tried again makes one slow read take about 30s. Timeouts are not retried. */
function timedOut(error: unknown) {
  const name = (error as { name?: string } | null)?.name ?? "";
  return name === "TimeoutError" || name === "AbortError";
}

function withTimeout(init: RequestInit | undefined, own: boolean): RequestInit | undefined {
  if (!own) return init;
  return { ...init, signal: AbortSignal.timeout(15_000) };
}

async function once(base: Fetch, input: RequestInfo | URL, init: RequestInit | undefined) {
  await acquire();
  try {
    return await base(input, init);
  } finally {
    release();
  }
}

/** The fetch Supabase uses. Reads that fail on a busy pool are tried once more. Writes are not. */
export function databaseFetch(base: Fetch): Fetch {
  return async (input, init) => {
    const method = methodOf(input, init);
    const ownTimeout = !init?.signal;
    const send = () => once(base, input, withTimeout(init, ownTimeout));
    try {
      const first = await send();
      if (!read(method) || (first.status !== 502 && first.status !== 503 && first.status !== 504)) return first;
      await first.body?.cancel().catch(() => undefined);
      return send();
    } catch (error) {
      if (!read(method) || timedOut(error)) throw error;
      return send();
    }
  };
}

/** Tests. */
export function resetDatabaseGate() {
  active = 0;
  waiters.length = 0;
}
