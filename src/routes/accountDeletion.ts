/**
 * Signed-in account deletion. Hidden unless FEATURE_ACCOUNT_DELETION is exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { requireAuth, destroySession, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { accountDeletionOn } from "../lib/features";
import { accessToken, clearSession } from "../lib/identity";
import { forgetAccount, forgetToken } from "../lib/sessionCache";
import {
  AccountDeletionError,
  DELETE_CONFIRM,
  cancelAccountSubscriptions,
  closeOwnAccount,
  previewAccountDeletion,
  recalledDeletion,
  rememberDeletion,
  revokeDeletedSignIn,
  sessionIsRecent,
  verifyDeletionPassword,
} from "../lib/accountDeletion";

const router = Router();

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

function sendError(res: Response, error: unknown) {
  if (error instanceof AccountDeletionError) {
    const status = error.status;
    const code = error.code;
    const words = error.message;
    res.status(status).json({ error: words, code });
    return;
  }
  res.status(503).json({ error: "Account deletion is unavailable right now.", code: "unavailable" });
}

router.use(requireAuth);
router.use((req, res, next) => {
  if (!accountDeletionOn()) return hidden(res);
  next();
});

router.get(
  "/deletion",
  asyncRoute(async (req, res) => {
    try {
      const preview = await previewAccountDeletion(me(req).id);
      res.json(preview);
    } catch (error) {
      sendError(res, error);
    }
  }),
);

router.post(
  "/deletion",
  authLimit("account-deletion", 8, 15 * 60_000, (req) => me(req).id),
  asyncRoute(async (req, res) => {
    const user = me(req);
    if (user.id === "u1") {
      res.status(403).json({ error: "This account cannot be deleted here.", code: "not_allowed" });
      return;
    }
    if ((req as AuthenticatedRequest).account?.platform_role === "superadmin" || user.platformRole === "superadmin") {
      res.status(403).json({
        error: "A superadmin account cannot be deleted from the app. Ask another superadmin.",
        code: "not_allowed",
      });
      return;
    }

    const idempotency = String(req.get("idempotency-key") ?? "").trim();
    const replayKey = idempotency ? `${user.id}:${idempotency}` : "";
    const replay = recalledDeletion(replayKey);
    if (replay) {
      res.json(replay);
      return;
    }

    const body = req.body ?? {};
    if (body.confirm !== DELETE_CONFIRM) {
      res.status(400).json({ error: "Type DELETE to confirm.", code: "confirm_required" });
      return;
    }

    const token = accessToken(req);
    const password = typeof body.password === "string" ? body.password : "";
    try {
      if (password) {
        if (password.length > 128) {
          res.status(400).json({ error: "Enter the current password for this account.", code: "reauth_failed" });
          return;
        }
        await verifyDeletionPassword(user.email ?? user.username, password);
      } else if (!sessionIsRecent(token)) {
        res.status(401).json({
          error: "Enter your password, or sign in again and delete the account within 15 minutes.",
          code: "reauth_required",
        });
        return;
      }

      const preview = await previewAccountDeletion(user.id);
      if (preview.blockers.length) {
        res.status(409).json({
          error: preview.blockers[0].message,
          code: preview.blockers[0].code,
          blockers: preview.blockers,
        });
        return;
      }

      await cancelAccountSubscriptions(user.id);
      const closed = await closeOwnAccount(user.id);
      await revokeDeletedSignIn(user.id, token);
      clearSession(res);
      if (token) {
        destroySession(token);
        forgetToken(token);
      }
      forgetAccount(user.id);

      const answer = {
        ok: true,
        deleted: true,
        alreadyDeleted: closed.alreadyClosed === true,
        transferredStables: closed.transferredStables ?? [],
        transferredHorses: closed.transferredHorses ?? [],
        keptHorses: closed.keptHorses ?? [],
      };
      if (replayKey) rememberDeletion(replayKey, answer);
      res.json(answer);
    } catch (error) {
      sendError(res, error);
    }
  }),
);

export default router;
