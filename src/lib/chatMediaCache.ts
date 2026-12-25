/**
 * Short in-memory caches for Stayblz Chat photos and profile pictures.
 * Bytes stay under a hard size cap. Tests skip these unless FRESH_CACHE=on.
 */
import { createHash } from "node:crypto";

const PHOTO_TTL_MS = 60_000;
const PHOTO_MAX_ITEM = 2 * 1024 * 1024;
const PHOTO_MAX_TOTAL = 25 * 1024 * 1024;
const LOOKUP_TTL_MS = 15_000;
const CHAT_TTL_MS = 5_000;

type PhotoEntry = {
  at: number;
  type: string;
  etag: string;
  bytes: Buffer;
};

type ChatEntry = { at: number; chat: unknown };

const photos = new Map<string, PhotoEntry>();
const chats = new Map<string, ChatEntry>();
const lookups = new Map<string, { at: number; value: Record<string, string> }>();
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

function dropPhoto(key: string) {
  const hit = photos.get(key);
  if (!hit) return;
  photoBytes -= hit.bytes.byteLength;
  photos.delete(key);
}

export function readMediaCache(key: string): PhotoEntry | null {
  if (!cacheOn()) return null;
  const hit = photos.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > PHOTO_TTL_MS) {
    dropPhoto(key);
    return null;
  }
  photos.delete(key);
  photos.set(key, hit);
  return hit;
}

export function writeMediaCache(key: string, type: string, bytes: Buffer, etag: string) {
  if (!cacheOn()) return;
  if (bytes.byteLength > PHOTO_MAX_ITEM) return;
  dropPhoto(key);
  photos.set(key, { at: Date.now(), type, etag, bytes });
  photoBytes += bytes.byteLength;
  evictPhotos();
}

export function dropMediaCache(prefix: string) {
  for (const key of [...photos.keys()]) if (key.startsWith(prefix)) dropPhoto(key);
}

export function readChatCache(key: string): unknown | null {
  if (!cacheOn()) return null;
  const hit = chats.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CHAT_TTL_MS) {
    chats.delete(key);
    return null;
  }
  return hit.chat;
}

export function writeChatCache(key: string, chat: unknown) {
  if (!cacheOn() || chat == null) return;
  chats.set(key, { at: Date.now(), chat });
  while (chats.size > 500) chats.delete(chats.keys().next().value!);
}

export function dropChatCache(prefix: string) {
  for (const key of [...chats.keys()]) if (key.startsWith(prefix)) chats.delete(key);
}

export function readLookupCache(key: string): Record<string, string> | null {
  if (!cacheOn()) return null;
  const hit = lookups.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > LOOKUP_TTL_MS) {
    lookups.delete(key);
    return null;
  }
  return hit.value;
}

export function writeLookupCache(key: string, value: Record<string, string>) {
  if (!cacheOn()) return;
  lookups.set(key, { at: Date.now(), value });
  while (lookups.size > 400) lookups.delete(lookups.keys().next().value!);
}

export function dropLookupCache() {
  lookups.clear();
}

export function clearChatMediaCache() {
  photos.clear();
  photoBytes = 0;
  chats.clear();
  lookups.clear();
}
