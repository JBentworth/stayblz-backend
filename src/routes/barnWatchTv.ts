/**
 * Barn Watch TV mode: pairing, owner session management, and a read-only dashboard.
 * Hidden unless FEATURE_BARN_WATCH and FEATURE_BARN_WATCH_TV are both exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { visitorAddress } from "../lib/clientAddress";
import {
  barnWatchOn,
  cameraForBarn,
  isBarnWatchCameraId,
  playbackPath,
} from "../lib/barnWatch";
import { barnWatchTvOn } from "../lib/features";
import { cachedSnapshot } from "../lib/barnWatchCache";
import {
  BarnWatchTvStoreError,
  approveTvPairing,
  barnWatchTvIsOwner,
  barnWatchTvSnapshot,
  claimTvPairing,
  clearTvCookie,
  createTvPairing,
  createTvSessionForOwner,
  listApprovedTvPairings,
  listTvSessions,
  mintBarnWatchTvToken,
  readTvCookie,
  revokeTvPairing,
  revokeTvSession,
  setTvCookie,
  tvSessionFromToken,
  tvSessionPublic,
  type BarnWatchTvSession,
} from "../lib/barnWatchTv";

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function fail(res: Response, status: number, error: string, code: string) {
  res.status(status).json({ error, code });
}

function tvUnavailable(res: Response) {
  fail(res, 503, "Barn Watch TV is unavailable right now.", "barn_watch_tv_unavailable");
}

function tvHeaders(res: Response) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function tvGate(_req: Request, res: Response, next: () => void) {
  tvHeaders(res);
  if (barnWatchOn() && barnWatchTvOn()) {
    next();
    return;
  }
  hidden(res);
}

function ownerTvGate(req: Request, res: Response, next: () => void) {
  if (!String(req.path ?? "").includes("/watch-tv/")) {
    next();
    return;
  }
  tvGate(req, res, next);
}

async function requireTvOwner(req: Request, res: Response, barnId: string) {
  const user = (req as AuthenticatedRequest).user;
  if (user.passwordSetupRequired) {
    fail(res, 403, "Only this barn's owner can manage TV displays.", "barn_watch_tv_owner_only");
    return false;
  }
  try {
    if (!(await barnWatchTvIsOwner(user.id, barnId))) {
      fail(res, 403, "Only this barn's owner can manage TV displays.", "barn_watch_tv_owner_only");
      return false;
    }
  } catch (error) {
    if (error instanceof BarnWatchTvStoreError) {
      tvUnavailable(res);
      return false;
    }
    throw error;
  }
  return true;
}

export type TvAuthenticatedRequest = Request & { tvSession: BarnWatchTvSession };

async function requireTvSession(req: Request, res: Response) {
  try {
    const session = await tvSessionFromToken(readTvCookie(req));
    if (!session) {
      fail(res, 401, "This TV session is no longer valid.", "tv_session_invalid");
      return null;
    }
    (req as TvAuthenticatedRequest).tvSession = session;
    return session;
  } catch (error) {
    if (error instanceof BarnWatchTvStoreError) {
      tvUnavailable(res);
      return null;
    }
    throw error;
  }
}

const pairCreateLimit = authLimit("barn-watch-tv-pair", 10, 10 * 60_000);
const pairClaimIpLimit = authLimit("barn-watch-tv-claim-ip", 120, 60_000);
const pairClaimIdLimit = authLimit("barn-watch-tv-claim-id", 30, 60_000, (req) => String(req.body?.pairingId ?? "") || null);
const approveOwnerLimit = authLimit("barn-watch-tv-approve-owner", 10, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const approveIpLimit = authLimit("barn-watch-tv-approve-ip", 30, 10 * 60_000);
const ownerManageLimit = authLimit("barn-watch-tv-owner", 20, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const snapshotLimit = authLimit("barn-watch-tv-snapshot", 30, 60_000, (req) => (req as Partial<TvAuthenticatedRequest>).tvSession?.id ?? visitorAddress(req));
const tokenLimit = authLimit("barn-watch-tv-token", 30, 60_000, (req) => (req as Partial<TvAuthenticatedRequest>).tvSession?.id ?? visitorAddress(req));
const snapshotImageLimit = authLimit("barn-watch-tv-snap", 60, 60_000, (req) => (req as Partial<TvAuthenticatedRequest>).tvSession?.id ?? visitorAddress(req));

export const barnWatchTvOwner = Router();
barnWatchTvOwner.use(ownerTvGate);

barnWatchTvOwner.post(
  "/:barnId/watch-tv/pairings/approve",
  requireAuth,
  approveIpLimit,
  approveOwnerLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    if (!code.trim()) {
      fail(res, 400, "Enter the code shown on the TV.", "barn_watch_tv_code_invalid");
      return;
    }
    try {
      const approved = await approveTvPairing({
        barnId,
        ownerId: (req as AuthenticatedRequest).user.id,
        code,
        name,
      });
      if (!approved.ok) {
        fail(res, 400, "That pairing code is not valid.", "barn_watch_tv_code_invalid");
        return;
      }
      res.json({ ok: true, pairingId: approved.pairingId, name: approved.name, expiresAt: approved.expiresAt });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

barnWatchTvOwner.post(
  "/:barnId/watch-tv/sessions",
  requireAuth,
  ownerManageLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    try {
      const created = await createTvSessionForOwner({
        barnId,
        ownerId: (req as AuthenticatedRequest).user.id,
        name,
      });
      if (!created.ok) {
        fail(res, 409, "This barn already has the maximum number of TV displays.", "barn_watch_tv_limit");
        return;
      }
      setTvCookie(res, created.token, created.session.expiresAt);
      res.status(201).json({ session: tvSessionPublic(created.session) });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

barnWatchTvOwner.get(
  "/:barnId/watch-tv/pairings",
  requireAuth,
  ownerManageLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    try {
      res.json({ pairings: await listApprovedTvPairings(barnId) });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

barnWatchTvOwner.delete(
  "/:barnId/watch-tv/pairings/:id",
  requireAuth,
  ownerManageLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const pairingId = String(req.params.id ?? "");
    if (!isUuid(barnId) || !isUuid(pairingId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    try {
      const revoked = await revokeTvPairing(barnId, pairingId);
      if (!revoked) {
        hidden(res);
        return;
      }
      res.json({ ok: true, pairing: revoked });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

barnWatchTvOwner.get(
  "/:barnId/watch-tv/sessions",
  requireAuth,
  ownerManageLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    if (!isUuid(barnId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    try {
      const sessions = await listTvSessions(barnId);
      res.json({ sessions: sessions.map(tvSessionPublic) });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

barnWatchTvOwner.delete(
  "/:barnId/watch-tv/sessions/:id",
  requireAuth,
  ownerManageLimit,
  asyncRoute(async (req, res) => {
    const barnId = String(req.params.barnId ?? "");
    const sessionId = String(req.params.id ?? "");
    if (!isUuid(barnId) || !isUuid(sessionId)) {
      hidden(res);
      return;
    }
    if (!(await requireTvOwner(req, res, barnId))) return;
    try {
      const revoked = await revokeTvSession(barnId, sessionId);
      if (!revoked) {
        hidden(res);
        return;
      }
      res.json({ ok: true, session: tvSessionPublic(revoked) });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

const tv = Router();
tv.use(tvGate);

tv.post(
  "/pairing",
  pairCreateLimit,
  asyncRoute(async (_req, res) => {
    try {
      const pairing = await createTvPairing();
      res.status(201).json(pairing);
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

tv.post(
  "/pairing/claim",
  pairClaimIpLimit,
  pairClaimIdLimit,
  asyncRoute(async (req, res) => {
    const pairingId = typeof req.body?.pairingId === "string" ? req.body.pairingId : "";
    const claimSecret = typeof req.body?.claimSecret === "string" ? req.body.claimSecret : "";
    try {
      const claimed = await claimTvPairing(pairingId, claimSecret);
      if (claimed.status === "pending") {
        res.status(202).json({ status: "pending" });
        return;
      }
      if (claimed.status === "claimed") {
        setTvCookie(res, claimed.token, claimed.session.expiresAt);
        res.json({
          status: "approved",
          barnId: claimed.session.barnId,
          display: { name: claimed.session.name, expiresAt: claimed.session.expiresAt },
        });
        return;
      }
      if (claimed.status === "limit") {
        fail(res, 409, "This barn already has the maximum number of TV displays.", "barn_watch_tv_limit");
        return;
      }
      fail(res, 410, "That pairing code has expired or was already used.", "barn_watch_tv_pairing_gone");
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

tv.get(
  "/snapshot",
  asyncRoute(async (req, res, next) => {
    const session = await requireTvSession(req, res);
    if (!session) return;
    snapshotLimit(req, res, next);
  }),
  asyncRoute(async (req, res) => {
    const session = (req as TvAuthenticatedRequest).tvSession;
    try {
      res.json(await barnWatchTvSnapshot(session));
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

tv.post(
  "/cameras/:cameraId/token",
  asyncRoute(async (req, res, next) => {
    const session = await requireTvSession(req, res);
    if (!session) return;
    tokenLimit(req, res, next);
  }),
  asyncRoute(async (req, res) => {
    const session = (req as TvAuthenticatedRequest).tvSession;
    const cameraId = String(req.params.cameraId ?? "");
    if (!isBarnWatchCameraId(cameraId) || !cameraForBarn(session.barnId, cameraId)) {
      hidden(res);
      return;
    }
    const minted = mintBarnWatchTvToken({
      sessionId: session.id,
      barnId: session.barnId,
      cameraId,
      sessionExpiresAt: session.expiresAt,
    });
    if (!minted) {
      tvUnavailable(res);
      return;
    }
    res.json({
      token: minted.token,
      expiresAt: minted.expiresAt,
      playbackPath: `${playbackPath(session.barnId, cameraId)}?t=${encodeURIComponent(minted.token)}`,
    });
  }),
);

tv.get(
  "/cameras/:cameraId/snapshot.jpg",
  asyncRoute(async (req, res, next) => {
    const session = await requireTvSession(req, res);
    if (!session) return;
    snapshotImageLimit(req, res, next);
  }),
  asyncRoute(async (req, res) => {
    const session = (req as TvAuthenticatedRequest).tvSession;
    const cameraId = String(req.params.cameraId ?? "");
    if (!isBarnWatchCameraId(cameraId)) {
      hidden(res);
      return;
    }
    const camera = cameraForBarn(session.barnId, cameraId);
    if (!camera?.snapshotUrl) {
      hidden(res);
      return;
    }
    try {
      const cached = await cachedSnapshot(session.barnId, camera);
      if (!cached || cached.status === 404) {
        hidden(res);
        return;
      }
      if (cached.status < 200 || cached.status >= 300) {
        fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
        return;
      }
      res.setHeader("Content-Type", cached.contentType || "image/jpeg");
      res.setHeader("Cache-Control", "no-store");
      res.send(cached.body);
    } catch {
      fail(res, 502, "The barn camera is unavailable.", "barn_watch_upstream");
    }
  }),
);

tv.delete(
  "/session",
  asyncRoute(async (req, res) => {
    const session = await requireTvSession(req, res);
    if (!session) return;
    try {
      await revokeTvSession(session.barnId, session.id);
      clearTvCookie(res);
      res.json({ ok: true });
    } catch (error) {
      if (error instanceof BarnWatchTvStoreError) {
        tvUnavailable(res);
        return;
      }
      throw error;
    }
  }),
);

export default tv;
