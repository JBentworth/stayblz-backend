import { Router, type NextFunction, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { requireAuth, suspendedMessage, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { accountStore } from "../lib/accounts";
import { passkeysOn } from "../lib/features";
import { deviceLabel } from "../lib/securityAlerts";
import { startSession } from "../lib/session";
import { AuthFlowError, providerSession } from "../lib/providerSession";
import {
  PasskeyError,
  authenticationOptions,
  listPasskeys,
  passkeyConfig,
  passkeyTablesReady,
  registrationOptions,
  removePasskey,
  verifyAuthentication,
  verifyRegistration,
} from "../lib/passkeys";

const router = Router();
const hidden = (res: Response) => {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
};

function passkeyGate(_req: Request, res: Response, next: NextFunction) {
  if (!passkeysOn()) {
    hidden(res);
    return;
  }
  next();
}

async function tablesReady(res: Response) {
  const state = await passkeyTablesReady();
  if (state === "ready") return true;
  res.status(503).json({
    code: "passkeys_unavailable",
    error: state === "missing" ? "Passkeys are not ready yet." : "Passkeys are unavailable. Try again shortly.",
  });
  return false;
}

function sendPasskeyError(res: Response, error: unknown) {
  if (error instanceof PasskeyError) {
    if (error.code === "missing") {
      res.status(503).json({ code: "passkeys_unavailable", error: "Passkeys are not ready yet." });
      return;
    }
    if (error.code === "unavailable") {
      res.status(503).json({ code: "passkeys_unavailable", error: "Passkeys are unavailable. Try again shortly." });
      return;
    }
    if (error.code === "limit") {
      res.status(409).json({
        code: "passkey_limit",
        error: "This account already has 10 passkeys. Remove one, then add another.",
      });
      return;
    }
    if (error.code === "not_found") {
      res.status(404).json({ code: "passkey_not_found", error: "That passkey was not found." });
      return;
    }
    if (error.code === "incomplete") {
      res.status(400).json({ code: "passkey_incomplete", error: "The passkey response was incomplete." });
      return;
    }
    res.status(401).json({ code: "passkey_invalid", error: "This passkey could not be verified. Try again." });
    return;
  }
  if (error instanceof AuthFlowError && error.code === "suspended") {
    res.status(403).json({ code: "account_suspended", error: suspendedMessage });
    return;
  }
  res.status(503).json({ code: "passkeys_unavailable", error: "Passkeys are unavailable. Try again shortly." });
}

router.get("/passkeys/config", passkeyGate, (_req, res) => {
  res.json(passkeyConfig());
});

router.post(
  "/passkeys/login/options",
  passkeyGate,
  authLimit("passkey-login", 20, 60_000),
  asyncRoute(async (_req, res) => {
    try {
      if (!(await tablesReady(res))) return;
      res.json({ options: await authenticationOptions() });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

router.post(
  "/passkeys/login/verify",
  passkeyGate,
  authLimit("passkey-login", 20, 60_000),
  asyncRoute(async (req, res) => {
    try {
      if (!(await tablesReady(res))) return;
      const accountId = await verifyAuthentication(req.body?.credential);
      const account = await accountStore.load(accountId);
      if (account.status !== "active") {
        res.status(403).json({ code: "account_suspended", error: suspendedMessage });
        return;
      }
      if (!account.email) {
        res.status(503).json({ code: "passkeys_unavailable", error: "Passkeys are unavailable. Try again shortly." });
        return;
      }
      const opened = await providerSession.open(account.email, accountId);
      const remember = req.body?.remember !== false;
      const user = await startSession(res, opened.user, opened.session, remember);
      if (!user) return;
      await accountStore.record("auth.signed_in", user.id, user.id, {
        mfaPending: !!user.mfaPending,
        remember,
        device: deviceLabel(req.headers["user-agent"]),
        method: "passkey",
      });
      res.json({ user });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

function signedIn(req: Request) {
  return (req as AuthenticatedRequest).user;
}

router.get(
  "/passkeys",
  requireAuth,
  passkeyGate,
  asyncRoute(async (req, res) => {
    const user = signedIn(req);
    if (!isUuid(user.id)) {
      res.status(409).json({ error: "Development profiles cannot use passkeys." });
      return;
    }
    try {
      if (!(await tablesReady(res))) return;
      res.json({ passkeys: await listPasskeys(user.id) });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

router.post(
  "/passkeys/register/options",
  requireAuth,
  passkeyGate,
  authLimit("passkey-register", 10, 15 * 60_000),
  asyncRoute(async (req, res) => {
    const user = signedIn(req);
    if (!isUuid(user.id)) {
      res.status(409).json({ error: "Development profiles cannot use passkeys." });
      return;
    }
    try {
      if (!(await tablesReady(res))) return;
      const options = await registrationOptions({
        id: user.id,
        email: user.email || user.username,
        displayName: user.displayName,
      });
      res.json({ options });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

router.post(
  "/passkeys/register/verify",
  requireAuth,
  passkeyGate,
  authLimit("passkey-register", 10, 15 * 60_000),
  asyncRoute(async (req, res) => {
    const user = signedIn(req);
    if (!isUuid(user.id)) {
      res.status(409).json({ error: "Development profiles cannot use passkeys." });
      return;
    }
    try {
      if (!(await tablesReady(res))) return;
      const passkey = await verifyRegistration(user.id, req.body?.credential, req.body?.name);
      await accountStore.record("auth.passkey_added", user.id, user.id, { passkeyId: passkey.id });
      res.status(201).json({ passkey });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

router.delete(
  "/passkeys/:id",
  requireAuth,
  passkeyGate,
  authLimit("passkey-remove", 10, 15 * 60_000),
  asyncRoute(async (req, res) => {
    const user = signedIn(req);
    const id = req.params.id;
    if (!isUuid(user.id) || !isUuid(id)) {
      res.status(404).json({ code: "passkey_not_found", error: "That passkey was not found." });
      return;
    }
    try {
      if (!(await tablesReady(res))) return;
      const removed = await removePasskey(user.id, id);
      if (!removed) {
        res.status(404).json({ code: "passkey_not_found", error: "That passkey was not found." });
        return;
      }
      await accountStore.record("auth.passkey_removed", user.id, user.id, { passkeyId: id });
      res.json({ ok: true });
    } catch (error) {
      if (!res.headersSent) sendPasskeyError(res, error);
    }
  }),
);

export default router;
