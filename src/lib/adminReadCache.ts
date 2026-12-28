/**
 * Short in-process answers for admin directory and queue reads. Writes drop the
 * matching prefix so a publish, decision, or account change is not hidden.
 * Tests skip this unless FRESH_CACHE=on.
 */
import { dropFreshPrefix, remember, type FreshOptions } from "./freshCache";

export const ADMIN_READ_CACHE: FreshOptions = { ttlMs: 15_000, staleMs: 30_000, timeoutMs: 8_000 };

export function rememberAdminRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  return remember(`admin-read:${key}`, ADMIN_READ_CACHE, load);
}

export function dropAdminReadCache(prefix = "") {
  dropFreshPrefix(`admin-read:${prefix}`);
}
