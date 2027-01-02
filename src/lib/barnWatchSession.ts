/**
 * One shared go2rtc HLS session per camera quality. Viewers keep a stable
 * client session id while the proxy reopens upstream if go2rtc drops it.
 */
import {
  BARN_WATCH_PLAYLIST_MAX_BYTES,
  cameraForBarn,
  cameraQualityUrl,
  fetchUpstream,
  type BarnWatchCameraConfig,
  type BarnWatchQuality,
} from "./barnWatch";

export const BARN_WATCH_SESSION_IDLE_MS = 15_000;
export const BARN_WATCH_KEEPALIVE_MS = 2_000;
export const BARN_WATCH_REQUEST_BUDGET_MS = 4_000;
export const BARN_WATCH_FETCH_TIMEOUT_MS = 1_500;
export const BARN_WATCH_SEGMENT_FETCH_TIMEOUT_MS = 6_000;
const SESSION_MAX = 64;

type CameraSession = {
  barnId: string;
  cameraId: string;
  quality: BarnWatchQuality;
  clientId: string;
  upstreamId: string;
  mediaUrl: string;
  masterText: string;
  lastViewerAt: number;
  lastSequence: number;
  sequenceOffset: number;
  offsetPending: boolean;
  pendingDiscontinuity: boolean;
  discontinuities: number[];
};

const sessions = new Map<string, CameraSession>();
const opening = new Map<string, Promise<CameraSession | null>>();
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let masterOpens = 0;

function sessionKey(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  return `${barnId}:${cameraId}:${quality}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function touchSession(key: string, session: CameraSession) {
  sessions.delete(key);
  sessions.set(key, session);
}

function capSessions() {
  while (sessions.size > SESSION_MAX) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

function stopKeepaliveIfIdle() {
  if (sessions.size === 0 && keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

export function resetBarnWatchSessions() {
  sessions.clear();
  opening.clear();
  masterOpens = 0;
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

export function barnWatchMasterOpens() {
  return masterOpens;
}

export function barnWatchSessionCount() {
  return sessions.size;
}

export function barnWatchKeepaliveActive() {
  return keepaliveTimer !== null;
}

export function barnWatchSessionUpstreamId(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  return sessions.get(sessionKey(barnId, cameraId, quality))?.upstreamId ?? null;
}

export function noteBarnWatchViewer(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  const key = sessionKey(barnId, cameraId, quality);
  const current = sessions.get(key);
  if (!current) return;
  current.lastViewerAt = Date.now();
  touchSession(key, current);
}

function firstMediaUri(playlist: string) {
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return "";
}

function fetchTimeout(deadlineMs?: number) {
  if (!deadlineMs) return BARN_WATCH_FETCH_TIMEOUT_MS;
  return Math.max(1, Math.min(BARN_WATCH_FETCH_TIMEOUT_MS, deadlineMs - Date.now()));
}

async function readPlaylist(camera: BarnWatchCameraConfig, url: URL, deadlineMs?: number) {
  const response = await fetchUpstream(camera, url, fetchTimeout(deadlineMs));
  if (!response.ok) return { status: response.status, text: "" };
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > BARN_WATCH_PLAYLIST_MAX_BYTES) return { status: 502, text: "" };
  return { status: response.status, text: body.toString("utf8") };
}

async function openSession(
  barnId: string,
  camera: BarnWatchCameraConfig,
  quality: BarnWatchQuality,
  keepClientId?: string,
  deadlineMs?: number,
): Promise<CameraSession | null> {
  const source = cameraQualityUrl(camera, quality);
  if (!source) return null;
  masterOpens += 1;
  const master = await readPlaylist(camera, new URL(source), deadlineMs);
  if (master.status < 200 || master.status >= 300 || !master.text.includes("#EXTM3U")) return null;
  const media = firstMediaUri(master.text);
  if (!media) return null;
  const mediaUrl = new URL(media, source);
  const upstreamId = mediaUrl.searchParams.get("id") || keepClientId || `local-${Date.now()}`;
  const key = sessionKey(barnId, camera.id, quality);
  const previous = sessions.get(key);
  const next: CameraSession = {
    barnId,
    cameraId: camera.id,
    quality,
    clientId: keepClientId || previous?.clientId || upstreamId,
    upstreamId,
    mediaUrl: mediaUrl.toString(),
    masterText: master.text,
    lastViewerAt: Date.now(),
    lastSequence: previous?.lastSequence ?? 0,
    sequenceOffset: previous?.sequenceOffset ?? 0,
    offsetPending: Boolean(previous),
    pendingDiscontinuity: Boolean(previous),
    discontinuities: previous?.discontinuities ? previous.discontinuities.slice() : [],
  };
  touchSession(key, next);
  capSessions();
  startKeepalive();
  return next;
}

async function sessionState(camera: BarnWatchCameraConfig, session: CameraSession, deadlineMs?: number) {
  try {
    const playlist = await readPlaylist(camera, new URL(session.mediaUrl), deadlineMs);
    if (playlist.status === 404 || playlist.status === 410) return "gone";
    if (playlist.status >= 200 && playlist.status < 300 && playlist.text.includes("#EXTM3U")) return "alive";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function ensureBarnWatchSession(
  barnId: string,
  camera: BarnWatchCameraConfig,
  quality: BarnWatchQuality,
  clientId?: string | null,
  deadlineMs?: number,
) {
  const key = sessionKey(barnId, camera.id, quality);
  const pending = opening.get(key);
  if (pending) return pending;
  const work = (async () => {
    const live = sessions.get(key);
    if (live) {
      const state = await sessionState(camera, live, deadlineMs);
      if (state !== "gone") {
        live.lastViewerAt = Date.now();
        touchSession(key, live);
        return live;
      }
    }
    return openSession(barnId, camera, quality, live?.clientId || clientId || undefined, deadlineMs);
  })().finally(() => {
    opening.delete(key);
  });
  opening.set(key, work);
  return work;
}

export function mapClientTarget(target: URL, session: CameraSession | null) {
  if (!session || !target.searchParams.has("id")) return target;
  const next = new URL(target.toString());
  // searchParams.set() rewrites a bare `mp4` flag as `mp4=`, which go2rtc rejects.
  next.search = next.search.replace(/([?&]id=)[^&]*/, `$1${encodeURIComponent(session.upstreamId)}`);
  return next;
}

export function clientSessionId(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  return sessions.get(sessionKey(barnId, cameraId, quality))?.clientId ?? null;
}

function mediaSequence(text: string) {
  const match = text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/i);
  return match ? Number(match[1]) : 0;
}

function segmentCount(text: string) {
  return text.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith("#")).length;
}

/**
 * Remap media sequence only after a reopen. The offset is fixed for that epoch,
 * so an unchanged playlist or a sliding window keeps sequence = offset + upstream.
 */
export function continueMediaPlaylist(
  barnId: string,
  cameraId: string,
  quality: BarnWatchQuality,
  text: string,
) {
  const session = sessions.get(sessionKey(barnId, cameraId, quality));
  if (!session || !/#EXTINF:/i.test(text)) return text;
  const upstreamSequence = mediaSequence(text);
  const count = segmentCount(text);
  if (session.offsetPending) {
    const nextSequence = session.lastSequence > 0 ? session.lastSequence + 1 : upstreamSequence;
    session.sequenceOffset = nextSequence - upstreamSequence;
    session.offsetPending = false;
  }
  const sequence = session.sequenceOffset + upstreamSequence;
  if (session.pendingDiscontinuity) {
    session.discontinuities.push(sequence);
    session.pendingDiscontinuity = false;
  }
  const windowEnd = sequence + Math.max(0, count - 1);
  // RFC 8216: DISCONTINUITY-SEQUENCE counts tagged segments that have left the window.
  // A tag still on the first segment does not change that segment's discontinuity number.
  const discontinuitySequence = session.discontinuities.filter((value) => value < sequence).length;
  const inWindow = session.discontinuities.some((value) => value >= sequence && value <= windowEnd);
  const lines = text.split(/\r?\n/).filter((line) => !/^#EXT-X-DISCONTINUITY-SEQUENCE:/i.test(line.trim()));
  const out: string[] = [];
  let wroteSequence = false;
  let segmentIndex = 0;
  for (const line of lines) {
    if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line.trim())) {
      out.push(`#EXT-X-MEDIA-SEQUENCE:${sequence}`);
      wroteSequence = true;
      continue;
    }
    if (line.trim() && !line.trim().startsWith("#")) {
      const segmentSequence = sequence + segmentIndex;
      const previous = out[out.length - 1]?.trim() ?? "";
      if (session.discontinuities.includes(segmentSequence) && !/^#EXT-X-DISCONTINUITY$/i.test(previous)) {
        out.push("#EXT-X-DISCONTINUITY");
      }
      segmentIndex += 1;
    }
    out.push(line);
  }
  if (!wroteSequence) {
    const header = out.findIndex((line) => line.trim() === "#EXTM3U");
    out.splice(header + 1, 0, `#EXT-X-MEDIA-SEQUENCE:${sequence}`);
  }
  if (inWindow || discontinuitySequence > 0) {
    const sequenceAt = out.findIndex((line) => /^#EXT-X-MEDIA-SEQUENCE:/i.test(line.trim()));
    out.splice(sequenceAt + 1, 0, `#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`);
  }
  const highest = count > 0 ? sequence + count - 1 : sequence;
  session.lastSequence = Math.max(session.lastSequence, highest);
  return out.join("\n");
}

export function stabilizePlaylistIds(text: string, clientId: string | null, upstreamId: string | null) {
  if (!clientId || !upstreamId || clientId === upstreamId) return text;
  return text.split(upstreamId).join(clientId);
}

export async function retryWhileStarting<T extends { status: number }>(
  load: () => Promise<T>,
  deadlineMs = Date.now() + BARN_WATCH_REQUEST_BUDGET_MS,
) {
  let delay = 150;
  let last = await load();
  while ((last.status === 404 || last.status === 503) && Date.now() + 50 < deadlineMs) {
    const wait = Math.min(delay, Math.max(0, deadlineMs - Date.now()));
    if (wait <= 0) break;
    await sleep(wait);
    delay = Math.min(600, delay * 2);
    if (Date.now() >= deadlineMs) break;
    last = await load();
  }
  return last;
}

function evictIdleSessions(now: number) {
  for (const [key, session] of sessions) {
    if (now - session.lastViewerAt > BARN_WATCH_SESSION_IDLE_MS) sessions.delete(key);
  }
}

function startKeepalive() {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(() => {
    const now = Date.now();
    evictIdleSessions(now);
    for (const session of sessions.values()) {
      const camera = cameraForBarn(session.barnId, session.cameraId);
      if (camera) void warmBarnWatchSession(camera, session);
    }
    stopKeepaliveIfIdle();
  }, BARN_WATCH_KEEPALIVE_MS);
  if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
}

export async function warmBarnWatchSession(camera: BarnWatchCameraConfig, session: { mediaUrl: string }) {
  try {
    await readPlaylist(camera, new URL(session.mediaUrl));
  } catch {
    // The next viewer poll reopens a dead session.
  }
}
