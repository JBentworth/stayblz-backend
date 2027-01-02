/** Day-rate billing. Hidden unless FEATURE_BARN_ASSISTANT is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnAssistantOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { accrueDayRates, explainLoadedDayRates, HORSE_STATUSES, loadDayRates, monthBounds, previewDayRates, recordHorseStatus, saveDayRates, type HorseBillingStatus } from "../lib/barnDayRates";
import { isTransientDbFailure } from "../lib/dbBusy";
import { withDatabaseDeadline } from "../lib/dbGate";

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

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[day-rates]", error);
  if (isTransientDbFailure(error)) {
    res.status(503).json({ error: "Day-rate billing is busy. Try again in a moment.", code: "day_rates_unavailable" });
    return;
  }
  res.status(500).json({ error: "Day-rate billing is unavailable right now.", code: "day_rates_unavailable" });
}

router.get("/", asyncRoute(async (req, res) => {
  try {
    const rates = await withDatabaseDeadline(2_500, () => loadDayRates(st(req).id));
    res.json({ rates, explanation: explainLoadedDayRates(rates) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    if (req.body?.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the day rate before it is saved.");
    res.json(await saveDayRates(st(req).id, me(req).id, Number(req.body?.dayRateCents), req.body?.layupRateCents == null ? null : Number(req.body.layupRateCents)));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/status", asyncRoute(async (req, res) => {
  try {
    if (req.body?.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm the horse status before billing changes.");
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    const status = typeof req.body?.status === "string" ? req.body.status : "";
    if (!isUuid(horseId) || !HORSE_STATUSES.includes(status as HorseBillingStatus)) throw new BillingError(400, "invalid_input", "Pick a horse and a status.");
    const startedOn = typeof req.body?.startedOn === "string" ? req.body.startedOn : "";
    res.json(await recordHorseStatus(st(req).id, me(req).id, horseId, status as HorseBillingStatus, startedOn));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/preview", asyncRoute(async (req, res) => {
  try {
    const bounds = monthBounds();
    const from = typeof req.body?.from === "string" ? req.body.from : bounds.from;
    const through = typeof req.body?.through === "string" ? req.body.through : bounds.through;
    res.json(await previewDayRates(st(req).id, from, through));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/accrue", asyncRoute(async (req, res) => {
  try {
    if (req.body?.confirm !== true) throw new BillingError(400, "confirm_required", "Confirm before day-rate charges are created.");
    const bounds = monthBounds();
    const from = typeof req.body?.from === "string" ? req.body.from : bounds.from;
    const through = typeof req.body?.through === "string" ? req.body.through : bounds.through;
    res.json(await accrueDayRates(st(req).id, me(req).id, from, through));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
