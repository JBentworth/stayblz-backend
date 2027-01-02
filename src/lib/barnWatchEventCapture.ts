/**
 * Fallback Barn Watch event frames. Used only when the watcher did not send a JPEG.
 * Capture never delays alert delivery and never fetches a device-supplied URL.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cameraForBarn, fetchUpstream, type BarnWatchEvent } from "./barnWatch";
import { BARN_WATCH_SNAPSHOT_MAX_BYTES, cachedSnapshot } from "./barnWatchCache";
import { SNAPSHOT_MAX_BYTES } from "./barnWatchIngest";
import { memoryHasEventSnapshot, persistCapturedEventSnapshot } from "./barnWatchFeedback";
import { resolveFfmpeg, runCommand } from "./workoutTranscode";

export const BARN_WATCH_CAPTURE_TIMEOUT_MS = 4_000;
export const BARN_WATCH_CAPTURE_MAX_AGE_MS = 60_000;
export const BARN_WATCH_CAPTURE_CONCURRENCY = 2;
const OFFLINE_EVENT_TYPES = new Set(["no_video", "foal_watch_offline"]);

let active = 0;
const waiting: Array<() => void> = [];
const inflight = new Set<Promise<void>>();
let captureCount = 0;
let skipCount = 0;

export function resetBarnWatchEventCapture() {
  captureCount = 0;
  skipCount = 0;
}

export function barnWatchEventCaptureStats() {
  return { captureCount, skipCount, active, queued: waiting.length };
}

export async function waitForBarnWatchEventCaptures() {
  while (inflight.size) {
    await Promise.all([...inflight]);
  }
}

function isJpeg(body: Buffer) {
  return body.length >= 2 && body[0] === 0xff && body[1] === 0xd8;
}

function eventAgeMs(event: BarnWatchEvent, now = Date.now()) {
  const at = Date.parse(event.at || event.receivedAt);
  if (!Number.isFinite(at)) return Number.POSITIVE_INFINITY;
  return now - at;
}

export function shouldCaptureBarnWatchEvent(input: {
  event: BarnWatchEvent;
  duplicate?: boolean;
  hasWatcherJpeg?: boolean;
}) {
  if (input.duplicate) return false;
  if (input.hasWatcherJpeg) return false;
  if (OFFLINE_EVENT_TYPES.has(input.event.type)) return false;
  if (eventAgeMs(input.event) > BARN_WATCH_CAPTURE_MAX_AGE_MS) return false;
  const camera = cameraForBarn(input.event.barnId, input.event.cameraId);
  if (!camera || camera.isTest || !camera.snapshotUrl) return false;
  return true;
}

async function downscaleJpeg(jpeg: Buffer) {
  if (jpeg.length <= SNAPSHOT_MAX_BYTES) return jpeg;
  const dir = await mkdtemp(path.join(tmpdir(), "stayblz-watch-snap-"));
  const input = path.join(dir, "in.jpg");
  const output = path.join(dir, "out.jpg");
  try {
    await writeFile(input, jpeg);
    await runCommand(resolveFfmpeg().path, [
      "-y",
      "-i", input,
      "-vf", "scale='min(1280,iw)':-2",
      "-q:v", "5",
      output,
    ], 4_000);
    const scaled = await readFile(output);
    if (!isJpeg(scaled) || scaled.length > SNAPSHOT_MAX_BYTES) return null;
    return scaled;
  } catch (error) {
    console.error("[barn-watch] snapshot downscale skipped", error instanceof Error ? error.message : error);
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function readJpegBody(body: Buffer) {
  if (!isJpeg(body)) return null;
  return downscaleJpeg(body);
}

async function grabCachedFrame(barnId: string, cameraId: string) {
  const camera = cameraForBarn(barnId, cameraId);
  if (!camera?.snapshotUrl || camera.isTest) return null;
  const cached = await Promise.race([
    cachedSnapshot(barnId, camera),
    new Promise<null>((resolve) => {
      setTimeout(() => resolve(null), BARN_WATCH_CAPTURE_TIMEOUT_MS);
    }),
  ]);
  if (!cached || cached.status < 200 || cached.status >= 300) return null;
  return readJpegBody(cached.body);
}

async function grabUpstreamFrame(barnId: string, cameraId: string) {
  const camera = cameraForBarn(barnId, cameraId);
  if (!camera?.snapshotUrl || camera.isTest) return null;
  const response = await fetchUpstream(camera, new URL(camera.snapshotUrl), BARN_WATCH_CAPTURE_TIMEOUT_MS);
  if (!response.ok) return null;
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > BARN_WATCH_SNAPSHOT_MAX_BYTES) return null;
  return readJpegBody(body);
}

async function grabFrame(barnId: string, cameraId: string, retry: boolean) {
  try {
    if (!retry) return await grabCachedFrame(barnId, cameraId);
    return await grabUpstreamFrame(barnId, cameraId);
  } catch {
    return null;
  }
}

async function captureOnce(event: BarnWatchEvent) {
  if (memoryHasEventSnapshot(event.barnId, event.id)) return;
  let jpeg = await grabFrame(event.barnId, event.cameraId, false);
  if (!jpeg) jpeg = await grabFrame(event.barnId, event.cameraId, true);
  if (!jpeg) return;
  if (memoryHasEventSnapshot(event.barnId, event.id)) return;
  await persistCapturedEventSnapshot(event, jpeg);
  captureCount += 1;
}

async function withSlot(work: () => Promise<void>) {
  if (active >= BARN_WATCH_CAPTURE_CONCURRENCY) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  active += 1;
  try {
    await work();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

export function scheduleBarnWatchEventCapture(input: {
  event: BarnWatchEvent;
  duplicate?: boolean;
  hasWatcherJpeg?: boolean;
}) {
  if (!shouldCaptureBarnWatchEvent(input)) {
    skipCount += 1;
    return;
  }
  const work = withSlot(() => captureOnce(input.event)).catch((error) => {
    console.error("[barn-watch] event snapshot capture failed", error instanceof Error ? error.message : error);
  });
  inflight.add(work);
  void work.finally(() => inflight.delete(work));
}
