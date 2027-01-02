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
  barnWatchCanHandleAlerts,
  barnWatchIsMembershipOwner,
  barnWatchOn,
  barnWatchEventById,
  cameraForBarn,
  hydrateBarnWatchEventLog,
  isBarnWatchCameraId,
  barnWatchInviteTargets,
} from "../lib/barnWatch";
import { authLimit } from "../middleware/authLimits";
import { hydrateBarnWatchEscalations } from "../lib/barnWatchEscalation";
import { hydrateBarnWatchFeedback } from "../lib/barnWatchFeedback";
import { hydrateBarnWatchMonitor } from "../lib/barnWatchMonitor";
import {
  applyAlertAction,
  cameraPauseState,
  clearCameraPause,
  clearNonCriticalAlerts,
  hydrateBarnWatchAlertControl,
  hydrateBarnWatchAlertLabels,
  barnWatchAlertLabelsCsv,
  listBarnWatchAlertLabels,
  parseAlertAction,
  parseAlertNote,
  parseFalseAlarmLabelReason,
  parsePauseMinutes,
  saveAlertNote,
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

const inviteTargetsLimit = authLimit("barn-watch-invite-targets", 30, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

router.get(
  "/invite-targets",
  requireAuth,
  inviteTargetsLimit,
  asyncRoute(async (req, res) => {
    const userId = typeof req.query.userId === "string" ? req.query.userId : "";
    if (!isUuid(userId)) {
      fail(res, 400, "Send the Stayblz member id.", "barn_watch_invite_user");
      return;
    }
    const user = (req as AuthenticatedRequest).user;
    if (!(await viewerOwnsAnyBarn(user))) {
      fail(res, 403, "Only a barn owner can invite Stayblz members.", "barn_watch_owner_only");
      return;
    }
    res.json(await barnWatchInviteTargets(user, userId));
  }),
);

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

async function requireBarnAlertHandler(req: Request, res: Response, barnId: string) {
  const user = (req as AuthenticatedRequest).user;
  const access = await barnWatchCanHandleAlerts(user, barnId);
  if (access === "unavailable") {
    fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
    return false;
  }
  if (access !== "ok") {
    fail(res, 403, "Only this barn's owner, managers, and members can do that.", "barn_watch_staff_only");
    return false;
  }
  return true;
}

async function viewerOwnsAnyBarn(user: AuthenticatedRequest["user"]) {
  if (user.passwordSetupRequired) return false;
  if (user.role === "admin" || user.role === "superadmin") return true;
  const { supabase } = await import("../lib/supabase.js");
  const { data, error } = await supabase.from("stable_memberships").select("stable_id").eq("user_id", user.id).eq("role", "owner").limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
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
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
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

router.get(
  "/:barnId/alert-labels",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchIsMembershipOwner((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner can read alert labels.", "barn_watch_owner_only");
      return;
    }
    await hydrateAlertState(barnId);
    await hydrateBarnWatchAlertLabels();
    const labels = await listBarnWatchAlertLabels(barnId);
    if (String(req.query.format ?? "") === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.send(barnWatchAlertLabelsCsv(labels));
      return;
    }
    res.json({ labels });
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
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
    const action = parseAlertAction(req.body?.action);
    if (!action) {
      fail(res, 400, "Choose cleaning, normal, real, or false_alarm.", "barn_watch_alert_action_invalid");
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
    let reason: ReturnType<typeof parseFalseAlarmLabelReason> = null;
    if (action === "false_alarm") {
      reason = parseFalseAlarmLabelReason(req.body?.reason);
      if (!reason) {
        fail(res, 400, "Choose horse_standing, no_horse, people_in_stall, lighting_or_shadow, or other.", "barn_watch_false_alarm_reason_invalid");
        return;
      }
    }
    const parsedNote = parseAlertNote(req.body?.note);
    if (!parsedNote.ok) {
      res.status(400).json({
        error: "Note must be 500 characters or fewer.",
        code: "barn_watch_alert_note_invalid",
        ...(action === "false_alarm" ? { alias: "barn_watch_false_alarm_note_invalid" } : {}),
      });
      return;
    }
    const note = parsedNote.note;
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
      reason: reason ?? undefined,
      note,
    });
    if (!saved) {
      hidden(res);
      return;
    }
    res.json(saved);
  }),
);

router.post(
  "/:barnId/alerts/:eventId/note",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
    const parsedNote = parseAlertNote(req.body?.note);
    if (!parsedNote.ok) {
      res.status(400).json({
        error: "Note must be 500 characters or fewer.",
        code: "barn_watch_alert_note_invalid",
      });
      return;
    }
    if (!parsedNote.note) {
      fail(res, 400, "Add a note.", "barn_watch_alert_note_required");
      return;
    }
    await hydrateAlertState(barnId);
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const saved = await saveAlertNote({
      barnId,
      eventId,
      userId: (req as AuthenticatedRequest).user.id,
      note: parsedNote.note,
    });
    if (!saved) {
      hidden(res);
      return;
    }
    if ("error" in saved) {
      fail(res, 400, "Take an alert action before adding a note.", "barn_watch_alert_note_action_required");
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
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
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
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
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
