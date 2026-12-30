import { Router, type NextFunction, type Request, type Response } from "express";
import type { User as ProviderUser } from "@supabase/supabase-js";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit, failureGuard } from "../middleware/authLimits";
import { suspendedMessage } from "../middleware/auth";
import { visitorAddress } from "../lib/clientAddress";
import { accountStore } from "../lib/accounts";
import { appleSignInOn } from "../lib/features";
import { AppleAuthError, appleClientIds, appleSignInConfigured, verifyAppleIdToken } from "../lib/appleAuth";
import { signupReferral } from "../lib/referral";
import { ACCEPTED_TERMS_VERSIONS, signupDetails } from "../lib/profileInput";
import { invalidPersonNameBody, rejectInvalidPersonName } from "../lib/realPersonName";
import { schemaMissing, warnOnce } from "../lib/schemaGap";
import { startSession } from "../lib/session";
import { supabase } from "../lib/supabase";
import { AuthFlowError, authUsers, providerSession } from "../lib/providerSession";
import { memberJoined } from "../lib/memberAlerts";
import { deviceLabel } from "../lib/securityAlerts";
import { claimClientInvite, clientInviteToken } from "../lib/clientInvites";

const router = Router();
const creates = failureGuard("apple-create", 5, 60 * 60_000);

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

function appleGate(_req: Request, res: Response, next: NextFunction) {
  if (!appleSignInOn()) {
    hidden(res);
    return;
  }
  next();
}

async function appleTablesReady(res: Response) {
  const { error } = await supabase.from("account_apple_links").select("id").limit(1);
  if (!error) return true;
  if (schemaMissing(error)) {
    warnOnce("apple-links-table", "[apple] migration 202701080001 is not applied");
    res.status(503).json({ code: "apple_unavailable", error: "Sign in with Apple is not ready yet." });
    return false;
  }
  res.status(503).json({ code: "apple_unavailable", error: "Sign in with Apple is unavailable. Try again shortly." });
  return false;
}

const nameOk = (value: unknown) =>
  typeof value === "string" &&
  value.trim().length >= 1 &&
  value.trim().length <= 60 &&
  !/[\u0000-\u0008\u000b-\u001f\u007f<>]/.test(value) &&
  !/\n/.test(value);

function creationPlan(body: Record<string, unknown>) {
  const needs: string[] = [];
  if (body.acceptTerms !== true) needs.push("acceptTerms");
  if (body.ageConfirmed !== true) needs.push("ageConfirmed");
  if (typeof body.termsVersion !== "string" || !ACCEPTED_TERMS_VERSIONS.includes(body.termsVersion)) needs.push("termsVersion");
  const details = signupDetails(body);
  const firstName = typeof body.firstName === "string" ? body.firstName.trim() : "";
  const lastName = typeof body.lastName === "string" ? body.lastName.trim() : "";
  const invalidName = !!(firstName && lastName && rejectInvalidPersonName(firstName, lastName, "apple-signup"));
  if (!details) {
    if (!nameOk(body.firstName)) needs.push("firstName");
    if (!nameOk(body.lastName)) needs.push("lastName");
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
  };
}

function bannedUser(user: ProviderUser) {
  const until = (user as { banned_until?: string | null }).banned_until;
  if (!until) return false;
  const time = Date.parse(until);
  return Number.isFinite(time) && time > Date.now();
}

router.get("/apple/config", appleGate, (_req, res) => {
  if (!appleSignInConfigured()) {
    res.status(503).json({ enabled: false, code: "apple_not_configured", error: "Sign in with Apple is not set up yet." });
    return;
  }
  res.json({ enabled: true, clientId: appleClientIds()[0], clientIds: appleClientIds() });
});

router.post(
  "/apple",
  appleGate,
  authLimit("apple", 20, 60_000),
  asyncRoute(async (req, res) => {
    try {
      if (!appleSignInConfigured()) {
        res.status(503).json({ code: "apple_not_configured", error: "Sign in with Apple is not set up yet." });
        return;
      }
      if (!(await appleTablesReady(res))) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const idToken = typeof body.idToken === "string" ? body.idToken : typeof body.identityToken === "string" ? body.identityToken : "";
      if (!idToken) {
        res.status(400).json({ error: "Send an Apple identity token." });
        return;
      }
      const claims = await verifyAppleIdToken(idToken, {
        nonce: typeof body.nonce === "string" ? body.nonce : undefined,
      });
      const linked = await supabase.from("account_apple_links").select("id,account_id,email").eq("apple_sub", claims.sub).maybeSingle();
      if (linked.error) {
        if (schemaMissing(linked.error)) throw new AuthFlowError("missing");
        throw new AuthFlowError("unavailable");
      }

      let authUser: ProviderUser | null = null;
      let created = false;
      let appleLinked = false;
      let accountId: string;
      const emailFromBody = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const email = claims.email || emailFromBody || (linked.data ? String((linked.data as { email?: string }).email ?? "") : "");

      if (linked.data) {
        accountId = String((linked.data as { account_id: string }).account_id);
        authUser = await authUsers.getById(accountId);
        if (!authUser?.email) throw new AuthFlowError("unavailable");
        await supabase.from("account_apple_links").update({ last_used_at: new Date().toISOString(), email: email || "" }).eq("apple_sub", claims.sub);
      } else {
        if (!email || !email.includes("@")) {
          res.status(409).json({
            code: "apple_email_required",
            error: "Apple did not share an email address. Sign in with Apple again and share your email, or use another sign-in method.",
          });
          return;
        }
        authUser = await authUsers.findByEmail(email);
        if (!authUser) {
          const plan = creationPlan(body);
          if (!plan.ok && plan.invalidName) {
            res.status(400).json(invalidPersonNameBody());
            return;
          }
          if (!plan.ok) {
            res.status(409).json({
              code: "signup_required",
              error: "Confirm you are 18 or older and accept the Terms of Use and Privacy Notice to create an account.",
              email,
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
          authUser = await authUsers.create(email, {
            ...plan.details,
            ...referral,
            ...(invite ? { client_invite: invite } : {}),
            terms_version: plan.termsVersion,
            terms_accepted_at: new Date().toISOString(),
            age_confirmed: true,
            marketing_opt_in: plan.marketing,
          });
          if (!authUser) {
            authUser = await authUsers.findByEmail(email);
            if (!authUser) throw new AuthFlowError("unavailable");
          } else {
            created = true;
          }
        }
        if (bannedUser(authUser)) throw new AuthFlowError("suspended");
        if (!authUser.email_confirmed_at) await authUsers.confirmUnverified(authUser.id);
        const inserted = await supabase.from("account_apple_links").insert({
          account_id: authUser.id,
          apple_sub: claims.sub,
          email,
        });
        if (inserted.error && inserted.error.code !== "23505") throw new AuthFlowError("unavailable");
        appleLinked = !inserted.error;
        accountId = authUser.id;
      }

      if (!authUser?.email || bannedUser(authUser)) {
        if (authUser && bannedUser(authUser)) throw new AuthFlowError("suspended");
        throw new AuthFlowError("unavailable");
      }
      const account = await accountStore.load(accountId);
      if (account.status !== "active") {
        res.status(403).json({ code: "account_suspended", error: suspendedMessage });
        return;
      }
      const opened = await providerSession.open(authUser.email, accountId);
      const remember = body.remember !== false;
      const user = await startSession(res, opened.user, opened.session, remember);
      if (!user) return;
      const invite = clientInviteToken(body.clientInvite);
      if (invite) await claimClientInvite(user.id, invite).catch(() => undefined);
      if (appleLinked) await accountStore.record("auth.apple_linked", user.id, user.id, { created });
      await accountStore.record("auth.signed_in", user.id, user.id, {
        mfaPending: !!user.mfaPending,
        remember,
        device: deviceLabel(req.headers["user-agent"]),
        method: "apple",
      });
      if (created) memberJoined(String(user.id));
      res.json({ user, created, appleLinked });
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof AppleAuthError) {
        if (error.code === "not_configured") {
          res.status(503).json({ code: "apple_not_configured", error: "Sign in with Apple is not set up yet." });
          return;
        }
        if (error.code === "unavailable") {
          res.status(503).json({ code: "apple_unavailable", error: "Sign in with Apple is unavailable. Try again shortly." });
          return;
        }
        res.status(401).json({ code: "apple_token_invalid", error: "Apple could not confirm this sign-in. Try again." });
        return;
      }
      if (error instanceof AuthFlowError && error.code === "suspended") {
        res.status(403).json({ code: "account_suspended", error: suspendedMessage });
        return;
      }
      if (error instanceof AuthFlowError && error.code === "missing") {
        res.status(503).json({ code: "apple_unavailable", error: "Sign in with Apple is not ready yet." });
        return;
      }
      res.status(503).json({ code: "apple_unavailable", error: "Sign in with Apple is unavailable. Try again shortly." });
    }
  }),
);

export default router;
