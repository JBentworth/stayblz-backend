import { randomUUID } from "node:crypto";
import { communityStorage, IMAGE_TYPES } from "./communityStorage";
import { clip, nullableClip, MAX_ULTRASOUND_BYTES } from "./repro";

export const UDDER_STAGES = ["flat", "filling", "full", "waxing_dripping"] as const;
export type UdderStage = (typeof UDDER_STAGES)[number];
export const LOCATION_STATUSES = ["outside_pasture", "barn_paddock", "foaling_stall"] as const;
export type LocationStatus = (typeof LOCATION_STATUSES)[number];
export const URGENCY_LEVELS = ["normal", "watch", "bring_inside", "imminent"] as const;
export type UrgencyLevel = (typeof URGENCY_LEVELS)[number];
export const ALERT_LEVELS = ["bring_inside", "imminent", "missing_checkin", "ok"] as const;
export type AlertLevel = (typeof ALERT_LEVELS)[number];

export const FOALING_WATCH_PHOTO_PREFIX = "/api/workspace/reproduction/foaling-watch/photos/";
export const MAX_FOALING_PHOTO_BYTES = MAX_ULTRASOUND_BYTES;
export const DEFAULT_FOALING_WATCH_WINDOW_DAYS = 14;

const PHOTO_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

export function utcToday(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function addUtcDays(day: string, days: number) {
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return day;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

export function daysUntilFoaling(expected: unknown, today = utcToday()) {
  if (typeof expected !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(expected)) return null;
  const due = Date.parse(`${expected.slice(0, 10)}T00:00:00.000Z`);
  const start = Date.parse(`${today}T00:00:00.000Z`);
  if (!Number.isFinite(due) || !Number.isFinite(start)) return null;
  return Math.round((due - start) / 86_400_000);
}

export function computeUrgencyLevel(input: {
  udderStage: UdderStage;
  milkDripping: boolean;
  locationStatus: LocationStatus;
  daysUntilFoaling: number | null;
  tailheadRelaxed: boolean;
  restlessOrSweating: boolean;
}): UrgencyLevel {
  const waxing = input.udderStage === "waxing_dripping" || input.milkDripping;
  const close = input.daysUntilFoaling != null && input.daysUntilFoaling <= 3;
  if ((waxing || close) && input.locationStatus === "outside_pasture") return "bring_inside";
  if (waxing) return "imminent";
  if (input.udderStage === "full" || input.tailheadRelaxed || input.restlessOrSweating) return "watch";
  return "normal";
}

export function computeAlertLevel(input: {
  checkedInToday: boolean;
  latestUrgency: string | null | undefined;
}): AlertLevel {
  if (input.latestUrgency === "bring_inside") return "bring_inside";
  if (input.latestUrgency === "imminent") return "imminent";
  if (!input.checkedInToday) return "missing_checkin";
  return "ok";
}

const ALERT_RANK: Record<AlertLevel, number> = {
  bring_inside: 0,
  imminent: 1,
  missing_checkin: 2,
  ok: 3,
};

export function compareFoalingWatchItems(
  a: { alertLevel: AlertLevel; daysUntilFoaling: number | null },
  b: { alertLevel: AlertLevel; daysUntilFoaling: number | null },
) {
  const rank = ALERT_RANK[a.alertLevel] - ALERT_RANK[b.alertLevel];
  if (rank !== 0) return rank;
  const left = a.daysUntilFoaling ?? 9999;
  const right = b.daysUntilFoaling ?? 9999;
  return left - right;
}

export function photoApiUrl(fileName: string) {
  return `${FOALING_WATCH_PHOTO_PREFIX}${fileName}`;
}

export function photoFileName(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const fromUrl = text.includes("/") ? text.slice(text.lastIndexOf("/") + 1) : text;
  return PHOTO_FILE.test(fromUrl) ? fromUrl.toLowerCase() : null;
}

export function photoStoragePath(stableId: string, fileName: string) {
  return `repro/${stableId}/foaling-watch/${fileName}`;
}

export function storedPhotoUrl(value: unknown) {
  const file = photoFileName(value);
  return file ? photoApiUrl(file) : nullableClip(value, 500);
}

export function mareWatchOut(row: Record<string, unknown>) {
  return {
    collarNumber: nullableClip(row.collar_number, 40),
    marePhotoUrl: storedPhotoUrl(row.mare_photo_url),
    foalingWatchActive: row.foaling_watch_active === true,
  };
}

export function checkinOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    stableId: row.stable_id,
    reproMareId: row.repro_mare_id,
    pregnancyId: row.pregnancy_id ?? null,
    bagPhotoUrl: storedPhotoUrl(row.bag_photo_url),
    marePhotoUrl: storedPhotoUrl(row.mare_photo_url),
    udderStage: row.udder_stage,
    locationStatus: row.location_status,
    tailheadRelaxed: row.tailhead_relaxed === true,
    restlessOrSweating: row.restless_or_sweating === true,
    milkDripping: row.milk_dripping === true,
    urgencyLevel: row.urgency_level,
    notes: row.notes ?? null,
    checkedInBy: row.checked_in_by ?? null,
    checkedInByName: row.checked_in_by_name ?? null,
    checkedInAt: row.checked_in_at,
    createdAt: row.created_at,
  };
}

function extFor(type: string) {
  return type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
}

const IMAGE_CHECKERS = new Map<string, (file: Buffer) => boolean>([
  ["image/jpeg", IMAGE_TYPES["image/jpeg"]],
  ["image/png", IMAGE_TYPES["image/png"]],
  ["image/webp", IMAGE_TYPES["image/webp"]],
]);

function mimeTypeOf(value: unknown) {
  if (typeof value !== "string") return null;
  const type = value.split(";")[0].trim().toLowerCase();
  return IMAGE_CHECKERS.has(type) ? type : null;
}

function looksLikeImage(bytes: Buffer, type: string) {
  switch (type) {
    case "image/jpeg":
      return IMAGE_TYPES["image/jpeg"](bytes);
    case "image/png":
      return IMAGE_TYPES["image/png"](bytes);
    case "image/webp":
      return IMAGE_TYPES["image/webp"](bytes);
    default:
      return false;
  }
}

function typeForBytes(bytes: Buffer, hinted?: unknown) {
  const hintedType = mimeTypeOf(hinted);
  if (hintedType && looksLikeImage(bytes, hintedType)) return hintedType;
  if (looksLikeImage(bytes, "image/jpeg")) return "image/jpeg";
  if (looksLikeImage(bytes, "image/png")) return "image/png";
  if (looksLikeImage(bytes, "image/webp")) return "image/webp";
  return null;
}

function asImageBuffer(value: unknown) {
  if (!Buffer.isBuffer(value) || !value.length) return null;
  return Buffer.from(value);
}

export function decodePhotoInput(value: unknown, mimeType?: unknown): { error: string } | { bytes: Buffer; type: string } | { url: string } | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return { error: "Send a JPG, PNG, or WebP photo." };
  const text = value.trim();
  if (!text) return null;
  const data = DATA_URL.exec(text);
  if (data) {
    const bytes = Buffer.from(data[2].replace(/\s+/g, ""), "base64");
    const type = typeForBytes(bytes, data[1].toLowerCase());
    if (!type) return { error: "Upload a JPG, PNG, or WebP photo." };
    if (!bytes.length || bytes.length > MAX_FOALING_PHOTO_BYTES) return { error: "That photo is too large." };
    return { bytes, type };
  }
  const file = photoFileName(text);
  if (file) return { url: photoApiUrl(file) };
  if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.replace(/\s+/g, "").length > 80) {
    const bytes = Buffer.from(text.replace(/\s+/g, ""), "base64");
    const type = typeForBytes(bytes, mimeType);
    if (!type) return { error: "Upload a JPG, PNG, or WebP photo." };
    if (!bytes.length || bytes.length > MAX_FOALING_PHOTO_BYTES) return { error: "That photo is too large." };
    return { bytes, type };
  }
  return { error: "Send a photo from this barn's Foaling Watch upload." };
}

export function decodePhotoBytes(bytes: unknown, mimeType?: unknown): { error: string } | { bytes: Buffer; type: string } {
  const copy = asImageBuffer(bytes);
  if (!copy) return { error: "That photo couldn't be read." };
  if (copy.length > MAX_FOALING_PHOTO_BYTES) return { error: "That photo is too large." };
  const type = typeForBytes(copy, mimeType);
  if (!type) return { error: "Upload a JPG, PNG, or WebP photo." };
  return { bytes: copy, type };
}

export async function storeFoalingPhoto(stableId: string, bytes: Buffer, type: string) {
  const copy = asImageBuffer(bytes);
  if (!copy) throw new Error("invalid_photo");
  const fileName = `${randomUUID()}.${extFor(type)}`;
  const path = photoStoragePath(stableId, fileName);
  await communityStorage.upload(path, copy, type);
  return { fileName, path, url: photoApiUrl(fileName), contentType: type, sizeBytes: copy.length };
}

export async function resolvePhotoField(
  stableId: string,
  value: unknown,
  mimeType?: unknown,
): Promise<{ error: string } | { url: string | null }> {
  const parsed = decodePhotoInput(value, mimeType);
  if (parsed == null) return { url: null };
  if ("error" in parsed) return parsed;
  if ("url" in parsed) return { url: parsed.url };
  try {
    const stored = await storeFoalingPhoto(stableId, parsed.bytes, parsed.type);
    return { url: stored.url };
  } catch {
    return { error: "File storage is busy. Try again in a moment." };
  }
}

export function parseWindowDays(value: unknown) {
  if (value == null || value === "") return DEFAULT_FOALING_WATCH_WINDOW_DAYS;
  const n = typeof value === "number" ? value : Number(String(value));
  if (!Number.isInteger(n) || n < 1 || n > 60) return null;
  return n;
}

export function clipCollar(value: unknown) {
  if (value == null || value === "") return null;
  const text = clip(value, 40);
  return text || null;
}

export function isUtcToday(iso: unknown, today = utcToday()) {
  return typeof iso === "string" && iso.slice(0, 10) === today;
}
