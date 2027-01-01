import { createHash } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit, failureGuard } from "../middleware/authLimits";
import { visitorAddress } from "../lib/clientAddress";
import {
  MOCK_PASSWORD,
  MOCK_USERNAME,
  checkSession,
  createSession,
  destroySession,
  getSessionUser,
  demoEnabled,
  mockUser,
  requireAuth,
  requireSession,
  suspendedMessage,
  type AuthenticatedRequest,
} from "../middleware/auth";
import {
  identity,
  profile,
  resolveEmail,
  clearSession,
  cookie,
  accessToken,
  persistentSession,
  providerUnavailable,
  tokenAal,
} from "../lib/identity";
import { accountStore, AccountError } from "../lib/accounts";
import { forgetAccount, forgetToken } from "../lib/sessionCache";
import { profileInput, signupDetails, ACCEPTED_TERMS_VERSIONS } from "../lib/profileInput";
import { invalidPersonNameBody, rejectInvalidPersonName } from "../lib/realPersonName";
import { signupReferral } from "../lib/referral";
import { claimClientInvite, clientInviteToken } from "../lib/clientInvites";
import { startSession } from "../lib/session";
import { memberJoined } from "../lib/memberAlerts";
import { noteMemberJoined } from "../lib/alertTriggers";
import { deviceLabel } from "../lib/securityAlerts";
import accountSecurity from "./accountSecurity";
import googleSignIn from "./googleSignIn";
import appleSignIn from "./appleSignIn";
import passkeys from "./passkeys";
import { supabase } from "../lib/supabase";
import type { Session, User as ProviderUser } from "@supabase/supabase-js";
import type { User } from "../types";
import { sendAuthEmailError, isUnknownRecipient } from "../lib/authEmailErrors";
import { siteOrigin } from "../lib/site";

const router = Router();
const emailValid = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 254 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const strongPassword = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length >= 12 &&
  value.length <= 128 &&
  /[a-z]/.test(value) &&
  /[A-Z]/.test(value) &&
  /[0-9]/.test(value);
const confirmationUrl = () => `${siteOrigin()}/auth/confirm`;
/** The address a request is about, for per-address limits; null when there isn't one. */
const bodyEmail = (req: Request) =>
  typeof req.body?.email === "string" && req.body.email.length <= 254
    ? req.body.email.trim().toLowerCase()
    : null;
// Stops one inbox from being flooded with emails requested from many places.
const emailsToAddress = authLimit("email-to", 3, 15 * 60_000, bodyEmail);
const genericMail = {
  ok: true,
  message:
    "If the address can receive this request, an email will arrive shortly.",
};

/** Links a barn client after this person signs in with an invite token. Never blocks sign-in. */
async function keepClientInvite(userId: string, ...candidates: unknown[]) {
  const token = candidates.reduce<string | null>((found, value) => found ?? clientInviteToken(value), null);
  if (!token) return;
  await claimClientInvite(userId, token).catch(() => undefined);
}

/**
 * Wrong passwords are counted per account as well as per visitor, so spreading guesses over many addresses
 * doesn't help (docs/security.md). One device: 10 wrong passwords per 15 min; every device together: 50 per hour.
 * A correct password clears the count for that device. Tests can tune both with LOGIN_FAILURES_*.
 */
const loginFailuresHere = failureGuard("login-account-device", () => Number(process.env.LOGIN_FAILURES_PER_DEVICE ?? 10), 15 * 60_000);
const loginFailuresAll = failureGuard("login-account", () => Number(process.env.LOGIN_FAILURES_PER_ACCOUNT ?? 50), 60 * 60_000);

router.use((req, res, next) => {
  if (req.method !== "GET" && !req.is("application/json")) {
    res.status(415).json({ error: "Send account requests as JSON." });
    return;
  }
  next();
});

router.post(
  "/login",
  authLimit("login", 20, 60_000),
  asyncRoute(async (req, res) => {
    const { username, password } = req.body ?? {};
    // "Keep me signed in" is on unless the person turns it off.
    const remember = req.body?.remember !== false;
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      !username.trim() ||
      username.length > 254 ||
      password.length > 128
    ) {
      res.status(400).json({ error: "Enter your email and password." });
      return;
    }
    if (
      demoEnabled() &&
      username === MOCK_USERNAME &&
      password === MOCK_PASSWORD
    ) {
      res.json({ token: createSession(mockUser), user: mockUser });
      return;
    }
    try {
      const email = resolveEmail(username);
      if (!email) {
        res.status(401).json({ error: "Incorrect email or password." });
        return;
      }
      const account = email.toLowerCase();
      const here = `${account}|${visitorAddress(req)}`;
      if (loginFailuresHere.refuse(res, here) || loginFailuresAll.refuse(res, account)) return;
      const { data, error } = await identity
        .client()
        .auth.signInWithPassword({ email, password });
      if (providerUnavailable(error)) {
        res
          .status(503)
          .json({ error: "Sign-in is unavailable. Try again shortly." });
        return;
      }
      if (
        error?.status === 429 ||
        ["over_email_send_rate_limit", "over_request_rate_limit"].includes(
          error?.code ?? "",
        )
      ) {
        sendAuthEmailError(
          res,
          error,
          "Sign-in is temporarily limited. Please try again later.",
        );
        return;
      }
      if (error?.code === "user_banned") {
        res
          .status(403)
          .json({ code: "account_suspended", error: suspendedMessage });
        return;
      }
      if (error || !data.session || !data.user?.email_confirmed_at) {
        if (error?.code === "email_not_confirmed") {
          res.status(403).json({
            code: "email_not_confirmed",
            error:
              "Verify your email before logging in. Open the link in the email we sent you, or send a new one.",
          });
          return;
        }
        if (error) {
          loginFailuresHere.fail(here);
          loginFailuresAll.fail(account);
        }
        res
          .status(401)
          .json({ error: "Incorrect credentials or email not verified." });
        return;
      }
      loginFailuresHere.clear(here);
      const user = await startSession(res, data.user, data.session, remember);
      if (!user) return;
      await keepClientInvite(user.id, req.body?.clientInvite);
      await accountStore.record("auth.signed_in", user.id, user.id, {
        mfaPending: !!user.mfaPending,
        remember,
        // "Chrome on Windows": a new one tells the account owner (lib/securityAlerts.ts).
        device: deviceLabel(req.headers["user-agent"]),
      });
      res.json({ user });
    } catch {
      res
        .status(503)
        .json({ error: "Sign-in is unavailable. Try again shortly." });
    }
  }),
);

router.post(
  "/signup",
  authLimit("signup", 5, 60 * 60_000),
  asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    if (rejectInvalidPersonName(body.firstName, body.lastName, "signup")) {
      res.status(400).json(invalidPersonNameBody());
      return;
    }
    const details = signupDetails(body);
    if (
      !details ||
      !emailValid(body.email) ||
      !strongPassword(body.password) ||
      body.password !== body.confirmPassword
    ) {
      res.status(400).json({
        error:
          "Enter your name, a valid email, and matching passwords of 12–128 characters with uppercase, lowercase, and a number.",
      });
      return;
    }
    if (
      body.acceptTerms !== true ||
      body.ageConfirmed !== true ||
      !ACCEPTED_TERMS_VERSIONS.includes(body.termsVersion)
    ) {
      res.status(400).json({
        code: "terms_required",
        error:
          "Confirm you are 18 or older and accept the Terms of Use and Privacy Notice to create an account.",
      });
      return;
    }
    if (
      body.role !== undefined ||
      body.app_metadata !== undefined ||
      body.user_metadata !== undefined
    ) {
      res.status(400).json({
        error: "Account permissions cannot be supplied during sign-up.",
      });
      return;
    }
    try {
      const referral = await signupReferral(body);
      const clientInvite = clientInviteToken(body.clientInvite);
      const { data, error } = await identity.client().auth.signUp({
        email: body.email.trim().toLowerCase(),
        password: body.password,
        options: {
          data: {
            ...details,
            ...referral,
            ...(clientInvite ? { client_invite: clientInvite } : {}),
            terms_version: body.termsVersion,
            terms_accepted_at: new Date().toISOString(),
            age_confirmed: true,
            marketing_opt_in: body.marketingOptIn === true,
          },
          emailRedirectTo: confirmationUrl(),
        },
      });
      if (
        error &&
        !["user_already_exists", "email_exists"].includes(error.code ?? "")
      ) {
        sendAuthEmailError(
          res,
          error,
          "Registration could not be completed. Please try again later.",
        );
        return;
      }
      // Duplicate emails stay generic: never start a session and never say the address is taken.
      // Confirm-email-on returns no session (or an obfuscated user with empty identities).
      const identities = data?.user?.identities;
      const obfuscated = Array.isArray(identities) && identities.length === 0;
      const alreadyExists = ["user_already_exists", "email_exists"].includes(
        error?.code ?? "",
      );
      if (
        !alreadyExists &&
        !obfuscated &&
        data?.session &&
        data.user?.email_confirmed_at
      ) {
        const user = await startSession(res, data.user, data.session);
        if (!user) return;
        await keepClientInvite(user.id, clientInvite);
        res.json({ requiresVerification: false, user });
        // Instant sign-up never hits /confirm, so the admins hear about the new member here.
        // SQL still sends the alert once if a later confirm also runs.
        memberJoined(String(user.id));
        void noteMemberJoined(String(user.id)).catch(() => undefined);
        return;
      }
      res.status(202).json({
        ok: true,
        requiresVerification: true,
        message:
          "We sent a verification link to your email. Open it to finish creating your account.",
      });
    } catch (error) {
      sendAuthEmailError(
        res,
        error,
        "Registration is unavailable. Please try again later.",
      );
    }
  }),
);

router.post(
  "/resend",
  authLimit("email", 3, 15 * 60_000),
  emailsToAddress,
  asyncRoute(async (req, res) => {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (!emailValid(email)) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }
    try {
      const { error } = await identity.client().auth.resend({
        type: "signup",
        email,
        options: { emailRedirectTo: confirmationUrl() },
      });
      if (error && !isUnknownRecipient(error)) {
        sendAuthEmailError(
          res,
          error,
          "The confirmation email could not be requested. Please try again later.",
        );
        return;
      }
    } catch (error) {
      sendAuthEmailError(
        res,
        error,
        "The confirmation email service is unavailable. Please try again later.",
      );
      return;
    }
    res.status(202).json(genericMail);
  }),
);

router.post(
  "/forgot-password",
  authLimit("email", 3, 15 * 60_000),
  emailsToAddress,
  asyncRoute(async (req, res) => {
    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
    if (!emailValid(email)) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }
    try {
      const { error } = await identity
        .client()
        .auth.resetPasswordForEmail(email, {
          redirectTo: confirmationUrl(),
        });
      if (error && !isUnknownRecipient(error)) {
        sendAuthEmailError(
          res,
          error,
          "The password reset email could not be requested. Please try again later.",
        );
        return;
      }
    } catch (error) {
      sendAuthEmailError(
        res,
        error,
        "The password reset email service is unavailable. Please try again later.",
      );
      return;
    }
    res.status(202).json(genericMail);
  }),
);

/**
 * Opening the link in a sign-up, password reset, invitation or email-change email. The page at /auth/confirm sends
 * the link's one-time token here (a mail scanner that only fetches the link can't use it up: that needs the page's script).
 */
router.post(
  "/confirm",
  authLimit("confirm", 10, 10 * 60_000),
  asyncRoute(async (req, res) => {
    const {
      tokenHash,
      type,
      accessToken: providedAccess,
      refreshToken,
    } = req.body ?? {};
    const client = identity.client();
    try {
      let result;
      if (
        typeof tokenHash === "string" &&
        tokenHash.length >= 16 &&
        tokenHash.length <= 512 &&
        ["email", "signup", "invite", "recovery", "email_change"].includes(type)
      ) {
        result = await client.auth.verifyOtp({ token_hash: tokenHash, type });
      } else if (
        typeof providedAccess === "string" &&
        providedAccess.length < 16384 &&
        typeof refreshToken === "string" &&
        refreshToken.length < 2048
      ) {
        result = await client.auth.setSession({
          access_token: providedAccess,
          refresh_token: refreshToken,
        });
      } else {
        res.status(400).json({
          error: "The confirmation link is incomplete. Request a new email.",
        });
        return;
      }
      if (providerUnavailable(result.error)) {
        res.status(503).json({
          error: "Email confirmation is unavailable. Try again shortly.",
        });
        return;
      }
      if (
        result.error?.status === 429 ||
        ["over_email_send_rate_limit", "over_request_rate_limit"].includes(
          result.error?.code ?? "",
        )
      ) {
        sendAuthEmailError(
          res,
          result.error,
          "Confirmation is temporarily limited. Please try again later.",
        );
        return;
      }
      if (
        result.error ||
        !result.data.session ||
        !result.data.user?.email_confirmed_at
      ) {
        res.status(400).json({
          code: "link_invalid",
          error:
            "This link has expired or was already used. Request a new email and use the newest link.",
        });
        return;
      }
      const user = await startSession(
        res,
        result.data.user,
        result.data.session,
      );
      if (user) {
        const meta = result.data.user.user_metadata;
        await keepClientInvite(user.id, req.body?.clientInvite, meta && typeof meta === "object" ? (meta as { client_invite?: unknown }).client_invite : undefined);
        res.json({ user });
        // A confirmed sign-up (or accepted invitation) = a new member: the admins hear about it once
        // (boss, 2026-11-29). Password resets and email changes never count; SQL skips older accounts.
        if (type !== "recovery" && type !== "email_change") {
          memberJoined(String(user.id));
          void noteMemberJoined(String(user.id)).catch(() => undefined);
        }
      }
    } catch {
      res.status(503).json({
        error: "Email confirmation is unavailable. Try again shortly.",
      });
    }
  }),
);

const REFRESH_GRACE_MS = 60_000;
const REFRESH_GRACE_MAX = 500;
const REFRESH_REUSE_RETRY_MS = 75;
type RotatedRefresh = { at: number; user: ProviderUser; session: Session };
type RefreshAttempt =
  | { kind: "ok"; user: ProviderUser; session: Session }
  | { kind: "unavailable" }
  | { kind: "signed_out"; alreadyUsed?: boolean };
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

function refreshErrorCode(error: unknown) {
  if (!error || typeof error !== "object") return "";
  const failure = error as { code?: unknown; message?: unknown };
  return typeof failure.code === "string" ? failure.code : "";
}

function refreshErrorStatus(error: unknown) {
  if (!error || typeof error !== "object") return 0;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : 0;
}

/** A just-rotated token is single-use. The provider names that race; it is not a dead session. */
export function refreshTokenAlreadyUsed(error: unknown) {
  const code = refreshErrorCode(error).toLowerCase();
  const message =
    error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message.toLowerCase()
      : "";
  return (
    code === "refresh_token_already_used" ||
    message.includes("refresh_token_already_used") ||
    message.includes("already used")
  );
}

function refreshRateLimited(error: unknown) {
  const code = refreshErrorCode(error);
  return refreshErrorStatus(error) === 429 || code === "over_request_rate_limit";
}

/** Only a definite provider refusal means the refresh cookie is dead. Timeouts and 5xx keep the session. */
function refreshDefinitelyInvalid(error: unknown) {
  if (!error) return false;
  if (refreshTokenAlreadyUsed(error)) return false;
  const status = refreshErrorStatus(error);
  if (status === 400 || status === 401 || status === 403) return true;
  const code = refreshErrorCode(error).toLowerCase();
  return ["invalid_grant", "refresh_token_not_found", "session_not_found", "user_banned", "bad_jwt"].includes(code);
}

async function rotateRefreshToken(refreshToken: string): Promise<RefreshAttempt> {
  const existing = refreshInflight.get(refreshTokenKey(refreshToken));
  const rotation = existing ?? (async (): Promise<RefreshAttempt> => {
    const { data, error } = await identity
      .client()
      .auth.refreshSession({ refresh_token: refreshToken });
    if (providerUnavailable(error) || refreshRateLimited(error)) return { kind: "unavailable" };
    if (error && !refreshDefinitelyInvalid(error) && !refreshTokenAlreadyUsed(error)) {
      return { kind: "unavailable" };
    }
    if (error || !data.session || !data.user?.email_confirmed_at) {
      return { kind: "signed_out", alreadyUsed: refreshTokenAlreadyUsed(error) };
    }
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

/**
 * Renews the sign-in pass from the refresh cookie. Sends the error answer itself (503, 403 suspended) and returns
 * null then; returns "signed_out" when there is nothing to renew, so each caller words that its own way.
 * A refresh token that was just rotated is reused for about 60 seconds so a retry after a 502 or timeout
 * does not clear the new session. After a pm2 reload the in-memory grace is empty, so a reuse race
 * answers 401 without clearing cookies: a parallel response may already have set the new session.
 */
async function renewSession(
  req: Request,
  res: Response,
): Promise<User | "signed_out" | "refresh_reused" | null> {
  const refreshToken = cookie(req, "stayblz_refresh");
  if (!refreshToken) return "signed_out";
  try {
    const remembered = rememberedRefresh(refreshToken);
    if (remembered) {
      return await startSession(res, remembered.user, remembered.session, persistentSession(req));
    }
    // rotateRefreshToken shares one provider call per refresh token and answers within REFRESH_WAIT_MS.
    let attempt = await rotateRefreshToken(refreshToken);
    if (attempt.kind === "unavailable") {
      res.status(503).json({
        error: "Session renewal is unavailable. Try again shortly.",
      });
      return null;
    }
    if (attempt.kind === "signed_out") {
      const raced = rememberedRefresh(refreshToken);
      if (raced) {
        return await startSession(res, raced.user, raced.session, persistentSession(req));
      }
      if (attempt.alreadyUsed) {
        await new Promise((resolve) => setTimeout(resolve, REFRESH_REUSE_RETRY_MS));
        const late = rememberedRefresh(refreshToken);
        if (late) {
          return await startSession(res, late.user, late.session, persistentSession(req));
        }
        attempt = await rotateRefreshToken(refreshToken);
        if (attempt.kind === "unavailable") {
          res.status(503).json({
            error: "Session renewal is unavailable. Try again shortly.",
          });
          return null;
        }
        if (attempt.kind === "ok") {
          return await startSession(res, attempt.user, attempt.session, persistentSession(req));
        }
        const retried = rememberedRefresh(refreshToken);
        if (retried) {
          return await startSession(res, retried.user, retried.session, persistentSession(req));
        }
        return "refresh_reused";
      }
      clearSession(res);
      return "signed_out";
    }
    return await startSession(res, attempt.user, attempt.session, persistentSession(req));
  } catch {
    res
      .status(503)
      .json({ error: "Session renewal is unavailable. Try again shortly." });
    return null;
  }
}

router.post(
  "/refresh",
  authLimit("refresh", 60, 60_000),
  asyncRoute(async (req, res) => {
    const hadPass = !!cookie(req, "stayblz_refresh");
    const user = await renewSession(req, res);
    if (user === "signed_out" || user === "refresh_reused")
      res.status(401).json({
        error: hadPass ? "Your session expired. Please log in again." : "Sign in to continue.",
      });
    else if (user) res.json({ user });
  }),
);

/** A fresh pass lasts this long (the access cookie is capped at an hour in lib/identity.ts). */
const PASS_SECONDS = 3600;
/** Seconds until a pass runs out, read from its own expiry (only to time the next renewal; it grants nothing). */
function passSecondsLeft(token: string | undefined): number {
  try {
    const exp = Number(JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")).exp);
    if (Number.isFinite(exp)) return Math.max(0, Math.min(PASS_SECONDS, Math.round(exp - Date.now() / 1000)));
  } catch {
    /* not a token we can read: assume a full pass */
  }
  return PASS_SECONDS;
}

/**
 * "Who am I?" for the app's start-up (public/boot.js, auth.tsx). Unlike /me it never answers 401 for an
 * ordinary visit: a pass that ran out is renewed here on the spot, and a signed-out visitor gets
 * `{ user: null }` (a 401 shows up as a red error in the browser's console, which QA reported as a bug).
 * Suspended accounts still get 403 and a server that can't check gets 503.
 */
/**
 * Start-up checks arrive through Vercel, whose few addresses many visitors share (until STAYBLZ_PROXY_SECRET is set
 * up), so the per-address cap is as wide as the whole API's; each sign-in (its cookie) gets its own small cap.
 * Anyone can make up cookies, so they fall into 4096 fixed buckets (3 hex digits): made-up cookies can never fill
 * the limiter's shared table, which would refuse everyone's log-in attempts.
 */
const sessionKey = (req: Request) => {
  const token = cookie(req, "stayblz_refresh") ?? accessToken(req);
  return token ? `t:${createHash("sha256").update(token).digest("hex").slice(0, 3)}` : null;
};
router.post(
  "/session",
  authLimit("session-address", 1200, 60_000),
  authLimit("session", 60, 60_000, sessionKey),
  asyncRoute(async (req, res) => {
    const started = Date.now();
    res.setHeader("Cache-Control", "no-store");
    const timed = () => res.setHeader("Server-Timing", `auth-session;dur=${Date.now() - started}`);
    if (accessToken(req)) {
      const checked = await checkSession(req, true);
      if (checked.ok) {
        timed();
        return void res.json({ user: checked.user, passSeconds: passSecondsLeft(accessToken(req)) });
      }
      if (checked.status !== 401) {
        timed();
        return void res.status(checked.status).json(checked.body);
      }
    }
    const user = await renewSession(req, res);
    if (res.headersSent) return;
    timed();
    if (user === "refresh_reused") {
      res.json({ user: null });
    } else if (user === "signed_out") {
      if (accessToken(req)) clearSession(res);
      res.json({ user: null });
    } else if (user) res.json({ user, passSeconds: PASS_SECONDS });
  }),
);

router.get("/me", requireSession, (req: Request, res: Response) =>
  res.json({ user: (req as Request & { user: User }).user }),
);

router.patch(
  "/profile",
  authLimit("profile", 15, 60_000),
  requireAuth,
  asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    if (rejectInvalidPersonName(body.firstName, body.lastName, "profile")) {
      res.status(400).json(invalidPersonNameBody());
      return;
    }
    const details = profileInput(body);
    if (!details) {
      res
        .status(400)
        .json({ error: "Check your name, country, and racing role." });
      return;
    }
    const user = (req as Request & { user: User }).user;
    if (user.id === "u1") {
      res.status(409).json({ error: "Development profiles are read-only." });
      return;
    }
    const provider = (req as AuthenticatedRequest).providerUser;
    // The superadmin identity is fixed so a shared or stolen login cannot rename it.
    // Checked against the real role, so "View as: Customer" does not unlock it.
    if ((req as AuthenticatedRequest).account?.platform_role === "superadmin") {
      res.status(403).json({
        code: "profile_locked",
        error: "The superadmin profile is locked and cannot be edited here.",
      });
      return;
    }
    try {
      if (!provider) throw new Error("no provider identity");
      const account = await accountStore.updateProfile(user.id, details);
      res.json({
        user: profile(provider, account, tokenAal(accessToken(req))),
      });
    } catch (error) {
      if (error instanceof AccountError && error.code === "not_allowed") {
        res.status(403).json({
          code: "profile_locked",
          error: "This profile can't be edited here.",
        });
        return;
      }
      res
        .status(503)
        .json({ error: "Profile could not be saved. Try again later." });
    }
  }),
);

router.post(
  "/password",
  authLimit("password", 5, 15 * 60_000),
  requireAuth,
  asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    if (
      !strongPassword(body.password) ||
      body.password !== body.confirmPassword
    ) {
      res.status(400).json({
        error:
          "Use matching passwords of 12–128 characters with uppercase, lowercase, and a number.",
      });
      return;
    }
    // Provider validates the current session. It also invalidates refresh tokens on password change.
    const response = await fetch(`${process.env.SUPABASE_URL}/auth/v1/user`, {
      method: "PUT",
      headers: {
        apikey:
          process.env.SUPABASE_PUBLISHABLE_KEY ||
          process.env.SUPABASE_SECRET_KEY!,
        Authorization: `Bearer ${accessToken(req)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: body.password }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      // Only these known reasons are passed on; provider text is never shown.
      const failure = (await response.json().catch(() => ({}))) as {
        error_code?: unknown;
        code?: unknown;
      };
      const reason = [failure.error_code, failure.code].find(
        (value): value is string => typeof value === "string",
      );
      res.status(400).json(
        reason === "same_password"
          ? {
              code: "same_password",
              error: "Choose a password that is different from your current one.",
            }
          : reason === "weak_password"
            ? {
                code: "weak_password",
                error: "That password is too easy to guess. Choose a different one.",
              }
            : {
                error:
                  "The password could not be changed. Start the reset again to get a new link.",
              },
      );
      return;
    }
    const user = (req as Request & { user: User }).user;
    if (user.passwordSetupRequired) {
      const result = await supabase.auth.admin.updateUserById(user.id, {
        app_metadata: {
          ...(req as AuthenticatedRequest).providerUser?.app_metadata,
          stayblz_require_password_setup: false,
        },
      });
      if (result.error) {
        res.status(503).json({
          error:
            "Password saved, but account setup could not be completed. Please log in again and retry.",
        });
        return;
      }
    }
    await accountStore.record("auth.password_changed", user.id, user.id);
    clearSession(res);
    res.json({ ok: true });
  }),
);

router.use(accountSecurity);

/** Settings that only affect the signed-in person. */
router.patch(
  "/preferences",
  authLimit("preferences", 30, 60_000),
  requireAuth,
  asyncRoute(async (req, res) => {
    const { marketingOptIn, updatesSeen, updatesPopup } = req.body ?? {};
    const request = req as AuthenticatedRequest;
    if (
      (marketingOptIn !== undefined && typeof marketingOptIn !== "boolean") ||
      (updatesPopup !== undefined && typeof updatesPopup !== "boolean") ||
      (updatesSeen !== undefined && updatesSeen !== true)
    ) {
      res.status(400).json({ error: "Those settings could not be saved." });
      return;
    }
    if (!request.providerUser) {
      res.status(409).json({ error: "Development profiles cannot save settings." });
      return;
    }
    try {
      const account = await accountStore.updatePreferences(request.user.id, {
        marketingOptIn,
        updatesSeen,
        updatesPopup,
      });
      res.json({
        user: profile(request.providerUser, account, tokenAal(accessToken(req))),
      });
    } catch {
      res.status(503).json({ error: "Settings could not be saved. Try again later." });
    }
  }),
);

/**
 * "This wasn't me" from a sign-up email. Using the email's one-time token proves the
 * person controls that inbox; the unconfirmed sign-up made with their address is then
 * removed so nobody else can use it. Only brand-new customer sign-ups qualify.
 */
router.post(
  "/not-me",
  authLimit("confirm", 10, 10 * 60_000),
  asyncRoute(async (req, res) => {
    const { tokenHash } = req.body ?? {};
    if (typeof tokenHash !== "string" || tokenHash.length < 16 || tokenHash.length > 512) {
      res.status(400).json({ error: "This link is incomplete. Open the latest email again." });
      return;
    }
    try {
      const result = await identity
        .client()
        .auth.verifyOtp({ token_hash: tokenHash, type: "email" });
      if (providerUnavailable(result.error)) {
        res.status(503).json({ error: "This is unavailable right now. Try again shortly." });
        return;
      }
      const user = result.data?.user;
      if (result.error || !user) {
        res.status(400).json({
          code: "link_used",
          error:
            "This link has expired or was already used. If someone is using your email, reset the password with “Forgot password” or contact Stayblz.",
        });
        return;
      }
      const account = await accountStore.load(user.id).catch(() => null);
      const ageDays = (Date.now() - Date.parse(user.created_at)) / 86_400_000;
      if (!account || account.platform_role !== "customer" || !(ageDays < 14)) {
        if (result.data.session)
          await supabase.auth.admin
            .signOut(result.data.session.access_token, "global")
            .catch(() => undefined);
        res.status(409).json({
          error:
            "This account can't be removed automatically. Reset its password with “Forgot password”, or contact Stayblz.",
        });
        return;
      }
      await accountStore.record("account.disowned", user.id, null, {
        createdAt: user.created_at,
      });
      const removed = await supabase.auth.admin.deleteUser(user.id);
      if (removed.error) {
        res.status(503).json({ error: "The sign-up could not be removed. Try again shortly." });
        return;
      }
      res.json({ ok: true });
    } catch {
      res.status(503).json({ error: "This is unavailable right now. Try again shortly." });
    }
  }),
);

/** Signs out this device; `{ everywhere: true }` signs out every device. */
router.post(
  "/logout",
  asyncRoute(async (req, res) => {
    const token = accessToken(req);
    const everywhere = req.body?.everywhere === true;
    clearSession(res);
    let signedOutId: string | undefined;
    if (token) {
      const demo = !!getSessionUser(token);
      // Look the person up before their sessions are revoked, for the activity log.
      if (everywhere && !demo)
        signedOutId = (await identity.user(token).catch(() => null))?.data?.user?.id;
      destroySession(token);
      // This device's checked sign-in is dropped now; "everywhere" drops every device's below.
      forgetToken(token);
      if (!demo)
        try {
          const result = await supabase.auth.admin.signOut(
            token,
            everywhere ? "global" : "local",
          );
          if (result.error) throw result.error;
        } catch {
          res.status(503).json({
            error:
              "Signed out here. Server session revocation could not be confirmed.",
          });
          return;
        }
    }
    forgetAccount(signedOutId);
    if (signedOutId)
      await accountStore.record("auth.signed_out_everywhere", signedOutId, signedOutId);
    res.json({ ok: true });
  }),
);

router.use(googleSignIn);
router.use(appleSignIn);
router.use(passkeys);

export default router;
