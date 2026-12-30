import { Router, type NextFunction, type Request, type Response } from "express";
import type { User as ProviderUser } from "@supabase/supabase-js";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit, failureGuard } from "../middleware/authLimits";
import { suspendedMessage } from "../middleware/auth";
import { visitorAddress } from "../lib/clientAddress";
import { accountStore } from "../lib/accounts";
import { claimClientInvite, clientInviteToken } from "../lib/clientInvites";
import { claimHorseOwnerInvitesForAccount } from "../lib/horseOwnerInvites";
import { deviceLabel } from "../lib/securityAlerts";
import { googleSignInOn } from "../lib/features";
import {
  GoogleAuthError,
  allowedGoogleRedirect,
  googleClientIds,
  googleClientSecret,
  googleConfigured,
  googleTokens,
  validCodeVerifier,
  validNonce,
  type GoogleIdentity,
} from "../lib/googleAuth";
import { signupReferral } from "../lib/referral";
import { ACCEPTED_TERMS_VERSIONS, signupDetails } from "../lib/profileInput";
import { invalidPersonNameBody, rejectInvalidPersonName } from "../lib/realPersonName";
import { schemaMissing, warnOnce } from "../lib/schemaGap";
import { startSession } from "../lib/session";
import { supabase } from "../lib/supabase";
import { AuthFlowError, authUsers, providerSession } from "../lib/providerSession";
import { memberJoined } from "../lib/memberAlerts";

const router = Router();
const hidden = (res: Response) => {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
};
const creates = failureGuard("google-create", 5, 60 * 60_000);

function googleGate(_req: Request, res: Response, next: NextFunction) {
  if (!googleSignInOn()) {
    hidden(res);
    return;
  }
  next();
}

async function googleTablesReady(res: Response): Promise<boolean> {
  const { error } = await supabase.from("account_google_links").select("id").limit(1);
  if (!error) return true;
  if (schemaMissing(error)) {
    warnOnce("google-links-table", "[google] migration 202612280006 is not applied");
    res.status(503).json({
      code: "google_unavailable",
      error: "Google sign-in is not ready yet.",
    });
    return false;
  }
  res.status(503).json({
    code: "google_unavailable",
    error: "Google sign-in is unavailable. Try again shortly.",
  });
  return false;
}

function notConfigured(res: Response) {
  res.status(503).json({
    code: "google_not_configured",
    error: "Google sign-in is not set up yet.",
    enabled: false,
  });
}

const nameOk = (value: unknown) =>
  typeof value === "string" &&
  value.trim().length >= 1 &&
  value.trim().length <= 60 &&
  !/[\u0000-\u0008\u000b-\u001f\u007f<>]/.test(value) &&
  !/\n/.test(value);

function creationPlan(body: Record<string, unknown>, claims: GoogleIdentity) {
  const merged: Record<string, unknown> = { ...body };
  const blank = (value: unknown) => value === undefined || value === null || value === "";
  if (blank(merged.firstName) && claims.givenName) merged.firstName = claims.givenName;
  if (blank(merged.lastName) && claims.familyName) merged.lastName = claims.familyName;
  if ((blank(merged.firstName) || blank(merged.lastName)) && claims.name) {
    const parts = claims.name.split(/\s+/).filter(Boolean);
    if (blank(merged.firstName) && parts[0]) merged.firstName = parts[0];
    if (blank(merged.lastName) && parts.length > 1) merged.lastName = parts.slice(1).join(" ");
  }
  const needs: string[] = [];
  if (body.acceptTerms !== true) needs.push("acceptTerms");
  if (body.ageConfirmed !== true) needs.push("ageConfirmed");
  if (typeof body.termsVersion !== "string" || !ACCEPTED_TERMS_VERSIONS.includes(body.termsVersion)) {
    needs.push("termsVersion");
  }
  const details = signupDetails(merged);
  const firstName = typeof merged.firstName === "string" ? merged.firstName.trim() : "";
  const lastName = typeof merged.lastName === "string" ? merged.lastName.trim() : "";
  const invalidName = !!(firstName && lastName && rejectInvalidPersonName(firstName, lastName, "google-signup"));
  if (!details) {
    if (!nameOk(merged.firstName)) needs.push("firstName");
    if (!nameOk(merged.lastName)) needs.push("lastName");
    if (!needs.includes("firstName") && !needs.includes("lastName")) needs.push("profile");
  }
  if (!details || needs.length || invalidName) {
    return { ok: false as const, needs: [...new Set(needs)], firstName, lastName, invalidName };
  }
  return {
    ok: true as const,
    details,
    termsVersion: body.termsVersion as string,
    marketing: body.marketingOptIn === true,
    firstName,
    lastName,
    invalidName: false as const,
  };
}

function signupMessage(needs: string[]) {
  if (needs.includes("profile")) return "Check your name, country, and racing role.";
  if (needs.includes("firstName") || needs.includes("lastName")) {
    return "Enter your name to create your Stayblz account.";
  }
  return "Confirm you are 18 or older and accept the Terms of Use and Privacy Notice to create an account.";
}

async function keepClientInvite(userId: string, ...candidates: unknown[]) {
  const token = candidates.reduce<string | null>((found, value) => found ?? clientInviteToken(value), null);
  if (!token) return;
  await claimClientInvite(userId, token).catch(() => undefined);
}

async function attachGoogle(sub: string, email: string, accountId: string) {
  const inserted = await supabase
    .from("account_google_links")
    .insert({ account_id: accountId, google_sub: sub, email })
    .select("id,account_id")
    .maybeSingle();
  if (!inserted.error && inserted.data) {
    return { accountId: String((inserted.data as { account_id: string }).account_id), linked: true };
  }
  if (inserted.error && schemaMissing(inserted.error)) throw new AuthFlowError("missing");
  const code = inserted.error && typeof inserted.error === "object" ? String((inserted.error as { code?: string }).code ?? "") : "";
  if (inserted.error && code !== "23505") throw new AuthFlowError("unavailable");
  const existing = await supabase
    .from("account_google_links")
    .select("id,account_id")
    .eq("google_sub", sub)
    .maybeSingle();
  if (existing.error || !existing.data) throw new AuthFlowError("unavailable");
  return { accountId: String((existing.data as { account_id: string }).account_id), linked: false };
}

function sendFlowError(res: Response, error: unknown) {
  if (error instanceof GoogleAuthError) {
    if (error.code === "not_configured" || error.code === "code_incomplete") {
      if (error.code === "code_incomplete") {
        res.status(400).json({
          code: "google_code_incomplete",
          error: "This Google sign-in is missing the code verifier.",
        });
        return;
      }
      notConfigured(res);
      return;
    }
    if (error.code === "unavailable") {
      res.status(503).json({
        code: "google_unavailable",
        error: "Google sign-in is unavailable. Try again shortly.",
      });
      return;
    }
    res.status(401).json({
      code: "google_token_invalid",
      error: "Google could not confirm this sign-in. Try again.",
    });
    return;
  }
  if (error instanceof AuthFlowError && error.code === "suspended") {
    res.status(403).json({ code: "account_suspended", error: suspendedMessage });
    return;
  }
  if (error instanceof AuthFlowError && error.code === "missing") {
    res.status(503).json({ code: "google_unavailable", error: "Google sign-in is not ready yet." });
    return;
  }
  res.status(503).json({
    code: "google_unavailable",
    error: "Google sign-in is unavailable. Try again shortly.",
  });
}

router.get("/google/config", googleGate, asyncRoute(async (_req, res) => {
  if (!googleConfigured()) {
    notConfigured(res);
    return;
  }
  res.json({ enabled: true, clientId: googleClientIds()[0] });
}));

router.post(
  "/google",
  googleGate,
  authLimit("google", 20, 60_000),
  asyncRoute(async (req, res) => {
    try {
      if (!googleConfigured()) {
        notConfigured(res);
        return;
      }
      if (!(await googleTablesReady(res))) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.role !== undefined || body.app_metadata !== undefined || body.user_metadata !== undefined) {
        res.status(400).json({ error: "Account permissions cannot be supplied during sign-in." });
        return;
      }
      const idToken = typeof body.idToken === "string" ? body.idToken : typeof body.credential === "string" ? body.credential : "";
      const code = typeof body.code === "string" ? body.code : "";
      if (code && idToken) {
        res.status(400).json({ error: "Send either a Google ID token or an authorization code." });
        return;
      }
      if (body.nonce !== undefined && !validNonce(body.nonce)) {
        res.status(400).json({ error: "The Google sign-in nonce is not valid." });
        return;
      }
      let token = idToken;
      if (code) {
        if (!allowedGoogleRedirect(body.redirectUri)) {
          res.status(400).json({ error: "That Google redirect address is not allowed." });
          return;
        }
        if (body.codeVerifier !== undefined && !validCodeVerifier(body.codeVerifier)) {
          res.status(400).json({ error: "The Google code verifier is not valid." });
          return;
        }
        if (!googleClientSecret() && !validCodeVerifier(body.codeVerifier)) {
          res.status(400).json({
            code: "google_code_incomplete",
            error: "This Google sign-in is missing the code verifier.",
          });
          return;
        }
        if (code.length < 8 || code.length > 512) {
          res.status(401).json({
            code: "google_token_invalid",
            error: "Google could not confirm this sign-in. Try again.",
          });
          return;
        }
        token = await googleTokens.exchangeCode({
          code,
          redirectUri: body.redirectUri,
          codeVerifier: validCodeVerifier(body.codeVerifier) ? body.codeVerifier : undefined,
        });
      }
      if (!token) {
        res.status(400).json({ error: "Send a Google ID token or an authorization code." });
        return;
      }
      const claims = await googleTokens.verify(token, validNonce(body.nonce) ? body.nonce : undefined);
      if (!claims.emailVerified) {
        res.status(403).json({
          code: "google_email_unverified",
          error: "Google has not verified this email address. Stayblz can't use it to sign in or create an account.",
        });
        return;
      }

      const linked = await supabase
        .from("account_google_links")
        .select("id,account_id")
        .eq("google_sub", claims.sub)
        .maybeSingle();
      if (linked.error) {
        if (schemaMissing(linked.error)) throw new AuthFlowError("missing");
        throw new AuthFlowError("unavailable");
      }

      let authUser: ProviderUser | null = null;
      let created = false;
      let googleLinked = false;
      let accountId: string;

      if (linked.data) {
        accountId = String((linked.data as { account_id: string }).account_id);
        authUser = await authUsers.getById(accountId);
        if (!authUser?.email) throw new AuthFlowError("unavailable");
        await supabase
          .from("account_google_links")
          .update({ last_used_at: new Date().toISOString(), email: claims.email })
          .eq("google_sub", claims.sub);
      } else {
        authUser = await authUsers.findByEmail(claims.email);
        if (!authUser) {
          const plan = creationPlan(body, claims);
          if (!plan.ok && plan.invalidName) {
            res.status(400).json(invalidPersonNameBody());
            return;
          }
          if (!plan.ok) {
            res.status(409).json({
              code: "signup_required",
              error: signupMessage(plan.needs),
              email: claims.email,
              emailVerified: true,
              firstName: plan.firstName,
              lastName: plan.lastName,
              needs: plan.needs,
            });
            return;
          }
          const address = visitorAddress(req);
          if (creates.refuse(res, address)) return;
          creates.fail(address);
          const invite = clientInviteToken(body.clientInvite);
          const referral = await signupReferral(body);
          const metadata = {
            ...plan.details,
            ...referral,
            ...(invite ? { client_invite: invite } : {}),
            terms_version: plan.termsVersion,
            terms_accepted_at: new Date().toISOString(),
            age_confirmed: true,
            marketing_opt_in: plan.marketing,
          };
          authUser = await authUsers.create(claims.email, metadata);
          if (!authUser) {
            authUser = await authUsers.findByEmail(claims.email);
            if (!authUser) throw new AuthFlowError("unavailable");
          } else {
            created = true;
          }
        }
        if (bannedUser(authUser)) throw new AuthFlowError("suspended");
        if (!authUser.email_confirmed_at) await authUsers.confirmUnverified(authUser.id);
        const attached = await attachGoogle(claims.sub, claims.email, authUser.id);
        googleLinked = attached.linked;
        if (attached.accountId !== authUser.id) {
          const owner = await authUsers.getById(attached.accountId);
          if (!owner?.email) throw new AuthFlowError("unavailable");
          authUser = owner;
          created = false;
        }
        accountId = authUser.id;
      }

      if (!authUser?.email || bannedUser(authUser)) {
        if (authUser && bannedUser(authUser)) throw new AuthFlowError("suspended");
        throw new AuthFlowError("unavailable");
      }
      const account = await accountStore.load(accountId);
      if (account.status !== "active") {
        if (googleLinked) await accountStore.record("auth.google_linked", accountId, accountId, { created });
        res.status(403).json({ code: "account_suspended", error: suspendedMessage });
        return;
      }
      const opened = await providerSession.open(authUser.email, accountId);
      const remember = body.remember !== false;
      const user = await startSession(res, opened.user, opened.session, remember);
      if (!user) return;
      await keepClientInvite(user.id, body.clientInvite);
      await claimHorseOwnerInvitesForAccount(user.id, user.email).catch(() => undefined);
      if (googleLinked) await accountStore.record("auth.google_linked", user.id, user.id, { created });
      await accountStore.record("auth.signed_in", user.id, user.id, {
        mfaPending: !!user.mfaPending,
        remember,
        device: deviceLabel(req.headers["user-agent"]),
        method: "google",
      });
      if (created) memberJoined(String(user.id));
      res.json({ user, created, googleLinked });
    } catch (error) {
      if (res.headersSent) return;
      sendFlowError(res, error);
    }
  }),
);

function bannedUser(user: ProviderUser) {
  const until = (user as { banned_until?: string | null }).banned_until;
  if (!until) return false;
  const time = Date.parse(until);
  return Number.isFinite(time) && time > Date.now();
}

export default router;
