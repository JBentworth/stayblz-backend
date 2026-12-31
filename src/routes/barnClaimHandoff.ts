/** Claim handoff. Hidden unless FEATURE_BARN_RACING_BOOKS is exactly "on". Confirm is required. */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import type { StableRequest } from "../middleware/stable";
import { isUuid } from "../middleware/stable";
import { barnRacingBooksOn } from "../lib/features";
import { BillingError, billingErrorJson } from "../lib/billing/errors";
import { applyClaimHandoff, claimDataNote, previewClaimHandoff } from "../lib/barnClaimHandoff";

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
  console.error("[claim-handoff]", error);
  res.status(500).json({ error: "Claim handoff is unavailable right now.", code: "claim_handoff_unavailable" });
}

router.get("/", asyncRoute(async (_req, res) => {
  res.json({ dataNote: claimDataNote(), claimsFromResults: false });
}));

router.post("/preview", asyncRoute(async (req, res) => {
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) throw new BillingError(400, "invalid_input", "Pick a horse.");
    res.json(await previewClaimHandoff(st(req).id, {
      horseId,
      raceDate: typeof req.body?.raceDate === "string" ? req.body.raceDate : "",
      newOwnerName: typeof req.body?.newOwnerName === "string" ? req.body.newOwnerName : "",
      voided: req.body?.voided === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", asyncRoute(async (req, res) => {
  try {
    const horseId = typeof req.body?.horseId === "string" ? req.body.horseId : "";
    if (!isUuid(horseId)) throw new BillingError(400, "invalid_input", "Pick a horse.");
    res.json(await applyClaimHandoff(st(req).id, me(req).id, {
      horseId,
      raceDate: typeof req.body?.raceDate === "string" ? req.body.raceDate : "",
      newOwnerName: typeof req.body?.newOwnerName === "string" ? req.body.newOwnerName : "",
      voided: req.body?.voided === true,
      confirm: req.body?.confirm === true,
    }));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
