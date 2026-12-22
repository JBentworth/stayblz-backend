/**
 * Short answers for public reads. A fresh hit is returned as stored. A stale hit is returned at once
 * and refreshed in the background. A cold miss waits up to timeoutMs. If that wait fails and an older
 * value is still inside staleMs, that value is returned. Tests skip this unless FRESH_CACHE=on, so a
 * database failure in the suite still surfaces instead of a remembered row.
 */

type Slot<T> = { value: T; at: number; pending?: Promise<unknown> };

const slots = new Map<string, Slot<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
const MAX_SLOTS = 800;

export type FreshOptions = { ttlMs: number; staleMs: number; timeoutMs: number; keepLast?: boolean };

export class FreshTimeout extends Error {
  constructor() {
    super("fresh_timeout");
    this.name = "FreshTimeout";
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new FreshTimeout()), ms);
    if (typeof timer.unref === "function") timer.unref();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function evict() {
  while (slots.size > MAX_SLOTS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

function keep<T>(key: string, value: T) {
  if (value == null) return;
  slots.set(key, { value, at: Date.now() });
  evict();
}

function start<T>(key: string, load: () => Promise<T>): Promise<T> {
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const work: Promise<T> = load().then(
    (value) => {
      // Stored only while this load is still the current one for the key. dropFreshPrefix (or a newer load after
      // it) replaces it, so a read that started before a write can't put the old answer back.
      if (inflight.get(key) === work) keep(key, value);
      return value;
    },
    (error) => {
      throw error;
    },
  );
  inflight.set(key, work);
  const done = () => {
    if (inflight.get(key) === work) inflight.delete(key);
  };
  work.then(done, done);
  return work;
}

/** Remember a successful load. A late success after a timeout still fills the slot for the next caller. */
export async function fresh<T>(key: string, opts: FreshOptions, load: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const slot = slots.get(key) as Slot<T> | undefined;
  if (slot && now - slot.at <= opts.ttlMs) return slot.value;
  if (slot && (opts.keepLast || now - slot.at <= opts.staleMs)) {
    refresh(key, opts, load);
    return slot.value;
  }
  try {
    return await withTimeout(start(key, load), opts.timeoutMs);
  } catch (error) {
    const kept = slots.get(key) as Slot<T> | undefined;
    if (kept && (opts.keepLast || Date.now() - kept.at <= opts.staleMs)) return kept.value;
    throw error;
  }
}

function refresh<T>(key: string, opts: FreshOptions, load: () => Promise<T>) {
  const slot = slots.get(key) as Slot<T> | undefined;
  if (!slot || slot.pending) return;
  slot.pending = withTimeout(start(key, load), opts.timeoutMs)
    .catch(() => undefined)
    .finally(() => {
      const current = slots.get(key) as Slot<T> | undefined;
      if (current) delete current.pending;
    });
}

/** Routes call this. The test suite calls load() directly unless FRESH_CACHE=on. */
export function remember<T>(key: string, opts: FreshOptions, load: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === "test" && process.env.FRESH_CACHE !== "on") return load();
  return fresh(key, opts, load);
}

/** Wait for this load and store it. Warm-up uses this so one sale finishes before the next starts. */
export async function fillFresh<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === "test" && process.env.FRESH_CACHE !== "on") return load();
  return start(key, load);
}

export function clearFreshCache() {
  slots.clear();
  inflight.clear();
}

/**
 * Forget saved answers under a prefix, and any load for them still running: that load's answer is not stored, and
 * the next caller starts a fresh load instead of joining it.
 */
export function dropFreshPrefix(prefix: string) {
  for (const key of [...slots.keys()]) {
    if (key.startsWith(prefix)) slots.delete(key);
  }
  for (const key of [...inflight.keys()]) {
    if (key.startsWith(prefix)) inflight.delete(key);
  }
}

/** Reload a saved answer in the background. The previous answer stays until the new one arrives. */
export function refreshFresh<T>(key: string, opts: FreshOptions, load: () => Promise<T>) {
  if (process.env.NODE_ENV === "test" && process.env.FRESH_CACHE !== "on") return;
  const slot = slots.get(key) as Slot<T> | undefined;
  if (!slot) {
    void fresh(key, opts, load).catch(() => undefined);
    return;
  }
  slot.at = 0;
  refresh(key, opts, load);
}
