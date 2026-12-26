import express, { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { featureGate } from "../lib/features";
import {
  MAX_SIGNATURE_JSON_BYTES,
  deleteSignature,
  loadSignature,
  pngFromPayload,
  saveSignature,
  signatureView,
} from "../lib/registrySignature";

const router = Router();
const json = express.json({ limit: MAX_SIGNATURE_JSON_BYTES });
router.use(featureGate("registryDocumentCenter"));
router.use(requireAuth);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const pending = (res: Response) =>
  res.status(503).json({ error: "Saved signatures are not available until the registry signature migration is applied.", code: "schema_pending" });

router.get(
  "/signature",
  asyncRoute(async (req, res) => {
    try {
      const loaded = await loadSignature(me(req).id);
      if (loaded.pending) return pending(res);
      res.json({ signature: signatureView(loaded.signature) });
    } catch {
      res.status(503).json({ error: "The saved signature could not be loaded. Please try again." });
    }
  }),
);

router.put(
  "/signature",
  authLimit("registry-signature", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
  (req, res, next) => {
    json(req, res, (error?: { type?: string }) => {
      if (error?.type === "entity.too.large") return res.status(413).json({ error: "That signature drawing is too large. Use a smaller PNG.", code: "too_large" });
      if (error) return next(error);
      next();
    });
  },
  asyncRoute(async (req, res) => {
    const method = req.body?.method === "drawn" ? "drawn" : req.body?.method === "typed" ? "typed" : null;
    if (!method) return res.status(400).json({ error: "Choose a typed or drawn signature.", code: "invalid_signature" });
    const typedName = typeof req.body?.typedName === "string" ? req.body.typedName.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120) : "";
    const png = method === "drawn" ? pngFromPayload(req.body?.pngBase64 ?? req.body?.signaturePng) : null;
    if (method === "typed" && !typedName) return res.status(400).json({ error: "Type the name to save as the signature.", code: "invalid_signature" });
    if (method === "drawn" && !png) return res.status(400).json({ error: "Send a PNG drawing of the signature.", code: "invalid_signature" });
    try {
      const saved = await saveSignature(me(req).id, {
        method,
        typedName: method === "typed" ? typedName : typedName,
        pngBase64: png ? png.toString("base64") : "",
      });
      if (saved.pending) return pending(res);
      res.json({ signature: signatureView(saved.signature) });
    } catch {
      res.status(503).json({ error: "The signature could not be saved. Please try again." });
    }
  }),
);

router.delete(
  "/signature",
  asyncRoute(async (req, res) => {
    try {
      const removed = await deleteSignature(me(req).id);
      if (removed.pending) return pending(res);
      res.json({ ok: true, signature: null });
    } catch {
      res.status(503).json({ error: "The signature could not be removed. Please try again." });
    }
  }),
);

export default router;
