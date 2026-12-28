/**
 * Stayblz Barn View V1. Hidden unless ENABLE_BARN_VIEW === "on".
 * Raw RTSP paths and bridge tokens never leave the server except the one-time
 * pairing response and the paired bridge config download.
 */
import express, { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { schemaMissing } from "../lib/schemaGap";
import { barnViewDisabled, barnViewOn, BARN_VIEW_DISCLAIMER } from "../lib/barnViewFlag";
import {
  decryptRtspPath,
  encryptRtspPath,
  hashBridgeToken,
  hashUploadToken,
  hlsPlaybackUrl,
  splitBridgeCredential,
  mediamtxPublishBase,
  newBridgeToken,
  newPairingCode,
  newStreamKey,
  newUploadToken,
  signPlaybackToken,
  sparePhonePath,
  verifyBridgeToken,
  verifyPlaybackToken,
  verifyUploadToken,
  PLAYBACK_TTL_SEC,
} from "../lib/barnViewCrypto";
import { compatibleCameraCatalog } from "../lib/barnViewCatalog";
import { accessForCamera, camerasVisibleTo, resolveHorseLink, userCanManageStable } from "../lib/barnViewAccess";
import { processUploadedBarnFrame, type BarnCameraRow } from "../lib/barnViewMonitor";
import { WATCH_MODES } from "../lib/barnViewAi";

const router = Router();
const frameJson = express.json({ limit: "8mb" });
const rawFrame = express.raw({ type: () => true, limit: 6 * 1024 * 1024 });
// CodeQL only recognizes express-rate-limit as a rate limiter on authorization routes.
const barnViewLimit = rateLimit({
  windowMs: 10 * 60_000,
  limit: () => {
    const raw = Number(process.env.BARN_VIEW_RATE_MAX);
    if (Number.isFinite(raw) && raw > 0) return raw;
    return process.env.NODE_ENV === "test" ? 10_000 : 120;
  },
  standardHeaders: false,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
  },
});

function isBarnViewPath(path: string) {
  return (
    path === "/compatible-cameras" ||
    path === "/cameras" ||
    path.startsWith("/cameras/") ||
    path === "/bridges" ||
    path.startsWith("/bridges/") ||
    path.startsWith("/events/") ||
    path === "/mediamtx/auth"
  );
}

router.use((req, _res, next) => {
  if (isBarnViewPath(req.path || "")) return next();
  next("router");
});

const LOCATION_TYPES = ["stall", "aisle", "paddock", "walker", "arena", "track", "other"] as const;
const CONNECTION_TYPES = ["barn_bridge_rtsp", "spare_phone", "snapshot_upload", "rtmp_push"] as const;
const GRANT_ROLES = ["owner", "co_owner", "trainer", "vet", "foaling_manager", "staff", "foaling_staff"] as const;

type Row = Record<string, unknown>;

const me = (req: Request) => (req as AuthenticatedRequest).user;
const bodyOf = (req: Request) => (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Row) : {});

function clip(value: unknown, max: number) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function schemaPending(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error) && !/barn_bridges|barn_cameras|barn_camera_horses|camera_ai_events|camera_access_grants/i.test(String(error?.message ?? ""))) {
    return false;
  }
  res.status(503).json({
    error: "Barn View is not on this database yet.",
    code: "schema_pending",
    migrationPending: true,
  });
  return true;
}

function cameraOut(row: Row, extra: Row = {}) {
  return {
    id: row.id,
    stableId: row.stable_id,
    bridgeId: row.bridge_id ?? null,
    name: row.name,
    locationType: row.location_type,
    location: row.location_type,
    stallLabel: row.stall_label ?? null,
    brand: row.brand ?? null,
    model: row.model ?? null,
    connectionType: row.connection_type === "barn_bridge_rtsp" ? "barn_bridge" : row.connection_type,
    path: row.connection_type === "spare_phone" ? "spare_phone" : row.connection_type === "snapshot_upload" ? "reolink_snapshots" : "barn_box",
    streamKey: row.stream_key,
    hasRtspPath: Boolean(row.rtsp_path_encrypted),
    watchMode: row.watch_mode,
    customWatchPrompt: row.custom_watch_prompt ?? null,
    customPrompt: row.custom_watch_prompt ?? null,
    aiEnabled: row.ai_enabled,
    sampleIntervalSec: row.sample_interval_sec,
    sampleSeconds: row.sample_interval_sec,
    watchSchedule: row.watch_schedule_json ?? {},
    status: row.status,
    live: row.status === "watching" || row.status === "alerting",
    lastFrameUrl: row.last_frame_url ?? null,
    lastSnapshotUrl: row.last_frame_url ?? null,
    lastFrameAt: row.last_frame_at ?? null,
    lastError: row.last_error ?? null,
    lastAiState: row.last_ai_state ?? null,
    lastAiSummary: row.last_ai_summary ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    disclaimer: BARN_VIEW_DISCLAIMER,
    ...extra,
  };
}

function eventOut(row: Row) {
  return {
    id: row.id,
    cameraId: row.camera_id,
    stableId: row.stable_id,
    watchMode: row.watch_mode,
    severity: row.severity,
    summary: row.summary,
    detectedSigns: row.detected_signs_json ?? [],
    snapshotUrl: row.snapshot_url ?? null,
    acknowledgedBy: row.acknowledged_by ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
    escalatedCount: row.escalated_count ?? 0,
    createdAt: row.created_at,
    disclaimer: BARN_VIEW_DISCLAIMER,
  };
}

function bridgeOut(row: Row, extra: Row = {}) {
  return {
    id: row.id,
    stableId: row.stable_id,
    name: row.name,
    pairingCode: row.status === "pending" ? row.pairing_code : row.pairing_code ?? null,
    status: row.status,
    online: row.status === "online",
    lastSeenAt: row.last_seen_at ?? null,
    version: row.version ?? null,
    foundCameras: Array.isArray(row.discovered_cameras_json) ? row.discovered_cameras_json : [],
    discoveredCameras: Array.isArray(row.discovered_cameras_json) ? row.discovered_cameras_json : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...extra,
  };
}

async function loadCamera(id: string) {
  if (!isUuid(id)) return { missing: true as const };
  const { data, error } = await supabase.from("barn_cameras").select("*").eq("id", id).maybeSingle();
  if (error) return { error };
  if (!data) return { missing: true as const };
  return { camera: data as BarnCameraRow & Row };
}

async function horsesForCameras(cameraIds: string[]) {
  const map = new Map<string, Row[]>();
  if (!cameraIds.length) return map;
  const { data } = await supabase.from("barn_camera_horses").select("*").in("camera_id", cameraIds);
  const horseIds = [...new Set((data ?? []).map((row) => row.horse_id as string).filter(Boolean))];
  const owners = horseIds.length ? await supabase.from("owner_horses").select("id,name").in("id", horseIds) : { data: [] as { id: string; name: string }[] };
  const members = horseIds.length ? await supabase.from("member_horses").select("id,inventory,owner_horse_id").in("id", horseIds) : { data: [] as Row[] };
  const ownerNames = new Map((owners.data ?? []).map((row) => [row.id, row.name]));
  const memberNames = new Map(
    (members.data ?? []).map((row) => {
      const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as { horseName?: string }) : {};
      return [row.id as string, inventory.horseName || "Horse"];
    }),
  );
  for (const row of data ?? []) {
    const list = map.get(row.camera_id as string) ?? [];
    list.push({
      id: row.horse_id,
      horseId: row.horse_id,
      reproMareId: row.repro_mare_id ?? null,
      isPrimary: row.is_primary === true,
      name: ownerNames.get(row.horse_id as string) || memberNames.get(row.horse_id as string) || "Horse",
    });
    map.set(row.camera_id as string, list);
  }
  return map;
}

async function unackedCounts(cameraIds: string[]) {
  const map = new Map<string, number>();
  if (!cameraIds.length) return map;
  const { data } = await supabase.from("camera_ai_events").select("camera_id").in("camera_id", cameraIds).is("acknowledged_at", null).neq("severity", "info");
  for (const row of data ?? []) {
    const id = row.camera_id as string;
    map.set(id, (map.get(id) ?? 0) + 1);
  }
  return map;
}

function parseCameraWrite(body: Row, partial: boolean) {
  const row: Row = {};
  if (!partial || body.name !== undefined) {
    const name = clip(body.name, 120);
    if (!name) return { error: "Name this camera." };
    row.name = name;
  }
  if (!partial || body.locationType !== undefined || body.location_type !== undefined || body.location !== undefined) {
    const location = String(body.locationType ?? body.location_type ?? body.location ?? "stall");
    if (!LOCATION_TYPES.includes(location as (typeof LOCATION_TYPES)[number])) return { error: "Choose a camera location." };
    row.location_type = location;
  }
  if (body.brand !== undefined) row.brand = clip(body.brand, 80) || null;
  if (body.model !== undefined) row.model = clip(body.model, 80) || null;
  if (body.stallLabel !== undefined || body.stall_label !== undefined) {
    const label = clip(body.stallLabel ?? body.stall_label, 80);
    row.stall_label = label || null;
  }
  if (!partial || body.connectionType !== undefined || body.connection_type !== undefined || body.path !== undefined || body.snapshotUpload !== undefined) {
    const raw = String(body.connectionType ?? body.connection_type ?? body.path ?? (body.snapshotUpload === true ? "snapshot_upload" : "snapshot_upload"));
    const connection =
      raw === "barn_bridge" || raw === "barn_box" || raw === "barn_bridge_rtsp"
        ? "barn_bridge_rtsp"
        : raw === "spare_phone"
          ? "spare_phone"
          : raw === "reolink_snapshots" || raw === "snapshot_upload"
            ? "snapshot_upload"
            : raw;
    if (!CONNECTION_TYPES.includes(connection as (typeof CONNECTION_TYPES)[number])) return { error: "Choose a connection type." };
    row.connection_type = connection;
  }
  if (body.watchMode !== undefined || body.watch_mode !== undefined) {
    const mode = String(body.watchMode ?? body.watch_mode) === "training_paddock" ? "training" : String(body.watchMode ?? body.watch_mode);
    if (!WATCH_MODES.includes(mode as (typeof WATCH_MODES)[number])) return { error: "Choose a watch mode." };
    row.watch_mode = mode;
  }
  if (body.customWatchPrompt !== undefined || body.custom_watch_prompt !== undefined || body.customPrompt !== undefined) {
    const prompt = clip(body.customWatchPrompt ?? body.custom_watch_prompt ?? body.customPrompt, 2000);
    row.custom_watch_prompt = prompt || null;
  }
  if (body.aiEnabled !== undefined || body.ai_enabled !== undefined) row.ai_enabled = (body.aiEnabled ?? body.ai_enabled) === true;
  if (body.sampleIntervalSec !== undefined || body.sample_interval_sec !== undefined || body.sampleSeconds !== undefined) {
    const n = Number(body.sampleIntervalSec ?? body.sample_interval_sec ?? body.sampleSeconds);
    if (!Number.isInteger(n) || n < 15 || n > 600) return { error: "Sample interval must be 15–600 seconds." };
    row.sample_interval_sec = n;
  }
  if (body.watchSchedule !== undefined || body.watch_schedule_json !== undefined) {
    const schedule = body.watchSchedule ?? body.watch_schedule_json;
    row.watch_schedule_json = schedule && typeof schedule === "object" ? schedule : {};
  }
  if (body.bridgeId !== undefined || body.bridge_id !== undefined) {
    const bridgeId = body.bridgeId ?? body.bridge_id;
    if (bridgeId == null || bridgeId === "") row.bridge_id = null;
    else if (!isUuid(bridgeId)) return { error: "Choose a Barn Bridge in this barn." };
    else row.bridge_id = bridgeId;
  }
  const address = typeof body.cameraAddress === "string" ? body.cameraAddress.trim() : "";
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const rtsp = typeof body.rtspPath === "string" ? body.rtspPath : typeof body.rtsp_path === "string" ? body.rtsp_path : typeof body.rtspUrl === "string" ? body.rtspUrl : null;
  if (rtsp !== null || address || username || password) {
    let trimmed = (rtsp ?? "").trim();
    if (!trimmed && address) {
      const host = address.replace(/^rtsp:\/\//i, "").replace(/^rtsps:\/\//i, "");
      const auth = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : "";
      trimmed = `rtsp://${auth}${host}`;
    }
    if (trimmed && !/^rtsp:\/\//i.test(trimmed) && !/^rtsps:\/\//i.test(trimmed) && !trimmed.startsWith("/")) {
      return { error: "Store a local camera path for the Barn Box." };
    }
    row.rtsp_path_encrypted = trimmed ? encryptRtspPath(trimmed) : null;
  }
  return { row };
}

async function linkHorses(stableId: string, cameraId: string, horseIds: unknown) {
  if (!Array.isArray(horseIds)) return { horses: [] as Row[] };
  const unique = [...new Set(horseIds.map((id) => clip(id, 36)).filter(Boolean))];
  for (const [index, horseId] of unique.entries()) {
    const resolved = await resolveHorseLink(stableId, horseId);
    if ("schema" in resolved) return { schema: resolved.schema };
    if ("error" in resolved) return { error: resolved.error };
    const { error } = await supabase.from("barn_camera_horses").upsert(
      {
        camera_id: cameraId,
        horse_id: resolved.horseId,
        repro_mare_id: resolved.reproMareId,
        is_primary: index === 0,
      },
      { onConflict: "camera_id,horse_id" },
    );
    if (error) return { schema: error };
  }
  const horses = await horsesForCameras([cameraId]);
  return { horses: horses.get(cameraId) ?? [] };
}

function managerCameraOut(row: Row, extra: Row = {}, uploadToken?: string | null) {
  return cameraOut(row, {
    ...extra,
    uploadToken: uploadToken ?? null,
    spareUrl: uploadToken ? sparePhonePath(String(row.id), uploadToken) : null,
  });
}

async function bridgeFromRequest(req: Request) {
  const header = String(req.get("X-Barn-Bridge-Token") || req.get("Authorization") || "");
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : header.trim();
  const body = bodyOf(req);
  const token = bearer || clip(body.bridgeToken ?? body.bridge_token, 160);
  if (!token) return null;
  const parsed = splitBridgeCredential(token);
  if (!parsed || !isUuid(parsed.bridgeId)) return null;
  const { data } = await supabase.from("barn_bridges").select("*").eq("id", parsed.bridgeId).maybeSingle();
  if (!data?.bridge_token_hash || data.status === "revoked") return null;
  return verifyBridgeToken(parsed.secret, data.bridge_token_hash) ? data : null;
}

router.use(barnViewLimit);
router.use((req, res, next) => {
  if (req.path === "/mediamtx/auth" || req.path === "/bridges/heartbeat") return next();
  if (req.method === "POST" && /^\/cameras\/[^/]+\/frame$/.test(req.path)) return optionalAuth(req, res, next);
  return requireAuth(req, res, next);
});
router.use((req, res, next) => {
  if (!barnViewOn()) {
    const signedIn = Boolean((req as Partial<AuthenticatedRequest>).user);
    const publicHook = req.path === "/mediamtx/auth" || req.path === "/bridges/heartbeat";
    if (!signedIn && !publicHook) {
      res.status(401).json({ error: "Sign in to continue." });
      return;
    }
    barnViewDisabled(res);
    return;
  }
  next();
});

router.get(
  "/compatible-cameras",
  asyncRoute(async (_req, res) => {
    res.json(compatibleCameraCatalog());
  }),
);

router.get(
  "/cameras",
  asyncRoute(async (req, res) => {
    const horseId = typeof req.query.horseId === "string" ? req.query.horseId : typeof req.query.horse_id === "string" ? req.query.horse_id : null;
    const stableId = typeof req.query.stableId === "string" ? req.query.stableId : typeof req.query.stable_id === "string" ? req.query.stable_id : null;
    const listed = await camerasVisibleTo(me(req).id, { horseId, stableId });
    if (listed.error) return schemaPending(res, listed.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    const ids = listed.cameras.map((row) => String(row.id));
    const [horses, unacked] = await Promise.all([horsesForCameras(ids), unackedCounts(ids)]);
    res.json({
      cameras: listed.cameras.map((row) =>
        cameraOut(row, {
          horses: horses.get(String(row.id)) ?? [],
          unackedAlertCount: unacked.get(String(row.id)) ?? 0,
          unackedCount: unacked.get(String(row.id)) ?? 0,
          access: row.access,
        }),
      ),
      disclaimer: BARN_VIEW_DISCLAIMER,
    });
  }),
);

router.post(
  "/cameras",
  asyncRoute(async (req, res) => {
    const body = bodyOf(req);
    const stableId = clip(body.stableId ?? body.stable_id ?? req.get("X-Stayblz-Stable"), 36);
    if (!isUuid(stableId)) return res.status(400).json({ error: "Choose a barn." });
    if (!(await userCanManageStable(me(req).id, stableId))) return res.status(403).json({ error: "Only barn owners and managers can add cameras." });
    const parsed = parseCameraWrite(body, false);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    if (parsed.row.bridge_id) {
      const bridge = await supabase.from("barn_bridges").select("id").eq("id", parsed.row.bridge_id).eq("stable_id", stableId).maybeSingle();
      if (!bridge.data) return res.status(400).json({ error: "That Barn Bridge is not in this barn." });
    } else if (typeof body.pairingCode === "string" || typeof body.pairing_code === "string") {
      const code = clip(body.pairingCode ?? body.pairing_code, 8).toUpperCase();
      const bridge = await supabase.from("barn_bridges").select("id").eq("stable_id", stableId).eq("pairing_code", code).maybeSingle();
      if (bridge.data) parsed.row.bridge_id = bridge.data.id;
    }
    const uploadToken = newUploadToken();
    const insert = {
      stable_id: stableId,
      created_by: me(req).id,
      stream_key: newStreamKey(),
      upload_token_hash: hashUploadToken(uploadToken),
      watch_mode: "off",
      ai_enabled: true,
      sample_interval_sec: 45,
      location_type: "stall",
      connection_type: "snapshot_upload",
      ...parsed.row,
    };
    const { data, error } = await supabase.from("barn_cameras").insert(insert).select("*").single();
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    const linked = await linkHorses(stableId, data.id, body.horseIds ?? body.horse_ids);
    if ("schema" in linked) return schemaPending(res, linked.schema) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("error" in linked) return res.status(400).json({ error: linked.error });
    res.status(201).json({
      camera: managerCameraOut(data as Row, { horses: linked.horses, unackedAlertCount: 0 }, uploadToken),
      uploadToken,
    });
  }),
);

router.get(
  "/cameras/:id",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canView) return res.status(access ? 403 : 404).json({ error: "You cannot view that camera." });
    const horses = await horsesForCameras([loaded.camera.id]);
    const camera = access.canManage
      ? managerCameraOut(loaded.camera as Row, { horses: horses.get(loaded.camera.id) ?? [], access })
      : cameraOut(loaded.camera as Row, { horses: horses.get(loaded.camera.id) ?? [], access });
    res.json({ camera, disclaimer: BARN_VIEW_DISCLAIMER });
  }),
);

router.patch(
  "/cameras/:id",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const parsed = parseCameraWrite(bodyOf(req), true);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const { data, error } = await supabase
      .from("barn_cameras")
      .update({ ...parsed.row, updated_at: new Date().toISOString() })
      .eq("id", loaded.camera.id)
      .select("*")
      .maybeSingle();
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if (bodyOf(req).horseIds !== undefined || bodyOf(req).horse_ids !== undefined) {
      await supabase.from("barn_camera_horses").delete().eq("camera_id", loaded.camera.id);
      const linked = await linkHorses(loaded.camera.stable_id, loaded.camera.id, bodyOf(req).horseIds ?? bodyOf(req).horse_ids);
      if ("schema" in linked) return schemaPending(res, linked.schema) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
      if ("error" in linked) return res.status(400).json({ error: linked.error });
      return res.json({ camera: cameraOut((data ?? loaded.camera) as Row, { horses: linked.horses }) });
    }
    res.json({ camera: cameraOut((data ?? loaded.camera) as Row) });
  }),
);

router.delete(
  "/cameras/:id",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const { error } = await supabase.from("barn_cameras").delete().eq("id", loaded.camera.id);
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if (loaded.camera.last_frame_path) await communityStorage.remove([loaded.camera.last_frame_path]).catch(() => undefined);
    res.json({ ok: true });
  }),
);

router.post(
  "/cameras/:id/horses",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const horseId = clip(bodyOf(req).horseId ?? bodyOf(req).horse_id, 36);
    const resolved = await resolveHorseLink(loaded.camera.stable_id, horseId);
    if ("schema" in resolved) return schemaPending(res, resolved.schema) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("error" in resolved) return res.status(400).json({ error: resolved.error });
    const isPrimary = bodyOf(req).isPrimary === true || bodyOf(req).is_primary === true;
    if (isPrimary) await supabase.from("barn_camera_horses").update({ is_primary: false }).eq("camera_id", loaded.camera.id);
    const { error } = await supabase.from("barn_camera_horses").upsert(
      {
        camera_id: loaded.camera.id,
        horse_id: resolved.horseId,
        repro_mare_id: resolved.reproMareId,
        is_primary: isPrimary,
      },
      { onConflict: "camera_id,horse_id" },
    );
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    const horses = await horsesForCameras([loaded.camera.id]);
    res.status(201).json({ horses: horses.get(loaded.camera.id) ?? [] });
  }),
);

router.delete(
  "/cameras/:id/horses/:horseId",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const { error } = await supabase.from("barn_camera_horses").delete().eq("camera_id", loaded.camera.id).eq("horse_id", req.params.horseId);
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ ok: true });
  }),
);

router.get(
  ["/cameras/:id/access", "/cameras/:id/grants"],
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const { data, error } = await supabase.from("camera_access_grants").select("*").eq("camera_id", loaded.camera.id).order("created_at");
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    const userIds = [...new Set((data ?? []).map((row) => row.grantee_user_id).filter((id): id is string => isUuid(id)))];
    const [{ data: accounts }, { data: members }] = userIds.length
      ? await Promise.all([
          supabase.from("accounts").select("id,email,first_name,last_name").in("id", userIds),
          supabase.from("stable_memberships").select("user_id,display_name").eq("stable_id", loaded.camera.stable_id).in("user_id", userIds),
        ])
      : [{ data: [] }, { data: [] }];
    const accountById = new Map((accounts ?? []).map((row) => [row.id as string, row]));
    const memberById = new Map((members ?? []).map((row) => [row.user_id as string, row]));
    const grantOut = (row: Row) => {
      const account = accountById.get(String(row.grantee_user_id));
      const member = memberById.get(String(row.grantee_user_id));
      const name =
        [account?.first_name, account?.last_name].filter((part) => typeof part === "string" && part.trim()).join(" ") ||
        (typeof member?.display_name === "string" ? member.display_name : "") ||
        null;
      return {
        id: row.id,
        cameraId: row.camera_id,
        granteeUserId: row.grantee_user_id,
        granteeRole: row.grantee_role,
        role: row.grantee_role,
        level: row.can_manage ? "manage" : row.can_receive_alerts ? "alert" : "view",
        name,
        email: typeof account?.email === "string" ? account.email : null,
        canViewLive: row.can_view_live,
        canManage: row.can_manage,
        canReceiveAlerts: row.can_receive_alerts,
        grantedBy: row.granted_by,
        createdAt: row.created_at,
      };
    };
    res.json({
      grants: (data ?? []).map((row) => grantOut(row as Row)),
      access: (data ?? []).map((row) => grantOut(row as Row)),
    });
  }),
);

router.post(
  ["/cameras/:id/access", "/cameras/:id/grants"],
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const body = bodyOf(req);
    let grantee = clip(body.granteeUserId ?? body.grantee_user_id ?? body.userId, 36);
    const email = clip(body.email, 254).toLowerCase();
    if (!isUuid(grantee) && email) {
      const account = await supabase.from("accounts").select("id,status").eq("email", email).maybeSingle();
      if (!account.data || (account.data.status && account.data.status !== "active")) return res.status(400).json({ error: "No Stayblz account uses that email." });
      grantee = account.data.id;
    }
    const roleRaw = String(body.granteeRole ?? body.grantee_role ?? body.role ?? "staff");
    const role = roleRaw === "foaling_staff" ? "foaling_manager" : roleRaw;
    const level = String(body.level ?? "");
    if (!isUuid(grantee)) return res.status(400).json({ error: "Choose a Stayblz account or email." });
    if (!GRANT_ROLES.includes(role as (typeof GRANT_ROLES)[number]) && role !== "foaling_manager") return res.status(400).json({ error: "Choose a camera role." });
    const { data, error } = await supabase
      .from("camera_access_grants")
      .upsert(
        {
          camera_id: loaded.camera.id,
          stable_id: loaded.camera.stable_id,
          grantee_user_id: grantee,
          grantee_role: role,
          can_view_live: body.canViewLive !== false && body.can_view_live !== false,
          can_manage: body.canManage === true || body.can_manage === true || level === "manage",
          can_receive_alerts: body.canReceiveAlerts !== false && body.can_receive_alerts !== false && level !== "view",
          granted_by: me(req).id,
        },
        { onConflict: "camera_id,grantee_user_id" },
      )
      .select("*")
      .single();
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.status(201).json({
      grant: {
        ...data,
        granteeRole: data.grantee_role,
        role: data.grantee_role,
        level: data.can_manage ? "manage" : data.can_receive_alerts ? "alert" : "view",
        email: email || null,
      },
    });
  }),
);

router.delete(
  "/cameras/:id/access",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const body = bodyOf(req);
    const grantKey = clip(req.query.grantId ?? req.query.userId ?? body.grantId ?? body.granteeUserId ?? body.userId, 36);
    if (!grantKey) return res.status(400).json({ error: "Choose the access grant to remove." });
    let query = supabase.from("camera_access_grants").delete().eq("camera_id", loaded.camera.id);
    query = isUuid(grantKey) ? query.or(`id.eq.${grantKey},grantee_user_id.eq.${grantKey}`) : query.eq("grantee_user_id", grantKey);
    const { error } = await query;
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ ok: true });
  }),
);

router.delete(
  ["/cameras/:id/access/:grantId", "/cameras/:id/grants/:grantId"],
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canManage) return res.status(access ? 403 : 404).json({ error: "You cannot manage that camera." });
    const grantKey = req.params.grantId;
    let query = supabase.from("camera_access_grants").delete().eq("camera_id", loaded.camera.id);
    query = isUuid(grantKey) ? query.eq("id", grantKey) : query.eq("grantee_user_id", grantKey);
    const { error } = await query;
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ ok: true });
  }),
);

router.post(
  "/cameras/:id/playback-token",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canView) return res.status(access ? 403 : 404).json({ error: "You cannot view that camera." });
    const signed = signPlaybackToken(me(req).id, loaded.camera.id);
    const hlsUrl = hlsPlaybackUrl(loaded.camera.stream_key, signed.token);
    res.json({
      token: signed.token,
      expiresAt: signed.expiresAt,
      expiresInSec: PLAYBACK_TTL_SEC,
      hlsUrl,
      live: Boolean(hlsUrl) && (loaded.camera.status === "watching" || loaded.camera.status === "alerting"),
      offline: !hlsUrl,
      snapshotUrl: loaded.camera.last_frame_url ?? null,
      disclaimer: BARN_VIEW_DISCLAIMER,
    });
  }),
);

router.get(
  "/cameras/:id/frame",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canView) return res.status(access ? 403 : 404).json({ error: "You cannot view that camera." });
    if (!loaded.camera.last_frame_path) return res.status(404).json({ error: "That snapshot was not found." });
    try {
      const bytes = await communityStorage.download(loaded.camera.last_frame_path);
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=15");
      res.send(bytes);
    } catch {
      res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
  }),
);

router.post(
  "/cameras/:id/frame",
  barnViewLimit,
  optionalAuth,
  (req, res, next) => {
    if (!barnViewOn()) {
      barnViewDisabled(res);
      return;
    }
    const type = String(req.headers["content-type"] ?? "");
    if (type.includes("application/json")) return frameJson(req, res, next);
    if (type.startsWith("image/") || type === "application/octet-stream") return rawFrame(req, res, next);
    next();
  },
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const user = (req as Partial<AuthenticatedRequest>).user;
    const bridge = await bridgeFromRequest(req);
    const uploadToken = clip(req.query.t ?? req.query.uploadToken ?? req.get("X-Barn-Upload-Token") ?? bodyOf(req).uploadToken ?? bodyOf(req).t, 128);
    if (bridge) {
      if (bridge.stable_id !== loaded.camera.stable_id) return res.status(403).json({ error: "That Barn Bridge cannot upload to this camera." });
    } else if (uploadToken && verifyUploadToken(uploadToken, typeof loaded.camera.upload_token_hash === "string" ? loaded.camera.upload_token_hash : null)) {
      /* Spare phone or Reolink snapshot upload with the per-camera token. */
    } else if (user) {
      const access = await accessForCamera(user.id, loaded.camera);
      if (!access?.canManage) return res.status(403).json({ error: "Only barn owners and managers can replace this stall photo." });
    } else {
      return res.status(401).json({ error: "Sign in to continue." });
    }
    const raw = Buffer.isBuffer(req.body) ? Buffer.from(req.body) : null;
    const body = bodyOf(req);
    const result = await processUploadedBarnFrame(loaded.camera, {
      raw,
      imageBase64: body.imageBase64,
      mimeType: body.mimeType ?? req.headers["content-type"],
    });
    if (!result.ok && result.grab && !result.grab.ok) return res.status(400).json({ error: result.grab.error });
    res.json({
      cameraId: loaded.camera.id,
      snapshotUrl: result.stored?.url ?? loaded.camera.last_frame_url ?? null,
      vision: result.vision ?? null,
      event: result.event ? eventOut(result.event as Row) : null,
      aiRan: Boolean(result.vision),
      disclaimer: BARN_VIEW_DISCLAIMER,
    });
  }),
);

router.get(
  "/cameras/:id/events",
  asyncRoute(async (req, res) => {
    const loaded = await loadCamera(req.params.id);
    if ("error" in loaded && loaded.error) return schemaPending(res, loaded.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if ("missing" in loaded) return res.status(404).json({ error: "That camera was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canView) return res.status(access ? 403 : 404).json({ error: "You cannot view that camera." });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
    const { data, error } = await supabase.from("camera_ai_events").select("*").eq("camera_id", loaded.camera.id).order("created_at", { ascending: false }).limit(limit);
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ events: (data ?? []).map((row) => eventOut(row as Row)), disclaimer: BARN_VIEW_DISCLAIMER });
  }),
);

router.post(
  "/events/:eventId/acknowledge",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.eventId)) return res.status(404).json({ error: "That alert was not found." });
    const existing = await supabase.from("camera_ai_events").select("*").eq("id", req.params.eventId).maybeSingle();
    if (existing.error) return schemaPending(res, existing.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if (!existing.data) return res.status(404).json({ error: "That alert was not found." });
    const loaded = await loadCamera(existing.data.camera_id);
    if ("missing" in loaded || "error" in loaded) return res.status(404).json({ error: "That alert was not found." });
    const access = await accessForCamera(me(req).id, loaded.camera);
    if (!access?.canView) return res.status(403).json({ error: "You cannot acknowledge that alert." });
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("camera_ai_events")
      .update({ acknowledged_by: me(req).id, acknowledged_at: existing.data.acknowledged_at ?? now })
      .eq("id", req.params.eventId)
      .select("*")
      .maybeSingle();
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    await supabase.from("barn_cameras").update({ status: "watching", updated_at: now }).eq("id", loaded.camera.id);
    res.json({ event: eventOut((data ?? existing.data) as Row), message: "Alert acknowledged." });
  }),
);

router.get(
  "/bridges",
  asyncRoute(async (req, res) => {
    const stableId = typeof req.query.stableId === "string" ? req.query.stableId : req.get("X-Stayblz-Stable") || "";
    if (!isUuid(stableId)) return res.status(400).json({ error: "Choose a barn." });
    if (!(await userCanManageStable(me(req).id, stableId))) return res.status(403).json({ error: "Only barn owners and managers can see Barn Bridges." });
    const { data, error } = await supabase.from("barn_bridges").select("*").eq("stable_id", stableId).order("created_at", { ascending: false });
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ bridges: (data ?? []).map((row) => bridgeOut(row as Row)) });
  }),
);

async function pairBridgeForUser(req: Request, res: Response) {
  const body = bodyOf(req);
  const stableId = clip(body.stableId ?? body.stable_id ?? req.get("X-Stayblz-Stable"), 36);
  const pairing = clip(body.pairingCode ?? body.pairing_code, 8).toUpperCase();
  if (!isUuid(stableId)) return res.status(400).json({ error: "Choose a barn." });
  if (!(await userCanManageStable(me(req).id, stableId))) return res.status(403).json({ error: "Only barn owners and managers can pair a Barn Box." });
  if (!pairing) return res.status(400).json({ error: "Enter the Barn Box pairing code." });
  const existing = await supabase.from("barn_bridges").select("*").eq("pairing_code", pairing).maybeSingle();
  if (existing.error) return schemaPending(res, existing.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
  if (!existing.data) return res.status(404).json({ error: "That pairing code is not valid." });
  if (existing.data.stable_id !== stableId) return res.status(403).json({ error: "That Barn Box belongs to another barn." });
  const discovered = Array.isArray(existing.data.discovered_cameras_json) ? existing.data.discovered_cameras_json : [];
  res.json({
    bridge: bridgeOut(existing.data as Row, { brand: body.brand ?? null, model: body.model ?? null }),
    discoveredCameras: discovered,
    foundCameras: discovered,
  });
}

router.post(
  "/bridges/pair",
  barnViewLimit,
  asyncRoute(async (req, res) => pairBridgeForUser(req, res)),
);

router.post(
  "/bridges",
  asyncRoute(async (req, res) => {
    const body = bodyOf(req);
    if (body.pairingCode || body.pairing_code) return pairBridgeForUser(req, res);
    const stableId = clip(body.stableId ?? body.stable_id ?? req.get("X-Stayblz-Stable"), 36);
    const name = clip(body.name, 120) || "Barn Bridge";
    if (!isUuid(stableId)) return res.status(400).json({ error: "Choose a barn." });
    if (!(await userCanManageStable(me(req).id, stableId))) return res.status(403).json({ error: "Only barn owners and managers can add a Barn Bridge." });
    const { data, error } = await supabase
      .from("barn_bridges")
      .insert({ stable_id: stableId, name, pairing_code: newPairingCode(), status: "pending" })
      .select("*")
      .single();
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.status(201).json({ bridge: bridgeOut(data as Row) });
  }),
);

router.delete(
  "/bridges/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That Barn Bridge was not found." });
    const existing = await supabase.from("barn_bridges").select("*").eq("id", req.params.id).maybeSingle();
    if (existing.error) return schemaPending(res, existing.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if (!existing.data) return res.status(404).json({ error: "That Barn Bridge was not found." });
    if (!(await userCanManageStable(me(req).id, existing.data.stable_id))) return res.status(403).json({ error: "Only barn owners and managers can remove a Barn Bridge." });
    const { error } = await supabase.from("barn_bridges").delete().eq("id", req.params.id);
    if (error) return schemaPending(res, error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    res.json({ ok: true });
  }),
);

router.post(
  "/bridges/heartbeat",
  barnViewLimit,
  optionalAuth,
  asyncRoute(async (req, res) => {
    if (!barnViewOn()) {
      barnViewDisabled(res);
      return;
    }
    const body = bodyOf(req);
    const pairing = clip(body.pairingCode ?? body.pairing_code, 8).toUpperCase();
    const version = clip(body.version, 40) || null;
    const discovered = Array.isArray(body.discoveredCameras)
      ? body.discoveredCameras
      : Array.isArray(body.cameras)
        ? body.cameras
        : Array.isArray(body.foundCameras)
          ? body.foundCameras
          : null;
    let bridge = await bridgeFromRequest(req);
    let issuedToken: string | null = null;
    if (!bridge && pairing) {
      const pending = await supabase.from("barn_bridges").select("*").eq("pairing_code", pairing).eq("status", "pending").maybeSingle();
      if (pending.error) return schemaPending(res, pending.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
      if (!pending.data) return res.status(401).json({ error: "That pairing code is not valid." });
      issuedToken = newBridgeToken();
      const updated = await supabase
        .from("barn_bridges")
        .update({
          bridge_token_hash: hashBridgeToken(issuedToken),
          status: "online",
          last_seen_at: new Date().toISOString(),
          version,
          updated_at: new Date().toISOString(),
        })
        .eq("id", pending.data.id)
        .select("*")
        .single();
      if (updated.error) return schemaPending(res, updated.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
      bridge = updated.data;
    }
    if (!bridge) return res.status(401).json({ error: "Pair this Barn Bridge or send its bridge token." });
    await supabase
      .from("barn_bridges")
      .update({
        status: "online",
        last_seen_at: new Date().toISOString(),
        version: version ?? bridge.version,
        updated_at: new Date().toISOString(),
        ...(discovered ? { discovered_cameras_json: discovered } : {}),
      })
      .eq("id", bridge.id);
    const cameras = await supabase.from("barn_cameras").select("*").eq("bridge_id", bridge.id);
    const publishBase = mediamtxPublishBase();
    res.json({
      bridge: bridgeOut({ ...bridge, status: "online", last_seen_at: new Date().toISOString() }),
      bridgeToken: issuedToken ? `${bridge.id}.${issuedToken}` : null,
      cameras: (cameras.data ?? []).map((camera) => ({
        id: camera.id,
        name: camera.name,
        streamKey: camera.stream_key,
        sampleIntervalSec: camera.sample_interval_sec,
        localRtsp: decryptRtspPath(camera.rtsp_path_encrypted),
        mediamtxPublishUrl: publishBase ? `${publishBase}/${camera.stream_key}` : null,
        snapshotUploadPath: `/api/barn-view/cameras/${camera.id}/frame`,
      })),
    });
  }),
);

router.post(
  "/mediamtx/auth",
  barnViewLimit,
  asyncRoute(async (req, res) => {
    if (!barnViewOn()) {
      barnViewDisabled(res);
      return;
    }
    const body = bodyOf(req);
    const action = String(body.action ?? body.Action ?? "").toLowerCase();
    const pathName = String(body.path ?? body.Path ?? "").replace(/^\//, "");
    const query = String(body.query ?? body.Query ?? "");
    const mediaUser = String(body.user ?? body.User ?? "");
    const mediaSecret = String(body.password ?? body.Password ?? "");
    const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
    const streamKey = pathName.split("/")[0] || mediaUser || params.get("stream_key") || "";
    if (!streamKey) return res.status(401).json({ error: "MediaMTX auth failed." });
    const cameraLoad = await supabase.from("barn_cameras").select("*").eq("stream_key", streamKey).maybeSingle();
    if (cameraLoad.error) return schemaPending(res, cameraLoad.error) ? undefined : res.status(503).json({ error: "Barn View is busy. Try again." });
    if (!cameraLoad.data) return res.status(401).json({ error: "MediaMTX auth failed." });
    const camera = cameraLoad.data as BarnCameraRow & Row;

    if (action === "publish" || action === "publish_done" || (!action && (mediaSecret || mediaUser))) {
      const token = mediaSecret || params.get("bridge_token") || String(body.bridgeToken ?? "");
      if (!token || !camera.bridge_id) return res.status(401).json({ error: "MediaMTX publish refused." });
      const parsed = splitBridgeCredential(token);
      const secret = parsed?.secret ?? token;
      if (parsed && parsed.bridgeId !== camera.bridge_id) return res.status(401).json({ error: "MediaMTX publish refused." });
      const bridge = await supabase.from("barn_bridges").select("bridge_token_hash,status").eq("id", camera.bridge_id).maybeSingle();
      if (!bridge.data?.bridge_token_hash || bridge.data.status === "revoked") return res.status(401).json({ error: "MediaMTX publish refused." });
      if (!verifyBridgeToken(secret, bridge.data.bridge_token_hash)) return res.status(401).json({ error: "MediaMTX publish refused." });
      return res.status(200).json({ ok: true });
    }

    const playback = params.get("token") || (typeof body.playbackToken === "string" ? body.playbackToken : "") || (typeof body.token === "string" ? body.token : "");
    const verified = verifyPlaybackToken(playback);
    if (!verified || verified.cameraId !== camera.id) return res.status(401).json({ error: "MediaMTX read refused." });
    const access = await accessForCamera(verified.userId, camera);
    if (!access?.canView) return res.status(403).json({ error: "MediaMTX read refused." });
    return res.status(200).json({ ok: true });
  }),
);

export default router;
export { cameraOut };
