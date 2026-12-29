/**
 * Overnight AI foaling camera watch. Single-instance pm2. Each camera is isolated:
 * a dead stall, a hung grab, or a failed AI call cannot stall the other cameras.
 * REPRO_CAMERA_WATCH=off turns the job off. Tests do not start the timer.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { communityStorage } from "./communityStorage";
import { horseName } from "./repro";
import { analyzeFoalingFrame, escalateFoaling, nextLyingMinutes, severityRank, type AlertSensitivity, type FoalingVision } from "./reproCameraAi";
import { decodeUploadedFrame, grabCameraFrame, type FrameGrab } from "./reproCameraFrames";
import { alertTitle, fanoutFoalingAlert, type FanoutResult } from "./reproCameraAlerts";
import { CRITICAL_REPEAT_MS, URGENT_COOLDOWN_MS, WATCHDOG_COOLDOWN_MS } from "./reproCameraTimeout";

export type CameraRow = {
  id: string;
  stable_id: string;
  mare_id: string | null;
  name: string;
  stall_label: string | null;
  brand: string;
  stream_protocol: string;
  stream_url: string | null;
  snapshot_url: string | null;
  night_watch_enabled: boolean;
  watch_mode: string;
  watch_start_hour: number;
  watch_end_hour: number;
  timezone: string;
  poll_interval_seconds: number;
  alert_sensitivity: AlertSensitivity;
  alert_all_team: boolean;
  status: string;
  consecutive_failures: number;
  consecutive_obstructed: number;
  consecutive_ai_failures: number;
  consecutive_lying_minutes: number;
  last_frame_url: string | null;
  last_frame_path: string | null;
  last_frame_at: string | null;
  last_ai_state: string | null;
  last_alert_sent_at: string | null;
  last_alert_severity: string | null;
};

export function localHourInZone(now: Date, timeZone: string) {
  try {
    const hour = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(now);
    const n = Number(hour);
    return Number.isInteger(n) ? n : now.getUTCHours();
  } catch {
    const hour = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Denver" }).format(now);
    const n = Number(hour);
    return Number.isInteger(n) ? n : now.getUTCHours();
  }
}

/** Inclusive start, exclusive end. 20..6 wraps midnight: 20:00–05:59 is inside, 06:00 is outside. */
export function inWatchWindow(hour: number, startHour: number, endHour: number) {
  if (startHour === endHour) return true;
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour;
}

export function cameraIsDue(camera: Pick<CameraRow, "night_watch_enabled" | "watch_mode" | "watch_start_hour" | "watch_end_hour" | "timezone" | "poll_interval_seconds" | "last_frame_at">, now: Date) {
  if (!camera.night_watch_enabled) return false;
  if (camera.watch_mode === "manual") return false;
  if (camera.watch_mode !== "always_24_7") {
    const hour = localHourInZone(now, camera.timezone || "America/Denver");
    if (!inWatchWindow(hour, camera.watch_start_hour, camera.watch_end_hour)) return false;
  }
  if (!camera.last_frame_at) return true;
  const elapsed = now.getTime() - new Date(camera.last_frame_at).getTime();
  return elapsed >= Math.max(15, camera.poll_interval_seconds) * 1000;
}

export function cameraInActiveWatch(camera: Pick<CameraRow, "night_watch_enabled" | "watch_mode" | "watch_start_hour" | "watch_end_hour" | "timezone">, now: Date) {
  if (!camera.night_watch_enabled) return false;
  if (camera.watch_mode === "manual") return false;
  if (camera.watch_mode === "always_24_7") return true;
  return inWatchWindow(localHourInZone(now, camera.timezone || "America/Denver"), camera.watch_start_hour, camera.watch_end_hour);
}

async function mareLabel(stableId: string, mareId: string | null) {
  if (!mareId) return { mareName: null as string | null, collarNumber: null as string | null, memberHorseId: null as string | null };
  const mare = await supabase.from("repro_mares").select("id,member_horse_id,collar_number").eq("id", mareId).eq("stable_id", stableId).maybeSingle();
  let row = mare.data as Record<string, unknown> | null;
  if (mare.error && schemaMissing(mare.error)) {
    const fallback = await supabase.from("repro_mares").select("id,member_horse_id").eq("id", mareId).eq("stable_id", stableId).maybeSingle();
    row = fallback.data as Record<string, unknown> | null;
  }
  if (!row) return { mareName: null, collarNumber: null, memberHorseId: null };
  const horse = await supabase.from("member_horses").select("inventory").eq("id", row.member_horse_id).eq("stable_id", stableId).maybeSingle();
  return {
    mareName: horseName(horse.data?.inventory) || null,
    collarNumber: typeof row.collar_number === "string" && row.collar_number.trim() ? row.collar_number.trim() : null,
    memberHorseId: typeof row.member_horse_id === "string" ? row.member_horse_id : null,
  };
}

async function saveFrame(stableId: string, cameraId: string, grab: Extract<FrameGrab, { ok: true }>) {
  const ext = grab.mimeType === "image/png" ? "png" : grab.mimeType === "image/webp" ? "webp" : "jpg";
  const path = `repro/${stableId}/cameras/${cameraId}-${Date.now()}.${ext}`;
  try {
    await communityStorage.upload(path, grab.bytes, grab.mimeType);
    return { path, url: `/api/workspace/reproduction/cameras/${cameraId}/frame` };
  } catch {
    return { path: null, url: null };
  }
}

async function latestOpenCritical(cameraId: string) {
  const { data } = await supabase
    .from("repro_camera_ai_events")
    .select("id,severity,acknowledged_at,created_at,event_type")
    .eq("camera_id", cameraId)
    .eq("severity", "critical")
    .is("acknowledged_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

function shouldDispatch(input: {
  severity: string;
  alertEveryone: boolean;
  camera: CameraRow;
  now: Date;
  openCritical: { acknowledged_at?: string | null } | null;
}) {
  if (!input.alertEveryone) return false;
  if (input.openCritical && !input.openCritical.acknowledged_at && input.severity !== "critical") return false;
  const last = input.camera.last_alert_sent_at ? new Date(input.camera.last_alert_sent_at).getTime() : 0;
  const elapsed = input.now.getTime() - last;
  if (input.severity === "critical") {
    if (severityRank(input.camera.last_alert_severity) < 4) return true;
    return elapsed >= CRITICAL_REPEAT_MS;
  }
  if (severityRank(input.severity) > severityRank(input.camera.last_alert_severity) && input.severity === "critical") return true;
  if (!last) return true;
  if (input.severity === "urgent") return elapsed >= URGENT_COOLDOWN_MS;
  return elapsed >= WATCHDOG_COOLDOWN_MS;
}

async function recordEvent(input: {
  camera: CameraRow;
  eventType: string;
  severity: string;
  aiState: string;
  confidence: number | null;
  summary: string;
  indicators: string[];
  frameUrl: string | null;
  dispatch: boolean;
  title: string;
  now: Date;
}) {
  const insert = await supabase
    .from("repro_camera_ai_events")
    .insert({
      stable_id: input.camera.stable_id,
      camera_id: input.camera.id,
      mare_id: input.camera.mare_id,
      event_type: input.eventType,
      severity: input.severity,
      ai_state: input.aiState,
      confidence: input.confidence,
      summary: input.summary.slice(0, 800),
      indicators: input.indicators,
      frame_url: input.frameUrl,
    })
    .select("*")
    .single();
  if (insert.error || !insert.data) return { event: null, fanout: null as FanoutResult | null };
  let fanout: FanoutResult | null = null;
  if (input.dispatch) {
    fanout = await fanoutFoalingAlert({
      stableId: input.camera.stable_id,
      cameraId: input.camera.id,
      eventId: insert.data.id,
      title: input.title,
      body: input.summary,
      alertAllTeam: input.camera.alert_all_team,
      ref: `repro-camera:${insert.data.id}:${input.now.getTime()}`,
    });
    await supabase
      .from("repro_camera_ai_events")
      .update({
        alert_dispatched: true,
        alert_recipients_notified: fanout.notified,
        alert_channels: fanout.channels,
      })
      .eq("id", insert.data.id);
  }
  return { event: insert.data, fanout };
}

async function patchCamera(id: string, patch: Record<string, unknown>) {
  await supabase.from("repro_foaling_cameras").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
}

export async function processCameraFrame(input: {
  camera: CameraRow;
  now?: Date;
  grab?: FrameGrab;
  mareName?: string | null;
}) {
  const now = input.now ?? new Date();
  const camera = input.camera;
  const labels = input.mareName !== undefined ? { mareName: input.mareName } : await mareLabel(camera.stable_id, camera.mare_id);
  const grab = input.grab ?? (await grabCameraFrame(camera));

  if (!grab.ok) {
    const failures = (camera.consecutive_failures ?? 0) + 1;
    const offline = failures >= 3 && cameraInActiveWatch(camera, now);
    await patchCamera(camera.id, {
      consecutive_failures: failures,
      last_error: grab.error,
      status: offline ? "offline" : camera.status === "alerting" ? "alerting" : "error",
      last_frame_at: now.toISOString(),
    });
    if (offline) {
      const dispatch = shouldDispatch({
        severity: "urgent",
        alertEveryone: true,
        camera,
        now,
        openCritical: await latestOpenCritical(camera.id),
      });
      await recordEvent({
        camera,
        eventType: "camera_offline",
        severity: "urgent",
        aiState: "offline",
        confidence: null,
        summary: `${camera.name} did not return a stall frame 3 times in a row. Check power, Wi-Fi, and the camera login.`,
        indicators: [],
        frameUrl: camera.last_frame_url,
        dispatch,
        title: alertTitle("offline", labels.mareName),
        now,
      });
      if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "urgent", status: "offline" });
    }
    return { ok: false as const, grab, event: null };
  }

  const stored = await saveFrame(camera.stable_id, camera.id, grab);
  const vision = await analyzeFoalingFrame({
    imageBase64: grab.bytes.toString("base64"),
    mimeType: grab.mimeType,
    mareName: labels.mareName,
  });

  if ("error" in vision) {
    const aiFails = (camera.consecutive_ai_failures ?? 0) + 1;
    await patchCamera(camera.id, {
      consecutive_failures: 0,
      consecutive_ai_failures: aiFails,
      last_frame_url: stored.url,
      last_frame_path: stored.path,
      last_frame_at: now.toISOString(),
      last_error: vision.error === "unconfigured" ? "Foaling vision is not configured." : "Foaling vision could not read this frame.",
      status: camera.status === "alerting" ? "alerting" : "watching",
    });
    if (aiFails >= 3 && cameraInActiveWatch(camera, now)) {
      const dispatch = shouldDispatch({
        severity: "urgent",
        alertEveryone: true,
        camera,
        now,
        openCritical: await latestOpenCritical(camera.id),
      });
      await recordEvent({
        camera,
        eventType: "ai_unavailable",
        severity: "urgent",
        aiState: camera.last_ai_state && camera.last_ai_state !== "offline" ? camera.last_ai_state : "obstructed_or_dark",
        confidence: null,
        summary: `${camera.name} AI foaling watch failed 3 times in a row. A person should check this stall now.`,
        indicators: [],
        frameUrl: stored.url,
        dispatch,
        title: alertTitle("ai", labels.mareName),
        now,
      });
      if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "urgent" });
    }
    return { ok: false as const, grab, vision, event: null };
  }

  const seen: FoalingVision = vision;
  const obstructed = seen.ai_state === "obstructed_or_dark" ? (camera.consecutive_obstructed ?? 0) + 1 : 0;
  const lyingMinutes = nextLyingMinutes({
    previousMinutes: camera.consecutive_lying_minutes ?? 0,
    aiState: seen.ai_state,
    indicators: seen.indicators,
    pollIntervalSeconds: camera.poll_interval_seconds,
  });
  const escalation = escalateFoaling({
    aiState: seen.ai_state,
    indicators: seen.indicators,
    consecutiveLyingMinutes: lyingMinutes,
    sensitivity: camera.alert_sensitivity,
    previousAiState: camera.last_ai_state,
  });

  await patchCamera(camera.id, {
    consecutive_failures: 0,
    consecutive_ai_failures: 0,
    consecutive_obstructed: obstructed,
    consecutive_lying_minutes: lyingMinutes,
    last_frame_url: stored.url,
    last_frame_path: stored.path,
    last_frame_at: now.toISOString(),
    last_ai_state: seen.ai_state,
    last_ai_confidence: seen.confidence,
    last_ai_summary: seen.summary,
    last_error: null,
    status: escalation.severity === "critical" || escalation.severity === "urgent" ? "alerting" : "watching",
  });

  if (obstructed >= 3 && cameraInActiveWatch(camera, now)) {
    const dispatch = shouldDispatch({
      severity: "urgent",
      alertEveryone: true,
      camera: { ...camera, last_alert_sent_at: camera.last_alert_sent_at, last_alert_severity: camera.last_alert_severity },
      now,
      openCritical: await latestOpenCritical(camera.id),
    });
    const recorded = await recordEvent({
      camera,
      eventType: "camera_obstructed",
      severity: "urgent",
      aiState: "obstructed_or_dark",
      confidence: seen.confidence,
      summary: `${camera.name} looked blocked or too dark 3 times in a row. Check IR night vision and that nothing is covering the lens.`,
      indicators: seen.indicators,
      frameUrl: stored.url,
      dispatch,
      title: alertTitle("obstructed", labels.mareName),
      now,
    });
    if (dispatch) await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "urgent", status: "alerting" });
    return { ok: true as const, grab, vision: seen, event: recorded.event, fanout: recorded.fanout };
  }

  const openCritical = await latestOpenCritical(camera.id);
  const dispatch = shouldDispatch({
    severity: escalation.severity,
    alertEveryone: escalation.alertEveryone,
    camera,
    now,
    openCritical,
  });
  const recorded = await recordEvent({
    camera,
    eventType: escalation.eventType,
    severity: escalation.severity,
    aiState: seen.ai_state,
    confidence: seen.confidence,
    summary: seen.summary,
    indicators: seen.indicators,
    frameUrl: stored.url,
    dispatch,
    title: alertTitle(escalation.severity === "critical" && camera.last_alert_severity === "critical" ? "repeat" : "foaling", labels.mareName),
    now,
  });
  if (dispatch) {
    await patchCamera(camera.id, {
      last_alert_sent_at: now.toISOString(),
      last_alert_severity: escalation.severity,
      status: "alerting",
    });
  }
  return { ok: true as const, grab, vision: seen, event: recorded.event, fanout: recorded.fanout, escalation };
}

export async function processUploadedOrLiveFrame(camera: CameraRow, upload: { imageBase64?: unknown; mimeType?: unknown; raw?: Buffer | null }, now = new Date()) {
  const uploaded = upload.raw || upload.imageBase64 ? decodeUploadedFrame(upload) : null;
  if (uploaded && !uploaded.ok) return { ok: false as const, grab: uploaded, event: null };
  return processCameraFrame({ camera, now, grab: uploaded ?? undefined });
}

export async function repeatUnackedCritical(now = new Date()) {
  const { data, error } = await supabase
    .from("repro_camera_ai_events")
    .select("id,stable_id,camera_id,mare_id,summary,created_at")
    .eq("severity", "critical")
    .is("acknowledged_at", null)
    .order("created_at", { ascending: true })
    .limit(100);
  if (error) {
    if (schemaMissing(error)) warnOnce("repro-camera-watch", "[repro] foaling camera tables are not on this database yet.");
    return 0;
  }
  let sent = 0;
  const seenCameras = new Set<string>();
  for (const event of data ?? []) {
    if (seenCameras.has(event.camera_id)) continue;
    seenCameras.add(event.camera_id);
    const cameraLoad = await supabase.from("repro_foaling_cameras").select("*").eq("id", event.camera_id).maybeSingle();
    const camera = cameraLoad.data as CameraRow | null;
    if (!camera) continue;
    const last = camera.last_alert_sent_at ? new Date(camera.last_alert_sent_at).getTime() : 0;
    if (now.getTime() - last < CRITICAL_REPEAT_MS) continue;
    const labels = await mareLabel(camera.stable_id, camera.mare_id);
    const fanout = await fanoutFoalingAlert({
      stableId: camera.stable_id,
      cameraId: camera.id,
      eventId: event.id,
      title: alertTitle("repeat", labels.mareName),
      body: event.summary || "The mare still looks like she is foaling. Acknowledge when you are heading to the barn.",
      alertAllTeam: camera.alert_all_team,
      ref: `repro-camera-repeat:${event.id}:${now.getTime()}`,
      email: false,
    });
    await supabase
      .from("repro_camera_ai_events")
      .update({
        alert_dispatched: true,
        alert_recipients_notified: fanout.notified,
        alert_channels: fanout.channels,
      })
      .eq("id", event.id);
    await patchCamera(camera.id, { last_alert_sent_at: now.toISOString(), last_alert_severity: "critical", status: "alerting" });
    sent++;
  }
  return sent;
}

export async function runCameraMonitorTick(now = new Date()) {
  const { data, error } = await supabase.from("repro_foaling_cameras").select("*").eq("night_watch_enabled", true).limit(500);
  if (error) {
    if (schemaMissing(error)) {
      warnOnce("repro-camera-watch", "[repro] foaling camera tables are not on this database yet.");
      return { checked: 0, failed: 0 };
    }
    return { checked: 0, failed: 0 };
  }
  const cameras = ((data ?? []) as CameraRow[]).filter((camera) => cameraIsDue(camera, now));
  const results = await Promise.allSettled(
    cameras.map(async (camera) => {
      try {
        return await processCameraFrame({ camera, now });
      } catch (error) {
        console.warn(`[repro-camera] stall ${camera.id} watch failed: ${error instanceof Error ? error.message : "unknown"}`);
        return null;
      }
    }),
  );
  await repeatUnackedCritical(now).catch(() => 0);
  return {
    checked: cameras.length,
    failed: results.filter((row) => row.status === "rejected").length,
  };
}

let timer: NodeJS.Timeout | null = null;
export function startReproCameraMonitor(): boolean {
  if (timer || process.env.REPRO_CAMERA_WATCH === "off" || process.env.NODE_ENV === "test") return false;
  const tick = () => void runCameraMonitorTick().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, 80_000);
  timer.unref();
  return true;
}

export function stopReproCameraMonitor() {
  if (!timer) return;
  clearTimeout(timer);
  clearInterval(timer);
  timer = null;
}
