/**
 * Barn View secrets: HMAC bridge/upload tokens, encrypted RTSP paths, and
 * 15-minute HMAC playback tokens bound to user_id + camera_id.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const PLAYBACK_TTL_SEC = 900;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function secretMaterial() {
  const configured =
    (process.env.BARN_VIEW_PLAYBACK_SECRET ?? "").trim() ||
    (process.env.BARN_VIEW_RTSP_KEY ?? "").trim() ||
    (process.env.SUPABASE_SECRET_KEY ?? "").trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === "production" || process.env.RENDER === "true") {
    throw new Error("Barn View signing secret is not configured.");
  }
  return "stayblz-barn-view-dev-only";
}

function keyBytes() {
  return createHash("sha256").update(secretMaterial()).digest();
}

export function hashBridgeToken(token: string) {
  return createHmac("sha256", keyBytes()).update(`barn-bridge:${token}`).digest("hex");
}

export function hashUploadToken(token: string) {
  return createHmac("sha256", keyBytes()).update(`barn-upload:${token}`).digest("hex");
}

export function newBridgeToken() {
  return randomBytes(32).toString("hex");
}

export function newUploadToken() {
  return randomBytes(24).toString("hex");
}

export function newPairingCode() {
  let out = "";
  for (let i = 0; i < 8; i++) out += PAIRING_ALPHABET[randomInt(0, PAIRING_ALPHABET.length)];
  return out;
}

export function newStreamKey() {
  return randomBytes(16).toString("hex");
}

export function tokensEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function encryptRtspPath(plain: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptRtspPath(payload: string | null | undefined) {
  if (!payload || typeof payload !== "string") return null;
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  try {
    const iv = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const encrypted = Buffer.from(parts[3]!, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function signPlaybackToken(userId: string, cameraId: string, now = Date.now()) {
  const exp = Math.floor(now / 1000) + PLAYBACK_TTL_SEC;
  const body = `${userId}.${cameraId}.${exp}`;
  const sig = createHmac("sha256", keyBytes()).update(body).digest("base64url");
  return { token: `v1.${body}.${sig}`, expiresAt: new Date(exp * 1000).toISOString(), exp };
}

export function verifyPlaybackToken(token: string, now = Date.now()) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const userId = parts[1]!;
  const cameraId = parts[2]!;
  const exp = Number(parts[3]);
  const sig = parts[4]!;
  if (!userId || !cameraId || !Number.isInteger(exp)) return null;
  if (exp * 1000 < now) return null;
  const body = `${userId}.${cameraId}.${exp}`;
  const expected = createHmac("sha256", keyBytes()).update(body).digest("base64url");
  if (!tokensEqual(sig, expected)) return null;
  return { userId, cameraId, exp };
}

export function hlsPlaybackUrl(streamKey: string, token: string) {
  const base = (process.env.MEDIAMTX_PUBLIC_HLS_BASE ?? "").trim().replace(/\/+$/, "");
  if (!base) return null;
  return `${base}/${encodeURIComponent(streamKey)}/index.m3u8?token=${encodeURIComponent(token)}`;
}

export function mediamtxPublishBase() {
  return (process.env.MEDIAMTX_RTSP_PUBLISH_BASE ?? "").trim().replace(/\/+$/, "") || null;
}

export function sparePhonePath(cameraId: string, uploadToken: string) {
  return `/barn-view/spare/${cameraId}?t=${encodeURIComponent(uploadToken)}`;
}
