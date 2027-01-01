/**
 * Barn Watch alert actions, stall pause, and clear-all.
 * Mounted at /api/barn-watch. Barn members and granted viewers only.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import {
  barnWatchMemberAccess,
  barnWatchOn,
  barnWatchEventById,
  cameraForBarn,
  hydrateBarnWatchEventLog,
  isBarnWatchCameraId,
} from "../lib/barnWatch";
import { hydrateBarnWatchEscalations } from "../lib/barnWatchEscalation";
import { hydrateBarnWatchFeedback } from "../lib/barnWatchFeedback";
import { hydrateBarnWatchMonitor } from "../lib/barnWatchMonitor";
import {
  applyAlertAction,
  cameraPauseState,
  clearCameraPause,
  clearNonCriticalAlerts,
  hydrateBarnWatchAlertControl,
  parseAlertAction,
  parsePauseMinutes,
  startCameraPause,
} from "../lib/barnWatchAlertControl";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function fail(res: Response, status: number, error: string, code: string) {
  res.status(status).json({ error, code });
}

router.use((req, res, next) => {
  if (!barnWatchOn()) {
    hidden(res);
    return;
  }
  next();
});

async function requireBarnMember(req: Request, res: Response, barnId: string) {
  const user = (req as AuthenticatedRequest).user;
  const access = await barnWatchMemberAccess(user, barnId);
  if (access === "unavailable") {
    fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
    return false;
  }
  if (access !== "ok") {
    fail(res, 403, "You do not have access to this barn's cameras.", "barn_watch_forbidden");
    return false;
  }
  return true;
}

async function hydrateAlertState(barnId: string) {
  await hydrateBarnWatchMonitor();
  await hydrateBarnWatchEventLog();
  await hydrateBarnWatchFeedback(barnId);
  await hydrateBarnWatchEscalations();
  await hydrateBarnWatchAlertControl();
}

router.post(
  "/:barnId/alerts/clear-all",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    const cameraId = typeof req.body?.cameraId === "string" && req.body.cameraId.trim() ? req.body.cameraId.trim() : null;
    if (cameraId && (!isBarnWatchCameraId(cameraId) || !cameraForBarn(barnId, cameraId))) {
      hidden(res);
      return;
    }
    await hydrateAlertState(barnId);
    const result = await clearNonCriticalAlerts({
      barnId,
      cameraId,
      userId: (req as AuthenticatedRequest).user.id,
    });
    res.json({
      cleared: result.cleared,
      skippedCritical: result.skippedCritical,
      cameraId: result.cameraId,
    });
  }),
);

router.post(
  "/:barnId/alerts/:eventId/action",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    const action = parseAlertAction(req.body?.action);
    if (!action) {
      fail(res, 400, "Choose cleaning, normal, or real.", "barn_watch_alert_action_invalid");
      return;
    }
    let pauseMinutes: ReturnType<typeof parsePauseMinutes> = null;
    if (action === "cleaning") {
      pauseMinutes = parsePauseMinutes(req.body?.pauseMinutes);
      if (!pauseMinutes) {
        fail(res, 400, "Pause minutes must be 15, 30, or 60.", "barn_watch_pause_invalid");
        return;
      }
    }
    await hydrateAlertState(barnId);
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const saved = await applyAlertAction({
      barnId,
      eventId,
      userId: (req as AuthenticatedRequest).user.id,
      action,
      pauseMinutes: pauseMinutes ?? undefined,
    });
    if (!saved) {
      hidden(res);
      return;
    }
    res.json(saved);
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/pause",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    const minutes = parsePauseMinutes(req.body?.minutes);
    if (!minutes) {
      fail(res, 400, "Pause minutes must be 15, 30, or 60.", "barn_watch_pause_invalid");
      return;
    }
    await hydrateAlertState(barnId);
    const pause = await startCameraPause({
      barnId,
      cameraId,
      minutes,
      userId: (req as AuthenticatedRequest).user.id,
      source: "pause",
    });
    res.json({ cameraId, pausedUntil: pause.pausedUntil, pausedBy: pause.pausedBy, minutes });
  }),
);

router.delete(
  "/:barnId/cameras/:cameraId/pause",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    await hydrateAlertState(barnId);
    const pause = await clearCameraPause({
      barnId,
      cameraId,
      userId: (req as AuthenticatedRequest).user.id,
    });
    res.json({ cameraId, pausedUntil: pause.pausedUntil, pausedBy: pause.pausedBy });
  }),
);

router.get(
  "/:barnId/cameras/:cameraId/pause",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    await hydrateBarnWatchAlertControl();
    const pause = cameraPauseState(barnId, cameraId);
    res.json({ cameraId, pausedUntil: pause.pausedUntil, pausedBy: pause.pausedBy });
  }),
);

export default router;
