/** Purse ledger. Hidden unless FEATURE_BARN_RACING_BOOKS is exactly "on". */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnRacingBooksOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { listPurseStarts, previewPurse, savePurseStart } from "../lib/barnPurseLedger";

const router = Router();
const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;

router.use((req, res, next) => {
  if (!barnRacingBooksOn()) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof BillingError) return res.status(error.status).json(billingErrorJson(error));
  console.error("[purse]", error);
  res.status(500).json({ error: "The purse ledger is unavailable right now.", code: "purse_unavailable" });
}

router.get("/:horseId", asyncRoute(async (req, res) => {
  try {
    const horseId = String(req.params.horseId || "");
    if (!isUuid(horseId)) throw new BillingError(404, "not_found", "That horse is not in this barn.");
    res.json({ starts: await listPurseStarts(st(req).id, horseId) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/preview", asyncRoute(async (req, res) => {
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) throw new BillingError(400, "invalid_input", "Pick a horse.");
    res.json(await previewPurse(st(req).id, horseId, Number(req.body?.earningsCents)));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) throw new BillingError(400, "invalid_input", "Pick a horse.");
    res.status(201).json(await savePurseStart(st(req).id, me(req).id, {
      horseId,
      raceDate: typeof req.body?.raceDate === "string" ? req.body.raceDate : "",
      track: typeof req.body?.track === "string" ? req.body.track : "",
      earningsCents: Number(req.body?.earningsCents),
      creditBill: req.body?.creditBill === true,
      confirm: req.body?.confirm === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
