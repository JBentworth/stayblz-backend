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
import { runAsBarnWatch } from "../lib/dbGate";
import { normalizePhoneE164 } from "../lib/sms";
import type { User } from "../types";
import {
  BARN_WATCH_PLAYLIST_TIMEOUT_MS,
  BARN_WATCH_SEGMENT_TIMEOUT_MS,
  acceptWatchInvite,
  acceptWatchInviteById,
  barnWatchAccess,
  barnWatchMemberAccess,
  barnWatchCanHandleAlerts,
  barnWatchViewerMayAck,
  barnWatchIsOwner,
  barnWatchCanConfigure,
  barnWatchUserHasAccess,
  barnWatchOn,
  barnWatchPreviewAllowed,
  cameraForBarn,
  cameraQualityUrl,
  cameraStatus,
  camerasForBarn,
  camerasFromEnvCount,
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
  hydrateBarnWatchEventLog,
  resolveBarnWatchEvent,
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
  watchInviteById,
  watchInviteStatus,
  markInviteSent,
  memberInvitePath,
  rotateInviteToken,
  searchBarnWatchMembers,
  barnWatchGrantedViewerRows,
  accountPublic,
  barnMembershipRole,
  barnWatchBlockedBetween,
  barnWatchInviteAccount,
} from "../lib/barnWatch";
import { admitSubStream, cachedCameraFetch, cachedSnapshot, isFmp4Part, noteMainWatch } from "../lib/barnWatchCache";
import {
  BARN_WATCH_FETCH_TIMEOUT_MS,
  BARN_WATCH_REQUEST_BUDGET_MS,
  BARN_WATCH_SEGMENT_FETCH_TIMEOUT_MS,
  clientSessionId,
  continueMediaPlaylist,
  ensureBarnWatchSession,
  mapClientTarget,
  noteBarnWatchViewer,
  retryWhileStarting,
  stabilizePlaylistIds,
} from "../lib/barnWatchSession";
import {
  addDiscoveredCamera,
  capacitySnapshot,
  createPairingCode,
  deviceCameraSecrets,
  deviceForKey,
  hydrateBarnWatchDevices,
  listDevices,
  listDiscovered,
  pairDevice,
  removeAddedCamera,
  renameAddedCamera,
  revokeDevice,
  saveDiscovered,
} from "../lib/barnWatchDevices";
import { barnWatchSelfServeOn } from "../lib/barnWatchSelfServe";
import {
  CLIP_MAX_BYTES,
  clipById,
  deviceConfigFor,
  gateDeviceEvent,
  getMonitoring,
  hydrateBarnWatchMonitor,
  barnWatchMonitorLoaded,
  watchModeSuppressesCameraEvent,
  suppressDeviceIngest,
  labelClipForEvent,
  parseFiniteNumber,
  parseMonitoring,
  saveMonitoring,
  storeClip,
  trainingClips,
  type FeedbackLabel,
} from "../lib/barnWatchMonitor";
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
import { scheduleBarnWatchEventCapture } from "../lib/barnWatchEventCapture";
import { settingsAuditFor } from "../lib/barnWatchSettingsStore";
import { hydrateBarnWatchEscalations } from "../lib/barnWatchEscalation";
import { deliverBarnWatchFanout, sendWatchInviteNotice } from "../lib/barnWatchAlerts";
import { sendNotice } from "../lib/notify";
import { declineWatchInvite, watchInviteByIdOnly } from "../lib/barnWatch";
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
  hydrateBarnWatchDeviceDedupe,
} from "../lib/barnWatchIngest";
import {
  acknowledgeStagedEvent,
  attemptsForEvent,
  barnWatchAlertDeliveryFailed,
  barnWatchAlertNeedsRetry,
  cancelCameraEscalationsForWatchMode,
  deliverBarnWatchAlert,
  deliverOwnerChannelTest,
  parseOwnerTestChannels,
} from "../lib/barnWatchEscalation";
import {
  fireTestAlert,
  recordTestAlert,
  getTestSchedule,
  markTestAcked,
  parseTestSchedule,
  resolveOfflineForCamera,
  saveTestSchedule,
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
import { barnWatchTvOn } from "../lib/features";
import { readBarnWatchTvPlaybackToken, tvSessionById, type BarnWatchTvSession } from "../lib/barnWatchTv";
import express from "express";

type BarnWatchRequest = AuthenticatedRequest & { tvSession?: BarnWatchTvSession };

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

router.use(asyncRoute(async (_req, _res, next) => {
  await hydrateBarnWatchDevices();
  next();
}));

const listLimit = authLimit("barn-watch-list", 60, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const tokenLimit = authLimit("barn-watch-token", 30, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
function validatedTvHlsToken(req: Request) {
  const token = typeof req.query.t === "string" ? req.query.t : "";
  if (!token || !barnWatchTvOn()) return null;
  const tv = readBarnWatchTvPlaybackToken(token);
  if (!tv || tv.barnId !== req.params.barnId || tv.cameraId !== req.params.cameraId) return null;
  return tv;
}
const hlsLimit = authLimit("barn-watch-hls", 600, 60_000, (req) => {
  if (validatedTvHlsToken(req)) return null;
  const user = (req as Partial<AuthenticatedRequest>).user?.id;
  const tokenUser = typeof req.query.t === "string" ? readBarnWatchToken(req.query.t)?.userId : null;
  return `${user ?? tokenUser ?? "anon"}:${req.params.barnId}:${req.params.cameraId}`;
});
const eventLimit = authLimit("barn-watch-events", 60, 60_000, (req) => String(req.params.barnId ?? "barn"));
const inviteLimit = authLimit("barn-watch-invite", 20, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const peopleSearchLimit = authLimit("barn-watch-people-search", 30, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const hlsCodeqlLimit = rateLimit({
  windowMs: 60_000,
  max: process.env.NODE_ENV === "test" ? 10_000 : 600,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => Boolean(validatedTvHlsToken(req)),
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

async function requireCameraOwner(req: Request, res: Response, barnId: string) {
  if (!(await barnWatchIsOwner((req as AuthenticatedRequest).user, barnId))) {
    fail(res, 403, "Only this barn's owner can add cameras.", "barn_watch_owner_only");
    return false;
  }
  return true;
}

function requireSelfServe(res: Response) {
  if (barnWatchSelfServeOn()) return true;
  hidden(res);
  return false;
}

function inviteOut(invite: Awaited<ReturnType<typeof createWatchInvite>>, includeLink = false) {
  return {
    id: invite.id,
    email: invite.email,
    phone: invite.phone,
    name: invite.name,
    invitedUserId: invite.invitedUserId,
    userId: invite.invitedUserId,
    status: watchInviteStatus(invite),
    inviteUrl: includeLink && invite.token ? inviteLink(invite.token) : undefined,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    acceptedAt: invite.acceptedAt,
    acceptedUserId: invite.acceptedUserId,
    declinedAt: invite.declinedAt,
    revokedAt: invite.revokedAt,
    lastSentChannel: invite.lastSentChannel,
    lastSentStatus: invite.lastSentStatus,
    lastSentAt: invite.lastSentAt,
    livePath: liveViewPath(invite.barnId),
  };
}

async function personOut(userId: string, extra: Record<string, unknown> = {}) {
  const person = await accountPublic(userId);
  return { id: userId, userId, name: person.displayName, displayName: person.displayName, ...extra };
}

async function watchAccessOverview(barnId: string) {
  const invites = await listWatchInvites(barnId);
  const viewers = await barnWatchGrantedViewerRows(barnId);
  const { data: memberships } = await supabase
    .from("stable_memberships")
    .select("user_id,role,display_name")
    .eq("stable_id", barnId);
  const staff = memberships ?? [];
  const ownerRow = staff.find((row) => String(row.role) === "owner");
  const managers = staff.filter((row) => String(row.role) === "manager");
  const inviteOuts = invites.map((invite) => inviteOut(invite));
  return {
    owner: ownerRow ? await personOut(String(ownerRow.user_id), { role: "owner", name: ownerRow.display_name || undefined }) : null,
    managers: await Promise.all(managers.map((row) => personOut(String(row.user_id), { role: "manager" }))),
    viewers: await Promise.all(
      viewers.map(async (row) => {
        const invite = invites.find((item) => item.id === row.sourceInviteId);
        return personOut(row.userId, {
          role: "viewer",
          status: "accepted",
          acceptedAt: invite?.acceptedAt ?? row.createdAt,
          addedAt: row.createdAt,
          sourceInviteId: row.sourceInviteId,
        });
      }),
    ),
    invites: inviteOuts,
    pending: inviteOuts.filter((row) => row.status === "pending"),
    declined: inviteOuts.filter((row) => row.status === "declined"),
    expired: inviteOuts.filter((row) => row.status === "expired"),
    revoked: inviteOuts.filter((row) => row.status === "revoked"),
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
  const tvSession = (req as Partial<BarnWatchRequest>).tvSession;
  if (tvSession) {
    if (tvSession.barnId !== barnId) {
      hidden(res);
      return false;
    }
    return true;
  }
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
    const tv = readBarnWatchTvPlaybackToken(token);
    if (tv) {
      if (!barnWatchTvOn() || tv.barnId !== req.params.barnId || tv.cameraId !== req.params.cameraId) {
        fail(res, 401, "This TV session is no longer valid.", "tv_session_invalid");
        return;
      }
      try {
        const session = await tvSessionById(tv.sessionId);
        if (!session || session.barnId !== tv.barnId) {
          fail(res, 401, "This TV session is no longer valid.", "tv_session_invalid");
          return;
        }
        (req as BarnWatchRequest).tvSession = session;
        next();
      } catch {
        fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
      }
      return;
    }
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
    const accepted = await acceptWatchInvite(token, (req as AuthenticatedRequest).user.id);
    if (!accepted) {
      hidden(res);
      return;
    }
    if (accepted === "taken") {
      fail(res, 409, "This watch invite was already accepted.", "barn_watch_invite_taken");
      return;
    }
    if (accepted === "wrong_user") {
      fail(res, 403, "This watch invite is for a different Stayblz account.", "barn_watch_invite_wrong_user");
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
    res.json(await watchAccessOverview(barnId));
  }),
);

router.get(
  "/:barnId/watch-access",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    res.json(await watchAccessOverview(barnId));
  }),
);

router.get(
  "/:barnId/watch-people",
  requireAuth,
  peopleSearchLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const q = typeof req.query.q === "string" ? req.query.q : "";
    if (q.replace(/\s+/g, " ").trim().replace(/\\/g, "").length < 2) {
      fail(res, 400, "Type at least 2 characters of a name or the full email.", "barn_watch_search_query");
      return;
    }
    res.json({ people: await searchBarnWatchMembers((req as AuthenticatedRequest).user.id, q, barnId) });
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
    const emailRaw = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const phoneRaw = typeof req.body?.phone === "string" ? req.body.phone.trim() : "";
    const email = emailRaw && looksLikeEmail(emailRaw) ? emailRaw : "";
    const phone = phoneRaw ? normalizePhoneE164(phoneRaw) : null;
    const userIdRaw = typeof req.body?.userId === "string" ? req.body.userId : typeof req.body?.invitedUserId === "string" ? req.body.invitedUserId : "";
    const invitedUserId = userIdRaw && isUuid(userIdRaw) ? userIdRaw : "";
    const channelRaw = typeof req.body?.channel === "string" ? req.body.channel.trim().toLowerCase() : "";
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    if (!(await requireOwner(req, res, barnId))) return;
    if (emailRaw && !email) {
      fail(res, 400, "That email could not be used.", "barn_watch_invite_contact");
      return;
    }
    if (phoneRaw && !phone) {
      fail(res, 400, "That phone number could not be used.", "barn_watch_invite_contact");
      return;
    }
    if (!email && !phone && !name && !invitedUserId) {
      fail(res, 400, "Send a name, a Stayblz member, an email, or a phone number.", "barn_watch_invite_contact");
      return;
    }
    const owner = (req as AuthenticatedRequest).user;
    let inviteName = name || null;
    let pushEnabled = false;
    if (invitedUserId) {
      if (invitedUserId === owner.id) {
        fail(res, 400, "You already have access to this barn.", "barn_watch_invite_already");
        return;
      }
      if (await barnWatchBlockedBetween(owner.id, invitedUserId)) {
        fail(res, 403, "That person can't be invited.", "barn_watch_invite_blocked");
        return;
      }
      const account = await barnWatchInviteAccount(invitedUserId);
      if (!account) {
        fail(res, 400, "That Stayblz member could not be invited.", "barn_watch_invite_user");
        return;
      }
      inviteName = inviteName || account.displayName;
      pushEnabled = account.pushEnabled;
      const role = await barnMembershipRole(invitedUserId, barnId);
      if (role) {
        fail(res, 400, "That person already has access to this barn.", "barn_watch_invite_already");
        return;
      }
      if (await barnWatchUserHasAccess(invitedUserId, barnId)) {
        fail(res, 400, "That person already has access to this barn.", "barn_watch_invite_already");
        return;
      }
      const pending = (await listWatchInvites(barnId)).some(
        (invite) => invite.invitedUserId === invitedUserId && watchInviteStatus(invite) === "pending",
      );
      if (pending) {
        fail(res, 400, "That person already has a pending invite.", "barn_watch_invite_pending");
        return;
      }
    }
    const invite = await createWatchInvite({
      barnId,
      invitedBy: owner.id,
      email: invitedUserId ? null : email || null,
      phone: invitedUserId ? null : phone,
      name: inviteName,
      invitedUserId: invitedUserId || null,
    });
    const linkOnly = channelRaw === "link" || (!email && !phone && !invitedUserId);
    let emailSent = false;
    let smsSent = false;
    let notified = false;
    if (invitedUserId) {
      const barnName = await barnDisplayName(barnId);
      const saved = await sendNotice({
        kind: "barn_watch_invite",
        to: [invitedUserId],
        actor: owner.id,
        title: `${barnName} invited you to watch`,
        body: `${owner.displayName || "The barn owner"} invited you to watch ${barnName} live. Accept or decline this invite.`,
        link: memberInvitePath(invite.id),
        ref: `barn-watch-invite:${invite.id}`,
        push: pushEnabled,
      });
      notified = saved.saved > 0;
      await markInviteSent(invite, "in_app", notified ? "sent" : "saved");
    } else if (!linkOnly && (email || phone) && channelRaw !== "none") {
      const delivery = await sendWatchInviteNotice({
        email: invite.email,
        phone: invite.phone,
        name: invite.name,
        barnName: await barnDisplayName(barnId),
        inviteUrl: inviteLink(invite.token),
      });
      emailSent = delivery.emailSent;
      smsSent = delivery.smsSent;
      const sentChannel = emailSent && smsSent ? "email_sms" : emailSent ? "email" : smsSent ? "sms" : email ? "email" : "sms";
      await markInviteSent(invite, sentChannel, emailSent || smsSent ? "sent" : "not_configured");
    } else {
      await markInviteSent(invite, "link", "link_only");
    }
    res.status(201).json({
      ...inviteOut(invite, !invitedUserId),
      delivered: emailSent || smsSent || notified,
      emailSent,
      smsSent,
      notified,
      copyableLink: invitedUserId ? undefined : inviteLink(invite.token),
      acceptPath: invitedUserId ? `/api/barns/watch-invites/id/${invite.id}/accept` : undefined,
      declinePath: invitedUserId ? `/api/barns/watch-invites/id/${invite.id}/decline` : undefined,
      invitePath: invitedUserId ? memberInvitePath(invite.id) : undefined,
    });
  }),
);

router.post(
  "/:barnId/watch-invites/:inviteId/link",
  requireAuth,
  inviteLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const inviteId = String(req.params.inviteId ?? "");
    if (!isUuid(barnId) || !isUuid(inviteId)) {
      hidden(res);
      return;
    }
    if (!(await requireOwner(req, res, barnId))) return;
    const invite = await watchInviteById(barnId, inviteId);
    if (!invite || watchInviteStatus(invite) !== "pending") {
      hidden(res);
      return;
    }
    const rotated = await rotateInviteToken(invite);
    await markInviteSent(rotated, "link", "link_only");
    res.json({
      ...inviteOut(rotated, true),
      copyableLink: inviteLink(rotated.token),
    });
  }),
);

router.post(
  "/watch-invites/id/:inviteId/accept",
  requireAuth,
  inviteLimit,
  asyncRoute(async (req, res) => {
    const inviteId = String(req.params.inviteId ?? "");
    if (!isUuid(inviteId)) {
      hidden(res);
      return;
    }
    const accepted = await acceptWatchInviteById(inviteId, (req as AuthenticatedRequest).user.id);
    if (!accepted) {
      hidden(res);
      return;
    }
    if (accepted === "taken") {
      fail(res, 409, "This watch invite was already accepted.", "barn_watch_invite_taken");
      return;
    }
    if (accepted === "wrong_user") {
      fail(res, 403, "This watch invite is for a different Stayblz account.", "barn_watch_invite_wrong_user");
      return;
    }
    res.json({
      barnId: accepted.barnId,
      livePath: liveViewPath(accepted.barnId),
      access: "viewer",
    });
  }),
);

router.post(
  "/watch-invites/id/:inviteId/decline",
  requireAuth,
  inviteLimit,
  asyncRoute(async (req, res) => {
    const inviteId = String(req.params.inviteId ?? "");
    if (!isUuid(inviteId)) {
      hidden(res);
      return;
    }
    const declined = await declineWatchInvite(inviteId, (req as AuthenticatedRequest).user.id);
    if (!declined) {
      hidden(res);
      return;
    }
    if (declined === "wrong_user") {
      fail(res, 403, "This watch invite is for a different Stayblz account.", "barn_watch_invite_wrong_user");
      return;
    }
    res.json({ declined: true, id: declined.id });
  }),
);

router.get(
  "/watch-invites/id/:inviteId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const inviteId = String(req.params.inviteId ?? "");
    if (!isUuid(inviteId)) {
      hidden(res);
      return;
    }
    const invite = await watchInviteByIdOnly(inviteId);
    const userId = (req as AuthenticatedRequest).user.id;
    if (!invite || (invite.invitedUserId && invite.invitedUserId !== userId && invite.invitedBy !== userId)) {
      hidden(res);
      return;
    }
    const barnName = await barnDisplayName(invite.barnId);
    const inviter = await peekAccount(invite.invitedBy);
    const inviterName = inviter ? `${inviter.first_name} ${inviter.last_name}`.trim() || "A barn owner" : "A barn owner";
    res.json({
      id: invite.id,
      barnId: invite.barnId,
      barnName,
      inviterName,
      status: watchInviteStatus(invite),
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
    const revoked = await revokeWatchInvite(barnId, inviteId);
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
    res.json(await getAlertPrefs(barnId, (req as AuthenticatedRequest).user.id));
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
    const parsed = parseAlertPrefs(req.body, await getAlertPrefs(barnId, userId));
    if (!parsed) {
      fail(res, 400, "Alert choices must be true or false.", "barn_watch_alerts_invalid");
      return;
    }
    res.json(await setAlertPrefs(barnId, userId, parsed));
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
    res.json({ userIds: await getOnCallList(barnId) });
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
    res.json({ userIds: await setOnCallList(barnId, raw) });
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
    await hydrateBarnWatchEventLog();
    await hydrateBarnWatchFeedback(barnId);
    const { hydrateBarnWatchAlertLabels } = await import("../lib/barnWatchAlertControl.js");
    await hydrateBarnWatchAlertLabels();
    const activeOnly = String(req.query.active ?? "") === "1";
    const listed = (await listedWatchEvents(barnId, activeOnly)).map((event) => ({
      ...event,
      severity: eventSeverity(event.type, event.severity),
      acknowledged: Boolean(event.acknowledgedBy || event.resolvedAt),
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
    const user = (req as AuthenticatedRequest).user;
    const canHandle = await barnWatchCanHandleAlerts(user, barnId);
    if (canHandle === "unavailable") {
      fail(res, 503, "Barn cameras are unavailable right now.", "barn_watch_unavailable");
      return;
    }
    if (canHandle !== "ok" && !(await barnWatchViewerMayAck(user, barnId, eventId))) {
      fail(res, 403, "You do not have access to this barn's cameras.", "barn_watch_forbidden");
      return;
    }
    await runAsBarnWatch(async () => {
    await hydrateBarnWatchEventLog();
    await hydrateBarnWatchEscalations();
    const event = barnWatchEventById(eventId);
    if (!event || event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const userId = user.id;
    const state = await acknowledgeStagedEvent(eventId, "app", userId);
    markTestAcked(eventId, userId);
    res.json({
      acknowledged: true,
      eventId,
      via: state?.acknowledgedVia ?? "app",
      already: Boolean(state && state.acknowledged && state.acknowledgedBy !== userId),
    });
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
      attempts: (await hydrateBarnWatchEscalations(), attemptsForEvent(barnId, eventId)),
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
    const { loadTestSchedules } = await import("../lib/barnWatchSettingsStore.js");
    const saved = (await loadTestSchedules()).find((row) => row.barnId === barnId);
    if (saved) setTestSchedule(barnId, { enabled: saved.enabled, time: saved.time, timezone: saved.timezone });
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
    res.json(await saveTestSchedule(barnId, parsed, (req as AuthenticatedRequest).user.id));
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
    await hydrateBarnWatchMonitor();
    if (!barnWatchMonitorLoaded()) {
      fail(res, 503, "Camera settings could not be loaded.", "barn_watch_settings_unavailable");
      return;
    }
    const { hydrateBarnWatchAlertControl, monitoringPauseFields } = await import("../lib/barnWatchAlertControl.js");
    await hydrateBarnWatchAlertControl();
    res.json({ ...getMonitoring(barnId, cameraId), ...monitoringPauseFields(barnId, cameraId) });
  }),
);

router.get(
  "/:barnId/cameras/:cameraId/monitoring/audit",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!(await requireBarnAccess(req, res, barnId))) return;
    if (!(await barnWatchCanConfigure((req as AuthenticatedRequest).user, barnId))) {
      fail(res, 403, "Only this barn's owner and managers can read camera setting history.", "barn_watch_staff_only");
      return;
    }
    if (!cameraForBarn(barnId, cameraId)) {
      hidden(res);
      return;
    }
    res.json({ barnId, cameraId, changes: await settingsAuditFor(barnId, cameraId) });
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
    await hydrateBarnWatchMonitor();
    const { barnWatchMonitorLoaded } = await import("../lib/barnWatchMonitor.js");
    if (!barnWatchMonitorLoaded()) {
      fail(res, 503, "Camera settings could not be loaded, so nothing was saved.", "barn_watch_settings_unavailable");
      return;
    }
    const parsed = parseMonitoring(req.body, getMonitoring(barnId, cameraId));
    if (!parsed) {
      fail(res, 400, "That monitoring setup could not be saved.", "barn_watch_monitoring_invalid");
      return;
    }
    const saved = await saveMonitoring(barnId, cameraId, parsed, {
      actorUserId: (req as AuthenticatedRequest).user.id,
      source: "put",
    });
    if (!saved) {
      fail(res, 503, "Camera settings could not be loaded, so nothing was saved.", "barn_watch_settings_unavailable");
      return;
    }
    if (saved.mode === "watch") {
      await hydrateBarnWatchEscalations();
      await cancelCameraEscalationsForWatchMode(barnId, cameraId, (req as AuthenticatedRequest).user.id);
      const { resolveOfflineForCamera } = await import("../lib/barnWatchWatchdog.js");
      await resolveOfflineForCamera(barnId, cameraId);
    }
    const { hydrateBarnWatchAlertControl, monitoringPauseFields } = await import("../lib/barnWatchAlertControl.js");
    await hydrateBarnWatchAlertControl();
    res.json({ ...saved, ...monitoringPauseFields(barnId, cameraId) });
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
    if (!(await requireBarnAlertHandler(req, res, barnId))) return;
    await hydrateBarnWatchMonitor();
    const { barnWatchMonitorLoaded } = await import("../lib/barnWatchMonitor.js");
    if (!barnWatchMonitorLoaded()) {
      fail(res, 503, "Camera settings could not be loaded, so feedback was not saved.", "barn_watch_settings_unavailable");
      return;
    }
    await hydrateBarnWatchEventLog();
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
    await hydrateBarnWatchEventLog();
    await hydrateBarnWatchFeedback(barnId);
    const event = barnWatchEventById(eventId);
    if (event && event.barnId !== barnId) {
      hidden(res);
      return;
    }
    const jpeg = await loadEventSnapshot(barnId, eventId);
    if (!jpeg) {
      hidden(res);
      return;
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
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
    if (!(await requireCameraOwner(req, res, barnId))) return;
    res.json(await createPairingCode(barnId, (req as AuthenticatedRequest).user.id));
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
    if (!(await requireCameraOwner(req, res, barnId))) return;
    res.json(listDevices(barnId));
  }),
);

router.post(
  "/:barnId/watch-devices/:deviceId/revoke",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const deviceId = String(req.params.deviceId ?? "");
    if (!isUuid(barnId) || !isUuid(deviceId)) {
      hidden(res);
      return;
    }
    if (!requireSelfServe(res)) return;
    if (!(await requireCameraOwner(req, res, barnId))) return;
    const revoked = await revokeDevice(barnId, deviceId, (req as AuthenticatedRequest).user.id);
    if (!revoked) {
      hidden(res);
      return;
    }
    res.json(revoked);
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
    if (!(await requireCameraOwner(req, res, barnId))) return;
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
    if (!(await requireCameraOwner(req, res, barnId))) return;
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const requestedMode = typeof req.body?.mode === "string" ? req.body.mode : "watch";
    const added = await addDiscoveredCamera({
      barnId,
      discoveredId,
      name,
      username: typeof req.body?.username === "string" ? req.body.username : undefined,
      password: typeof req.body?.password === "string" ? req.body.password : undefined,
      mode: requestedMode,
      envCameraCount: camerasFromEnvCount(),
    });
    if (!added) {
      hidden(res);
      return;
    }
    if ("error" in added) {
      fail(res, 400, "Battery cameras are not suitable for foal watch.", "barn_watch_battery_unsuitable");
      return;
    }
    const mode = barnWatchSelfServeOn() ? (requestedMode === "foaling" || requestedMode === "security" || requestedMode === "vet_alert" ? requestedMode : "watch") : requestedMode;
    if (barnWatchSelfServeOn() || typeof req.body?.mode === "string") {
      const { getMonitoring, hydrateBarnWatchMonitor, parseMonitoring, saveMonitoring } = await import("../lib/barnWatchMonitor.js");
      await hydrateBarnWatchMonitor();
      const { barnWatchMonitorLoaded } = await import("../lib/barnWatchMonitor.js");
      if (!barnWatchMonitorLoaded()) {
        fail(res, 503, "Camera settings could not be loaded, so nothing was saved.", "barn_watch_settings_unavailable");
        return;
      }
      const parsed = parseMonitoring({ mode }, getMonitoring(barnId, added.id));
      if (parsed) {
        const saved = await saveMonitoring(barnId, added.id, parsed, {
          actorUserId: (req as AuthenticatedRequest).user.id,
          source: "camera_add",
        });
        if (!saved) {
          fail(res, 503, "Camera settings could not be loaded, so nothing was saved.", "barn_watch_settings_unavailable");
          return;
        }
      }
    }
    res.status(201).json({ id: added.id, name: added.name, mode: added.mode, status: added.status });
  }),
);

router.get(
  "/:barnId/camera-capacity",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!requireSelfServe(res)) return;
    if (!(await requireCameraOwner(req, res, barnId))) return;
    res.json(capacitySnapshot(barnId, camerasFromEnvCount()));
  }),
);

router.patch(
  "/:barnId/cameras/:cameraId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!requireSelfServe(res)) return;
    if (!(await requireCameraOwner(req, res, barnId))) return;
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    if (!name.trim()) {
      fail(res, 400, "Send the camera name.", "barn_watch_camera_name");
      return;
    }
    const renamed = await renameAddedCamera(barnId, cameraId, name);
    if (!renamed) {
      hidden(res);
      return;
    }
    res.json(renamed);
  }),
);

router.delete(
  "/:barnId/cameras/:cameraId",
  requireAuth,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const cameraId = String(req.params.cameraId ?? "");
    if (!isUuid(barnId) || !isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    if (!requireSelfServe(res)) return;
    if (!(await requireCameraOwner(req, res, barnId))) return;
    const removed = await removeAddedCamera(barnId, cameraId);
    if (!removed) {
      hidden(res);
      return;
    }
    const { getMonitoring, hydrateBarnWatchMonitor, parseMonitoring, saveMonitoring } = await import("../lib/barnWatchMonitor.js");
    await hydrateBarnWatchMonitor();
    const parsed = parseMonitoring({ mode: "watch", watchdogEnabled: false }, getMonitoring(barnId, cameraId));
    if (parsed) {
      await saveMonitoring(barnId, cameraId, parsed, {
        actorUserId: (req as AuthenticatedRequest).user.id,
        source: "camera_remove",
      });
    }
    res.json(removed);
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
    const { hydrateBarnWatchAlertControl, monitoringPauseFields } = await import("../lib/barnWatchAlertControl.js");
    await hydrateBarnWatchAlertControl();
    const listed = await Promise.all(
      cameras.map(async (camera) => {
        const ok = await probeCamera(barnId, camera);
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
          ...monitoringPauseFields(barnId, camera.id),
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
    const rawPoint = req.body?.point && typeof req.body.point === "object" ? req.body.point : null;
    const pointX = rawPoint ? parseFiniteNumber(rawPoint.x) : null;
    const pointY = rawPoint ? parseFiniteNumber(rawPoint.y) : null;
    const point = pointX != null && pointY != null ? { x: pointX, y: pointY } : null;
    await hydrateBarnWatchMonitor();
    const gated = gateDeviceEvent({
      barnId,
      cameraId,
      type: parsed.event.type,
      confidence: parsed.event.confidence,
      at: parsed.event.at,
      point,
    });
    if (!gated.ok) {
      res.status(202).json({ accepted: false, dropped: true, reason: gated.reason });
      return;
    }
    const horseNotVisible = parsed.event.type === "horse_not_visible" || parsed.event.type === "no_horse";
    const stored = {
      barnId,
      cameraId,
      ...parsed.event,
      type: horseNotVisible ? "horse_not_visible" : parsed.event.type,
      severity: horseNotVisible ? "info" : parsed.event.severity,
      title: horseNotVisible ? "Horse not in view" : parsed.event.title,
      receivedAt: new Date().toISOString(),
    };
    const saved = { id: "", ...stored };
    storeBarnWatchEvent(saved);
    await persistEventRecord(saved, null);
    scheduleBarnWatchEventCapture({ event: saved, hasWatcherJpeg: false });
    const camera = cameraForBarn(barnId, cameraId);
    const delivery = horseNotVisible
      ? await deliverBarnWatchAlert(saved, camera?.name ?? cameraId)
      : await deliverBarnWatchFanout(saved, camera?.name ?? cameraId);
    res.status(delivery.ok ? 202 : 503).json({
      accepted: true,
      eventId: saved.id,
      severity: gated.severity,
      deliveryOk: delivery.ok,
      ...(delivery.ok ? {} : { deliveryError: delivery.error }),
    });
  }),
);

async function refreshAllowlist(
  barnId: string,
  camera: NonNullable<ReturnType<typeof cameraForBarn>>,
  token: string | null,
  quality: "sub" | "main",
  deadlineMs?: number,
) {
  const seen = new Set<string>();
  for (let round = 0; round < 3; round++) {
    if (deadlineMs && Date.now() >= deadlineMs) return;
    const pending = knownPlaylists(barnId, camera, quality).filter((href) => !seen.has(href));
    if (!pending.length) return;
    for (const href of pending) {
      seen.add(href);
      try {
        const playlistUrl = new URL(href);
        const cached = await cachedCameraFetch({
          barnId,
          camera,
          quality,
          target: playlistUrl,
          playlist: true,
          timeoutMs: BARN_WATCH_FETCH_TIMEOUT_MS,
          deadlineMs,
        });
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
    const userId = (req as Partial<BarnWatchRequest>).tvSession
      ? `tv:${(req as BarnWatchRequest).tvSession!.id}`
      : (req as AuthenticatedRequest).user.id;
    if (quality === "sub" && (splat === "index.m3u8" || splat.endsWith(".m3u8"))) {
      if (!admitSubStream(userId, barnId, cameraId)) {
        fail(res, 429, "This session already has the maximum number of live cameras open.", "barn_watch_stream_limit");
        return;
      }
    }
    if (quality === "main") noteMainWatch(barnId, cameraId);
    noteBarnWatchViewer(barnId, cameraId, quality);
    const requestUrl = new URL(req.originalUrl, "http://barn-watch.local");
    const target = resolveProxyTarget(camera, splat, requestUrl.searchParams, requestUrl.search);
    if (!target) {
      hidden(res);
      return;
    }
    const token = typeof req.query.t === "string" ? req.query.t : null;
    const clientId = target.searchParams.get("id");
    const playlistGuessEarly = /\.m3u8$/i.test(target.pathname) || splat.endsWith("index.m3u8") || splat.endsWith(".m3u8");
    const deadlineMs = Date.now() + (playlistGuessEarly ? BARN_WATCH_REQUEST_BUDGET_MS : BARN_WATCH_SEGMENT_FETCH_TIMEOUT_MS);
    let session = await ensureBarnWatchSession(barnId, camera, quality, clientId, deadlineMs);
    let upstreamTarget = mapClientTarget(target, session);
    if (!isAllowedTarget(barnId, camera, upstreamTarget, quality)) {
      await refreshAllowlist(barnId, camera, token, quality, deadlineMs);
    }
    const sessionBound = upstreamTarget.searchParams.has("id") || /\.m3u8$/i.test(upstreamTarget.pathname);
    // After a process restart the in-memory allowlist is empty. A signed-in viewer
    // may still be polling the previous go2rtc session URL, which resolveProxyTarget
    // already constrained to this camera's upstream origin.
    const recoveringSession = !isAllowedTarget(barnId, camera, upstreamTarget, quality);
    if (recoveringSession && !sessionBound) {
      hidden(res);
      return;
    }

    const playlistGuess = /\.m3u8$/i.test(upstreamTarget.pathname) || splat.endsWith("index.m3u8") || splat.endsWith(".m3u8");
    const masterRequest = splat === "index.m3u8" || splat === "main/index.m3u8" || splat === "main";
    if (masterRequest && session?.masterText) {
      const rewritten = rewritePlaylist({
        text: session.masterText,
        playlistUrl: new URL(cameraQualityUrl(camera, quality) || upstreamTarget.toString()),
        barnId,
        cameraId,
        camera,
        token,
        quality,
      });
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      res.send(stabilizePlaylistIds(rewritten, session.clientId, session.upstreamId));
      return;
    }
    const load = () => cachedCameraFetch({
      barnId,
      camera,
      quality,
      target: upstreamTarget,
      playlist: playlistGuess,
      timeoutMs: playlistGuess ? BARN_WATCH_FETCH_TIMEOUT_MS : BARN_WATCH_SEGMENT_FETCH_TIMEOUT_MS,
      deadlineMs,
    });
    let cached;
    try {
      cached = await retryWhileStarting(load, deadlineMs);
      if ((cached.status === 404 || cached.status === 410) && sessionBound && Date.now() < deadlineMs) {
        session = await ensureBarnWatchSession(barnId, camera, quality, session?.clientId || clientId, deadlineMs);
        upstreamTarget = mapClientTarget(target, session);
        cached = await retryWhileStarting(load, deadlineMs);
      }
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      const tooLarge = error instanceof Error && (error as { code?: string }).code === "too_large";
      fail(res, 502, tooLarge ? "The barn camera sent too much data." : timedOut ? "The barn camera took too long to answer." : "The barn camera is unavailable.", "barn_watch_upstream");
      return;
    }

    if (cached.status === 404 && isFmp4Part(upstreamTarget)) {
      res.setHeader("Retry-After", "1");
      fail(res, 503, "The barn camera is still starting.", "barn_watch_upstream_retry");
      return;
    }
    if (cached.status === 404 || cached.status === 410) {
      if (sessionBound) {
        fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
        return;
      }
      hidden(res);
      return;
    }
    if (recoveringSession && cached.status >= 200 && cached.status < 300) {
      rememberAllowedTarget(barnId, camera.id, upstreamTarget, quality);
    }
    if (cached.status < 200 || cached.status >= 300) {
      fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
      return;
    }

    try {
      if (isPlaylistTarget(upstreamTarget, cached.contentType) || playlistGuess) {
        const text = cached.body.toString("utf8");
        if (!text.includes("#EXTM3U")) {
          fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
          return;
        }
        const rewritten = rewritePlaylist({
          text,
          playlistUrl: upstreamTarget,
          barnId,
          cameraId,
          camera,
          token,
          quality,
        });
        const stableId = clientSessionId(barnId, cameraId, quality);
        const continued = continueMediaPlaylist(barnId, cameraId, quality, rewritten);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-store");
        res.send(stabilizePlaylistIds(continued, stableId, session?.upstreamId ?? null));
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
barnWatchDevice.use(asyncRoute(async (_req, _res, next) => {
  await hydrateBarnWatchDevices();
  next();
}));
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
    await hydrateBarnWatchMonitor();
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
    await hydrateBarnWatchMonitor();
    const config = deviceConfigFor(barnId, camerasForBarn(barnId).map((camera) => ({ id: camera.id, name: camera.name })));
    const secrets = new Map(deviceCameraSecrets(barnId).map((row) => [row.id, row]));
    res.json({
      ...config,
      cameras: config.cameras.map((camera) => {
        const extra = secrets.get(camera.id) ?? {};
        if (barnWatchSelfServeOn()) {
          const { username: _username, password: _password, ...safe } = extra as Record<string, unknown>;
          return { ...camera, ...safe };
        }
        return { ...camera, ...extra };
      }),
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
    const paired = await pairDevice({ code, deviceName, hwInfo: req.body?.hwInfo });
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
    const paired = deviceForKey(auth.sent);
    const saved = await saveDiscovered(auth.barnId, req.body, paired?.id ?? null);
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
    await runAsBarnWatch(async () => {
    const auth = { barnId, sent };
    await hydrateBarnWatchMonitor();
    await hydrateBarnWatchEscalations();
    await hydrateBarnWatchDeviceDedupe();
    const { hydrateBarnWatchAlertControl } = await import("../lib/barnWatchAlertControl.js");
    await hydrateBarnWatchAlertControl();
    const batch = parseDeviceEventBatch(req.body);
    if (!batch.length || batch.length > 50) {
      fail(res, 400, "Send one event or a batch of up to 50.", "barn_watch_event_invalid");
      return;
    }
    const headerKey = batch.length === 1 ? String(req.get("Idempotency-Key") ?? "") : "";
    const results: Array<{
      eventId: string;
      duplicate: boolean;
      camera: string;
      type: string;
      severity?: string;
      deliveryOk?: boolean;
      deliveryError?: string;
      retried?: boolean;
      confidence?: number | null;
      suppressedReason?: string | null;
    }> = [];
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
      const watchModeSuppressed = watchModeSuppressesCameraEvent(auth.barnId, parsed.event.camera, parsed.event.type);
      const suppressedReason = watchModeSuppressed
        ? "watch_mode"
        : suppressDeviceIngest({
          barnId: auth.barnId,
          cameraId: parsed.event.camera,
          type: parsed.event.type,
          confidence: parsed.event.confidence,
          at: parsed.event.ts,
          details: parsed.event.details,
        });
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
        watchModeSuppressed,
        confidence: parsed.event.confidence,
        suppressedReason,
      });
      if (!stored.duplicate) {
        await persistEventRecord(stored.event, parsed.event.snapshotJpeg, parsed.event.clientEventId);
        scheduleBarnWatchEventCapture({
          event: stored.event,
          duplicate: false,
          hasWatcherJpeg: Boolean(parsed.event.snapshotJpeg),
        });
      }
      if (!stored.duplicate && stored.event.suppressedReason) {
        results.push({
          eventId: stored.event.id,
          duplicate: false,
          camera: parsed.event.camera,
          type: stored.event.type,
          severity: stored.event.severity,
          confidence: stored.event.confidence,
          suppressedReason: stored.event.suppressedReason,
          deliveryOk: true,
        });
        continue;
      }
      if (stored.duplicate) {
        const suppressed = stored.event.suppressedReason === "watch_mode";
        if (!suppressed && (barnWatchAlertDeliveryFailed(stored.event.id) || await barnWatchAlertNeedsRetry(auth.barnId, stored.event.id))) {
          const camera = cameraForBarn(auth.barnId, parsed.event.camera);
          const delivery = await deliverBarnWatchAlert(stored.event, camera?.name ?? parsed.event.camera);
          results.push({
            eventId: stored.event.id,
            duplicate: true,
            camera: parsed.event.camera,
            type: parsed.event.type,
            deliveryOk: delivery.ok,
            retried: true,
            ...(delivery.ok ? {} : { deliveryError: delivery.error }),
          });
          continue;
        }
        results.push({ eventId: stored.event.id, duplicate: true, camera: parsed.event.camera, type: parsed.event.type });
        continue;
      }
      if (watchModeSuppressed) {
        results.push({
          eventId: stored.event.id,
          duplicate: false,
          camera: parsed.event.camera,
          type: parsed.event.type,
          severity: stored.event.severity,
          suppressedReason: "watch_mode",
        });
        continue;
      }
      if (parsed.event.type === "video_restored") {
        await resolveOfflineForCamera(auth.barnId, parsed.event.camera);
        const noVideoId = clearNoVideo(auth.barnId, parsed.event.camera);
        if (noVideoId) {
          const open = barnWatchEventById(noVideoId);
          if (open && !open.resolvedAt) {
            resolveBarnWatchEvent(noVideoId);
            await acknowledgeStagedEvent(noVideoId, "app", null);
          }
        }
      }
      if (parsed.event.type === "no_video" && stored.event.severity === "critical") {
        rememberNoVideo(auth.barnId, parsed.event.camera, stored.event.id);
      }
      const camera = cameraForBarn(auth.barnId, parsed.event.camera);
      const delivery = await deliverBarnWatchAlert(stored.event, camera?.name ?? parsed.event.camera);
      results.push({
        eventId: stored.event.id,
        duplicate: false,
        camera: parsed.event.camera,
        type: stored.event.type,
        severity: stored.event.severity,
        confidence: stored.event.confidence,
        suppressedReason: stored.event.suppressedReason ?? null,
        deliveryOk: delivery.ok,
        ...(delivery.ok ? {} : { deliveryError: delivery.error }),
      });
    }
    const duplicate = results.length === 1 && results[0].duplicate;
    const deliveryFailed = results.some((row) => row.deliveryOk === false);
    res.status(deliveryFailed ? 503 : 200).json(results.length === 1 ? results[0] : { results, duplicate: results.every((row) => row.duplicate) });
    if (duplicate) return;
    });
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
    const invite = await watchInviteByToken(String(req.params.token ?? ""));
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
