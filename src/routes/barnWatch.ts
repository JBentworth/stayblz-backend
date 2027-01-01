/**
 * Barn Watch live cameras. Hidden unless FEATURE_BARN_WATCH is exactly "on".
 * Mounted at /api/barns. Upstream camera URLs never leave the server.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { asyncRoute } from "../middleware/asyncRoute";
import { optionalAuth, requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { peekAccount, effectiveRole, toApiRole } from "../lib/accounts";
import { supabase } from "../lib/supabase";
import { normalizePhoneE164 } from "../lib/sms";
import type { User } from "../types";
import {
  BARN_WATCH_PLAYLIST_TIMEOUT_MS,
  BARN_WATCH_SEGMENT_TIMEOUT_MS,
  acceptWatchInvite,
  barnWatchAccess,
  barnWatchMemberAccess,
  barnWatchIsOwner,
  barnWatchCanConfigure,
  barnWatchUserHasAccess,
  barnWatchOn,
  barnWatchPreviewAllowed,
  cameraForBarn,
  cameraStatus,
  camerasForBarn,
  contentTypeFor,
  createWatchInvite,
  deviceKeyMatches,
  barnIdForDeviceKey,
  getAlertPrefs,
  inviteLink,
  isAllowedTarget,
  rememberAllowedTarget,
  isBarnWatchCameraId,
  isPlaylistTarget,
  knownPlaylists,
  listWatchInvites,
  liveViewPath,
  barnWatchEventById,
  eventSeverity,
  getOnCallList,
  setOnCallList,
  mintBarnWatchToken,
  parseAlertPrefs,
  parseBarnWatchEvent,
  playbackPath,
  qualityFromSplat,
  snapshotPath,
  probeCamera,
  publicInviteView,
  readBarnWatchToken,
  readPlaylistBody,
  readSegmentBody,
  resolveProxyTarget,
  revokeWatchInvite,
  rewritePlaylist,
  setAlertPrefs,
  storeBarnWatchEvent,
  watchInviteByToken,
} from "../lib/barnWatch";
import { admitSubStream, cachedCameraFetch, cachedSnapshot, isFmp4Part, noteMainWatch } from "../lib/barnWatchCache";
import {
  addDiscoveredCamera,
  createPairingCode,
  deviceCameraSecrets,
  deviceForKey,
  listDevices,
  listDiscovered,
  pairDevice,
  saveDiscovered,
} from "../lib/barnWatchDevices";
import {
  CLIP_MAX_BYTES,
  clipById,
  deviceConfigFor,
  gateDeviceEvent,
  getMonitoring,
  labelClipForEvent,
  parseMonitoring,
  setMonitoring,
  storeClip,
  trainingClips,
  type FeedbackLabel,
} from "../lib/barnWatchMonitor";
import {
  assignCameraMare,
  cameraProducesFoalingAlerts,
  clearCameraMare,
  foalingDeviceCameras,
  hydrateBarnWatchMares,
  isFoalingAlertType,
  listFoalWatchMares,
  listFoalingPicker,
  mareWatchView,
  markCameraFoaled,
  saveMareSigns,
} from "../lib/barnWatchMares";
import {
  deviceTuningFor,
  hydrateBarnWatchFeedback,
  listedWatchEvents,
  loadEventSnapshot,
  ownerTrainingFor,
  parseFalseAlarmReason,
  parseFeedbackLabel,
  persistEventRecord,
  recordFeedback,
  resetCameraTraining,
} from "../lib/barnWatchFeedback";
import { fanOutBarnWatchEvent, sendWatchInviteNotice } from "../lib/barnWatchAlerts";
import {
  acknowledgeBarnWatchEvent,
  handleBarnWatchCallEvent,
  placeOwnerTestCall,
  verifyBarnWatchCallWebhook,
} from "../lib/barnWatchCalls";
import {
  cameraHeartbeatsForBarn,
  clearNoVideo,
  parseDeviceEvent,
  parseDeviceEventBatch,
  publicCameraHeartbeat,
  recordDeviceHeartbeat,
  rememberNoVideo,
  storeDeviceEvent,
} from "../lib/barnWatchIngest";
import {
  acknowledgeStagedEvent,
  attemptsForEvent,
  deliverOwnerChannelTest,
  handleBarnWatchAlert,
  parseOwnerTestChannels,
} from "../lib/barnWatchEscalation";
import {
  fireTestAlert,
  recordTestAlert,
  getTestSchedule,
  markTestAcked,
  parseTestSchedule,
  resolveOfflineForCamera,
  setTestSchedule,
  testRunFor,
} from "../lib/barnWatchWatchdog";
import {
  barnWatchVapid,
  parsePushSubscription,
  removeBarnWatchPush,
  saveBarnWatchPush,
} from "../lib/barnWatchPush";
import { barnWatchHealth } from "../lib/barnWatchHealth";
import { barnWatchSelfTestAuthorized, runBarnWatchSelfTest } from "../lib/barnWatchSelfTest";
import express from "express";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

const previewGateLimit = rateLimit({
  windowMs: 60_000,
  max: process.env.NODE_ENV === "test" ? 10_000 : 120,
  standardHeaders: true,
  legacyHeaders: false,
});

router.use((req, res, next) => {
  if (barnWatchOn()) {
    next();
    return;
  }
  previewGateLimit(req, res, () => {
    optionalAuth(req, res, () => {
      const user = (req as Partial<AuthenticatedRequest>).user;
      if (barnWatchPreviewAllowed(user)) {
        next();
        return;
      }
      const token = typeof req.query.t === "string" ? req.query.t : "";
      const parsed = token ? readBarnWatchToken(token) : null;
      if (!parsed) {
        hidden(res);
        return;
      }
      void loadUser(parsed.userId).then((tokenUser) => {
        if (barnWatchPreviewAllowed(tokenUser)) next();
        else hidden(res);
      }).catch(() => hidden(res));
    });
  });
});

const listLimit = authLimit("barn-watch-list", 60, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const tokenLimit = authLimit("barn-watch-token", 30, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const hlsLimit = authLimit("barn-watch-hls", 600, 60_000, (req) => {
  const user = (req as Partial<AuthenticatedRequest>).user?.id;
  const tokenUser = typeof req.query.t === "string" ? readBarnWatchToken(req.query.t)?.userId : null;
  return `${user ?? tokenUser ?? "anon"}:${req.params.barnId}:${req.params.cameraId}`;
});
const eventLimit = authLimit("barn-watch-events", 60, 60_000, (req) => String(req.params.barnId ?? "barn"));
const inviteLimit = authLimit("barn-watch-invite", 20, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const hlsCodeqlLimit = rateLimit({
  windowMs: 60_000,
  max: process.env.NODE_ENV === "test" ? 10_000 : 600,
  standardHeaders: true,
  legacyHeaders: false,
});

function singleQuery(value: unknown) {
  return typeof value === "string" ? value : "";
}

function looksLikeEmail(value: string) {
  if (value.length < 3 || value.length > 254 || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const domain = value.slice(at + 1);
  return domain.includes(".") && !domain.startsWith(".") && !domain.endsWith(".");
}

router.post(
  "/watch-calls/webhook",
  express.raw({ type: () => true, limit: "64kb" }),
  asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const signature = String(req.header("telnyx-signature-ed25519") ?? "");
    const timestamp = String(req.header("telnyx-timestamp") ?? "");
    if (!verifyBarnWatchCallWebhook(raw, signature, timestamp)) {
      fail(res, 401, "That call update could not be verified.", "bad_signature");
      return;
    }
    let event: { data?: { event_type?: string; payload?: Record<string, unknown> } };
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      fail(res, 400, "That call update could not be read.", "bad_request");
      return;
    }
    await handleBarnWatchCallEvent(event.data?.event_type ?? "", event.data?.payload ?? {});
    res.json({ ok: true });
  }),
);

async function requireOwner(req: Request, res: Response, barnId: string) {
  if (!(await barnWatchIsOwner((req as AuthenticatedRequest).user, barnId))) {
    fail(res, 403, "Only this barn's owner can manage watch invites.", "barn_watch_owner_only");
    return false;
  }
  return true;
}

function inviteOut(invite: ReturnType<typeof createWatchInvite>) {
  return {
    id: invite.id,
    email: invite.email,
    phone: invite.phone,
    name: invite.name,
    inviteUrl: inviteLink(invite.token),
    createdAt: invite.createdAt,
    acceptedAt: invite.acceptedAt,
    acceptedUserId: invite.acceptedUserId,
    livePath: liveViewPath(invite.barnId),
  };
}

async function barnDisplayName(barnId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", barnId).maybeSingle();
  return typeof data?.name === "string" && data.name.trim() ? data.name.trim() : "the barn";
}

function fail(res: Response, status: number, error: string, code: string) {
  res.status(status).json({ error, code });
}

async function loadUser(userId: string): Promise<User | null> {
  const account = await peekAccount(userId);
  if (!account || account.status !== "active") return null;
  const displayName = `${account.first_name} ${account.last_name}`.trim() || account.email || "Member";
  return {
    id: account.id,
    username: account.email ?? account.id,
    displayName,
    role: toApiRole(effectiveRole(account)),
    email: account.email ?? undefined,
  };
}

async function requireBarnAccess(req: Request, res: Response, barnId: string) {
  const user = (req as AuthenticatedRequest).user;
  const access = await barnWatchAccess(user, barnId);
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

async function hlsAuth(req: Request, res: Response, next: NextFunction) {
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (token) {
    const parsed = readBarnWatchToken(token);
    if (!parsed || parsed.barnId !== req.params.barnId || parsed.cameraId !== req.params.cameraId) {
      fail(res, 401, "Sign in with a verified account to continue.", "barn_watch_token_invalid");
      return;
    }
    try {
      const user = await loadUser(parsed.userId);
      if (!user) {
        fail(res, 401, "Sign in with a verified account to continue.", "barn_watch_token_invalid");
        return;
      }
      (req as AuthenticatedRequest).user = user;
      next();
    } catch {
      fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
    }
    return;
  }
  requireAuth(req, res, next);
}

router.post(
  "/watch-invites/:token/accept",
  requireAuth,
  inviteLimit,
  asyncRoute(async (req, res) => {
    const token = String(req.params.token ?? "");
    const accepted = acceptWatchInvite(token, (req as AuthenticatedRequest).user.id);
    if (!accepted) {
      hidden(res);
      return;
    }
    if (accepted === "taken") {
      fail(res, 409, "This watch invite was already accepted.", "barn_watch_invite_taken");
      return;
    }
    res.json({
      barnId: accepted.barnId,
      livePath: liveViewPath(accepted.barnId),
      access: "viewer",
    });
  }),
);

router.get(
  "/:barnId/watch-invites",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(listWatchInvites(barnId).map(inviteOut));
  }),
);

router.post(
  "/:barnId/watch-invites",
  requireAuth,
  inviteLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const emailRaw = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phoneRaw = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const email = emailRaw && looksLikeEmail(emailRaw) ? emailRaw : "";
    const phone = phoneRaw ? normalizePhoneE164(phoneRaw) : null;
    if (!email && !phone) {
      fail(res, 400, "Send an email or a phone number.", "barn_watch_invite_contact");
      return;
    }
    if (emailRaw && !email) {
      fail(res, 400, "That email could not be used.", "barn_watch_invite_contact");
      return;
    }
    if (phoneRaw && !phone) {
      fail(res, 400, "That phone number could not be used.", "barn_watch_invite_contact");
      return;
    }
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    const invite = createWatchInvite({
      barnId,
      invitedBy: (req as AuthenticatedRequest).user.id,
      email: email || null,
      phone,
      name: name || null,
    });
    const delivery = await sendWatchInviteNotice({
      email: invite.email,
      phone: invite.phone,
      name: invite.name,
      barnName: await barnDisplayName(barnId),
      inviteUrl: inviteLink(invite.token),
    });
    res.status(201).json({
      ...inviteOut(invite),
      delivered: delivery.emailSent || delivery.smsSent,
      emailSent: delivery.emailSent,
      smsSent: delivery.smsSent,
      copyableLink: inviteLink(invite.token),
    });
  }),
);

router.delete(
  "/:barnId/watch-invites/:inviteId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const inviteId = String(req.params.inviteId ?? "");
    if (!isUuid(barnId) || !isUuid(inviteId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const revoked = revokeWatchInvite(barnId, inviteId);
    if (!revoked) {
      hidden(res);
      return;
    }
    res.json({ revoked: true, id: revoked.id });
  }),
);

router.get(
  "/:barnId/watch-alerts/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    res.json(getAlertPrefs(barnId, (req as AuthenticatedRequest).user.id));
  }),
);

router.put(
  "/:barnId/watch-alerts/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    const userId = (req as AuthenticatedRequest).user.id;
    const parsed = parseAlertPrefs(req.body, getAlertPrefs(barnId, userId));
    if (!parsed) {
      fail(res, 400, "Alert choices must be true or false.", "barn_watch_alerts_invalid");
      return;
    }
    res.json(setAlertPrefs(barnId, userId, parsed));
  }),
);

router.get(
  "/:barnId/watch-oncall",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json({ userIds: getOnCallList(barnId) });
  }),
);

router.put(
  "/:barnId/watch-oncall",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : null;
    if (!raw || raw.some((id: unknown) => typeof id !== "string" || !isUuid(id))) {
      fail(res, 400, "Send the on-call people as an ordered list of account ids.", "barn_watch_oncall_invalid");
      return;
    }
    for (const userId of raw) {
      if (!(await barnWatchUserHasAccess(userId, barnId))) {
        fail(res, 400, "On-call people must currently have access to this barn.", "barn_watch_oncall_invalid");
        return;
      }
    }
    res.json({ userIds: setOnCallList(barnId, raw) });
  }),
);

router.get(
  "/:barnId/watch-events",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    await hydrateBarnWatchFeedback(barnId);
    const activeOnly = String(req.query.active ?? "") === "1";
    const listed = listedWatchEvents(barnId, activeOnly).map((event) => ({
      ...event,
      severity: eventSeverity(event.type, event.severity),
    }));
    res.json(listed);
  }),
);

router.post(
  "/:barnId/watch-events/:eventId/ack",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const userId = (req as AuthenticatedRequest).user.id;
    const state = await acknowledgeStagedEvent(eventId, "app", userId);
    markTestAcked(eventId, userId);
    res.json({
      acknowledged: true,
      eventId,
      via: state?.acknowledgedVia ?? "app",
      already: Boolean(state && state.acknowledged && state.acknowledgedBy !== userId),
    });
  }),
);

router.get(
  "/:barnId/watch-events/:eventId/attempts",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const run = testRunFor(eventId);
    res.json({
      eventId,
      test: Boolean(event.test),
      acknowledgedBy: event.acknowledgedBy,
      acknowledgedAt: event.acknowledgedAt,
      testAcked: run?.acked ?? null,
      testAckedBy: run?.ackedBy ?? null,
      attempts: attemptsForEvent(barnId, eventId),
    });
  }),
);

router.get(
  "/:barnId/watch-test-schedule",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(getTestSchedule(barnId));
  }),
);

router.put(
  "/:barnId/watch-test-schedule",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const parsed = parseTestSchedule(req.body, getTestSchedule(barnId));
    if (!parsed) {
      fail(res, 400, "Send enabled, time HH:MM, and a timezone.", "barn_watch_test_schedule_invalid");
      return;
    }
    res.json(setTestSchedule(barnId, parsed));
  }),
);

router.post(
  "/:barnId/watch-test-alert",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const channelsRaw = req.query.channels ?? (req.body && typeof req.body === "object" ? (req.body as { channels?: unknown }).channels : undefined);
    if (channelsRaw !== undefined && channelsRaw !== "") {
      const channels = parseOwnerTestChannels(channelsRaw);
      if (!channels) {
        fail(res, 400, "Send channels as push, sms, and call.", "barn_watch_test_channels_invalid");
        return;
      }
      const fired = await recordTestAlert(barnId);
      const title = `TEST: Barn Watch alert check for ${fired.barnName}. Reply SEEN`;
      fired.event.title = title;
      const ownerId = (req as AuthenticatedRequest).user.id;
      const delivery = await deliverOwnerChannelTest({
        event: fired.event,
        cameraName: fired.cameraName,
        barnName: fired.barnName,
        userId: ownerId,
        channels,
      });
      res.status(201).json({
        eventId: fired.event.id,
        test: true,
        to: "me",
        title,
        channels: delivery,
        acked: fired.run.acked,
      });
      return;
    }
    const channel = String(req.query.channel ?? "").trim().toLowerCase();
    const to = String(req.query.to ?? "").trim().toLowerCase();
    if (channel === "call") {
      if (to !== "me") {
        fail(res, 400, "A test call can only go to the requesting owner.", "barn_watch_test_call_invalid");
        return;
      }
      const fired = await recordTestAlert(barnId);
      const ownerId = (req as AuthenticatedRequest).user.id;
      const placed = await placeOwnerTestCall({
        eventId: fired.event.id,
        barnId,
        cameraId: fired.event.cameraId,
        cameraName: fired.cameraName,
        barnName: fired.barnName,
        userId: ownerId,
      });
      res.status(201).json({
        eventId: fired.event.id,
        test: true,
        channel: "call",
        to: "me",
        title: fired.title,
        placed: placed.ok,
        reason: placed.ok ? null : placed.reason,
        acked: fired.run.acked,
      });
      return;
    }
    const fired = await fireTestAlert(barnId);
    res.status(201).json({
      eventId: fired.event.id,
      test: true,
      title: fired.title,
      acked: fired.run.acked,
    });
  }),
);

router.get(
  "/:barnId/cameras/:cameraId/monitoring",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    res.json(getMonitoring(barnId, cameraId));
  }),
);

router.put(
  "/:barnId/cameras/:cameraId/monitoring",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can change camera monitoring.", "barn_watch_staff_only");
      return;
    }
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    const parsed = parseMonitoring(req.body, getMonitoring(barnId, cameraId));
    if (!parsed) {
      fail(res, 400, "That monitoring setup could not be saved.", "barn_watch_monitoring_invalid");
      return;
    }
    res.json(setMonitoring(barnId, cameraId, parsed));
  }),
);

router.get(
  "/:barnId/watch-foaling",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    await hydrateBarnWatchMares(barnId);
    const mares = await listFoalWatchMares(barnId);
    const cameras = await Promise.all(
      camerasForBarn(barnId).map(async (camera) => ({
        id: camera.id,
        name: camera.name,
        mode: getMonitoring(barnId, camera.id).mode,
        mare: await mareWatchView(barnId, camera.id, camera.name),
      })),
    );
    res.json({ mares, cameras });
  }),
);

router.get(
  "/:barnId/watch-mares/picker",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can assign a mare.", "barn_watch_staff_only");
      return;
    }
    res.json({ mares: await listFoalingPicker(barnId) });
  }),
);

router.put(
  "/:barnId/cameras/:cameraId/mare",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can assign a mare.", "barn_watch_staff_only");
      return;
    }
    const camera = cameraForBarn(barnId, cameraId);
    if (!camera) {
      hidden(res);
      return;
    }
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    if (body.clear === true) {
      await clearCameraMare(barnId, cameraId);
      res.json({ mare: null });
      return;
    }
    const mareName = typeof body.mareName === "string" ? body.mareName : typeof body.name === "string" ? body.name : "";
    const memberHorseId = typeof body.memberHorseId === "string" ? body.memberHorseId : null;
    if (!memberHorseId && !mareName.trim()) {
      fail(res, 400, "Pick a mare from the foaling list, or type her name.", "barn_watch_mare_invalid");
      return;
    }
    await assignCameraMare(barnId, cameraId, {
      memberHorseId,
      pregnancyId: typeof body.pregnancyId === "string" ? body.pregnancyId : null,
      mareName,
      stallionName: typeof body.stallionName === "string" ? body.stallionName : null,
      coverDate: typeof body.coverDate === "string" ? body.coverDate : null,
      dueDate: typeof body.dueDate === "string" ? body.dueDate : null,
    });
    res.json({ mare: await mareWatchView(barnId, cameraId, camera.name) });
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/foal-signs",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can log foaling signs.", "barn_watch_staff_only");
      return;
    }
    const camera = cameraForBarn(barnId, cameraId);
    if (!camera) {
      hidden(res);
      return;
    }
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const saved = await saveMareSigns(
      barnId,
      cameraId,
      {
        waxing: body.waxing === true,
        baggingUp: body.baggingUp === true,
        udderScore: typeof body.udderScore === "number" ? body.udderScore : null,
        tailheadRelaxation: typeof body.tailheadRelaxation === "number" ? body.tailheadRelaxation : null,
        milkCalciumPpm: typeof body.milkCalciumPpm === "number" ? body.milkCalciumPpm : null,
        milkPh: typeof body.milkPh === "number" ? body.milkPh : null,
        markedHighAlert: body.markedHighAlert === true,
      },
      (req as AuthenticatedRequest).user.id,
    );
    if (!saved) {
      fail(res, 400, "Assign a mare to this camera before logging signs.", "barn_watch_mare_missing");
      return;
    }
    res.json({ mare: await mareWatchView(barnId, cameraId, camera.name) });
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/foaled",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can mark a foaling.", "barn_watch_staff_only");
      return;
    }
    const camera = cameraForBarn(barnId, cameraId);
    if (!camera) {
      hidden(res);
      return;
    }
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const saved = await markCameraFoaled(
      barnId,
      cameraId,
      {
        foaledAt: typeof body.foaledAt === "string" ? body.foaledAt : null,
        foalSex: typeof body.foalSex === "string" ? body.foalSex : null,
        foalColor: typeof body.foalColor === "string" ? body.foalColor : null,
        notes: typeof body.notes === "string" ? body.notes : null,
        keepPostFoalingWatch: body.keepPostFoalingWatch !== false,
      },
      (req as AuthenticatedRequest).user.id,
    );
    if (!saved) {
      fail(res, 400, "Assign a mare to this camera before marking foaled.", "barn_watch_mare_missing");
      return;
    }
    if (body.leaveFoalingMode === true) {
      const monitoring = getMonitoring(barnId, cameraId);
      setMonitoring(barnId, cameraId, { ...monitoring, mode: "watch", watchdogEnabled: saved.keepPostFoalingWatch });
    }
    res.json({
      ...saved,
      mare: await mareWatchView(barnId, cameraId, camera.name),
      promptLeaveFoalingMode: true,
    });
  }),
);

router.post(
  "/:barnId/watch-events/:eventId/feedback",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const label = parseFeedbackLabel(req.body?.label);
    if (!label) {
      fail(res, 400, "Label the event as real, false_alarm, or missed.", "barn_watch_feedback_invalid");
      return;
    }
    const reason = label === "false_alarm" ? parseFalseAlarmReason(req.body?.reason) ?? "other" : null;
    if (label === "false_alarm" && req.body?.reason != null && req.body.reason !== "" && !parseFalseAlarmReason(req.body.reason)) {
      fail(res, 400, "Pick a false-alarm reason.", "barn_watch_feedback_reason_invalid");
      return;
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : null;
    const saved = await recordFeedback({
      barnId,
      eventId,
      userId: (req as AuthenticatedRequest).user.id,
      label,
      reason,
      note,
    });
    if (!saved) {
      hidden(res);
      return;
    }
    labelClipForEvent(eventId, label as FeedbackLabel, note, barnId);
    const cameraName = cameraForBarn(barnId, event.cameraId)?.name ?? event.cameraId;
    const tuning = ownerTrainingFor(barnId).cameras.find((row) => row.cameraId === event.cameraId);
    res.json({
      eventId,
      label,
      reason: saved.reason,
      note,
      cameraId: event.cameraId,
      userId: saved.userId,
      createdAt: saved.createdAt,
      learned: tuning?.learned ?? `No training changes on ${cameraName} yet.`,
    });
  }),
);

router.get(
  "/:barnId/watch-events/:eventId/snapshot.jpg",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const eventId = String(req.params.eventId ?? "");
    if (!isUuid(barnId) || !isUuid(eventId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnMember(req, res, barnId))) return;
    await hydrateBarnWatchFeedback(barnId);
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const jpeg = await loadEventSnapshot(barnId, eventId);
    if (!jpeg) {
      hidden(res);
      return;
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(jpeg);
  }),
);

router.get(
  "/:barnId/watch-training",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    await hydrateBarnWatchFeedback(barnId);
    res.json(ownerTrainingFor(barnId));
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/training/reset",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const tuning = await resetCameraTraining(barnId, cameraId, (req as AuthenticatedRequest).user.id);
    if (!tuning) {
      hidden(res);
      return;
    }
    res.json({
      cameraId,
      resetAt: tuning.resetAt,
      learned: tuning.learned,
    });
  }),
);

router.get(
  "/:barnId/training-clips",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(trainingClips(barnId));
  }),
);

router.get(
  "/:barnId/training-clips/:clipId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const clipId = String(req.params.clipId ?? "");
    if (!isUuid(barnId) || !isUuid(clipId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const clip = clipById(clipId);
    if (!clip || clip.barnId !== barnId) {
      hidden(res);
      return;
    }
    res.setHeader("Content-Type", clip.contentType);
    res.setHeader("Cache-Control", "no-store");
    res.send(clip.body);
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/clips",
  eventLimit,
  express.raw({ type: () => true, limit: CLIP_MAX_BYTES }),
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    const sent = String(req.get("X-Barn-Watch-Device-Key") ?? "").trim()
      || String(req.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!deviceKeyMatches(barnId, sent)) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0 || req.body.byteLength > CLIP_MAX_BYTES) {
      fail(res, 413, "That clip is too large.", "too_large");
      return;
    }
    const body = req.body;
    const eventQuery = singleQuery(req.query.eventId);
    const eventId = eventQuery && isUuid(eventQuery) ? eventQuery : null;
    if (eventId) {
      const event = barnWatchEventById(eventId);
      if (!event || event.barnId !== barnId || event.cameraId !== cameraId) {
        hidden(res);
        return;
      }
    }
    const clip = storeClip({
      barnId,
      cameraId,
      eventId,
      contentType: String(req.get("Content-Type") ?? "application/octet-stream").slice(0, 80),
      body,
    });
    res.status(201).json({ clipId: clip.id, bytes: body.byteLength, retentionDays: 30 });
  }),
);

router.post(
  "/:barnId/watch-devices/pairing-code",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(createPairingCode(barnId));
  }),
);

router.get(
  "/:barnId/watch-devices",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(listDevices(barnId));
  }),
);

router.get(
  "/:barnId/watch-health",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(barnWatchHealth(barnId));
  }),
);

router.get(
  "/:barnId/watch-heartbeats",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(cameraHeartbeatsForBarn(barnId).map(publicCameraHeartbeat));
  }),
);

router.get(
  "/:barnId/discovered-cameras",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(listDiscovered(barnId).map(({ ip: _ip, ...camera }) => camera));
  }),
);

router.post(
  "/:barnId/discovered-cameras/:id/add",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const discoveredId = String(req.params.id ?? "");
    if (!isUuid(barnId) || !isUuid(discoveredId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const added = addDiscoveredCamera({
      barnId,
      discoveredId,
      name,
      username: typeof req.body?.username === "string" ? req.body.username : undefined,
      password: typeof req.body?.password === "string" ? req.body.password : undefined,
    });
    if (!added) {
      hidden(res);
      return;
    }
    if (typeof req.body?.mode === "string") {
      const { getMonitoring, parseMonitoring, setMonitoring } = await import("../lib/barnWatchMonitor.js");
      const parsed = parseMonitoring({ mode: req.body.mode }, getMonitoring(barnId, added.id));
      if (parsed) setMonitoring(barnId, added.id, parsed);
    }
    res.status(201).json({ id: added.id, name: added.name });
  }),
);

router.get(
  "/:barnId/cameras",
  requireAuth,
  listLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    const cameras = camerasForBarn(barnId);
    await hydrateBarnWatchMares(barnId);
    const listed = await Promise.all(
      cameras.map(async (camera) => {
        const ok = await probeCamera(barnId, camera);
        const mare = await mareWatchView(barnId, camera.id, camera.name);
        return {
          id: camera.id,
          name: camera.name,
          hasMain: camera.hasMain,
          hasSnapshot: camera.hasSnapshot,
          status: cameraStatus(camera, ok),
          isTest: camera.isTest,
          playbackPath: playbackPath(barnId, camera.id),
          mainPlaybackPath: camera.hasMain ? playbackPath(barnId, camera.id, "main") : null,
          snapshotPath: camera.hasSnapshot ? snapshotPath(barnId, camera.id) : null,
          mode: getMonitoring(barnId, camera.id).mode,
          mareName: mare?.mareName || null,
          dueDate: mare?.dueDate || null,
          daysUntilDue: mare?.daysUntilDue ?? null,
          gestationDay: mare?.gestationDay ?? null,
          posture: mare?.posture ?? null,
          mareSummary: mare?.summary ?? null,
        };
      }),
    );
    res.json(listed);
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/token",
  requireAuth,
  tokenLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    const minted = mintBarnWatchToken({
      userId: (req as AuthenticatedRequest).user.id,
      barnId,
      cameraId,
    });
    if (!minted) {
      fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
      return;
    }
    res.json({ token: minted.token, expiresAt: minted.expiresAt, playbackPath: `${playbackPath(barnId, cameraId)}?t=${encodeURIComponent(minted.token)}` });
  }),
);

router.post(
  "/:barnId/cameras/:cameraId/events",
  eventLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    const sent = String(req.get("X-Barn-Watch-Device-Key") ?? "").trim()
      || String(req.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!deviceKeyMatches(barnId, sent)) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    const parsed = parseBarnWatchEvent(req.body);
    if (!parsed.ok) {
      fail(res, 400, parsed.error, "barn_watch_event_invalid");
      return;
    }
    const point = req.body?.point && typeof req.body.point === "object"
      ? { x: Number(req.body.point.x), y: Number(req.body.point.y) }
      : null;
    const gated = gateDeviceEvent({
      barnId,
      cameraId,
      type: parsed.event.type,
      confidence: parsed.event.confidence,
      at: parsed.event.at,
      point: point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null,
    });
    if (!gated.ok) {
      res.status(202).json({ accepted: false, dropped: true, reason: gated.reason });
      return;
    }
    if (isFoalingAlertType(parsed.event.type) && !(await cameraProducesFoalingAlerts(barnId, cameraId))) {
      res.status(202).json({ accepted: false, dropped: true, reason: "not_foaling_mode" });
      return;
    }
    const stored = {
      barnId,
      cameraId,
      ...parsed.event,
      receivedAt: new Date().toISOString(),
    };
    const saved = { id: "", ...stored };
    storeBarnWatchEvent(saved);
    await persistEventRecord(saved, null);
    const camera = cameraForBarn(barnId, cameraId);
    await fanOutBarnWatchEvent(saved, camera?.name ?? cameraId).catch(() => undefined);
    res.status(202).json({ accepted: true, eventId: saved.id, severity: gated.severity });
  }),
);

async function refreshAllowlist(
  barnId: string,
  camera: NonNullable<ReturnType<typeof cameraForBarn>>,
  token: string | null,
  quality: "sub" | "main",
) {
  const seen = new Set<string>();
  for (let round = 0; round < 3; round++) {
    const pending = knownPlaylists(barnId, camera, quality).filter((href) => !seen.has(href));
    if (!pending.length) return;
    for (const href of pending) {
      seen.add(href);
      try {
        const playlistUrl = new URL(href);
        const cached = await cachedCameraFetch({ barnId, camera, quality, target: playlistUrl, playlist: true });
        if (cached.status < 200 || cached.status >= 300) continue;
        const text = cached.body.toString("utf8");
        if (!text.includes("#EXTM3U")) continue;
        rewritePlaylist({ text, playlistUrl, barnId, cameraId: camera.id, camera, token, quality });
      } catch {
        // Keep going: a later playlist may still list the requested segment.
      }
    }
  }
}

router.get(
  "/:barnId/cameras/:cameraId/snapshot.jpg",
  requireAuth,
  listLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    const camera = cameraForBarn(barnId, cameraId);
    if (!camera?.snapshotUrl) {
      hidden(res);
      return;
    }
    try {
      const cached = await cachedSnapshot(barnId, camera);
      if (!cached || cached.status === 404) {
        hidden(res);
        return;
      }
      if (cached.status < 200 || cached.status >= 300) {
        fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
        return;
      }
      res.setHeader("Content-Type", cached.contentType || "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=4");
      res.send(cached.body);
    } catch {
      fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
    }
  }),
);

router.get(
  "/:barnId/cameras/:cameraId/hls/*",
  hlsCodeqlLimit,
  hlsAuth,
  hlsLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    const camera = cameraForBarn(barnId, cameraId);
    if (!camera) {
      hidden(res);
      return;
    }
    const splat = String(req.params[0] ?? "index.m3u8");
    const { quality } = qualityFromSplat(splat);
    if (quality === "main" && !camera.hasMain) {
      hidden(res);
      return;
    }
    const userId = (req as AuthenticatedRequest).user.id;
    if (quality === "sub" && (splat === "index.m3u8" || splat.endsWith(".m3u8"))) {
      if (!admitSubStream(userId, barnId, cameraId)) {
        fail(res, 429, "This session already has the maximum number of live cameras open.", "barn_watch_stream_limit");
        return;
      }
    }
    if (quality === "main") noteMainWatch(barnId, cameraId);
    const requestUrl = new URL(req.originalUrl, "http://barn-watch.local");
    const target = resolveProxyTarget(camera, splat, requestUrl.searchParams, requestUrl.search);
    if (!target) {
      hidden(res);
      return;
    }
    const token = typeof req.query.t === "string" ? req.query.t : null;
    if (!isAllowedTarget(barnId, camera, target, quality)) {
      await refreshAllowlist(barnId, camera, token, quality);
    }
    const sessionBound = target.searchParams.has("id") || /\.m3u8$/i.test(target.pathname);
    // After a process restart the in-memory allowlist is empty. A signed-in viewer
    // may still be polling the previous go2rtc session URL, which resolveProxyTarget
    // already constrained to this camera's upstream origin.
    const recoveringSession = !isAllowedTarget(barnId, camera, target, quality);
    if (recoveringSession && !sessionBound) {
      hidden(res);
      return;
    }

    const playlistGuess = /\.m3u8$/i.test(target.pathname) || splat.endsWith("index.m3u8") || splat.endsWith(".m3u8");
    let cached;
    try {
      cached = await cachedCameraFetch({ barnId, camera, quality, target, playlist: playlistGuess });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      const tooLarge = error instanceof Error && (error as { code?: string }).code === "too_large";
      fail(res, 502, tooLarge ? "The barn camera sent too much data." : timedOut ? "The barn camera took too long to answer." : "The barn camera is unavailable.", "barn_watch_upstream");
      return;
    }

    if (cached.status === 404 && isFmp4Part(target)) {
      res.setHeader("Retry-After", "1");
      fail(res, 503, "The barn camera is still starting.", "barn_watch_upstream_retry");
      return;
    }
    if (cached.status === 404) {
      if (sessionBound) {
        fail(res, 410, "The camera session ended. Open the stream again.", "barn_watch_session_gone");
        return;
      }
      hidden(res);
      return;
    }
    if (recoveringSession && cached.status >= 200 && cached.status < 300) {
      rememberAllowedTarget(barnId, camera.id, target, quality);
    }
    if (cached.status < 200 || cached.status >= 300) {
      fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
      return;
    }

    try {
      if (isPlaylistTarget(target, cached.contentType) || playlistGuess) {
        const text = cached.body.toString("utf8");
        if (!text.includes("#EXTM3U")) {
          fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
          return;
        }
        const rewritten = rewritePlaylist({
          text,
          playlistUrl: target,
          barnId,
          cameraId,
          camera,
          token,
          quality,
        });
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-store");
        res.send(rewritten);
        return;
      }
      res.setHeader("Content-Type", contentTypeFor(target, cached.contentType));
      res.setHeader("Cache-Control", "no-store");
      res.send(cached.body);
    } catch (error) {
      const tooLarge = error instanceof Error && (error as { code?: string }).code === "too_large";
      fail(res, 502, tooLarge ? "The barn camera sent too much data." : "The barn camera is unavailable.", "barn_watch_upstream");
    }
  }),
);

export const barnWatchDevice = Router();
barnWatchDevice.use((_req, res, next) => {
  if (!barnWatchOn()) {
    hidden(res);
    return;
  }
  next();
});
barnWatchDevice.get(
  "/device/tuning",
  asyncRoute(async (req, res) => {
    const sent = deviceToken(req);
    const paired = deviceForKey(sent);
    const barnId = barnIdForDeviceKey(sent) ?? String(req.query.barnId ?? req.get("X-Barn-Watch-Barn") ?? "");
    if (!isUuid(barnId) || !(paired || deviceKeyMatches(barnId, sent))) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    await hydrateBarnWatchFeedback(barnId);
    res.json(deviceTuningFor(barnId));
  }),
);

barnWatchDevice.get(
  "/device/config",
  asyncRoute(async (req, res) => {
    const sent = deviceToken(req);
    const paired = deviceForKey(sent);
    const barnId = barnIdForDeviceKey(sent) ?? String(req.query.barnId ?? req.get("X-Barn-Watch-Barn") ?? "");
    if (!isUuid(barnId) || !(paired || deviceKeyMatches(barnId, sent))) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    await hydrateBarnWatchMares(barnId);
    const config = deviceConfigFor(barnId, camerasForBarn(barnId).map((camera) => ({ id: camera.id, name: camera.name })));
    const secrets = new Map(deviceCameraSecrets(barnId).map((row) => [row.id, row]));
    const withSecrets = config.cameras.map((camera) => ({
      ...camera,
      ...(secrets.get(camera.id) ?? {}),
    }));
    const foalingCameras = await foalingDeviceCameras(barnId, withSecrets);
    res.json({
      ...config,
      cameras: foalingCameras,
      allCameras: withSecrets,
    });
  }),
);

const pairLimit = authLimit("barn-watch-pair", 20, 10 * 60_000);

barnWatchDevice.post(
  "/device/pair",
  pairLimit,
  asyncRoute(async (req, res) => {
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const deviceName = typeof req.body?.deviceName === "string" ? req.body.deviceName : "";
    if (!code.trim() || !deviceName.trim()) {
      fail(res, 400, "Send the pairing code and a device name.", "barn_watch_pair_invalid");
      return;
    }
    const paired = pairDevice({ code, deviceName, hwInfo: req.body?.hwInfo });
    if (!paired) {
      fail(res, 401, "That pairing code is not valid.", "barn_watch_pair_invalid");
      return;
    }
    res.status(201).json({
      barnId: paired.device.barnId,
      deviceId: paired.device.id,
      deviceKey: paired.deviceKey,
    });
  }),
);

function deviceToken(req: Request) {
  return String(req.get("X-Barn-Watch-Device-Key") ?? "").trim()
    || String(req.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
}

function deviceAuth(req: Request) {
  const sent = deviceToken(req);
  const mapped = barnIdForDeviceKey(sent);
  if (mapped) return { barnId: mapped, sent };
  const barnId = String(req.query.barnId ?? req.get("X-Barn-Watch-Barn") ?? "");
  if (!isUuid(barnId) || !(deviceForKey(sent) || deviceKeyMatches(barnId, sent))) return null;
  return { barnId, sent };
}

barnWatchDevice.post(
  "/device/cameras/discovered",
  asyncRoute(async (req, res) => {
    const auth = deviceAuth(req);
    if (!auth) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    const saved = saveDiscovered(auth.barnId, req.body);
    if (!saved) {
      fail(res, 400, "Send the cameras this barn box found.", "barn_watch_discovered_invalid");
      return;
    }
    res.json(saved);
  }),
);

const deviceEventLimit = authLimit("barn-watch-device-events", 60, 60_000, (req) => deviceToken(req) || "anon");
const deviceBeatLimit = authLimit("barn-watch-device-heartbeat", 180, 60_000, (req) => deviceToken(req) || "anon");
const deviceEventsJson = express.json({ limit: "2mb" });

barnWatchDevice.post(
  "/self-test",
  asyncRoute(async (req, res) => {
    const sent = deviceToken(req);
    const auth = barnWatchSelfTestAuthorized(sent);
    if (!auth.ok) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    const requested = typeof req.body?.barnId === "string" ? req.body.barnId : "";
    const result = await runBarnWatchSelfTest({
      barnId: requested || null,
      deviceBarnId: auth.barnId,
    });
    res.status(result.ok ? 200 : 503).json(result);
  }),
);

barnWatchDevice.post(
  "/device/heartbeat",
  deviceBeatLimit,
  asyncRoute(async (req, res) => {
    const sent = deviceToken(req);
    const recorded = await recordDeviceHeartbeat(sent, req.body);
    if (!recorded.ok) {
      if (recorded.status === 404) {
        hidden(res);
        return;
      }
      fail(res, recorded.status, recorded.error, recorded.code);
      return;
    }
    res.json({
      ok: true,
      online: true,
      barnId: recorded.barnId,
      deviceId: recorded.deviceId,
      camera: recorded.camera
        ? {
            id: recorded.camera.cameraId,
            lastSeen: recorded.camera.lastSeen,
            videoOk: recorded.camera.videoOk,
            lastFrameAgeS: recorded.camera.lastFrameAgeS,
            fpsSampled: recorded.camera.fpsSampled,
            cpu: recorded.camera.cpu,
            mem: recorded.camera.mem,
            producerOk: recorded.camera.producerOk,
            producerStatus: recorded.camera.producerStatus,
            pendingEvents: recorded.camera.pendingEvents,
            uptimeS: recorded.camera.uptimeS,
            status: recorded.camera.status,
          }
        : null,
      cameras: (recorded.cameras ?? []).map((camera) => ({
        id: camera.cameraId,
        lastSeen: camera.lastSeen,
        videoOk: camera.videoOk,
        status: camera.status,
      })),
    });
  }),
);

barnWatchDevice.post(
  "/device/events",
  deviceEventLimit,
  deviceEventsJson,
  asyncRoute(async (req, res) => {
    const sent = deviceToken(req);
    const barnId = barnIdForDeviceKey(sent);
    if (!barnId) {
      fail(res, 401, "This barn camera device is not authorized.", "barn_watch_device_unauthorized");
      return;
    }
    const auth = { barnId, sent };
    const batch = parseDeviceEventBatch(req.body);
    if (!batch.length || batch.length > 50) {
      fail(res, 400, "Send one event or a batch of up to 50.", "barn_watch_event_invalid");
      return;
    }
    const headerKey = batch.length === 1 ? String(req.get("Idempotency-Key") ?? "") : "";
    const results = [];
    for (const item of batch) {
      const parsed = parseDeviceEvent(item, headerKey);
      if (!parsed.ok) {
        fail(res, parsed.status, parsed.error, parsed.status === 413 ? "too_large" : "barn_watch_event_invalid");
        return;
      }
      if (!cameraForBarn(auth.barnId, parsed.event.camera)) {
        hidden(res);
        return;
      }
      const stored = storeDeviceEvent({
        barnId: auth.barnId,
        cameraId: parsed.event.camera,
        ts: parsed.event.ts,
        type: parsed.event.type,
        severity: parsed.event.severity,
        details: parsed.event.details,
        snapshotJpeg: parsed.event.snapshotJpeg,
        snapshotUrl: parsed.event.snapshotRef,
        clientEventId: parsed.event.clientEventId,
      });
      if (!stored.duplicate) {
        await persistEventRecord(stored.event, parsed.event.snapshotJpeg, parsed.event.clientEventId);
      }
      if (stored.duplicate) {
        results.push({ eventId: stored.event.id, duplicate: true, camera: parsed.event.camera, type: parsed.event.type });
        continue;
      }
      if (parsed.event.type === "video_restored") {
        await resolveOfflineForCamera(auth.barnId, parsed.event.camera);
        const noVideoId = clearNoVideo(auth.barnId, parsed.event.camera);
        if (noVideoId) {
          const open = barnWatchEventById(noVideoId);
          if (open && !open.resolvedAt) {
            open.resolvedAt = new Date().toISOString();
            await acknowledgeStagedEvent(noVideoId, "app", null);
          }
        }
      }
      if (parsed.event.type === "no_video" && stored.event.severity === "critical") {
        rememberNoVideo(auth.barnId, parsed.event.camera, stored.event.id);
      }
      const camera = cameraForBarn(auth.barnId, parsed.event.camera);
      if (!isFoalingAlertType(parsed.event.type) || (await cameraProducesFoalingAlerts(auth.barnId, parsed.event.camera))) {
        await handleBarnWatchAlert(stored.event, camera?.name ?? parsed.event.camera).catch(() => undefined);
      }
      results.push({
        eventId: stored.event.id,
        duplicate: false,
        camera: parsed.event.camera,
        type: parsed.event.type,
        severity: stored.event.severity,
      });
    }
    const duplicate = results.length === 1 && results[0].duplicate;
    res.status(200).json(results.length === 1 ? results[0] : { results, duplicate: results.every((row) => row.duplicate) });
    if (duplicate) return;
  }),
);

export const barnWatchPublic = Router();
barnWatchPublic.use((_req, res, next) => {
  if (!barnWatchOn()) {
    hidden(res);
    return;
  }
  next();
});
const previewLimit = authLimit("barn-watch-invite-preview", 60, 10 * 60_000);

barnWatchPublic.get(
  "/invites/:token",
  previewLimit,
  asyncRoute(async (req, res) => {
    const invite = watchInviteByToken(String(req.params.token ?? ""));
    if (!invite) {
      hidden(res);
      return;
    }
    const barnName = await barnDisplayName(invite.barnId);
    const inviter = await peekAccount(invite.invitedBy);
    const inviterName = inviter ? `${inviter.first_name} ${inviter.last_name}`.trim() || "A barn owner" : "A barn owner";
    res.json(publicInviteView(invite, barnName, inviterName));
  }),
);

export default router;
