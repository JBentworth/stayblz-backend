import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationsOn } from "../lib/features";
import { NominationError } from "../lib/nominations";
import * as nominations from "../lib/nominations";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

router.use(requireAuth);
router.use((_req, res, next) => (nominationsOn() ? next() : hidden(res)));

const me = (req: Request) => (req as AuthenticatedRequest).user;

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nominations] database error");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/regions", asyncRoute(async (_req, res) => {
  try {
    res.json(await nominations.listRegions());
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks", asyncRoute(async (_req, res) => {
  try {
    res.json(await nominations.listTracks());
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.listRaces(req.query as Record<string, unknown>));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:raceId", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.raceDetail(req.params.raceId, false));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/upcoming", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.upcoming(me(req).id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/my-schedule", asyncRoute(async (req, res) => {
  try {
    const window = typeof req.query.window === "string" ? req.query.window : "";
    res.json(await nominations.scheduleFor(me(req).id, null, window));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/reminders", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.getReminders(me(req).id));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/reminders", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.setReminders(me(req).id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/corrections", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await nominations.suggestCorrection(me(req).id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/suggestions", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.suggestions(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/schedule", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.scheduleFor(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/nominations", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.listHorseNominations(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/nominations/:raceId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.saveNomination(me(req).id, req.params.horseId, req.params.raceId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/payments/:deadlineId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.savePayment(me(req).id, req.params.horseId, req.params.deadlineId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.horseBundle(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/races/:raceId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.saveNomination(me(req).id, req.params.horseId, req.params.raceId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/deadlines/:deadlineId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.savePayment(me(req).id, req.params.horseId, req.params.deadlineId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/changes/:changeId/accept", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.decideChange(me(req).id, req.params.horseId, req.params.changeId, true));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/changes/:changeId/decline", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.decideChange(me(req).id, req.params.horseId, req.params.changeId, false));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
