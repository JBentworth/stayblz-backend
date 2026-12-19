/**
 * Short per-person answers for signed-in reads. A write for that person drops their saved answers,
 * so a send or a read is not hidden behind the timer. Tests skip this unless USER_CACHE=on.
 */

const TTL_MS = 20_000;
const MAX_SLOTS = 2_000;
const slots = new Map<string, { at: number; value: unknown }>();

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.USER_CACHE === "on";
}

export async function rememberUser<T>(userId: string, key: string, load: () => Promise<T>): Promise<T> {
  if (!cacheOn() || !userId) return load();
  const slotKey = `${userId}:${key}`;
  const hit = slots.get(slotKey);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value as T;
  const value = await load();
  slots.set(slotKey, { at: Date.now(), value });
  while (slots.size > MAX_SLOTS) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
  return value;
}

export function forgetUser(userId: string) {
  if (!userId) return;
  const prefix = `${userId}:`;
  for (const key of [...slots.keys()]) if (key.startsWith(prefix)) slots.delete(key);
}

export function clearUserCache() {
  slots.clear();
}
