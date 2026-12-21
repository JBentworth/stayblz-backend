import { Router, type Request, type Response } from "express";
import { featureGate } from "../lib/features";
import { optionalAuth, requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { catalogHipRecord, confirmHip, findIndexedHipId, openIndexedHip, refundPurchase } from "../lib/auction/catalogLookup";
import { remember } from "../lib/freshCache";

const readLimit = authLimit("catalog-lookup", 30, 60_000);
const unlockLimit = authLimit("catalog-unlock", 10, 60 * 60_000);

const router = Router();
router.use(featureGate("catalogLookup"));

/** GET /api/catalog-hips/:id The hip the catalog page opens, including where the page came from. */
router.get(
  "/:id",
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const record = await catalogHipRecord(hipId);
    if (!record) return res.status(404).json({ error: "That catalog hip is not on file." });
    res.json(record);
  }),
);

/** GET /api/catalog-hips/:id/page Preview, or the full page when it is free or already bought. */
router.get(
  "/:id/page",
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const buyer = (req as Partial<AuthenticatedRequest>).user?.id ?? null;
    const opened = await remember(`catalog-hip-page:${hipId}:${buyer ?? ""}`, { ttlMs: 20_000, staleMs: 5 * 60_000, timeoutMs: 8_000 }, () =>
      openIndexedHip({ hipIndexId: hipId, buyerId: buyer, idempotencyKey: null, unlock: false }),
    );
    if ("error" in opened) return res.status(opened.status).json({ error: opened.error });
    res.json(opened);
  }),
);

/** POST /api/catalog-hips/:id/unlock Authorize, then capture only if the page passes the accuracy gate. */
router.post(
  "/:id/unlock",
  requireAuth,
  unlockLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const key = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey.trim() : "";
    const opened = await openIndexedHip({
      hipIndexId: hipId,
      buyerId: (req as AuthenticatedRequest).user.id,
      idempotencyKey: key || null,
      unlock: true,
    });
    if ("error" in opened) return res.status(opened.status).json({ error: opened.error });
    res.status(opened.state === "page" ? 200 : 200).json(opened);
  }),
);

/** POST /api/catalog-hips/:id/confirm { horseId } The owner accepts a suggested hip. Never automatic. */
router.post(
  "/:id/confirm",
  requireAuth,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) return res.status(400).json({ error: "Choose the horse this catalog belongs to." });
    const saved = await confirmHip((req as AuthenticatedRequest).user.id, hipId, horseId);
    if (!saved.ok) return res.status(saved.status).json({ error: saved.error });
    res.json({ hipIndexId: hipId, horseId, status: "confirmed" });
  }),
);

export default router;

export const catalogRefund = [
  featureGate("catalogLookup"),
  requireAuth,
  requireRole("superadmin"),
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That purchase is not on file." });
    const saved = await refundPurchase(req.params.id);
    if (!saved.ok) return res.status(400).json({ error: saved.error });
    res.json({ id: req.params.id, status: "refunded" });
  }),
];
