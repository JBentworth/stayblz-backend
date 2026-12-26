/**
 * AI Foaling Camera Watch staff routes. Mounted on the reproduction staff router
 * at /cameras. Same auth and stable membership as the rest of Reproduction.
 */
import express, { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid, type StableRequest } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { schemaMissing } from "../lib/schemaGap";
import { asUuid, bad, clip, horseName, missingSchema, notFound, unavailable } from "../lib/repro";
import {
  CAMERA_BRANDS,
  RECOMMENDED_BARN_CAMERAS,
  STREAM_PROTOCOLS,
  buildCameraUrls,
  isCameraBrand,
  maskCameraUrl,
  supportedBrands,
  urlHasCredentials,
} from "../lib/reproCameraPresets";
import { grabCameraFrame } from "../lib/reproCameraFrames";
import { processUploadedOrLiveFrame, type CameraRow } from "../lib/reproCameraMonitor";
import { alertTitle, fanoutFoalingAlert } from "../lib/reproCameraAlerts";

const cameras = Router();
const frameJson = express.json({ limit: "8mb" });
const rawFrame = express.raw({ type: () => true, limit: 6 * 1024 * 1024 });

const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;
const bodyOf = (req: Request) => (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {});

const WATCH_MODES = ["overnight", "always_24_7", "manual"] as const;
const SENSITIVITIES = ["standard", "high", "maximum"] as const;

function cameraMissing(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error) && !/repro_foaling_cameras|repro_camera_ai_events/i.test(String(error?.message ?? ""))) return false;
  res.status(503).json({
    error: "Foaling camera watch is not on this database yet.",
    code: "schema_pending",
    migrationPending: true,
  });
  return true;
}

function hourOf(value: unknown, fallback: number) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : fallback;
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
}

function cameraOut(row: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const streamUrl = typeof row.stream_url === "string" ? row.stream_url : null;
  const snapshotUrl = typeof row.snapshot_url === "string" ? row.snapshot_url : null;
  return {
    id: row.id,
    stableId: row.stable_id,
    mareId: row.mare_id ?? null,
    name: row.name,
    stallLabel: row.stall_label ?? null,
    brand: row.brand,
    streamProtocol: row.stream_protocol,
    streamUrl: maskCameraUrl(streamUrl),
    snapshotUrl: maskCameraUrl(snapshotUrl),
    hasCredentials: urlHasCredentials(streamUrl) || urlHasCredentials(snapshotUrl),
    nightWatchEnabled: row.night_watch_enabled,
    watchMode: row.watch_mode,
    watchStartHour: row.watch_start_hour,
    watchEndHour: row.watch_end_hour,
    timezone: row.timezone,
    pollIntervalSeconds: row.poll_interval_seconds,
    alertSensitivity: row.alert_sensitivity,
    alertAllTeam: row.alert_all_team,
    status: row.status,
    consecutiveFailures: row.consecutive_failures,
    consecutiveLyingMinutes: row.consecutive_lying_minutes,
    lastFrameUrl: row.last_frame_url ?? null,
    lastFrameAt: row.last_frame_at ?? null,
    lastAiState: row.last_ai_state ?? null,
    lastAiConfidence: row.last_ai_confidence == null ? null : Number(row.last_ai_confidence),
    lastAiSummary: row.last_ai_summary ?? null,
    lastAlertSentAt: row.last_alert_sent_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...extra,
  };
}

function eventOut(row: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: row.id,
    cameraId: row.camera_id,
    mareId: row.mare_id ?? null,
    eventType: row.event_type,
    severity: row.severity,
    aiState: row.ai_state,
    confidence: row.confidence == null ? null : Number(row.confidence),
    summary: row.summary,
    indicators: row.indicators ?? [],
    frameUrl: row.frame_url ?? null,
    alertDispatched: row.alert_dispatched,
    alertRecipientsNotified: row.alert_recipients_notified,
    alertChannels: row.alert_channels ?? {},
    acknowledgedBy: row.acknowledged_by ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
    createdAt: row.created_at,
    ...extra,
  };
}

async function mareExtras(stableId: string, mareIds: string[]) {
  const unique = [...new Set(mareIds.filter(Boolean))];
  const extras = new Map<string, { mareName: string | null; collarNumber: string | null }>();
  if (!unique.length) return extras;
  let mares = await supabase.from("repro_mares").select("id,member_horse_id,collar_number").eq("stable_id", stableId).in("id", unique);
  if (mares.error && schemaMissing(mares.error)) {
    mares = (await supabase.from("repro_mares").select("id,member_horse_id").eq("stable_id", stableId).in("id", unique)) as typeof mares;
  }
  const horseIds = [...new Set((mares.data ?? []).map((row) => row.member_horse_id as string).filter(Boolean))];
  const horses = horseIds.length
    ? await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).in("id", horseIds)
    : { data: [] as { id: string; inventory: unknown }[] };
  const horseById = new Map((horses.data ?? []).map((row) => [row.id as string, row]));
  for (const mare of mares.data ?? []) {
    extras.set(mare.id as string, {
      mareName: horseName(horseById.get(mare.member_horse_id as string)?.inventory) || null,
      collarNumber: typeof (mare as { collar_number?: unknown }).collar_number === "string" ? String((mare as { collar_number: string }).collar_number) : null,
    });
  }
  return extras;
}

async function loadCamera(req: Request, res: Response) {
  if (!isUuid(req.params.id)) {
    notFound(res, "That camera");
    return null;
  }
  const { data, error } = await supabase.from("repro_foaling_cameras").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
  if (error) {
    if (cameraMissing(res, error) || missingSchema(res, error)) return null;
    unavailable(res);
    return null;
  }
  if (!data) {
    notFound(res, "That camera");
    return null;
  }
  return data as CameraRow & Record<string, unknown>;
}

async function requireMare(stableId: string, mareId: unknown) {
  if (mareId == null || mareId === "") return { mareId: null as string | null };
  const id = asUuid(mareId);
  if (!id) return { error: "Choose a mare in this barn." };
  const { data, error } = await supabase.from("repro_mares").select("id").eq("id", id).eq("stable_id", stableId).maybeSingle();
  if (error) return { schema: error };
  if (!data) return { error: "That mare is not in this barn." };
  return { mareId: id };
}

function parseWrite(body: Record<string, unknown>, partial: boolean) {
  const row: Record<string, unknown> = {};
  if (!partial || body.name !== undefined) {
    const name = clip(body.name, 120);
    if (!name) return { error: "Name this stall camera." };
    row.name = name;
  }
  if (!partial || body.stallLabel !== undefined) row.stall_label = body.stallLabel == null || body.stallLabel === "" ? null : clip(body.stallLabel, 80);
  const brand = body.brand === undefined ? (partial ? undefined : "generic_rtsp") : body.brand;
  if (brand !== undefined) {
    if (!isCameraBrand(brand)) return { error: "Choose a supported camera brand." };
    row.brand = brand;
  }
  if (body.streamProtocol !== undefined) {
    if (typeof body.streamProtocol !== "string" || !STREAM_PROTOCOLS.includes(body.streamProtocol as (typeof STREAM_PROTOCOLS)[number])) {
      return { error: "Choose a supported stream type." };
    }
    row.stream_protocol = body.streamProtocol;
  }
  const built = buildCameraUrls({
    brand: (brand as string) ?? (typeof body.brand === "string" ? body.brand : "generic_rtsp"),
    host: typeof body.host === "string" ? body.host : null,
    port: (body.port as number | string | null) ?? null,
    username: typeof body.username === "string" ? body.username : null,
    password: typeof body.password === "string" ? body.password : null,
    channel: (body.channel as number | string | null) ?? null,
    streamUrl: typeof body.streamUrl === "string" ? body.streamUrl : null,
    snapshotUrl: typeof body.snapshotUrl === "string" ? body.snapshotUrl : null,
    path: typeof body.path === "string" ? body.path : null,
  });
  if (!partial || body.streamUrl !== undefined || body.host !== undefined || body.username !== undefined || body.password !== undefined) {
    if (built.streamUrl) row.stream_url = built.streamUrl;
    else if (body.streamUrl === null) row.stream_url = null;
  }
  if (!partial || body.snapshotUrl !== undefined || body.host !== undefined) {
    if (built.snapshotUrl) row.snapshot_url = built.snapshotUrl;
    else if (body.snapshotUrl === null) row.snapshot_url = null;
  }
  if (!partial && !row.stream_protocol) row.stream_protocol = built.streamProtocol;
  if (body.nightWatchEnabled !== undefined) row.night_watch_enabled = body.nightWatchEnabled === true;
  if (body.watchMode !== undefined) {
    if (typeof body.watchMode !== "string" || !WATCH_MODES.includes(body.watchMode as (typeof WATCH_MODES)[number])) return { error: "Choose overnight, 24/7, or manual watch." };
    row.watch_mode = body.watchMode;
  }
  if (body.watchStartHour !== undefined) {
    const hour = hourOf(body.watchStartHour, 20);
    if (hour == null) return { error: "Watch start hour must be 0–23." };
    row.watch_start_hour = hour;
  }
  if (body.watchEndHour !== undefined) {
    const hour = hourOf(body.watchEndHour, 6);
    if (hour == null) return { error: "Watch end hour must be 0–23." };
    row.watch_end_hour = hour;
  }
  if (body.timezone !== undefined) {
    const zone = clip(body.timezone, 80);
    if (!zone) return { error: "Give a timezone such as America/Denver." };
    row.timezone = zone;
  }
  if (body.pollIntervalSeconds !== undefined) {
    const n = typeof body.pollIntervalSeconds === "number" ? body.pollIntervalSeconds : Number(body.pollIntervalSeconds);
    if (!Number.isInteger(n) || n < 15 || n > 600) return { error: "Poll interval must be 15–600 seconds." };
    row.poll_interval_seconds = n;
  }
  if (body.alertSensitivity !== undefined) {
    if (typeof body.alertSensitivity !== "string" || !SENSITIVITIES.includes(body.alertSensitivity as (typeof SENSITIVITIES)[number])) {
      return { error: "Choose standard, high, or maximum alert sensitivity." };
    }
    row.alert_sensitivity = body.alertSensitivity;
  }
  if (body.alertAllTeam !== undefined) row.alert_all_team = body.alertAllTeam === true;
  return { row, mareId: body.mareId };
}

cameras.get(
  "/recommended",
  asyncRoute(async (_req, res) => {
    res.json({ cameras: RECOMMENDED_BARN_CAMERAS, brands: supportedBrands() });
  }),
);

cameras.get(
  "/events",
  asyncRoute(async (req, res) => {
    let query = supabase.from("repro_camera_ai_events").select("*").eq("stable_id", st(req).id).order("created_at", { ascending: false });
    if (typeof req.query.camera_id === "string" && isUuid(req.query.camera_id)) query = query.eq("camera_id", req.query.camera_id);
    if (typeof req.query.mare_id === "string" && isUuid(req.query.mare_id)) query = query.eq("mare_id", req.query.mare_id);
    if (typeof req.query.severity === "string") query = query.eq("severity", req.query.severity);
    if (req.query.unacknowledged === "true" || req.query.unacknowledged === "1") query = query.is("acknowledged_at", null);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 40));
    const { data, error } = await query.limit(limit);
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    const extras = await mareExtras(st(req).id, (data ?? []).map((row) => row.mare_id as string).filter(Boolean));
    const ackIds = [...new Set((data ?? []).map((row) => row.acknowledged_by as string).filter(Boolean))];
    const accounts = ackIds.length ? await supabase.from("accounts").select("id,first_name,last_name").in("id", ackIds) : { data: [] as { id: string; first_name: string; last_name: string }[] };
    const names = new Map((accounts.data ?? []).map((row) => [row.id, `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim()]));
    res.json({
      events: (data ?? []).map((row) =>
        eventOut(row as Record<string, unknown>, {
          mareName: extras.get(row.mare_id as string)?.mareName ?? null,
          headingToBarn: row.acknowledged_by ? names.get(row.acknowledged_by as string) || "A team member" : null,
        }),
      ),
    });
  }),
);

cameras.post(
  "/events/:eventId/acknowledge",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.eventId)) return notFound(res, "That alert");
    const existing = await supabase.from("repro_camera_ai_events").select("*").eq("id", req.params.eventId).eq("stable_id", st(req).id).maybeSingle();
    if (existing.error) return cameraMissing(res, existing.error) || missingSchema(res, existing.error) ? undefined : unavailable(res);
    if (!existing.data) return notFound(res, "That alert");
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("repro_camera_ai_events")
      .update({ acknowledged_by: me(req).id, acknowledged_at: existing.data.acknowledged_at ?? now })
      .eq("id", req.params.eventId)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    if (existing.data.camera_id) {
      await supabase
        .from("repro_foaling_cameras")
        .update({ status: "watching", updated_at: now })
        .eq("id", existing.data.camera_id)
        .eq("stable_id", st(req).id);
    }
    const account = await supabase.from("accounts").select("first_name,last_name").eq("id", me(req).id).maybeSingle();
    const heading = `${account.data?.first_name ?? ""} ${account.data?.last_name ?? ""}`.trim() || me(req).displayName || "A team member";
    res.json({
      event: eventOut((data ?? existing.data) as Record<string, unknown>, { headingToBarn: heading }),
      acknowledgedBy: me(req).id,
      headingToBarn: heading,
      message: `${heading} is heading to the barn.`,
    });
  }),
);

cameras.get(
  "/",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from("repro_foaling_cameras").select("*").eq("stable_id", st(req).id).order("created_at", { ascending: false });
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    const extras = await mareExtras(st(req).id, (data ?? []).map((row) => row.mare_id as string).filter(Boolean));
    res.json({
      cameras: (data ?? []).map((row) =>
        cameraOut(row as Record<string, unknown>, {
          mareName: extras.get(row.mare_id as string)?.mareName ?? null,
          collarNumber: extras.get(row.mare_id as string)?.collarNumber ?? null,
        }),
      ),
    });
  }),
);

cameras.post(
  "/",
  asyncRoute(async (req, res) => {
    const parsed = parseWrite(bodyOf(req), false);
    if ("error" in parsed) return bad(res, parsed.error ?? "Check the camera details.");
    const mare = await requireMare(st(req).id, parsed.mareId);
    if ("schema" in mare) return cameraMissing(res, mare.schema) || missingSchema(res, mare.schema) ? undefined : unavailable(res);
    if ("error" in mare) return bad(res, mare.error ?? "Choose a mare in this barn.");
    const insert = {
      stable_id: st(req).id,
      mare_id: mare.mareId,
      created_by: me(req).id,
      brand: "generic_rtsp",
      stream_protocol: "rtsp",
      ...parsed.row,
    };
    if (insert.brand === "spare_phone") insert.stream_protocol = "device_upload";
    const { data, error } = await supabase.from("repro_foaling_cameras").insert(insert).select("*").single();
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    res.status(201).json({ camera: cameraOut(data as Record<string, unknown>) });
  }),
);

cameras.get(
  "/:id/frame",
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    if (!camera.last_frame_path) return notFound(res, "That stall frame");
    try {
      const bytes = await communityStorage.download(camera.last_frame_path);
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=15");
      res.send(bytes);
    } catch {
      res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
  }),
);

cameras.patch(
  "/:id",
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    const parsed = parseWrite(bodyOf(req), true);
    if ("error" in parsed) return bad(res, parsed.error ?? "Check the camera details.");
    const patch: Record<string, unknown> = { ...parsed.row, updated_at: new Date().toISOString() };
    if (bodyOf(req).mareId !== undefined) {
      const mare = await requireMare(st(req).id, bodyOf(req).mareId);
      if ("schema" in mare) return cameraMissing(res, mare.schema) || missingSchema(res, mare.schema) ? undefined : unavailable(res);
      if ("error" in mare) return bad(res, mare.error ?? "Choose a mare in this barn.");
      patch.mare_id = mare.mareId;
    }
    const { data, error } = await supabase.from("repro_foaling_cameras").update(patch).eq("id", camera.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ camera: cameraOut((data ?? camera) as Record<string, unknown>) });
  }),
);

cameras.delete(
  "/:id",
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    const { error } = await supabase.from("repro_foaling_cameras").delete().eq("id", camera.id).eq("stable_id", st(req).id);
    if (error) return cameraMissing(res, error) || missingSchema(res, error) ? undefined : unavailable(res);
    if (camera.last_frame_path) await communityStorage.remove([camera.last_frame_path]).catch(() => undefined);
    res.json({ ok: true });
  }),
);

cameras.post(
  "/:id/test-connection",
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    const grab = await grabCameraFrame(camera);
    if (!grab.ok) {
      await supabase.from("repro_foaling_cameras").update({ last_error: grab.error, status: "error", updated_at: new Date().toISOString() }).eq("id", camera.id);
      return res.status(502).json({ ok: false, error: grab.error, troubleshooting: grab.troubleshooting });
    }
    res.json({
      ok: true,
      message: "Stayblz captured a live stall frame from this camera.",
      bytes: grab.bytes.length,
      mimeType: grab.mimeType,
      source: grab.source,
    });
  }),
);

cameras.post(
  "/:id/analyze-frame",
  (req, res, next) => {
    const type = String(req.headers["content-type"] ?? "");
    if (type.includes("application/json")) return frameJson(req, res, next);
    if (type.startsWith("image/")) return rawFrame(req, res, next);
    next();
  },
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    const raw = Buffer.isBuffer(req.body) ? Buffer.from(req.body) : null;
    const body = bodyOf(req);
    const result = await processUploadedOrLiveFrame(camera, {
      raw,
      imageBase64: body.imageBase64,
      mimeType: body.mimeType ?? req.headers["content-type"],
    });
    if (!result.ok && result.grab && !result.grab.ok && (raw || body.imageBase64)) {
      return bad(res, result.grab.error);
    }
    if (!result.ok && result.grab && !result.grab.ok) {
      return res.status(502).json({ error: result.grab.error, troubleshooting: result.grab.troubleshooting, cameraId: camera.id });
    }
    if (!result.ok && "vision" in result && result.vision && "error" in result.vision) {
      return res.status(result.vision.error === "unconfigured" ? 503 : 502).json({
        error: result.vision.error === "unconfigured" ? "Foaling camera analysis is not configured." : "Foaling camera analysis is unavailable right now.",
        code: result.vision.error,
      });
    }
    res.json({
      cameraId: camera.id,
      vision: "vision" in result ? result.vision : null,
      event: result.event ? eventOut(result.event as Record<string, unknown>) : null,
      alert: "fanout" in result ? result.fanout : null,
    });
  }),
);

cameras.post(
  "/:id/test-alert",
  asyncRoute(async (req, res) => {
    const camera = await loadCamera(req, res);
    if (!camera) return;
    const extras = await mareExtras(st(req).id, camera.mare_id ? [camera.mare_id] : []);
    const mareName = camera.mare_id ? extras.get(camera.mare_id)?.mareName : null;
    const insert = await supabase
      .from("repro_camera_ai_events")
      .insert({
        stable_id: st(req).id,
        camera_id: camera.id,
        mare_id: camera.mare_id,
        event_type: "test_alert",
        severity: "urgent",
        ai_state: "early_labor",
        confidence: 1,
        summary: `[TEST] AI Foaling Watch Alert for ${camera.name}. This is a drill, not a real foaling.`,
        indicators: [],
      })
      .select("*")
      .single();
    if (insert.error) return cameraMissing(res, insert.error) || missingSchema(res, insert.error) ? undefined : unavailable(res);
    const fanout = await fanoutFoalingAlert({
      stableId: st(req).id,
      cameraId: camera.id,
      eventId: insert.data.id,
      title: alertTitle("test", mareName),
      body: `Test alert from ${camera.name}. If you received this, overnight foaling alerts can reach you.`,
      alertAllTeam: camera.alert_all_team,
      ref: `repro-camera-test:${insert.data.id}`,
    });
    await supabase
      .from("repro_camera_ai_events")
      .update({ alert_dispatched: true, alert_recipients_notified: fanout.notified, alert_channels: fanout.channels })
      .eq("id", insert.data.id);
    res.json({
      ok: true,
      event: eventOut({ ...insert.data, alert_dispatched: true, alert_recipients_notified: fanout.notified, alert_channels: fanout.channels }),
      recipients: fanout.recipients,
      channels: fanout.channels,
    });
  }),
);

export const reproCameraStaff = cameras;
export { CAMERA_BRANDS };
