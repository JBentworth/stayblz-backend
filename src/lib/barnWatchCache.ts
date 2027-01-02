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
import { resetBarnWatchSessions } from "./barnWatchSession";

export const BARN_WATCH_SNAPSHOT_TTL_MS = 4_000;
export const BARN_WATCH_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;
const LIVE_STREAM_IDLE_MS = 15_000;
const MAIN_IDLE_MS = 30_000;
const FMP4_RETRY_MS = 4_000;
const FMP4_SEGMENT_RETRY_MS = 6_000;
const FMP4_RETRY_EVERY_MS = 250;
const INIT_SESSION_TTL_MS = 5 * 60_000;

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
const DEFAULT_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const CACHE_SWEEP_MS = 15_000;
const MEM_LOG_MS = 10 * 60_000;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let memTimer: ReturnType<typeof setInterval> | null = null;

export function barnWatchCacheMaxBytes() {
  const raw = Number(process.env.BARN_WATCH_CACHE_MAX_BYTES);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_CACHE_MAX_BYTES;
}

export function barnWatchCacheBytes() {
  let bytes = 0;
  for (const entry of cache.values()) bytes += entry.body.length;
  return bytes;
}

export function barnWatchCacheSize() {
  return cache.size;
}

function entryExpired(entry: CacheEntry, now = Date.now()) {
  return now - entry.at >= entry.ttlMs;
}

/** Drop entries whose TTL has passed. Hits already ignored them; this frees the bytes. */
export function sweepBarnWatchCache(now = Date.now()) {
  for (const [key, entry] of cache) {
    if (entryExpired(entry, now)) cache.delete(key);
  }
}

function evictOldestUntilUnderCap() {
  const maxBytes = barnWatchCacheMaxBytes();
  while (cache.size && barnWatchCacheBytes() > maxBytes) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, entry] of cache) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

function rememberCacheEntry(key: string, entry: CacheEntry) {
  sweepBarnWatchCache();
  if (entry.body.length > barnWatchCacheMaxBytes()) return;
  cache.set(key, entry);
  evictOldestUntilUnderCap();
}

function readCacheHit(key: string) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (entryExpired(hit)) {
    cache.delete(key);
    return null;
  }
  return hit;
}

export function startBarnWatchCacheSweep() {
  if (sweepTimer) return false;
  sweepTimer = setInterval(() => sweepBarnWatchCache(), CACHE_SWEEP_MS);
  if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  return true;
}

export function logBarnWatchMemory() {
  const mem = process.memoryUsage();
  console.info(
    `[mem] rss=${mem.rss} heapUsed=${mem.heapUsed} heapTotal=${mem.heapTotal} external=${mem.external} cacheBytes=${barnWatchCacheBytes()}`,
  );
}

export function startBarnWatchMemLog() {
  if (memTimer || process.env.NODE_ENV === "test") return false;
  startBarnWatchCacheSweep();
  logBarnWatchMemory();
  memTimer = setInterval(() => {
    sweepBarnWatchCache();
    logBarnWatchMemory();
  }, MEM_LOG_MS);
  if (typeof memTimer.unref === "function") memTimer.unref();
  return true;
}

export function resetBarnWatchCache() {
  cache.clear();
  inflight.clear();
  targetDuration.clear();
  liveSubs.clear();
  mainWatch.clear();
  upstreamFetches = 0;
  resetBarnWatchSessions();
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

function isInitTarget(target: URL) {
  return /(?:^|\/)init\.mp4$/i.test(target.pathname);
}

export function isFmp4Part(target: URL) {
  return isInitTarget(target) || /\.m4s$/i.test(target.pathname);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstMediaUri(playlist: string) {
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return "";
}

async function primeInit(camera: BarnWatchCameraConfig, target: URL, deadlineMs?: number) {
  const playlistUrl = new URL("playlist.m3u8", target);
  playlistUrl.search = target.search;
  const playlist = await fetchUpstream(camera, playlistUrl, boundedTimeout(BARN_WATCH_PLAYLIST_TIMEOUT_MS, deadlineMs));
  if (!playlist.ok) return;
  const text = Buffer.from(await playlist.arrayBuffer()).toString("utf8");
  const media = firstMediaUri(text);
  if (!media) return;
  const segmentUrl = new URL(media, playlistUrl);
  if (segmentUrl.origin !== target.origin) return;
  await fetchUpstream(camera, segmentUrl, boundedTimeout(BARN_WATCH_SEGMENT_TIMEOUT_MS, deadlineMs)).catch(() => undefined);
}

function boundedTimeout(timeoutMs: number, deadlineMs?: number) {
  if (!deadlineMs) return timeoutMs;
  return Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now()));
}

async function loadFmp4Part(
  camera: BarnWatchCameraConfig,
  target: URL,
  playlist: boolean,
  timeoutMs = BARN_WATCH_SEGMENT_TIMEOUT_MS,
  deadlineMs?: number,
): Promise<CacheEntry> {
  const retryMs = /\.m4s$/i.test(target.pathname) ? FMP4_SEGMENT_RETRY_MS : FMP4_RETRY_MS;
  const deadline = Math.min(Date.now() + retryMs, deadlineMs ?? Number.POSITIVE_INFINITY);
  let entry = await loadUpstream(camera, target, playlist, BARN_WATCH_SEGMENT_MAX_BYTES, boundedTimeout(timeoutMs, deadline));
  if (entry.status === 404 && isInitTarget(target) && Date.now() < deadline) {
    await primeInit(camera, target, deadline);
  }
  while (entry.status === 404 && Date.now() < deadline) {
    await sleep(FMP4_RETRY_EVERY_MS);
    if (Date.now() >= deadline) break;
    entry = await loadUpstream(camera, target, playlist, BARN_WATCH_SEGMENT_MAX_BYTES, boundedTimeout(timeoutMs, deadline));
  }
  return entry;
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
  timeoutMs?: number;
  deadlineMs?: number;
}) {
  const key = cacheKey(input.barnId, input.camera.id, input.quality, input.target.toString());
  const ttlMs = input.playlist
    ? playlistTtlMs(input.barnId, input.camera.id, input.quality)
    : segmentTtlMs(input.barnId, input.camera.id, input.quality);
  const hit = readCacheHit(key);
  if (hit) return hit;
  const pending = inflight.get(key);
  if (pending) return pending;
  const timeoutMs = boundedTimeout(
    input.timeoutMs ?? (input.playlist ? BARN_WATCH_PLAYLIST_TIMEOUT_MS : BARN_WATCH_SEGMENT_TIMEOUT_MS),
    input.deadlineMs,
  );
  const load = isFmp4Part(input.target)
    ? loadFmp4Part(input.camera, input.target, input.playlist, timeoutMs, input.deadlineMs)
    : loadUpstream(
      input.camera,
      input.target,
      input.playlist,
      input.playlist ? BARN_WATCH_PLAYLIST_MAX_BYTES : BARN_WATCH_SEGMENT_MAX_BYTES,
      timeoutMs,
    );
  const work = load.then((entry) => {
    entry.ttlMs = isInitTarget(input.target) ? INIT_SESSION_TTL_MS : ttlMs;
    if (entry.playlist && entry.status >= 200 && entry.status < 300) {
      rememberTargetDuration(input.barnId, input.camera.id, input.quality, entry.body.toString("utf8"));
      entry.ttlMs = playlistTtlMs(input.barnId, input.camera.id, input.quality);
    }
    if (entry.status >= 200 && entry.status < 300) rememberCacheEntry(key, entry);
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
  const hit = readCacheHit(key);
  if (hit) return hit;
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
    if (entry.status >= 200 && entry.status < 300) rememberCacheEntry(key, entry);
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
