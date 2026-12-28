/**
 * QuickBooks import for Barn Office. Hidden unless FEATURE_QUICKBOOKS_IMPORT is exactly "on".
 * Never accepts a QuickBooks username or password.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import type { AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { quickbooksImportOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { siteOrigin } from "../lib/site";
import {
  applyImport,
  disconnectQuickbooks,
  finishQuickbooksConnect,
  getQuickbooksStatus,
  previewFromQuickbooks,
  previewFromUpload,
  savePreview,
  startQuickbooksConnect,
  stayblzInvoiceTemplateCsv,
  undoImport,
} from "../lib/quickbooksImport";
import type { QbColumnMapping } from "../lib/quickbooksParse";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!quickbooksImportOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[quickbooks] request failed");
  res.status(500).json({ error: "QuickBooks import is unavailable right now.", code: "quickbooks_unavailable" });
}

function readMapping(value: unknown): QbColumnMapping | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const mapping: QbColumnMapping = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (typeof field === "string" || typeof field === "number") mapping[key] = String(field);
  }
  return Object.keys(mapping).length ? mapping : undefined;
}

router.get("/status", asyncRoute(async (_req, res) => {
  res.json(getQuickbooksStatus());
}));

router.get("/template.csv", asyncRoute(async (_req, res) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="stayblz-invoice-template.csv"');
  res.send(stayblzInvoiceTemplateCsv());
}));

router.post("/connect", asyncRoute(async (req, res) => {
  try {
    res.json(await startQuickbooksConnect(st(req).id, me(req).id));
  } catch (error) {
    fail(res, error);
  }
}));

export const quickbooksCallback = asyncRoute(async (req: Request, res: Response) => {
  if (!quickbooksImportOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  try {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const realmId = typeof req.query.realmId === "string" ? req.query.realmId : "";
    if (!code || !state || !realmId) throw new BillingError(400, "quickbooks_oauth", "QuickBooks did not finish the connection.");
    await finishQuickbooksConnect((req as AuthenticatedRequest).user.id, code, state, realmId);
    res.redirect(302, `${siteOrigin()}/workspace/billing?quickbooks=connected`);
  } catch (error) {
    fail(res, error);
  }
});

router.post("/disconnect", asyncRoute(async (req, res) => {
  try {
    res.json(await disconnectQuickbooks(st(req).id));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/preview", asyncRoute(async (req, res) => {
  try {
    const pasted = typeof req.body?.text === "string" ? req.body.text : "";
    const body = pasted || (typeof req.body?.body === "string" ? req.body.body : "");
    const bodyBase64 = typeof req.body?.bodyBase64 === "string" ? req.body.bodyBase64 : undefined;
    const mapping = readMapping(req.body?.mapping);
    const desktop = req.body?.source === "desktop" || !!pasted || (!!body && req.body?.source !== "qbo") || !!bodyBase64;
    const source = desktop ? "desktop" : "qbo";
    const preview = desktop
      ? previewFromUpload(
          typeof req.body?.filename === "string" ? req.body.filename : pasted ? "paste.tsv" : "export.csv",
          body,
          bodyBase64,
          mapping,
        )
      : await previewFromQuickbooks(st(req).id);
    res.json(await savePreview(st(req).id, me(req).id, source, preview));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/import", asyncRoute(async (req, res) => {
  try {
    const batchId = typeof req.body?.batchId === "string" ? req.body.batchId : "";
    if (!isUuid(batchId)) throw new BillingError(404, "not_found", "That import wasn't found.");
    res.json(await applyImport(st(req).id, me(req).id, batchId, req.body?.confirm === true));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/undo", asyncRoute(async (req, res) => {
  try {
    const batchId = typeof req.body?.batchId === "string" ? req.body.batchId : "";
    if (!isUuid(batchId)) throw new BillingError(404, "not_found", "That import wasn't found.");
    res.json(await undoImport(st(req).id, batchId, req.body?.confirm === true));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
