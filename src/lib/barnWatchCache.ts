/**
 * Shared HLS and snapshot cache. The barn uploads each stream once; viewers read
 * the in-memory copy. Concurrent misses share one upstream fetch.
 */
import {
  BARN_WATCH_PLAYLIST_MAX_BYTES,
  BARN_WATCH_PLAYLIST_TIMEOUT_MS,
  BARN_WATCH_SEGMENT_MAX_BYTES,
  BARN_WATCH_SEGMENT_TIMEOUT_MS,
  fetchUpstream,
  maxSubStreams,
  type BarnWatchCameraConfig,
  type BarnWatchQuality,
} from "./barnWatch";

export const BARN_WATCH_SNAPSHOT_TTL_MS = 4_000;
export const BARN_WATCH_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
const LIVE_STREAM_IDLE_MS = 15_000;
const MAIN_IDLE_MS = 30_000;

type CacheEntry = {
  at: number;
  ttlMs: number;
  status: number;
  contentType: string;
  body: Buffer;
  playlist: boolean;
};

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<CacheEntry>>();
const targetDuration = new Map<string, number>();
const liveSubs = new Map<string, Map<string, number>>();
const mainWatch = new Map<string, number>();
let upstreamFetches = 0;

export function resetBarnWatchCache() {
  cache.clear();
  inflight.clear();
  targetDuration.clear();
  liveSubs.clear();
  mainWatch.clear();
  upstreamFetches = 0;
}

export function barnWatchUpstreamFetches() {
  return upstreamFetches;
}

function qualityKey(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  return `${barnId}:${cameraId}:${quality}`;
}

function cacheKey(barnId: string, cameraId: string, quality: BarnWatchQuality, href: string) {
  return `${qualityKey(barnId, cameraId, quality)}:${href}`;
}

function playlistTtlMs(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  const duration = targetDuration.get(qualityKey(barnId, cameraId, quality)) ?? 2;
  return Math.max(1_000, duration * 1000);
}

function segmentTtlMs(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  const duration = targetDuration.get(qualityKey(barnId, cameraId, quality)) ?? 2;
  return Math.max(2_000, duration * 2 * 1000);
}

function rememberTargetDuration(barnId: string, cameraId: string, quality: BarnWatchQuality, text: string) {
  const match = text.match(/#EXT-X-TARGETDURATION:(\d+)/i);
  if (!match) return;
  const seconds = Number(match[1]);
  if (Number.isFinite(seconds) && seconds > 0) targetDuration.set(qualityKey(barnId, cameraId, quality), seconds);
}

async function readBody(response: Response, maxBytes: number) {
  const length = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > maxBytes) {
    throw Object.assign(new Error("too_large"), { code: "too_large" });
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > maxBytes) throw Object.assign(new Error("too_large"), { code: "too_large" });
  return body;
}

async function loadUpstream(
  camera: BarnWatchCameraConfig,
  target: URL,
  playlist: boolean,
  maxBytes: number,
  timeoutMs: number,
): Promise<CacheEntry> {
  upstreamFetches += 1;
  const response = await fetchUpstream(camera, target, timeoutMs);
  const body = response.ok ? await readBody(response, maxBytes) : Buffer.alloc(0);
  return {
    at: Date.now(),
    ttlMs: 0,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body,
    playlist,
  };
}

export async function cachedCameraFetch(input: {
  barnId: string;
  camera: BarnWatchCameraConfig;
  quality: BarnWatchQuality;
  target: URL;
  playlist: boolean;
}) {
  const key = cacheKey(input.barnId, input.camera.id, input.quality, input.target.toString());
  const ttlMs = input.playlist
    ? playlistTtlMs(input.barnId, input.camera.id, input.quality)
    : segmentTtlMs(input.barnId, input.camera.id, input.quality);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttlMs) return hit;
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = loadUpstream(
    input.camera,
    input.target,
    input.playlist,
    input.playlist ? BARN_WATCH_PLAYLIST_MAX_BYTES : BARN_WATCH_SEGMENT_MAX_BYTES,
    input.playlist ? BARN_WATCH_PLAYLIST_TIMEOUT_MS : BARN_WATCH_SEGMENT_TIMEOUT_MS,
  ).then((entry) => {
    entry.ttlMs = ttlMs;
    if (entry.playlist && entry.status >= 200 && entry.status < 300) {
      rememberTargetDuration(input.barnId, input.camera.id, input.quality, entry.body.toString("utf8"));
      entry.ttlMs = playlistTtlMs(input.barnId, input.camera.id, input.quality);
    }
    if (entry.status >= 200 && entry.status < 300) cache.set(key, entry);
    return entry;
  }).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, work);
  return work;
}

export async function cachedSnapshot(barnId: string, camera: BarnWatchCameraConfig) {
  if (!camera.snapshotUrl) return null;
  const key = `${barnId}:${camera.id}:snapshot`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttlMs) return hit;
  const pending = inflight.get(key);
  if (pending) return pending;
  const work = loadUpstream(
    camera,
    new URL(camera.snapshotUrl),
    false,
    BARN_WATCH_SNAPSHOT_MAX_BYTES,
    BARN_WATCH_SEGMENT_TIMEOUT_MS,
  ).then((entry) => {
    entry.ttlMs = BARN_WATCH_SNAPSHOT_TTL_MS;
    if (entry.status >= 200 && entry.status < 300) cache.set(key, entry);
    return entry;
  }).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, work);
  return work;
}

export function noteMainWatch(barnId: string, cameraId: string) {
  mainWatch.set(`${barnId}:${cameraId}`, Date.now());
}

export function mainIsWatched(barnId: string, cameraId: string) {
  const at = mainWatch.get(`${barnId}:${cameraId}`) ?? 0;
  return Date.now() - at < MAIN_IDLE_MS;
}

export function admitSubStream(userId: string, barnId: string, cameraId: string) {
  const now = Date.now();
  const key = `${barnId}:${cameraId}`;
  const current = liveSubs.get(userId) ?? new Map<string, number>();
  for (const [camera, at] of current) {
    if (now - at > LIVE_STREAM_IDLE_MS) current.delete(camera);
  }
  if (!current.has(key) && current.size >= maxSubStreams()) {
    liveSubs.set(userId, current);
    return false;
  }
  current.set(key, now);
  liveSubs.set(userId, current);
  return true;
}

export function activeSubStreams(userId: string) {
  const now = Date.now();
  const current = liveSubs.get(userId);
  if (!current) return 0;
  for (const [camera, at] of current) {
    if (now - at > LIVE_STREAM_IDLE_MS) current.delete(camera);
  }
  return current.size;
}
