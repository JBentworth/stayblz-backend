/**
 * Bounded in-memory caches for public Marketplace reads.
 * Photo bytes stay under a hard size cap. Tests skip these unless FRESH_CACHE=on.
 */
import { createHash } from "node:crypto";
import { dropFreshPrefix } from "./freshCache";

export const PUBLIC_LISTING_CACHE = { ttlMs: 25_000, staleMs: 120_000, timeoutMs: 8_000 };
export const PUBLIC_SHARE_CACHE_MS = 90_000;
export const PHOTO_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=604800";
export const LISTING_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=120";
export const PUBLIC_SHORT_CACHE = "public, max-age=30, stale-while-revalidate=60";

const PHOTO_TTL_MS = 60_000;
const PHOTO_MAX_ITEM = 2 * 1024 * 1024;
const PHOTO_MAX_TOTAL = 25 * 1024 * 1024;
const SHARE_MAX = 200;

type PhotoEntry = {
  at: number;
  listingId: string;
  type: string;
  etag: string;
  bytes: Buffer;
};

type ShareEntry = { at: number; html: string };

const photos = new Map<string, PhotoEntry>();
const shares = new Map<string, ShareEntry>();
let photoBytes = 0;

function cacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

export function photoEtag(bytes: Buffer) {
  return `"${createHash("sha1").update(bytes).digest("hex")}"`;
}

export function etagMatches(header: unknown, etag: string) {
  if (typeof header !== "string" || !header.trim()) return false;
  return header.split(",").some((part) => {
    const token = part.trim();
    return token === "*" || token === etag || token === `W/${etag}`;
  });
}

function evictPhotos() {
  while ((photos.size > 0 && photoBytes > PHOTO_MAX_TOTAL) || photos.size > 400) {
    const oldest = photos.keys().next().value;
    if (oldest === undefined) break;
    dropPhoto(oldest);
  }
}

function dropPhoto(id: string) {
  const hit = photos.get(id);
  if (!hit) return;
  photoBytes -= hit.bytes.byteLength;
  photos.delete(id);
}

export function readPhotoCache(fileId: string): PhotoEntry | null {
  if (!cacheOn()) return null;
  const hit = photos.get(fileId);
  if (!hit) return null;
  if (Date.now() - hit.at > PHOTO_TTL_MS) {
    dropPhoto(fileId);
    return null;
  }
  photos.delete(fileId);
  photos.set(fileId, hit);
  return hit;
}

export function writePhotoCache(fileId: string, listingId: string, type: string, bytes: Buffer, etag: string) {
  if (!cacheOn()) return;
  if (bytes.byteLength > PHOTO_MAX_ITEM) return;
  dropPhoto(fileId);
  photos.set(fileId, { at: Date.now(), listingId, type, etag, bytes });
  photoBytes += bytes.byteLength;
  evictPhotos();
}

export function readShareHtml(listingId: string): string | null {
  if (!cacheOn()) return null;
  const hit = shares.get(listingId);
  if (!hit) return null;
  if (Date.now() - hit.at > PUBLIC_SHARE_CACHE_MS) {
    shares.delete(listingId);
    return null;
  }
  return hit.html;
}

export function writeShareHtml(listingId: string, html: string) {
  if (!cacheOn()) return;
  shares.set(listingId, { at: Date.now(), html });
  while (shares.size > SHARE_MAX) {
    const oldest = shares.keys().next().value;
    if (oldest === undefined) break;
    shares.delete(oldest);
  }
}

export function dropMarketplacePublicCache(listingId?: string) {
  dropFreshPrefix("marketplace:");
  dropFreshPrefix("marketplace-browse:");
  if (listingId) {
    dropFreshPrefix(`marketplace-listing:${listingId}`);
    shares.delete(listingId);
    for (const [id, entry] of photos) {
      if (entry.listingId === listingId) dropPhoto(id);
    }
    return;
  }
  dropFreshPrefix("marketplace-listing:");
  shares.clear();
  photos.clear();
  photoBytes = 0;
}

export function dropPhotoCache(fileId: string) {
  dropPhoto(fileId);
}

export function clearMarketplacePublicCache() {
  dropMarketplacePublicCache();
}
