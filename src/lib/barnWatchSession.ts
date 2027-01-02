/**
 * One shared go2rtc HLS session per camera quality. Viewers keep a stable
 * client session id while the proxy reopens upstream if go2rtc drops it.
 */
import {
  BARN_WATCH_PLAYLIST_MAX_BYTES,
  BARN_WATCH_PLAYLIST_TIMEOUT_MS,
  cameraForBarn,
  cameraQualityUrl,
  fetchUpstream,
  type BarnWatchCameraConfig,
  type BarnWatchQuality,
} from "./barnWatch";

const VIEWER_IDLE_MS = 15_000;
const KEEPALIVE_MS = 2_000;
const START_RETRY_MS = 3_000;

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
  discontinuity: boolean;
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

export function resetBarnWatchSessions() {
  sessions.clear();
  opening.clear();
  masterOpens = 0;
}

export function barnWatchMasterOpens() {
  return masterOpens;
}

export function noteBarnWatchViewer(barnId: string, cameraId: string, quality: BarnWatchQuality) {
  const current = sessions.get(sessionKey(barnId, cameraId, quality));
  if (current) current.lastViewerAt = Date.now();
}

function firstMediaUri(playlist: string) {
  for (const raw of playlist.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    return line;
  }
  return "";
}

async function readPlaylist(camera: BarnWatchCameraConfig, url: URL) {
  const response = await fetchUpstream(camera, url, BARN_WATCH_PLAYLIST_TIMEOUT_MS);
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
): Promise<CameraSession | null> {
  const source = cameraQualityUrl(camera, quality);
  if (!source) return null;
  masterOpens += 1;
  const master = await readPlaylist(camera, new URL(source));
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
    discontinuity: Boolean(previous),
  };
  sessions.set(key, next);
  startKeepalive();
  return next;
}

async function sessionAlive(camera: BarnWatchCameraConfig, session: CameraSession) {
  try {
    const playlist = await readPlaylist(camera, new URL(session.mediaUrl));
    return playlist.status >= 200 && playlist.status < 300 && playlist.text.includes("#EXTM3U");
  } catch {
    return false;
  }
}

export async function ensureBarnWatchSession(
  barnId: string,
  camera: BarnWatchCameraConfig,
  quality: BarnWatchQuality,
  clientId?: string | null,
) {
  const key = sessionKey(barnId, camera.id, quality);
  const pending = opening.get(key);
  if (pending) return pending;
  const work = (async () => {
    const live = sessions.get(key);
    if (live && (await sessionAlive(camera, live))) {
      live.lastViewerAt = Date.now();
      return live;
    }
    return openSession(barnId, camera, quality, live?.clientId || clientId || undefined);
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

/** Keep the client media sequence moving forward and mark a discontinuity after a reopen. */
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
  let sequence = upstreamSequence;
  if (session.lastSequence > 0 && upstreamSequence <= session.lastSequence) {
    sequence = session.lastSequence + 1;
  }
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let wroteSequence = false;
  let wroteDiscontinuity = false;
  for (const line of lines) {
    if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line.trim())) {
      out.push(`#EXT-X-MEDIA-SEQUENCE:${sequence}`);
      wroteSequence = true;
      continue;
    }
    if (session.discontinuity && !wroteDiscontinuity && line.trim() && !line.trim().startsWith("#")) {
      out.push("#EXT-X-DISCONTINUITY");
      wroteDiscontinuity = true;
      session.discontinuity = false;
    }
    out.push(line);
  }
  if (!wroteSequence) {
    const header = out.findIndex((line) => line.trim() === "#EXTM3U");
    out.splice(header + 1, 0, `#EXT-X-MEDIA-SEQUENCE:${sequence}`);
  }
  session.lastSequence = Math.max(session.lastSequence, sequence + Math.max(0, count - 1));
  return out.join("\n");
}

export function stabilizePlaylistIds(text: string, clientId: string | null, upstreamId: string | null) {
  if (!clientId || !upstreamId || clientId === upstreamId) return text;
  return text.split(upstreamId).join(clientId);
}

export async function retryWhileStarting<T extends { status: number }>(load: () => Promise<T>) {
  const deadline = Date.now() + START_RETRY_MS;
  let delay = 150;
  let last = await load();
  while ((last.status === 404 || last.status === 503) && Date.now() < deadline) {
    await sleep(delay);
    delay = Math.min(600, delay * 2);
    last = await load();
  }
  return last;
}

function startKeepalive() {
  if (keepaliveTimer || process.env.NODE_ENV === "test") return;
  keepaliveTimer = setInterval(() => {
    const now = Date.now();
    for (const session of sessions.values()) {
      if (now - session.lastViewerAt > VIEWER_IDLE_MS) continue;
      const camera = cameraForBarn(session.barnId, session.cameraId);
      if (camera) void warmBarnWatchSession(camera, session);
    }
  }, KEEPALIVE_MS);
  if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
}

export async function warmBarnWatchSession(camera: BarnWatchCameraConfig, session: CameraSession) {
  try {
    await readPlaylist(camera, new URL(session.mediaUrl));
  } catch {
    // The next viewer poll reopens a dead session.
  }
}
