/**
 * Refresh-token rotation shared by /api/auth/refresh, /api/auth/session, and
 * signed-in routes whose access cookie expired before the page finished restoring.
 */
import { createHash } from "node:crypto";
import type { Request, Response } from "express";
import type { Session, User as ProviderUser } from "@supabase/supabase-js";
import { cookie, identity, persistentSession, providerUnavailable } from "./identity";
import { startSession } from "./session";
import type { User } from "../types";

const REFRESH_GRACE_MS = 25_000;
const REFRESH_GRACE_MAX = 500;
type RotatedRefresh = { at: number; user: ProviderUser; session: Session };
type RefreshAttempt =
  | { kind: "ok"; user: ProviderUser; session: Session }
  | { kind: "unavailable" }
  | { kind: "signed_out" };

const refreshGrace = new Map<string, RotatedRefresh>();
const refreshInflight = new Map<string, Promise<RefreshAttempt>>();

function refreshTokenKey(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function pruneRefreshGrace(now = Date.now()) {
  for (const [key, value] of refreshGrace) {
    if (now - value.at > REFRESH_GRACE_MS) refreshGrace.delete(key);
  }
  while (refreshGrace.size > REFRESH_GRACE_MAX) {
    const oldest = refreshGrace.keys().next().value;
    if (oldest === undefined) break;
    refreshGrace.delete(oldest);
  }
}

function rememberedRefresh(token: string) {
  pruneRefreshGrace();
  const hit = refreshGrace.get(refreshTokenKey(token));
  if (!hit) return null;
  if (Date.now() - hit.at > REFRESH_GRACE_MS) {
    refreshGrace.delete(refreshTokenKey(token));
    return null;
  }
  return hit;
}

function rememberRefresh(oldToken: string, user: ProviderUser, session: Session) {
  pruneRefreshGrace();
  refreshGrace.set(refreshTokenKey(oldToken), { at: Date.now(), user, session });
  pruneRefreshGrace();
}

/** Tests: drop the in-memory rotation grace cache. Never logs tokens. */
export function clearRefreshGraceCache() {
  refreshGrace.clear();
  refreshInflight.clear();
}

/**
 * How long a sign-in renewal waits for the provider. When the provider answers 5xx or the connection
 * drops, supabase-js retries the refresh with backoff for about 25 seconds before giving up, so an
 * expired session sat on the splash or the old page for ~25 s (SB-078). After this budget the answer is
 * "unavailable" (503, cookies kept); the renewal carries on in the background and, if it succeeds,
 * is remembered below so the app's retry gets the new session without rotating again.
 */
export const REFRESH_WAIT_MS = 5_000;

async function rotateRefreshToken(refreshToken: string): Promise<RefreshAttempt> {
  const existing = refreshInflight.get(refreshTokenKey(refreshToken));
  const rotation = existing ?? (async (): Promise<RefreshAttempt> => {
    const { data, error } = await identity
      .client()
      .auth.refreshSession({ refresh_token: refreshToken });
    if (providerUnavailable(error)) return { kind: "unavailable" };
    if (error || !data.session || !data.user?.email_confirmed_at) return { kind: "signed_out" };
    rememberRefresh(refreshToken, data.user, data.session);
    return { kind: "ok", user: data.user, session: data.session };
  })().catch((): RefreshAttempt => ({ kind: "unavailable" }));
  if (!existing) {
    const key = refreshTokenKey(refreshToken);
    void rotation.finally(() => {
      if (refreshInflight.get(key) === rotation) refreshInflight.delete(key);
    });
    refreshInflight.set(key, rotation);
  }
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<RefreshAttempt>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "unavailable" }), REFRESH_WAIT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([rotation, budget]);
  } finally {
    clearTimeout(timer);
  }
}

export type RenewedSession = { user: User; accessToken: string };

/**
 * Renews the sign-in pass from the refresh cookie. Sends the error answer itself (503, 403 suspended) and returns
 * null then; returns "signed_out" when there is nothing to renew, so each caller words that its own way.
 * A refresh token that was just rotated is reused for about 25 seconds so a retry after a 502 or timeout
 * does not clear the new session.
 */
export async function renewSession(req: Request, res: Response): Promise<RenewedSession | "signed_out" | null> {
  const refreshToken = cookie(req, "stayblz_refresh");
  if (!refreshToken) return "signed_out";
  try {
    const remembered = rememberedRefresh(refreshToken);
    if (remembered) {
      const user = await startSession(res, remembered.user, remembered.session, persistentSession(req));
      return user ? { user, accessToken: remembered.session.access_token } : null;
    }
    const attempt = await rotateRefreshToken(refreshToken);
    if (attempt.kind === "unavailable") {
      res.status(503).json({
        error: "Session renewal is unavailable. Try again shortly.",
      });
      return null;
    }
    if (attempt.kind === "signed_out") {
      const raced = rememberedRefresh(refreshToken);
      if (raced) {
        const user = await startSession(res, raced.user, raced.session, persistentSession(req));
        return user ? { user, accessToken: raced.session.access_token } : null;
      }
      const { clearSession } = await import("./identity.js");
      clearSession(res);
      return "signed_out";
    }
    const user = await startSession(res, attempt.user, attempt.session, persistentSession(req));
    return user ? { user, accessToken: attempt.session.access_token } : null;
  } catch {
    res
      .status(503)
      .json({ error: "Session renewal is unavailable. Try again shortly." });
    return null;
  }
}
