/**
 * Barn-box pairing, discovery, and heartbeat. Device keys are stored only as hashes.
 * Camera credentials are encrypted at rest and returned only to the paired device.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PAIRING_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_ONLINE_MS = 90_000;

export type PairedDevice = {
  id: string;
  barnId: string;
  name: string;
  hwInfo: Record<string, unknown>;
  keyHash: string;
  pairedAt: string;
  lastSeenAt: string | null;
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
};

export type AddedCamera = {
  id: string;
  barnId: string;
  name: string;
  discoveredId: string;
  usernameEnc: string | null;
  passwordEnc: string | null;
};

type PairingCode = { barnId: string; code: string; expiresAt: number };

const codes = new Map<string, PairingCode>();
const devices = new Map<string, PairedDevice>();
const discovered = new Map<string, DiscoveredCamera>();
const added = new Map<string, AddedCamera>();

function secretKey() {
  const secret = (process.env.BARN_WATCH_TOKEN_SECRET || process.env.SUPABASE_SECRET_KEY || "barn-watch-test-secret").trim();
  return createHash("sha256").update(secret).digest();
}

export function hashDeviceKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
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

export function resetBarnWatchDevices() {
  codes.clear();
  devices.clear();
  discovered.clear();
  added.clear();
}

function makeCode() {
  let code = "";
  const bytes = randomBytes(6);
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return code;
}

export function createPairingCode(barnId: string) {
  for (const [code, row] of codes) {
    if (row.barnId === barnId || row.expiresAt <= Date.now()) codes.delete(code);
  }
  const code = makeCode();
  const expiresAt = Date.now() + PAIRING_TTL_MS;
  codes.set(code, { barnId, code, expiresAt });
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

export function pairDevice(input: { code: string; deviceName: string; hwInfo: unknown }) {
  const code = input.code.trim().toUpperCase();
  const row = codes.get(code);
  if (!row || row.expiresAt <= Date.now()) return null;
  codes.delete(code);
  const deviceKey = randomBytes(24).toString("hex");
  const device: PairedDevice = {
    id: randomUUID(),
    barnId: row.barnId,
    name: input.deviceName.trim().slice(0, 80) || "Barn box",
    hwInfo: input.hwInfo && typeof input.hwInfo === "object" && !Array.isArray(input.hwInfo) ? (input.hwInfo as Record<string, unknown>) : {},
    keyHash: hashDeviceKey(deviceKey),
    pairedAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
  devices.set(device.id, device);
  return { device, deviceKey };
}

export function deviceForKey(sent: string) {
  if (!sent) return null;
  const hash = hashDeviceKey(sent);
  for (const device of devices.values()) {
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
    .filter((device) => device.barnId === barnId)
    .map((device) => ({
      id: device.id,
      name: device.name,
      hwInfo: device.hwInfo,
      pairedAt: device.pairedAt,
      lastSeenAt: device.lastSeenAt,
      online: Boolean(device.lastSeenAt && now - Date.parse(device.lastSeenAt) < HEARTBEAT_ONLINE_MS),
    }));
}

export function heartbeat(sent: string, barnId?: string) {
  const device = deviceForKey(sent);
  if (!device) return null;
  if (barnId && device.barnId !== barnId) return null;
  device.lastSeenAt = new Date().toISOString();
  return device;
}

export function saveDiscovered(barnId: string, rows: unknown) {
  if (!Array.isArray(rows)) return null;
  const saved: DiscoveredCamera[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const mac = typeof item.mac === "string" ? item.mac.trim().toLowerCase() : "";
    const ip = typeof item.ip === "string" ? item.ip.trim() : "";
    if (!mac && !ip) continue;
    const existing = [...discovered.values()].find((camera) => camera.barnId === barnId && ((mac && camera.mac === mac) || (!mac && camera.ip === ip)));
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
    };
    camera.ip = ip || camera.ip;
    camera.mac = mac || camera.mac;
    camera.model = typeof item.model === "string" ? item.model.slice(0, 80) : camera.model;
    camera.manufacturer = typeof item.manufacturer === "string" ? item.manufacturer.slice(0, 80) : camera.manufacturer;
    camera.rtspOk = item.rtspOk === true;
    camera.onvifOk = item.onvifOk === true;
    camera.needsCredentials = item.needsCredentials === true;
    camera.seenAt = new Date().toISOString();
    discovered.set(camera.id, camera);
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
  };
}

export function listDiscovered(barnId: string) {
  return [...discovered.values()].filter((camera) => camera.barnId === barnId).map(publicDiscovered);
}

export function discoveredById(barnId: string, id: string) {
  const camera = discovered.get(id);
  return camera && camera.barnId === barnId ? camera : null;
}

export function addDiscoveredCamera(input: {
  barnId: string;
  discoveredId: string;
  name: string;
  username?: string;
  password?: string;
}) {
  const found = discoveredById(input.barnId, input.discoveredId);
  if (!found) return null;
  const id = `cam-${found.mac.replace(/[^a-z0-9]/g, "").slice(-12) || found.id.slice(0, 8)}`;
  const camera: AddedCamera = {
    id,
    barnId: input.barnId,
    name: input.name.trim().slice(0, 80) || found.model || "Camera",
    discoveredId: found.id,
    usernameEnc: input.username ? encryptSecret(input.username) : null,
    passwordEnc: input.password ? encryptSecret(input.password) : null,
  };
  added.set(`${input.barnId}:${id}`, camera);
  found.addedCameraId = id;
  return { id: camera.id, name: camera.name };
}

export function addedCamerasForBarn(barnId: string) {
  return [...added.values()].filter((camera) => camera.barnId === barnId);
}

export function deviceCameraSecrets(barnId: string) {
  return addedCamerasForBarn(barnId).map((camera) => {
    const found = discovered.get(camera.discoveredId);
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
