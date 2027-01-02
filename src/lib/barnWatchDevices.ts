/**
 * Barn-box pairing, discovery, and heartbeat. Device keys are stored only as hashes.
 * When BARN_WATCH_SELF_SERVE is on, pairing codes, devices, discovered cameras, and
 * added cameras persist in Postgres. Recorder logins stay on the barn bridge and
 * are never stored in the cloud.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { barnWatchBridgeOrigin, barnWatchMaxStreams, barnWatchSelfServeOn } from "./barnWatchSelfServe";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_ONLINE_MS = 90_000;
const CAMERA_ID = /^[A-Za-z0-9._-]{1,64}$/;

export type PairedDevice = {
  id: string;
  barnId: string;
  name: string;
  hwInfo: Record<string, unknown>;
  keyHash: string;
  pairedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
};

export type DiscoveredCamera = {
  id: string;
  barnId: string;
  ip: string;
  mac: string;
  model: string;
  manufacturer: string;
  rtspOk: boolean;
  onvifOk: boolean;
  needsCredentials: boolean;
  addedCameraId: string | null;
  seenAt: string;
  recorderId: string | null;
  channelNumber: number | null;
  battery: boolean;
  foalWatchSuitable: boolean;
  deviceId: string | null;
};

export type AddedCamera = {
  id: string;
  barnId: string;
  name: string;
  discoveredId: string;
  usernameEnc: string | null;
  passwordEnc: string | null;
  mode: "watch" | "foaling" | "security" | "vet_alert";
  status: "live" | "pending_capacity";
  recorderId: string | null;
  channelNumber: number | null;
  model: string | null;
  battery: boolean;
  streamSource: string;
  bridgeDeviceId: string | null;
  streamName: string | null;
  removedAt: string | null;
};

export type CapacityNotice = {
  id: string;
  barnId: string;
  cameraId: string;
  message: string;
  createdAt: string;
};

type PairingCode = { barnId: string; codeHash: string; expiresAt: number; usedAt: number | null };

const codes = new Map<string, PairingCode>();
const devices = new Map<string, PairedDevice>();
const discovered = new Map<string, DiscoveredCamera>();
const added = new Map<string, AddedCamera>();
const notices = new Map<string, CapacityNotice>();

let tablesReady: boolean | null = null;
let tablesCheckedAt = 0;
let hydrated = false;
let hydrateWait: Promise<void> | null = null;
let resetWait: Promise<void> = Promise.resolve();

function secretKey() {
  const secret = (process.env.BARN_WATCH_TOKEN_SECRET || process.env.SUPABASE_SECRET_KEY || "barn-watch-test-secret").trim();
  return createHash("sha256").update(secret).digest();
}

export function hashDeviceKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

export function hashPairingCode(code: string) {
  return createHash("sha256").update(code.trim().toUpperCase()).digest("hex");
}

export function encryptSecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  const enc = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptSecret(value: string | null) {
  if (!value) return null;
  const [iv, tag, data] = value.split(".");
  if (!iv || !tag || !data) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", secretKey(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function clearMemory() {
  codes.clear();
  devices.clear();
  discovered.clear();
  added.clear();
  notices.clear();
  hydrated = false;
  hydrateWait = null;
}

async function truncateTables() {
  if (!(await barnWatchDeviceTablesReady())) return;
  await supabase.from("barn_watch_capacity_notices").delete().neq("camera_id", "");
  await supabase.from("barn_watch_pairing_codes").delete().neq("code_hash", "");
  await supabase.from("barn_watch_added_cameras").delete().neq("camera_id", "");
  await supabase.from("barn_watch_discovered_cameras").delete().neq("stable_id", "00000000-0000-0000-0000-000000000000");
  await supabase.from("barn_watch_devices").delete().neq("stable_id", "00000000-0000-0000-0000-000000000000");
}

export function forgetBarnWatchDevicesMemory() {
  clearMemory();
  tablesReady = null;
  tablesCheckedAt = 0;
}

export async function resetBarnWatchDevices() {
  forgetBarnWatchDevicesMemory();
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateTables().catch(() => undefined);
    await resetWait;
  }
}

export async function barnWatchDeviceTablesReady() {
  if (!barnWatchSelfServeOn()) return false;
  if (tablesReady === true) return true;
  if (tablesReady === false && Date.now() - tablesCheckedAt < 15_000) return false;
  const probe = await supabase.from("barn_watch_pairing_codes").select("id").limit(1);
  tablesCheckedAt = Date.now();
  if (probe.error) {
    if (schemaMissing(probe.error)) {
      tablesReady = false;
      warnOnce("barn-watch-self-serve", "[barn-watch] self-serve tables missing (migration 202701090026 not applied); using process memory");
      return false;
    }
    throw probe.error;
  }
  tablesReady = true;
  return true;
}

function batteryCamera(input: { battery?: unknown; model?: unknown; manufacturer?: unknown }) {
  if (input.battery === true) return true;
  const text = `${typeof input.model === "string" ? input.model : ""} ${typeof input.manufacturer === "string" ? input.manufacturer : ""}`.toLowerCase();
  return /\bargus\b|\bbattery\b|reolink go/.test(text);
}

function makeCode() {
  let code = "";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

function addedKey(barnId: string, cameraId: string) {
  return `${barnId}:${cameraId}`;
}

function liveAdded() {
  return [...added.values()].filter((camera) => !camera.removedAt);
}

export function addedCameraBarnIds() {
  return [...new Set(liveAdded().map((camera) => camera.barnId))];
}

export function addedCameraMeta(barnId: string, cameraId: string) {
  const camera = added.get(addedKey(barnId, cameraId));
  return camera && !camera.removedAt ? camera : null;
}

function streamUrls(camera: AddedCamera) {
  const origin = barnWatchBridgeOrigin();
  const name = camera.streamName || camera.id;
  if (!origin || camera.status !== "live") {
    return { subUrl: "", mainUrl: null as string | null, snapshotUrl: null as string | null };
  }
  return {
    subUrl: `${origin}/api/stream.m3u8?src=${encodeURIComponent(`${name}-sub`)}`,
    mainUrl: `${origin}/api/stream.m3u8?src=${encodeURIComponent(name)}`,
    snapshotUrl: `${origin}/api/frame.jpeg?src=${encodeURIComponent(`${name}-sub`)}`,
  };
}

export function addedCameraStreamConfig(camera: AddedCamera) {
  return streamUrls(camera);
}

async function persistPairing(row: PairingCode, createdBy: string | null) {
  if (!(await barnWatchDeviceTablesReady())) return;
  const { error } = await supabase.from("barn_watch_pairing_codes").upsert({
    stable_id: row.barnId,
    code_hash: row.codeHash,
    created_by: createdBy,
    expires_at: new Date(row.expiresAt).toISOString(),
    used_at: row.usedAt ? new Date(row.usedAt).toISOString() : null,
  }, { onConflict: "code_hash" });
  if (error) throw error;
}

async function persistDevice(device: PairedDevice) {
  if (!(await barnWatchDeviceTablesReady())) return;
  const { error } = await supabase.from("barn_watch_devices").upsert({
    id: device.id,
    stable_id: device.barnId,
    name: device.name,
    hw_info: device.hwInfo,
    key_hash: device.keyHash,
    paired_at: device.pairedAt,
    last_seen_at: device.lastSeenAt,
    revoked_at: device.revokedAt,
  }, { onConflict: "id" });
  if (error) throw error;
}

async function persistDiscovered(camera: DiscoveredCamera) {
  if (!(await barnWatchDeviceTablesReady())) return;
  const { error } = await supabase.from("barn_watch_discovered_cameras").upsert({
    id: camera.id,
    stable_id: camera.barnId,
    ip: camera.ip,
    mac: camera.mac,
    model: camera.model,
    manufacturer: camera.manufacturer,
    rtsp_ok: camera.rtspOk,
    onvif_ok: camera.onvifOk,
    needs_credentials: camera.needsCredentials,
    added_camera_id: camera.addedCameraId,
    seen_at: camera.seenAt,
    recorder_id: camera.recorderId,
    channel_number: camera.channelNumber,
    battery: camera.battery,
    foal_watch_suitable: camera.foalWatchSuitable,
    device_id: camera.deviceId,
  }, { onConflict: "id" });
  if (error) throw error;
}

async function persistAdded(camera: AddedCamera) {
  if (!(await barnWatchDeviceTablesReady())) return;
  const { error } = await supabase.from("barn_watch_added_cameras").upsert({
    stable_id: camera.barnId,
    camera_id: camera.id,
    name: camera.name,
    discovered_id: camera.discoveredId || null,
    username_enc: null,
    password_enc: null,
    mode: camera.mode,
    status: camera.status,
    recorder_id: camera.recorderId,
    channel_number: camera.channelNumber,
    model: camera.model,
    battery: camera.battery,
    stream_source: camera.streamSource,
    bridge_device_id: camera.bridgeDeviceId,
    stream_name: camera.streamName,
    removed_at: camera.removedAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: "stable_id,camera_id" });
  if (error) throw error;
}

async function persistNotice(notice: CapacityNotice) {
  if (!(await barnWatchDeviceTablesReady())) return;
  const { error } = await supabase.from("barn_watch_capacity_notices").upsert({
    id: notice.id,
    stable_id: notice.barnId,
    camera_id: notice.cameraId,
    message: notice.message,
    created_at: notice.createdAt,
  }, { onConflict: "id" });
  if (error) throw error;
}

export async function hydrateBarnWatchDevices() {
  await resetWait;
  if (!barnWatchSelfServeOn()) return;
  if (hydrated) return;
  if (hydrateWait) return hydrateWait;
  hydrateWait = (async () => {
    if (!(await barnWatchDeviceTablesReady())) {
      hydrated = true;
      return;
    }
    const [codeRows, deviceRows, discoveredRows, addedRows, noticeRows] = await Promise.all([
      supabase.from("barn_watch_pairing_codes").select("*"),
      supabase.from("barn_watch_devices").select("*"),
      supabase.from("barn_watch_discovered_cameras").select("*"),
      supabase.from("barn_watch_added_cameras").select("*"),
      supabase.from("barn_watch_capacity_notices").select("*"),
    ]);
    for (const result of [codeRows, deviceRows, discoveredRows, addedRows, noticeRows]) {
      if (result.error) throw result.error;
    }
    codes.clear();
    devices.clear();
    discovered.clear();
    added.clear();
    notices.clear();
    for (const row of codeRows.data ?? []) {
      if (row.used_at) continue;
      codes.set(String(row.code_hash), {
        barnId: String(row.stable_id),
        codeHash: String(row.code_hash),
        expiresAt: Date.parse(String(row.expires_at)),
        usedAt: null,
      });
    }
    for (const row of deviceRows.data ?? []) {
      devices.set(String(row.id), {
        id: String(row.id),
        barnId: String(row.stable_id),
        name: String(row.name ?? "Barn box"),
        hwInfo: row.hw_info && typeof row.hw_info === "object" && !Array.isArray(row.hw_info) ? row.hw_info as Record<string, unknown> : {},
        keyHash: String(row.key_hash),
        pairedAt: String(row.paired_at),
        lastSeenAt: row.last_seen_at ? String(row.last_seen_at) : null,
        revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      });
    }
    for (const row of discoveredRows.data ?? []) {
      const battery = row.battery === true || batteryCamera(row);
      discovered.set(String(row.id), {
        id: String(row.id),
        barnId: String(row.stable_id),
        ip: typeof row.ip === "string" ? row.ip : "",
        mac: typeof row.mac === "string" ? row.mac : "",
        model: typeof row.model === "string" ? row.model : "",
        manufacturer: typeof row.manufacturer === "string" ? row.manufacturer : "",
        rtspOk: row.rtsp_ok === true,
        onvifOk: row.onvif_ok === true,
        needsCredentials: row.needs_credentials === true,
        addedCameraId: row.added_camera_id ? String(row.added_camera_id) : null,
        seenAt: String(row.seen_at),
        recorderId: row.recorder_id ? String(row.recorder_id) : null,
        channelNumber: Number.isInteger(row.channel_number) ? Number(row.channel_number) : null,
        battery,
        foalWatchSuitable: row.foal_watch_suitable !== false && !battery,
        deviceId: row.device_id ? String(row.device_id) : null,
      });
    }
    for (const row of addedRows.data ?? []) {
      const mode = row.mode === "foaling" || row.mode === "security" || row.mode === "vet_alert" ? row.mode : "watch";
      added.set(addedKey(String(row.stable_id), String(row.camera_id)), {
        id: String(row.camera_id),
        barnId: String(row.stable_id),
        name: String(row.name ?? "Camera"),
        discoveredId: row.discovered_id ? String(row.discovered_id) : "",
        usernameEnc: null,
        passwordEnc: null,
        mode,
        status: row.status === "pending_capacity" ? "pending_capacity" : "live",
        recorderId: row.recorder_id ? String(row.recorder_id) : null,
        channelNumber: Number.isInteger(row.channel_number) ? Number(row.channel_number) : null,
        model: row.model ? String(row.model) : null,
        battery: row.battery === true,
        streamSource: typeof row.stream_source === "string" ? row.stream_source : "bridge",
        bridgeDeviceId: row.bridge_device_id ? String(row.bridge_device_id) : null,
        streamName: row.stream_name ? String(row.stream_name) : String(row.camera_id),
        removedAt: row.removed_at ? String(row.removed_at) : null,
      });
    }
    for (const row of noticeRows.data ?? []) {
      if (row.dismissed_at) continue;
      notices.set(String(row.id), {
        id: String(row.id),
        barnId: String(row.stable_id),
        cameraId: String(row.camera_id),
        message: String(row.message),
        createdAt: String(row.created_at),
      });
    }
    hydrated = true;
  })().finally(() => {
    hydrateWait = null;
  });
  return hydrateWait;
}

export async function createPairingCode(barnId: string, createdBy: string | null = null) {
  await hydrateBarnWatchDevices();
  const now = Date.now();
  for (const [hash, row] of codes) {
    if (row.barnId === barnId || row.expiresAt <= now) {
      codes.delete(hash);
      if (barnWatchSelfServeOn() && (await barnWatchDeviceTablesReady())) {
        await supabase.from("barn_watch_pairing_codes").delete().eq("code_hash", hash);
      }
    }
  }
  const code = makeCode();
  const expiresAt = now + PAIRING_TTL_MS;
  const key = barnWatchSelfServeOn() ? hashPairingCode(code) : code;
  const row: PairingCode = { barnId, codeHash: key, expiresAt, usedAt: null };
  codes.set(key, row);
  if (barnWatchSelfServeOn()) await persistPairing({ ...row, codeHash: hashPairingCode(code) }, createdBy);
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

export async function pairDevice(input: { code: string; deviceName: string; hwInfo: unknown }) {
  await hydrateBarnWatchDevices();
  const code = input.code.trim().toUpperCase();
  const key = barnWatchSelfServeOn() ? hashPairingCode(code) : code;
  const found = codes.get(key) ?? null;
  if (!found || found.expiresAt <= Date.now() || found.usedAt) return null;
  found.usedAt = Date.now();
  codes.delete(key);
  const deviceKey = randomBytes(24).toString("hex");
  const device: PairedDevice = {
    id: randomUUID(),
    barnId: found.barnId,
    name: input.deviceName.trim().slice(0, 80) || "Barn box",
    hwInfo: input.hwInfo && typeof input.hwInfo === "object" && !Array.isArray(input.hwInfo) ? (input.hwInfo as Record<string, unknown>) : {},
    keyHash: hashDeviceKey(deviceKey),
    pairedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    revokedAt: null,
  };
  devices.set(device.id, device);
  if (barnWatchSelfServeOn()) {
    if (await barnWatchDeviceTablesReady()) {
      await supabase.from("barn_watch_pairing_codes").update({
        used_at: new Date(found.usedAt).toISOString(),
        used_device_id: device.id,
      }).eq("code_hash", key);
    }
    await persistDevice(device);
  }
  return { device, deviceKey };
}

export function deviceForKey(sent: string) {
  if (!sent) return null;
  const hash = hashDeviceKey(sent);
  for (const device of devices.values()) {
    if (device.revokedAt) continue;
    const left = Buffer.from(device.keyHash);
    const right = Buffer.from(hash);
    if (left.length === right.length && timingSafeEqual(left, right)) return device;
  }
  return null;
}

export function pairedKeyMatches(barnId: string, sent: string) {
  const device = deviceForKey(sent);
  return Boolean(device && device.barnId === barnId);
}

export function listDevices(barnId: string) {
  const now = Date.now();
  return [...devices.values()]
    .filter((device) => device.barnId === barnId && !device.revokedAt)
    .map((device) => ({
      id: device.id,
      name: device.name,
      hwInfo: device.hwInfo,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
      online: Boolean(device.lastSeenAt && now - Date.parse(device.lastSeenAt) < HEARTBEAT_ONLINE_MS),
    }));
}

export async function heartbeat(sent: string, barnId?: string) {
  const device = deviceForKey(sent);
  if (!device) return null;
  if (barnId && device.barnId !== barnId) return null;
  device.lastSeenAt = new Date().toISOString();
  if (barnWatchSelfServeOn()) await persistDevice(device);
  return device;
}

export async function saveDiscovered(barnId: string, rows: unknown, deviceId: string | null = null) {
  await hydrateBarnWatchDevices();
  if (!Array.isArray(rows)) return null;
  const saved: DiscoveredCamera[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const mac = typeof item.mac === "string" ? item.mac.trim().toLowerCase() : "";
    const ip = typeof item.ip === "string" ? item.ip.trim() : "";
    const recorderId = typeof item.recorderId === "string" ? item.recorderId.trim().slice(0, 80) : "";
    const channelNumber = Number.isInteger(item.channelNumber) ? Number(item.channelNumber) : null;
    if (!mac && !ip && !(recorderId && channelNumber != null)) continue;
    const existing = [...discovered.values()].find((camera) => camera.barnId === barnId && (
      (mac && camera.mac === mac)
      || (!mac && ip && camera.ip === ip)
      || (recorderId && channelNumber != null && camera.recorderId === recorderId && camera.channelNumber === channelNumber)
    ));
    const battery = batteryCamera(item);
    const camera: DiscoveredCamera = existing ?? {
      id: randomUUID(),
      barnId,
      ip,
      mac,
      model: "",
      manufacturer: "",
      rtspOk: false,
      onvifOk: false,
      needsCredentials: false,
      addedCameraId: null,
      seenAt: new Date().toISOString(),
      recorderId: null,
      channelNumber: null,
      battery: false,
      foalWatchSuitable: true,
      deviceId,
    };
    camera.ip = ip || camera.ip;
    camera.mac = mac || camera.mac;
    camera.model = typeof item.model === "string" ? item.model.slice(0, 80) : camera.model;
    camera.manufacturer = typeof item.manufacturer === "string" ? item.manufacturer.slice(0, 80) : camera.manufacturer;
    camera.rtspOk = item.rtspOk === true;
    camera.onvifOk = item.onvifOk === true;
    camera.needsCredentials = item.needsCredentials === true;
    camera.recorderId = recorderId || camera.recorderId;
    camera.channelNumber = channelNumber ?? camera.channelNumber;
    camera.battery = battery;
    camera.foalWatchSuitable = !battery;
    camera.deviceId = deviceId || camera.deviceId;
    camera.seenAt = new Date().toISOString();
    discovered.set(camera.id, camera);
    if (barnWatchSelfServeOn()) await persistDiscovered(camera);
    saved.push(camera);
  }
  return saved.map(publicDiscovered);
}

function publicDiscovered(camera: DiscoveredCamera) {
  return {
    id: camera.id,
    ip: camera.ip,
    mac: camera.mac,
    model: camera.model,
    manufacturer: camera.manufacturer,
    rtspOk: camera.rtspOk,
    onvifOk: camera.onvifOk,
    needsCredentials: camera.needsCredentials,
    added: Boolean(camera.addedCameraId),
    addedCameraId: camera.addedCameraId,
    seenAt: camera.seenAt,
    recorderId: camera.recorderId,
    channelNumber: camera.channelNumber,
    battery: camera.battery,
    foalWatchSuitable: camera.foalWatchSuitable,
  };
}

export function listDiscovered(barnId: string) {
  return [...discovered.values()].filter((camera) => camera.barnId === barnId).map(publicDiscovered);
}

export function discoveredById(barnId: string, id: string) {
  const camera = discovered.get(id);
  return camera && camera.barnId === barnId ? camera : null;
}

function cameraIdFor(found: DiscoveredCamera) {
  const fromMac = found.mac.replace(/[^a-z0-9]/g, "").slice(-12);
  const fromRecorder = found.recorderId && found.channelNumber != null
    ? `${found.recorderId}-ch${found.channelNumber}`.toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 64)
    : "";
  const id = fromMac ? `cam-${fromMac}` : fromRecorder || `cam-${found.id.slice(0, 8)}`;
  return CAMERA_ID.test(id) ? id : `cam-${found.id.slice(0, 8)}`;
}

export function liveCameraCount(envCount: number) {
  return envCount + liveAdded().filter((camera) => camera.status === "live").length;
}

export function capacitySnapshot(barnId: string, envCountAll: number) {
  const max = barnWatchMaxStreams();
  const used = liveCameraCount(envCountAll);
  return {
    barnId,
    maxStreams: max,
    usedStreams: used,
    remaining: max == null ? null : Math.max(0, max - used),
    pending: liveAdded().filter((camera) => camera.barnId === barnId && camera.status === "pending_capacity").map((camera) => ({
      id: camera.id,
      name: camera.name,
      status: camera.status,
    })),
    notices: [...notices.values()].filter((notice) => notice.barnId === barnId),
  };
}

export async function addDiscoveredCamera(input: {
  barnId: string;
  discoveredId: string;
  name: string;
  username?: string;
  password?: string;
  mode?: string;
  envCameraCount?: number;
}) {
  await hydrateBarnWatchDevices();
  const found = discoveredById(input.barnId, input.discoveredId);
  if (!found) return null;
  const requested = input.mode === "foaling" || input.mode === "security" || input.mode === "vet_alert" ? input.mode : "watch";
  if (barnWatchSelfServeOn() && requested === "foaling" && !found.foalWatchSuitable) {
    return { error: "battery_unsuitable" as const };
  }
  const id = cameraIdFor(found);
  const max = barnWatchSelfServeOn() ? barnWatchMaxStreams() : null;
  const used = liveCameraCount(input.envCameraCount ?? 0);
  const pending = Boolean(max != null && used >= max);
  const camera: AddedCamera = {
    id,
    barnId: input.barnId,
    name: input.name.trim().slice(0, 80) || found.model || "Camera",
    discoveredId: found.id,
    usernameEnc: !barnWatchSelfServeOn() && input.username ? encryptSecret(input.username) : null,
    passwordEnc: !barnWatchSelfServeOn() && input.password ? encryptSecret(input.password) : null,
    mode: barnWatchSelfServeOn() ? requested : (requested === "watch" && !input.mode ? "watch" : requested),
    status: pending ? "pending_capacity" : "live",
    recorderId: found.recorderId,
    channelNumber: found.channelNumber,
    model: found.model || null,
    battery: found.battery,
    streamSource: "bridge",
    bridgeDeviceId: found.deviceId,
    streamName: id,
    removedAt: null,
  };
  added.set(addedKey(input.barnId, id), camera);
  found.addedCameraId = id;
  if (barnWatchSelfServeOn()) {
    await persistDiscovered(found);
    await persistAdded(camera);
    if (pending) {
      const notice: CapacityNotice = {
        id: randomUUID(),
        barnId: input.barnId,
        cameraId: id,
        message: "This camera is waiting because this server is at its camera limit. Stayblz did not add capacity or change billing.",
        createdAt: new Date().toISOString(),
      };
      notices.set(notice.id, notice);
      await persistNotice(notice);
    }
  }
  return { id: camera.id, name: camera.name, mode: camera.mode, status: camera.status };
}

export function addedCamerasForBarn(barnId: string) {
  return liveAdded().filter((camera) => camera.barnId === barnId);
}

export async function renameAddedCamera(barnId: string, cameraId: string, name: string) {
  await hydrateBarnWatchDevices();
  const camera = addedCameraMeta(barnId, cameraId);
  if (!camera) return null;
  camera.name = name.trim().slice(0, 80) || camera.name;
  if (barnWatchSelfServeOn()) await persistAdded(camera);
  return { id: camera.id, name: camera.name };
}

export async function removeAddedCamera(barnId: string, cameraId: string) {
  await hydrateBarnWatchDevices();
  const camera = added.get(addedKey(barnId, cameraId));
  if (!camera || camera.removedAt) return null;
  camera.removedAt = new Date().toISOString();
  camera.status = "live";
  if (camera.discoveredId) {
    const found = discovered.get(camera.discoveredId);
    if (found && found.addedCameraId === camera.id) found.addedCameraId = null;
    if (found && barnWatchSelfServeOn()) await persistDiscovered(found);
  }
  if (barnWatchSelfServeOn()) await persistAdded(camera);
  return { id: camera.id, removed: true };
}

export async function revokeDevice(barnId: string, deviceId: string, revokedBy: string | null) {
  await hydrateBarnWatchDevices();
  const device = devices.get(deviceId);
  if (!device || device.barnId !== barnId || device.revokedAt) return null;
  device.revokedAt = new Date().toISOString();
  if (barnWatchSelfServeOn() && (await barnWatchDeviceTablesReady())) {
    const { error } = await supabase.from("barn_watch_devices").update({
      revoked_at: device.revokedAt,
      revoked_by: revokedBy,
    }).eq("id", device.id).eq("stable_id", barnId);
    if (error) throw error;
  }
  return { id: device.id, revoked: true };
}

export function deviceCameraSecrets(barnId: string) {
  return addedCamerasForBarn(barnId).map((camera) => {
    const found = discovered.get(camera.discoveredId);
    if (barnWatchSelfServeOn()) {
      return {
        id: camera.id,
        name: camera.name,
        recorderId: camera.recorderId,
        channelNumber: camera.channelNumber,
        model: camera.model,
        battery: camera.battery,
        streamSource: camera.streamSource,
        streamName: camera.streamName,
        status: camera.status,
        ip: found?.ip ?? null,
        mac: found?.mac ?? null,
      };
    }
    return {
      id: camera.id,
      name: camera.name,
      ip: found?.ip ?? null,
      mac: found?.mac ?? null,
      username: decryptSecret(camera.usernameEnc),
      password: decryptSecret(camera.passwordEnc),
    };
  });
}

export function expirePairingCodeForTest(code: string) {
  if (process.env.NODE_ENV !== "test") return;
  const hash = barnWatchSelfServeOn() ? hashPairingCode(code) : code;
  const row = codes.get(hash) ?? codes.get(code);
  if (row) row.expiresAt = Date.now() - 1;
}
