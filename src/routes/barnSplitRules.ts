/** Split rules and dated share changes. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { listShareChanges, listSplitRules, saveShareChange, saveSplitRule } from "../lib/barnSplitRules";
import { isDatabaseBusy } from "../lib/dbBusy";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!barnAssistantOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

const TRANSIENT_DB_CODES = new Set([
  "57014",
  "57P01",
  "53300",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "PGRST000",
  "PGRST001",
  "PGRST002",
  "PGRST003",
]);

function isTransientSplitRulesFailure(error: unknown) {
  if (isDatabaseBusy(error)) return true;
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (TRANSIENT_DB_CODES.has(code)) return true;
  const message = "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|fetch failed|connection.*(refused|reset|terminated)|socket hang up/i.test(message);
}

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[split-rules]", error);
  // Busy, timeout, and connection failures are transient. Anything else stays 500.
  const status = isTransientSplitRulesFailure(error) ? 503 : 500;
  res.status(status).json({ error: "Split rules are unavailable right now.", code: "split_rules_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    res.json({ rules: await listSplitRules(st(req).id) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    res.json(await saveSplitRule(st(req).id, me(req).id, {
      category: typeof req.body?.category === "string" ? req.body.category : "",
      mode: typeof req.body?.mode === "string" ? req.body.mode : "",
      clientId: typeof req.body?.clientId === "string" ? req.body.clientId : null,
      confirm: req.body?.confirm === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/horses/:horseId", asyncRoute(async (req, res) => {
  try {
    const horseId = String(req.params.horseId || "");
    if (!isUuid(horseId)) throw new BillingError(404, "not_found", "That horse is not in this barn.");
    res.json({ changes: await listShareChanges(st(req).id, horseId) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/horses/:horseId", asyncRoute(async (req, res) => {
  try {
    const horseId = String(req.params.horseId || "");
    if (!isUuid(horseId)) throw new BillingError(404, "not_found", "That horse is not in this barn.");
    const owners = Array.isArray(req.body?.owners) ? req.body.owners.map((row: { clientId?: string; shareBps?: number }) => ({
      clientId: String(row?.clientId ?? ""),
      shareBps: Number(row?.shareBps),
    })) : [];
    res.json(await saveShareChange(st(req).id, me(req).id, horseId, {
      effectiveOn: typeof req.body?.effectiveOn === "string" ? req.body.effectiveOn : "",
      owners,
      confirm: req.body?.confirm === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
