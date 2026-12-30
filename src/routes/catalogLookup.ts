import { Router, type Request, type Response } from "express";
import { featureGate } from "../lib/features";
import { optionalAuth, requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { catalogHipRecord, confirmHip, dismissHip, findIndexedHipId, openIndexedHip, refundPurchase, settleCatalogUnlock, startCatalogUnlock, unlinkHip } from "../lib/auction/catalogLookup";
import { dropFreshPrefix, remember } from "../lib/freshCache";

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
    const buyer = (req as Partial<AuthenticatedRequest>).user?.id ?? null;
    const record = await catalogHipRecord(hipId, buyer);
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

/** POST /api/catalog-hips/:id/unlock Start checkout. Capture happens only after settle finds the page. */
router.post(
  "/:id/unlock",
  requireAuth,
  unlockLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const bodyKey = typeof req.body?.idempotencyKey === "string" ? req.body.idempotencyKey.trim() : "";
    const headerKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].trim() : "";
    const opened = await startCatalogUnlock({
      hipIndexId: hipId,
      buyerId: (req as AuthenticatedRequest).user.id,
      idempotencyKey: bodyKey || headerKey || null,
    });
    if ("error" in opened) return res.status(opened.status).json({ error: opened.error });
    res.json(opened);
  }),
);

/** POST /api/catalog-hips/:id/settle Capture only if the page is found. A miss cancels the hold. */
router.post(
  "/:id/settle",
  requireAuth,
  unlockLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await findIndexedHipId(req.params.id);
    if (!hipId) return res.status(404).json({ error: "That catalog hip is not on file." });
    const opened = await settleCatalogUnlock({
      hipIndexId: hipId,
      buyerId: (req as AuthenticatedRequest).user.id,
    });
    if ("error" in opened) return res.status(opened.status).json({ error: opened.error });
    dropFreshPrefix(`catalog-hip-page:${hipId}:`);
    res.json(opened);
  }),
);

function caller(req: Request) {
  return (req as AuthenticatedRequest).user;
}

async function hipFromParam(raw: string, res: Response): Promise<string | null> {
  const hipId = await findIndexedHipId(raw);
  if (!hipId) {
    res.status(404).json({ error: "That catalog hip is not on file." });
    return null;
  }
  return hipId;
}

/** POST /api/catalog-hips/:id/confirm { horseId } or { horseId, accept }. accept false dismisses the hip. */
router.post(
  "/:id/confirm",
  requireAuth,
  asyncRoute(async (req: Request, res: Response) => {
    const hipId = await hipFromParam(req.params.id, res);
    if (!hipId) return;
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) return res.status(400).json({ error: "Choose the horse this catalog belongs to." });
    const user = caller(req);
    const accept = req.body?.accept;
    const saved = accept === false
      ? await dismissHip(user.id, hipId, horseId, user.role)
      : await confirmHip(user.id, hipId, horseId, user.role);
    if (!saved.ok) return res.status(saved.status).json({ error: saved.error });
    res.json({ hipIndexId: hipId, horseId, status: saved.status });
  }),
);

export default router;

async function horseHipAction(
  req: Request,
  res: Response,
  action: "confirm" | "dismiss" | "unlink",
) {
  if (!isUuid(req.params.horseId)) return res.status(404).json({ error: "That horse is not on file." });
  const hipId = await hipFromParam(req.params.hipId, res);
  if (!hipId) return;
  const user = caller(req);
  const saved =
    action === "confirm"
      ? await confirmHip(user.id, hipId, req.params.horseId, user.role)
      : action === "dismiss"
        ? await dismissHip(user.id, hipId, req.params.horseId, user.role)
        : await unlinkHip(user.id, hipId, req.params.horseId, user.role);
  if (!saved.ok) return res.status(saved.status).json({ error: saved.error });
  res.json({ hipIndexId: hipId, horseId: req.params.horseId, status: saved.status });
}

/** Horse-scoped catalog match actions. Confirm attaches the hip to the profile. */
export const horseCatalogConfirm = [
  featureGate("catalogLookup"),
  requireAuth,
  asyncRoute(async (req: Request, res: Response) => horseHipAction(req, res, "confirm")),
];

export const horseCatalogDismiss = [
  featureGate("catalogLookup"),
  requireAuth,
  asyncRoute(async (req: Request, res: Response) => horseHipAction(req, res, "dismiss")),
];

export const horseCatalogUnlink = [
  featureGate("catalogLookup"),
  requireAuth,
  asyncRoute(async (req: Request, res: Response) => horseHipAction(req, res, "unlink")),
];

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
