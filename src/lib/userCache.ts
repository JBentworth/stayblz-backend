/**
 * Short per-person answers for signed-in reads. A write for that person drops their saved answers,
 * so a send or a read is not hidden behind the timer. After the fresh window, the last answer is
 * returned at once and refreshed in the background. Tests skip this unless USER_CACHE=on.
 */

const TTL_MS = 20_000;
const STALE_MS = 5 * 60_000;
const MAX_SLOTS = 2_000;
const slots = new Map<string, { at: number; value: unknown; pending?: Promise<unknown> }>();
const inflight = new Map<string, Promise<unknown>>();

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.USER_CACHE === "on";
}

/** Tests and background fills: whether per-person answers are being kept. */
export function userCacheOn() {
  return cacheOn();
}

function store(slotKey: string, value: unknown) {
  slots.set(slotKey, { at: Date.now(), value });
  while (slots.size > MAX_SLOTS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
}

function start<T>(slotKey: string, load: () => Promise<T>): Promise<T> {
  const running = inflight.get(slotKey) as Promise<T> | undefined;
  if (running) return running;
  // A write drops the slot from `inflight`. A read that started before that write must not save its older answer.
  const current = () => inflight.get(slotKey) === work;
  const work: Promise<T> = load().then(
    (value) => {
      if (current()) {
        store(slotKey, value);
        inflight.delete(slotKey);
      }
      return value;
    },
    (error) => {
      if (current()) inflight.delete(slotKey);
      throw error;
    },
  );
  inflight.set(slotKey, work);
  return work;
}

function refresh<T>(slotKey: string, load: () => Promise<T>) {
  const slot = slots.get(slotKey);
  if (!slot || slot.pending) return;
  slot.pending = start(slotKey, load)
    .catch(() => undefined)
    .finally(() => {
      const current = slots.get(slotKey);
      if (current) delete current.pending;
    });
}

export async function rememberUser<T>(userId: string, key: string, load: () => Promise<T>, ttlMs = TTL_MS): Promise<T> {
  if (!cacheOn() || !userId) return load();
  const slotKey = `${userId}:${key}`;
  const hit = slots.get(slotKey);
  const age = hit ? Date.now() - hit.at : Infinity;
  const freshMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : TTL_MS;
  if (hit && age < freshMs) return hit.value as T;
  if (hit && age < STALE_MS) {
    refresh(slotKey, load);
    return hit.value as T;
  }
  try {
    return await start(slotKey, load);
  } catch (error) {
    const kept = slots.get(slotKey);
    if (kept && Date.now() - kept.at < STALE_MS) return kept.value as T;
    throw error;
  }
}

export function peekUser<T>(userId: string, key: string): T | undefined {
  if (!cacheOn() || !userId) return undefined;
  const hit = slots.get(`${userId}:${key}`);
  if (!hit || Date.now() - hit.at >= STALE_MS) return undefined;
  return hit.value as T;
}

export function storeUser(userId: string, key: string, value: unknown) {
  if (!cacheOn() || !userId) return;
  store(`${userId}:${key}`, value);
}

export function forgetUserKey(userId: string, key: string) {
  if (!userId || !key) return;
  const slotKey = `${userId}:${key}`;
  slots.delete(slotKey);
  inflight.delete(slotKey);
}

export function forgetUserPrefix(userId: string, keyPrefix: string) {
  if (!userId || !keyPrefix) return;
  const prefix = `${userId}:${keyPrefix}`;
  for (const key of [...slots.keys()]) if (key.startsWith(prefix)) slots.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
}

export function forgetUser(userId: string) {
  if (!userId) return;
  const prefix = `${userId}:`;
  for (const key of [...slots.keys()]) if (key.startsWith(prefix)) slots.delete(key);
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key);
}

/**
 * For a person's own writes: drops their saved answers just before the answer goes out, so the next read they make
 * (the chat list after sending, Claim Game after adding a card) is never the one from before the write.
 */
export function forgetBeforeAnswer(userId: string, res: { json: (body?: any) => any }, keyPrefix = "") {
  const json = res.json.bind(res);
  res.json = (body?: any) => {
    if (keyPrefix) forgetUserPrefix(userId, keyPrefix);
    else forgetUser(userId);
    return json(body);
  };
}

export function clearUserCache() {
  slots.clear();
  inflight.clear();
}
