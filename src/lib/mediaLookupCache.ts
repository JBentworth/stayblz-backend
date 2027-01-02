/**
 * Short metadata memory for signed-in photo routes. Visibility is stored per
 * viewer so a private horse cannot leak through another member's cache entry.
 * Tests skip this unless MEDIA_LOOKUP_CACHE=on.
 */

const TTL_MS = 30_000;
const STALE_MS = 2 * 60_000;
const MAX_SLOTS = 2_000;

type Slot<T> = { at: number; value: T; pending?: Promise<unknown> };

const slots = new Map<string, Slot<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.MEDIA_LOOKUP_CACHE === "on";
}

function evict() {
  while (slots.size > MAX_SLOTS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

export async function rememberMediaLookup<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (!cacheOn() || !key) return load();
  const hit = slots.get(key) as Slot<T> | undefined;
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < TTL_MS) return hit.value;
  const running = inflight.get(key) as Promise<T> | undefined;
  if (hit && age < STALE_MS) {
    if (!running) {
      const refresh = load().then((value) => {
        if (value != null) {
          slots.set(key, { at: Date.now(), value });
          evict();
        }
        return value;
      }).finally(() => {
        if (inflight.get(key) === refresh) inflight.delete(key);
      });
      inflight.set(key, refresh);
    }
    return hit.value;
  }
  if (running) return running;
  const work = load().then((value) => {
    if (value != null) {
      slots.set(key, { at: Date.now(), value });
      evict();
    }
    return value;
  });
  inflight.set(key, work);
  try {
    return await work;
  } catch (error) {
    const kept = slots.get(key) as Slot<T> | undefined;
    if (kept) return kept.value;
    throw error;
  } finally {
    if (inflight.get(key) === work) inflight.delete(key);
  }
}

export function dropMediaLookup(prefix: string) {
  for (const key of [...slots.keys()]) if (key.startsWith(prefix)) slots.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
}

export function clearMediaLookupCache() {
  slots.clear();
  inflight.clear();
}
