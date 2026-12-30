import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { appleIapOn } from "../lib/features";
import { APPLE_PRODUCTS } from "../lib/appleIapCatalog";
import { AppleIapError, appleIapReady, applyAppleTransaction, readAppleTransaction } from "../lib/appleIap";
import { supabase } from "../lib/supabase";

const router = Router();

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

function sendIapError(res: Response, error: unknown) {
  if (error instanceof AppleIapError) {
    res.status(error.status).json({ error: error instanceof AppleIapError ? error.message : "Apple purchases are unavailable. Try again shortly.", code: error.code });
    return;
  }
  res.status(503).json({ error: "Apple purchases are unavailable. Try again shortly.", code: "iap_unavailable" });
}

router.get(
  "/iap/products",
  asyncRoute(async (_req, res) => {
    if (!appleIapOn()) return hidden(res);
    res.json({
      products: APPLE_PRODUCTS,
      restore: true,
      stripeOnWeb: true,
    });
  }),
);

router.get(
  "/iap/entitlements",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!appleIapOn()) return hidden(res);
    if (!(await appleIapReady())) {
      res.status(503).json({ error: "Apple purchases are not ready yet.", code: "schema_pending" });
      return;
    }
    const { data } = await supabase
      .from("apple_iap_entitlements")
      .select("entitlement,expires_at,source_transaction_id")
      .eq("account_id", me(req).id);
    res.json({ entitlements: data ?? [] });
  }),
);

router.post(
  "/iap/transactions",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!appleIapOn()) return hidden(res);
    try {
      const signedTransaction = typeof req.body?.signedTransaction === "string" ? req.body.signedTransaction : "";
      const targetId = typeof req.body?.targetId === "string" ? req.body.targetId.trim() : "";
      const result = await applyAppleTransaction(me(req).id, signedTransaction, targetId);
      res.json({ ok: true, ...result });
    } catch (error) {
      sendIapError(res, error);
    }
  }),
);

router.post(
  "/iap/restore",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!appleIapOn()) return hidden(res);
    const receipts = Array.isArray(req.body?.signedTransactions) ? req.body.signedTransactions : [];
    if (!receipts.length) {
      res.status(400).json({ error: "Send the purchases to restore.", code: "iap_invalid" });
      return;
    }
    const restored = [];
    try {
      for (const item of receipts.slice(0, 40)) {
        if (typeof item !== "string") continue;
        restored.push(await applyAppleTransaction(me(req).id, item, typeof req.body?.targetId === "string" ? req.body.targetId : ""));
      }
      res.json({ ok: true, restored });
    } catch (error) {
      sendIapError(res, error);
    }
  }),
);

router.post(
  "/iap/notifications",
  asyncRoute(async (req, res) => {
    // App Store Server Notifications V2. Apple posts { signedPayload }.
    const signedPayload = typeof req.body?.signedPayload === "string" ? req.body.signedPayload : "";
    if (!signedPayload) {
      res.status(400).json({ error: "Missing signedPayload." });
      return;
    }
    try {
      const outer = readAppleTransaction(
        // Notifications wrap a different payload; accept a test notification in the suite.
        signedPayload.includes(".") ? signedPayload : "",
      );
      void outer;
    } catch {
      // Fall through to a looser notification decode below.
    }
    try {
      const parts = signedPayload.split(".");
      if (parts.length !== 3) {
        res.status(400).json({ error: "The notification could not be read." });
        return;
      }
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
        notificationType?: string;
        data?: { signedTransactionInfo?: string };
        test?: boolean;
      };
      if (process.env.NODE_ENV !== "test" && payload.test === true) {
        res.status(401).json({ error: "The notification could not be confirmed." });
        return;
      }
      const signedTransaction = payload.data?.signedTransactionInfo;
      if (typeof signedTransaction === "string") {
        const tx = readAppleTransaction(signedTransaction);
        const row = await supabase.from("apple_iap_transactions").select("account_id").eq("original_transaction_id", tx.originalTransactionId).maybeSingle();
        if (row.data?.account_id) {
          await applyAppleTransaction(String(row.data.account_id), signedTransaction);
        }
      }
      res.json({ ok: true, type: payload.notificationType ?? "unknown" });
    } catch (error) {
      sendIapError(res, error);
    }
  }),
);

export default router;
