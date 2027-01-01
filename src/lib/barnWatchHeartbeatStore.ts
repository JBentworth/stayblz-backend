/**
 * Restart-safe Barn Watch heartbeat, last-event, and outage state.
 * Memory is the live cache. Postgres is written when the additive tables exist.
 */
import { supabase } from "./supabase";

export type StoredDeviceHeartbeat = {
  barnId: string;
  deviceId: string;
  lastSeen: string;
  lastSeenMs: number;
  extra: Record<string, unknown>;
};

export type StoredCameraWatch = {
  barnId: string;
  cameraId: string;
  lastSeen: string;
  lastSeenMs: number;
  videoOk: boolean;
  status: string | null;
  unhealthySince: string | null;
  unhealthySinceMs: number | null;
  lastFrameAgeS: number | null;
  lastEventAt: string | null;
  lastEventType: string | null;
  extra: Record<string, unknown>;
};

export type StoredLastEvent = {
  barnId: string;
  cameraId: string | null;
  eventType: string | null;
  deliveredAt: string;
  deliveredAtMs: number;
};

export type StoredOutage = {
  barnId: string;
  targetId: string;
  reason: string;
  openedAt: string;
  lastAlertAt: string;
  lastAlertAtMs: number;
  eventId: string | null;
  resolvedAt: string | null;
};

const devices = new Map<string, StoredDeviceHeartbeat>();
const cameras = new Map<string, StoredCameraWatch>();
const lastEvents = new Map<string, StoredLastEvent>();
const outages = new Map<string, StoredOutage>();
const armed = new Map<string, number>();
let tablesReady: boolean | null = null;
let hydrated = false;
let resetWait: Promise<void> = Promise.resolve();

function deviceKey(barnId: string, deviceId: string) {
  return `${barnId}:${deviceId}`;
}

function cameraKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function outageKey(barnId: string, targetId: string) {
  return `${barnId}:${targetId}`;
}

function missingTable(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("barn_watch_") || text.includes("does not exist") || text.includes("schema cache") || error?.code === "42P01" || error?.code === "PGRST205";
}

async function probeTables() {
  if (tablesReady !== null) return tablesReady;
  const { error } = await supabase.from("barn_watch_device_heartbeats").select("stable_id").limit(1);
  if (error && missingTable(error)) {
    tablesReady = false;
    return false;
  }
  tablesReady = !error;
  return tablesReady;
}

async function truncateTables() {
  if (!(await probeTables())) return;
  await supabase.from("barn_watch_watch_outages").delete().neq("target_id", "");
  await supabase.from("barn_watch_camera_watch_state").delete().neq("camera_id", "");
  await supabase.from("barn_watch_device_heartbeats").delete().neq("device_id", "");
  await supabase.from("barn_watch_last_events").delete().neq("stable_id", "00000000-0000-4000-8000-000000000000");
  await supabase.from("barn_watch_watch_armed").delete().neq("stable_id", "00000000-0000-4000-8000-000000000000");
}

export function resetBarnWatchHeartbeatStore() {
  devices.clear();
  cameras.clear();
  lastEvents.clear();
  outages.clear();
  armed.clear();
  tablesReady = null;
  hydrated = false;
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateTables().catch(() => undefined);
  }
}

export function deviceHeartbeatRows() {
  return [...devices.values()];
}

export function cameraWatchRows() {
  return [...cameras.values()];
}

export function deviceHeartbeatFor(barnId: string, deviceId = "env") {
  return devices.get(deviceKey(barnId, deviceId)) ?? [...devices.values()].find((row) => row.barnId === barnId) ?? null;
}

export function latestDeviceHeartbeatMs(barnId: string) {
  let latest = 0;
  for (const row of devices.values()) {
    if (row.barnId === barnId && row.lastSeenMs > latest) latest = row.lastSeenMs;
  }
  return latest;
}

export function cameraWatchFor(barnId: string, cameraId: string) {
  return cameras.get(cameraKey(barnId, cameraId)) ?? null;
}

export function cameraWatchForBarn(barnId: string) {
  return [...cameras.values()].filter((row) => row.barnId === barnId);
}

export function lastEventForBarn(barnId: string) {
  return lastEvents.get(barnId) ?? null;
}

export function outageFor(barnId: string, targetId: string) {
  const row = outages.get(outageKey(barnId, targetId));
  return row && !row.resolvedAt ? row : null;
}

export function openOutages() {
  return [...outages.values()].filter((row) => !row.resolvedAt);
}

export function armedAtMs(barnId: string) {
  return armed.get(barnId) ?? 0;
}

export async function rememberArmed(barnId: string, at = Date.now()) {
  if (armed.has(barnId)) return armed.get(barnId)!;
  armed.set(barnId, at);
  await resetWait;
  if (await probeTables()) {
    await supabase.from("barn_watch_watch_armed").upsert({
      stable_id: barnId,
      armed_at: new Date(at).toISOString(),
    }, { onConflict: "stable_id" });
  }
  return at;
}

export async function persistDeviceHeartbeat(row: StoredDeviceHeartbeat) {
  devices.set(deviceKey(row.barnId, row.deviceId), row);
  await resetWait;
  if (!(await probeTables())) return;
  await supabase.from("barn_watch_device_heartbeats").upsert({
    stable_id: row.barnId,
    device_id: row.deviceId,
    last_seen: row.lastSeen,
    extra: row.extra,
  }, { onConflict: "stable_id,device_id" });
}

export async function persistCameraWatch(row: StoredCameraWatch) {
  cameras.set(cameraKey(row.barnId, row.cameraId), row);
  await resetWait;
  if (!(await probeTables())) return;
  await supabase.from("barn_watch_camera_watch_state").upsert({
    stable_id: row.barnId,
    camera_id: row.cameraId,
    last_seen: row.lastSeen,
    video_ok: row.videoOk,
    status: row.status,
    unhealthy_since: row.unhealthySince,
    last_frame_age_s: row.lastFrameAgeS,
    last_event_at: row.lastEventAt,
    last_event_type: row.lastEventType,
    extra: row.extra,
  }, { onConflict: "stable_id,camera_id" });
}

export async function persistLastEvent(row: StoredLastEvent) {
  lastEvents.set(row.barnId, row);
  await resetWait;
  if (!(await probeTables())) return;
  await supabase.from("barn_watch_last_events").upsert({
    stable_id: row.barnId,
    camera_id: row.cameraId,
    event_type: row.eventType,
    delivered_at: row.deliveredAt,
  }, { onConflict: "stable_id" });
}

export async function persistOutage(row: StoredOutage) {
  outages.set(outageKey(row.barnId, row.targetId), row);
  await resetWait;
  if (!(await probeTables())) return;
  await supabase.from("barn_watch_watch_outages").upsert({
    stable_id: row.barnId,
    target_id: row.targetId,
    reason: row.reason,
    opened_at: row.openedAt,
    last_alert_at: row.lastAlertAt,
    event_id: row.eventId,
    resolved_at: row.resolvedAt,
  }, { onConflict: "stable_id,target_id" });
}

export async function hydrateBarnWatchHeartbeatStore() {
  await resetWait;
  if (hydrated) return tablesReady === true;
  hydrated = true;
  if (!(await probeTables())) return false;
  const [deviceRows, cameraRows, eventRows, outageRows, armedRows] = await Promise.all([
    supabase.from("barn_watch_device_heartbeats").select("stable_id,device_id,last_seen,extra"),
    supabase.from("barn_watch_camera_watch_state").select("stable_id,camera_id,last_seen,video_ok,status,unhealthy_since,last_frame_age_s,last_event_at,last_event_type,extra"),
    supabase.from("barn_watch_last_events").select("stable_id,camera_id,event_type,delivered_at"),
    supabase.from("barn_watch_watch_outages").select("stable_id,target_id,reason,opened_at,last_alert_at,event_id,resolved_at"),
    supabase.from("barn_watch_watch_armed").select("stable_id,armed_at"),
  ]);
  for (const row of deviceRows.data ?? []) {
    const lastSeen = String(row.last_seen);
    devices.set(deviceKey(String(row.stable_id), String(row.device_id)), {
      barnId: String(row.stable_id),
      deviceId: String(row.device_id),
      lastSeen,
      lastSeenMs: Date.parse(lastSeen) || Date.now(),
      extra: row.extra && typeof row.extra === "object" ? row.extra as Record<string, unknown> : {},
    });
  }
  for (const row of cameraRows.data ?? []) {
    const lastSeen = String(row.last_seen);
    const unhealthySince = row.unhealthy_since ? String(row.unhealthy_since) : null;
    cameras.set(cameraKey(String(row.stable_id), String(row.camera_id)), {
      barnId: String(row.stable_id),
      cameraId: String(row.camera_id),
      lastSeen,
      lastSeenMs: Date.parse(lastSeen) || Date.now(),
      videoOk: row.video_ok !== false,
      status: typeof row.status === "string" ? row.status : null,
      unhealthySince,
      unhealthySinceMs: unhealthySince ? Date.parse(unhealthySince) || null : null,
      lastFrameAgeS: row.last_frame_age_s == null ? null : Number(row.last_frame_age_s),
      lastEventAt: row.last_event_at ? String(row.last_event_at) : null,
      lastEventType: row.last_event_type ? String(row.last_event_type) : null,
      extra: row.extra && typeof row.extra === "object" ? row.extra as Record<string, unknown> : {},
    });
  }
  for (const row of eventRows.data ?? []) {
    const deliveredAt = String(row.delivered_at);
    lastEvents.set(String(row.stable_id), {
      barnId: String(row.stable_id),
      cameraId: row.camera_id ? String(row.camera_id) : null,
      eventType: row.event_type ? String(row.event_type) : null,
      deliveredAt,
      deliveredAtMs: Date.parse(deliveredAt) || Date.now(),
    });
  }
  for (const row of outageRows.data ?? []) {
    const lastAlertAt = String(row.last_alert_at);
    outages.set(outageKey(String(row.stable_id), String(row.target_id)), {
      barnId: String(row.stable_id),
      targetId: String(row.target_id),
      reason: String(row.reason),
      openedAt: String(row.opened_at),
      lastAlertAt,
      lastAlertAtMs: Date.parse(lastAlertAt) || Date.now(),
      eventId: row.event_id ? String(row.event_id) : null,
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    });
  }
  for (const row of armedRows.data ?? []) {
    armed.set(String(row.stable_id), Date.parse(String(row.armed_at)) || Date.now());
  }
  return true;
}

export function barnWatchHeartbeatTablesReady() {
  return tablesReady === true;
}
