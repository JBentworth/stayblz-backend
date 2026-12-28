/**
 * Barn View AI Watch. Single-instance pm2. Each camera is isolated.
 * ENABLE_BARN_VIEW must be exactly "on". Tests do not start the timer.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { communityStorage } from "./communityStorage";
import { barnViewOn, BARN_VIEW_DISCLAIMER } from "./barnViewFlag";
import { analyzeBarnFrame, isActiveWatchMode, shouldRunAi, type ActiveWatchMode, type BarnVision } from "./barnViewAi";
import { decodeUploadedFrame, type FrameGrab } from "./barnViewFrames";
import { barnAlertTitle, fanoutBarnAlert, type FanoutResult } from "./barnViewAlerts";
import { CRITICAL_REPEAT_MS, OFFLINE_AFTER_MS, WARNING_COOLDOWN_MS } from "./barnViewTimeout";

export type BarnCameraRow = {
  id: string;
  stable_id: string;
  bridge_id: string | null;
  name: string;
  stall_label: string | null;
  connection_type: string;
  stream_key: string;
  watch_mode: string;
  custom_watch_prompt: string | null;
  ai_enabled: boolean;
  sample_interval_sec: number;
  watch_schedule_json: Record<string, unknown> | null;
  status: string;
  last_frame_url: string | null;
  last_frame_path: string | null;
  last_frame_at: string | null;
  last_error: string | null;
  last_ai_state: string | null;
  last_alert_sent_at: string | null;
  last_alert_severity: string | null;
  consecutive_failures: number;
  consecutive_ai_failures: number;
};

export function cameraIsDue(camera: Pick<BarnCameraRow, "ai_enabled" | "watch_mode" | "sample_interval_sec" | "last_frame_at">, now: Date) {
  if (!camera.ai_enabled || camera.watch_mode === "off") return false;
  if (!camera.last_frame_at) return true;
  const elapsed = now.getTime() - new Date(camera.last_frame_at).getTime();
  return elapsed >= Math.max(15, camera.sample_interval_sec || 45) * 1000;
}

async function primaryHorseName(cameraId: string) {
  const links = await supabase.from("barn_camera_horses").select("horse_id,is_primary").eq("camera_id", cameraId);
  const rows = links.data ?? [];
  const primary = rows.find((row) => row.is_primary) ?? rows[0];
  if (!primary?.horse_id) return null;
  const owner = await supabase.from("owner_horses").select("name").eq("id", primary.horse_id).maybeSingle();
  if (owner.data?.name) return String(owner.data.name);
  const member = await supabase.from("member_horses").select("inventory").eq("id", primary.horse_id).maybeSingle();
  const inventory = member.data?.inventory && typeof member.data.inventory === "object" ? (member.data.inventory as { horseName?: string }) : {};
  return inventory.horseName || null;
}

async function saveFrame(stableId: string, cameraId: string, grab: Extract<FrameGrab, { ok: true }>) {
  const ext = grab.mimeType === "image/png" ? "png" : grab.mimeType === "image/webp" ? "webp" : "jpg";
  const path = `barn-view/${stableId}/cameras/${cameraId}-${Date.now()}.${ext}`;
  try {
    await communityStorage.upload(path, grab.bytes, grab.mimeType);
    return { path, url: `/api/barn-view/cameras/${cameraId}/frame` };
  } catch {
    return { path: null, url: null };
  }
}

async function latestOpenCritical(cameraId: string) {
  const { data } = await supabase
    .from("camera_ai_events")
    .select("id,severity,acknowledged_at,created_at,escalated_count,summary")
    .eq("camera_id", cameraId)
    .eq("severity", "critical")
    .is("acknowledged_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

function shouldDispatch(camera: BarnCameraRow, severity: string, now: Date) {
  if (severity !== "critical" && severity !== "warning") return false;
  const last = camera.last_alert_sent_at ? new Date(camera.last_alert_sent_at).getTime() : 0;
  const elapsed = now.getTime() - last;
  if (severity === "critical") {
    if (camera.last_alert_severity !== "critical") return true;
    return elapsed >= CRITICAL_REPEAT_MS;
  }
  if (!last) return true;
  return elapsed >= WARNING_COOLDOWN_MS;
}

async function patchCamera(id: string, patch: Record<string, unknown>) {
  await supabase.from("barn_cameras").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
}

async function recordEvent(input: {
  camera: BarnCameraRow;
  severity: string;
  summary: string;
  signs: unknown;
  snapshotUrl: string | null;
  dispatch: boolean;
  title: string;
  now: Date;
}) {
  const insert = await supabase
    .from("camera_ai_events")
    .insert({
      camera_id: input.camera.id,
      stable_id: input.camera.stable_id,
      watch_mode: input.camera.watch_mode,
      severity: input.severity,
      summary: input.summary.slice(0, 800),
      detected_signs_json: input.signs ?? [],
      snapshot_url: input.snapshotUrl,
    })
    .select("*")
    .single();
  if (insert.error || !insert.data) return { event: null, fanout: null as FanoutResult | null };
  let fanout: FanoutResult | null = null;
  if (input.dispatch) {
    fanout = await fanoutBarnAlert({
      stableId: input.camera.stable_id,
      cameraId: input.camera.id,
      eventId: insert.data.id,
      title: input.title,
      body: input.summary,
      snapshotUrl: input.snapshotUrl,
      ref: `barn-view:${insert.data.id}:${input.now.getTime()}`,
    });
  }
  return { event: insert.data, fanout };
}

export async function processBarnFrame(input: { camera: BarnCameraRow; grab: FrameGrab; now?: Date }) {
  const now = input.now ?? new Date();
  const camera = input.camera;
  const horseName = await primaryHorseName(camera.id);

  if (!input.grab.ok) {
    const failures = (camera.consecutive_failures ?? 0) + 1;
    const offline = failures >= 3;
    await patchCamera(camera.id, {
      consecutive_failures: failures,
      last_error: input.grab.error,
      status: offline ? "offline" : camera.status === "alerting" ? "alerting" : "error",
    });
    if (offline) {
      const dispatch = shouldDispatch(camera, "warning", now);
      await recordEvent({
        camera,
        severity: "warning",
        summary: `${camera.name} did not return a frame 3 times in a row. Check power, Wi-Fi, and the Barn Bridge. ${BARN_VIEW_DISCLAIMER}`,
        signs: ["camera_offline"],
        snapshotUrl: camera.last_frame_url,
        dispatch,
        title: barnAlertTitle("offline", camera.name, camera.watch_mode),
        now,
      });
      if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "warning", status: "offline" });
    }
    return { ok: false as const, grab: input.grab, event: null, vision: null };
  }

  const stored = await saveFrame(camera.stable_id, camera.id, input.grab);
  await patchCamera(camera.id, {
    consecutive_failures: 0,
    last_frame_url: stored.url,
    last_frame_path: stored.path,
    last_frame_at: now.toISOString(),
    last_error: null,
    status: camera.status === "alerting" ? "alerting" : "watching",
  });

  if (!shouldRunAi(camera) || !isActiveWatchMode(camera.watch_mode)) {
    return { ok: true as const, grab: input.grab, event: null, vision: null, stored };
  }

  const vision = await analyzeBarnFrame({
    imageBase64: input.grab.bytes.toString("base64"),
    mimeType: input.grab.mimeType,
    watchMode: camera.watch_mode as ActiveWatchMode,
    horseName,
    customPrompt: camera.custom_watch_prompt,
  });

  if ("error" in vision) {
    const aiFails = (camera.consecutive_ai_failures ?? 0) + 1;
    await patchCamera(camera.id, {
      consecutive_ai_failures: aiFails,
      last_error: vision.error === "unconfigured" ? "Barn View vision is not configured." : "Barn View vision could not read this frame.",
    });
    if (aiFails >= 3) {
      const dispatch = shouldDispatch(camera, "warning", now);
      await recordEvent({
        camera,
        severity: "warning",
        summary: `${camera.name} AI Watch failed 3 times in a row. A person should check this stall now. ${BARN_VIEW_DISCLAIMER}`,
        signs: ["ai_unavailable"],
        snapshotUrl: stored.url,
        dispatch,
        title: barnAlertTitle("ai", camera.name, camera.watch_mode),
        now,
      });
      if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "warning" });
    }
    return { ok: false as const, grab: input.grab, vision, event: null, stored };
  }

  const seen: BarnVision = vision;
  await patchCamera(camera.id, {
    consecutive_ai_failures: 0,
    last_ai_state: seen.state,
    last_ai_confidence: seen.confidence,
    last_ai_summary: seen.summary,
    status: seen.severity === "critical" || seen.severity === "warning" ? "alerting" : "watching",
  });

  const dispatch = seen.alert && shouldDispatch(camera, seen.severity, now);
  const recorded = await recordEvent({
    camera,
    severity: seen.severity,
    summary: `${seen.summary} ${BARN_VIEW_DISCLAIMER}`,
    signs: seen.signs,
    snapshotUrl: stored.url,
    dispatch,
    title: barnAlertTitle(camera.last_alert_severity === "critical" && seen.severity === "critical" ? "repeat" : "watch", camera.name, camera.watch_mode),
    now,
  });
  if (dispatch) {
    await patchCamera(camera.id, {
      last_alert_sent_at: now.toISOString(),
      last_alert_severity: seen.severity,
      status: "alerting",
    });
  }
  return { ok: true as const, grab: input.grab, vision: seen, event: recorded.event, fanout: recorded.fanout, stored };
}

export async function processUploadedBarnFrame(
  camera: BarnCameraRow,
  upload: { imageBase64?: unknown; mimeType?: unknown; raw?: Buffer | null },
  now = new Date(),
) {
  const grab = decodeUploadedFrame(upload);
  return processBarnFrame({ camera, grab, now });
}

export async function markStaleCamerasOffline(now = new Date()) {
  const { data, error } = await supabase.from("barn_cameras").select("*").neq("watch_mode", "off").limit(500);
  if (error) {
    if (schemaMissing(error)) warnOnce("barn-view", "[barn-view] tables are not on this database yet.");
    return 0;
  }
  let marked = 0;
  for (const camera of (data ?? []) as BarnCameraRow[]) {
    if (!camera.last_frame_at) continue;
    const elapsed = now.getTime() - new Date(camera.last_frame_at).getTime();
    const staleAfter = Math.max(OFFLINE_AFTER_MS, (camera.sample_interval_sec || 45) * 4 * 1000);
    if (elapsed < staleAfter || camera.status === "offline") continue;
    await patchCamera(camera.id, { status: "offline", last_error: "No frame received recently." });
    const dispatch = shouldDispatch(camera, "warning", now);
    await recordEvent({
      camera,
      severity: "warning",
      summary: `${camera.name} has been offline. Check the camera, spare phone, or Barn Bridge. ${BARN_VIEW_DISCLAIMER}`,
      signs: ["camera_offline"],
      snapshotUrl: camera.last_frame_url,
      dispatch,
      title: barnAlertTitle("offline", camera.name, camera.watch_mode),
      now,
    });
    if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "warning" });
    marked++;
  }
  return marked;
}

export async function repeatUnackedCritical(now = new Date()) {
  const { data, error } = await supabase
    .from("camera_ai_events")
    .select("id,stable_id,camera_id,summary,created_at,escalated_count,snapshot_url")
    .eq("severity", "critical")
    .is("acknowledged_at", null)
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) {
    if (schemaMissing(error)) warnOnce("barn-view", "[barn-view] tables are not on this database yet.");
    return 0;
  }
  let sent = 0;
  const seenCameras = new Set<string>();
  for (const event of data ?? []) {
    if (seenCameras.has(event.camera_id)) continue;
    seenCameras.add(event.camera_id);
    const cameraLoad = await supabase.from("barn_cameras").select("*").eq("id", event.camera_id).maybeSingle();
    const camera = cameraLoad.data as BarnCameraRow | null;
    if (!camera) continue;
    const last = camera.last_alert_sent_at ? new Date(camera.last_alert_sent_at).getTime() : 0;
    if (now.getTime() - last < CRITICAL_REPEAT_MS) continue;
    await fanoutBarnAlert({
      stableId: camera.stable_id,
      cameraId: camera.id,
      eventId: event.id,
      title: barnAlertTitle("repeat", camera.name, camera.watch_mode),
      body: event.summary || `This camera still needs a person. ${BARN_VIEW_DISCLAIMER}`,
      snapshotUrl: event.snapshot_url,
      ref: `barn-view-repeat:${event.id}:${now.getTime()}`,
    });
    await supabase
      .from("camera_ai_events")
      .update({ escalated_count: (event.escalated_count ?? 0) + 1 })
      .eq("id", event.id);
    await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "critical", status: "alerting" });
    sent++;
  }
  return sent;
}

export async function runBarnViewTick(now = new Date()) {
  if (!barnViewOn()) return { checked: 0, failed: 0 };
  await markStaleCamerasOffline(now).catch(() => 0);
  await repeatUnackedCritical(now).catch(() => 0);
  return { checked: 0, failed: 0 };
}

let timer: NodeJS.Timeout | null = null;
export function startBarnViewMonitor(): boolean {
  if (timer || !barnViewOn() || process.env.NODE_ENV === "test") return false;
  const tick = () => void runBarnViewTick().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, 80_000);
  timer.unref();
  return true;
}

export function stopBarnViewMonitor() {
  if (!timer) return;
  clearTimeout(timer);
  clearInterval(timer);
  timer = null;
}
