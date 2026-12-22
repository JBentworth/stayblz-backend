import { touchLastActive } from "./alertStore";
import { isUuid } from "../middleware/stable";

const seen = new Map<string, number>();
const WINDOW_MS = 15 * 60_000;

/** Update last_active_at at most once per ~15 minutes. Never throws, never waits. */
export function noteLastActive(userId: string | null | undefined) {
  if (!userId || !isUuid(userId)) return;
  const now = Date.now();
  const prev = seen.get(userId) ?? 0;
  if (now - prev < WINDOW_MS) return;
  seen.set(userId, now);
  if (seen.size > 20_000) seen.delete(seen.keys().next().value!);
  void touchLastActive(userId).catch(() => undefined);
}
