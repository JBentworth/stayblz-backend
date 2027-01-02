import { NextFunction, Request, Response } from 'express';
import crypto from 'crypto';
import { User } from '../types';
import type { User as ProviderUser } from '@supabase/supabase-js';
import { accessToken, identity, profile, providerUnavailable, tokenAal, tokenSubject } from '../lib/identity';
import { accountStore, peekAccount, roleRank, type AccountRow, type ApiRole } from '../lib/accounts';
import { checkedSession, forgetAccount, peekStaleSession } from '../lib/sessionCache';
import { DatabaseBusyError, withDatabaseDeadline } from '../lib/dbGate';
import { noteLastActive } from '../lib/lastActive';

const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Explicitly enabled local/test sessions only. Production uses verified Supabase
 * identities and HttpOnly cookies; this store is disabled on Render/production.
 */
const sessions = new Map<string, { user: User; expiresAt: number }>();
const SESSION_TTL_MS = 60 * 60 * 1000;
export interface AuthenticatedRequest extends Request {
  user: User;
  providerUser?: ProviderUser;
  account?: AccountRow;
}

export const MOCK_USERNAME = 'superadmin';
export const MOCK_PASSWORD =
  process.env.NODE_ENV === 'test'
    ? 'unit-test-only-password'
    : (process.env.DEMO_ADMIN_PASSWORD ?? '');
export const demoEnabled = () =>
  process.env.NODE_ENV !== 'production' &&
  process.env.RENDER !== 'true' &&
  process.env.ENABLE_PUBLIC_DEMO === 'true' &&
  !!MOCK_PASSWORD;

export const mockUser: User = {
  id: 'u1',
  username: MOCK_USERNAME,
  displayName: 'Super Admin',
  role: 'superadmin',
};

export function createSession(user: User): string {
  for (const [token, session] of sessions) {
    if (session.expiresAt <= Date.now()) sessions.delete(token);
  }
  if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value!);
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { user, expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

export function destroySession(token: string): void {
  sessions.delete(token);
}

export function getSessionUser(token: string | undefined): User | undefined {
  if (!token || !demoEnabled()) return undefined;
  const session = sessions.get(token);
  if (!session) return undefined;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return undefined;
  }
  return session.user;
}

export const suspendedMessage =
  'This account is suspended. Contact Stayblz support if you think this is a mistake.';

/** Why a sign-in check refused: carried out of the cached check so each refusal keeps its own answer. */
class Refused extends Error {
  constructor(readonly kind: 'unavailable' | 'signed_out') {
    super(kind);
  }
}

/**
 * A provider or database timeout is not remembered as a signed-in session, but it is remembered
 * for a few seconds as "unavailable". Otherwise every poll of /api/auth/session starts another
 * 15 second check and holds another database call.
 */
const UNAVAILABLE_MS = 5_000;
const unavailableUntil = new Map<string, number>();

function unavailableKey(token: string) {
  return crypto.createHash('sha256').update(token).digest('base64url');
}

function stillUnavailable(token: string) {
  const until = unavailableUntil.get(unavailableKey(token));
  if (!until) return false;
  if (until <= Date.now()) {
    unavailableUntil.delete(unavailableKey(token));
    return false;
  }
  return true;
}

function rememberUnavailable(token: string) {
  unavailableUntil.set(unavailableKey(token), Date.now() + UNAVAILABLE_MS);
  if (unavailableUntil.size > 2_000) unavailableUntil.delete(unavailableUntil.keys().next().value!);
}

/** Tests. */
export function clearAuthCooldown() {
  unavailableUntil.clear();
}

/** The outcome of one sign-in check: who it is, or the answer to send instead. */
export type SessionCheck =
  | { ok: true; user: User; providerUser?: ProviderUser; account?: AccountRow }
  | { ok: false; status: 401 | 403 | 503; body: { error: string; code?: string } };

/**
 * Verifies the provider session and loads the account row, so a suspension or role change applies
 * straight away, not when the token expires. The answer is remembered for a few seconds
 * (lib/sessionCache.ts: both checks are a long trip to the database) and dropped the moment Stayblz
 * changes the account or the session.
 */
function staleClaimGameRead(req: Request, token: string, allowMfaPending: boolean): SessionCheck | null {
  const stale = peekStaleSession(token);
  if (!stale) return null;
  if (stale.account.status !== 'active')
    return { ok: false, status: 403, body: { code: 'account_suspended', error: suspendedMessage } };
  const user = profile(stale.user, stale.account, tokenAal(token));
  if (user.mfaPending && !allowMfaPending)
    return { ok: false, status: 403, body: { code: 'mfa_required', error: 'Enter your 2-step login code to continue.' } };
  return { ok: true, user, providerUser: stale.user, account: stale.account };
}

function allowStaleClaimGameRead(req: Request) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = String(req.originalUrl ?? req.url ?? '');
  return path.startsWith('/api/claim-game');
}

export async function checkSession(req: Request, allowMfaPending: boolean, tokenOverride?: string): Promise<SessionCheck> {
  const token = tokenOverride ?? accessToken(req);
  const demo = getSessionUser(token);
  if (demo) return { ok: true, user: demo };
  if (!token || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
    return { ok: false, status: 401, body: { error: 'Sign in to continue.' } };
  const staleOk = allowStaleClaimGameRead(req);
  if (stillUnavailable(token)) {
    if (staleOk) {
      const stale = staleClaimGameRead(req, token, allowMfaPending);
      if (stale) return stale;
    }
    return { ok: false, status: 503, body: { error: 'Account verification is unavailable. Try again shortly.' } };
  }
  try {
    const checked = await withDatabaseDeadline(6_000, () => checkedSession(token, async () => {
      // The account row is an indexed primary-key read. Start it beside the provider check so a
      // cache miss waits for one ocean trip, not two in a row. The peeked row is used only after
      // the provider confirms the same user id; a failed peek falls through to the verified load.
      const guessed = tokenSubject(token);
      const peek = guessed && ACCOUNT_ID.test(guessed) ? peekAccount(guessed).then((row) => row, () => null) : null;
      const { data, error } = await identity.user(token);
      if (providerUnavailable(error)) throw new Refused('unavailable');
      if (error || !data.user || !data.user.email_confirmed_at) throw new Refused('signed_out');
      let account = peek && data.user.id === guessed ? await peek : null;
      if (!account) account = await accountStore.load(data.user.id);
      return { user: data.user, account };
    }));
    const { account } = checked;
    if (account.status !== 'active')
      return { ok: false, status: 403, body: { code: 'account_suspended', error: suspendedMessage } };
    const user = profile(checked.user, account, tokenAal(token));
    if (user.mfaPending && !allowMfaPending)
      return { ok: false, status: 403, body: { code: 'mfa_required', error: 'Enter your 2-step login code to continue.' } };
    return { ok: true, user, providerUser: checked.user, account };
  } catch (reason) {
    if (reason instanceof Refused && reason.kind === 'signed_out')
      return { ok: false, status: 401, body: { error: 'Sign in with a verified account to continue.' } };
    // A full PostgREST gate is over in about two seconds. Remembering it for five
    // seconds made every later signed-in read, including /api/workspaces, fail at once.
    const gateBusy = reason instanceof DatabaseBusyError || (reason instanceof Error && /database_busy/i.test(reason.message));
    if (!gateBusy) rememberUnavailable(token);
    if (staleOk) {
      const stale = staleClaimGameRead(req, token, allowMfaPending);
      if (stale) return stale;
    }
    return { ok: false, status: 503, body: { error: 'Account verification is unavailable. Try again shortly.' } };
  }
}

function authenticate(allowMfaPending: boolean) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let checked = await checkSession(req, allowMfaPending);
    // The app can paint a cached signed-in shell and call /api/workspaces before
    // /api/auth/session finishes renewing. If the refresh cookie is on this
    // request, renew here instead of answering 401.
    if (!checked.ok && checked.status === 401) {
      const { cookie } = await import("../lib/identity.js");
      if (cookie(req, "stayblz_refresh")) {
        const { renewSession } = await import("../lib/sessionRefresh.js");
        const renewed = await renewSession(req, res);
        if (res.headersSent) return;
        if (renewed && renewed !== "signed_out") {
          checked = await checkSession(req, allowMfaPending, renewed.accessToken);
        }
      }
    }
    if (!checked.ok) {
      res.status(checked.status).json(checked.body);
      return;
    }
    const request = req as AuthenticatedRequest;
    request.user = checked.user;
    if (checked.providerUser) request.providerUser = checked.providerUser;
    if (checked.account) request.account = checked.account;
    noteLastActive(checked.user.id);
    // Anything this person changes about their own account or session (profile, password, 2-step login,
    // "View as", closing the account) is read fresh on their next request.
    if (checked.account && req.method !== 'GET' && req.method !== 'HEAD' && req.originalUrl.startsWith('/api/auth/')) {
      const id = checked.user.id;
      forgetAccount(id);
      res.on('finish', () => forgetAccount(id));
    }
    next();
  };
}

/** A fully signed-in account (2-step login passed when it is turned on). */
export const requireAuth = authenticate(false);
/** Signed in with a password; the 2-step code may still be outstanding. */
export const requireSession = authenticate(true);

/**
 * Platform staff check. Uses the role the person is currently acting with, so
 * "View as: Customer" really does remove admin access until switched back.
 * Set REQUIRE_STAFF_MFA=true to make 2-step login mandatory for staff.
 */
export function requireRole(minimum: Exclude<ApiRole, 'member'>) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as Partial<AuthenticatedRequest>).user;
    if (user?.passwordSetupRequired) {
      res.status(403).json({ error: 'Set your account password before opening administration.' });
      return;
    }
    if (!user || roleRank(user.role) < roleRank(minimum)) {
      res.status(403).json({
        error: minimum === 'superadmin' ? 'This page requires superadmin access.' : 'This page requires admin access.',
      });
      return;
    }
    if (process.env.REQUIRE_STAFF_MFA === 'true' && user.id !== 'u1' && !user.mfa?.verified) {
      res.status(403).json({
        code: 'mfa_setup_required',
        error: 'Turn on 2-step login on your Profile page before opening administration.',
      });
      return;
    }
    next();
  };
}

/**
 * Attaches the signed-in account when there is a valid session, and otherwise carries on
 * as a guest. Used by public pages that show a little more to members.
 */
export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!accessToken(req)) {
    next();
    return;
  }
  // Any refusal from the full check simply means "guest" here.
  const guest = {
    status: () => guest,
    json: () => {
      next();
      return guest;
    },
    setHeader: () => guest,
  } as unknown as Response;
  void authenticate(false)(req, guest, next);
}
