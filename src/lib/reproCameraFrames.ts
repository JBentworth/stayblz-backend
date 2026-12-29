/**
 * Live stall-camera frame grabs. HTTP snapshots time out at 10s. RTSP/HLS uses
 * ffmpeg when it is installed. Cloud metadata addresses are refused; barn LAN
 * cameras are allowed because that is where foaling cameras live.
 */
import { spawn } from "node:child_process";
import { resolveFfmpeg } from "./workoutTranscode";
import { cameraTimeouts, withTimeout } from "./reproCameraTimeout";

export const MAX_FRAME_BYTES = 6 * 1024 * 1024;

export type FrameGrab =
  | { ok: true; bytes: Buffer; mimeType: string; source: string }
  | { ok: false; error: string; troubleshooting: string };

type Grabber = (camera: FrameCamera) => Promise<FrameGrab>;
let grabOverride: Grabber | null = null;
export function useReproCameraGrabber(next: Grabber | null) {
  grabOverride = next;
}

export type FrameCamera = {
  brand?: string | null;
  stream_protocol?: string | null;
  stream_url?: string | null;
  snapshot_url?: string | null;
};

let fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis);
export function useReproCameraFrameFetch(next: typeof fetch | null) {
  fetchImpl = next ?? globalThis.fetch.bind(globalThis);
}

function blockedHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "169.254.169.254" || host === "metadata.google.internal" || host === "metadata" || host.endsWith(".internal");
}

export function assertSafeCameraUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "That camera URL is not valid." };
  }
  if (!["http:", "https:", "rtsp:", "rtsps:"].includes(url.protocol)) {
    return { ok: false, error: "Use an RTSP, HLS, or HTTP camera URL." };
  }
  if (blockedHost(url.hostname)) return { ok: false, error: "That camera address is not allowed." };
  return { ok: true, url };
}

function asFrameBytes(value: unknown): Buffer | null {
  if (!Buffer.isBuffer(value) || !value.length) return null;
  return Buffer.from(value);
}

function sniffMime(value: unknown): string | null {
  const bytes = asFrameBytes(value);
  if (!bytes) return null;
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length > 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

function firstJpeg(value: unknown): Buffer | null {
  const bytes = asFrameBytes(value);
  if (!bytes) return null;
  const start = bytes.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
  if (start < 0) return null;
  const end = bytes.indexOf(Buffer.from([0xff, 0xd9]), start + 3);
  if (end < 0) return bytes.subarray(start);
  return bytes.subarray(start, end + 2);
}

async function fetchHttpFrame(raw: string, timeoutMs: number): Promise<FrameGrab> {
  const safe = assertSafeCameraUrl(raw);
  if (!safe.ok) return { ok: false, error: safe.error, troubleshooting: "Check the camera URL in Stayblz." };
  if (!["http:", "https:"].includes(safe.url.protocol)) {
    return { ok: false, error: "That URL is not an HTTP snapshot.", troubleshooting: "Add a snapshot URL, or let Stayblz capture a frame from the RTSP stream." };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(safe.url.toString(), { signal: controller.signal, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      const next = location ? assertSafeCameraUrl(new URL(location, safe.url).toString()) : null;
      if (!next || !next.ok) {
        return { ok: false, error: "That camera redirect is not allowed.", troubleshooting: "Point the snapshot URL at the camera itself." };
      }
      return { ok: false, error: "The camera redirected the snapshot request.", troubleshooting: "Use the final snapshot URL, not a redirect." };
    }
    if (!response.ok) {
      return {
        ok: false,
        error: `The camera answered HTTP ${response.status}.`,
        troubleshooting: "Check the camera login, IP address, and that snapshot or RTSP is turned on.",
      };
    }
    const bytes = asFrameBytes(Buffer.from(await response.arrayBuffer()));
    if (!bytes) return { ok: false, error: "The camera returned an empty frame.", troubleshooting: "Confirm the snapshot URL opens a JPEG in a browser on the barn network." };
    if (bytes.length > MAX_FRAME_BYTES) return { ok: false, error: "The camera frame is too large.", troubleshooting: "Use a snapshot or sub-stream instead of a full video download." };
    const jpeg = sniffMime(bytes) ? bytes : firstJpeg(bytes);
    const mime = jpeg ? sniffMime(jpeg) : null;
    if (!jpeg || !mime) {
      return { ok: false, error: "The camera did not return a photo.", troubleshooting: "Use a JPEG snapshot URL or an RTSP stream Stayblz can capture." };
    }
    return { ok: true, bytes: jpeg, mimeType: mime, source: "http" };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "AbortError" || /timed out/i.test(error.message));
    return {
      ok: false,
      error: timedOut ? "The camera did not answer in time." : "Stayblz could not reach that camera.",
      troubleshooting: "Confirm the camera is powered, on the same network path as the Stayblz server, and not blocked by a firewall.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function captureWithFfmpeg(raw: string, timeoutMs: number): Promise<FrameGrab> {
  const safe = assertSafeCameraUrl(raw);
  if (!safe.ok) return Promise.resolve({ ok: false, error: safe.error, troubleshooting: "Check the camera URL in Stayblz." });
  const ffmpeg = resolveFfmpeg().path;
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", raw, "-frames:v", "1", "-f", "image2", "pipe:1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: FrameGrab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        ok: false,
        error: "The camera stream did not return a frame in time.",
        troubleshooting: "Check the RTSP URL, camera login, and that the barn camera is online.",
      });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) {
        child.kill("SIGKILL");
        finish({ ok: false, error: "The camera frame is too large.", troubleshooting: "Use the camera sub-stream for overnight watch." });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => {
      finish({
        ok: false,
        error: "ffmpeg is not available to capture this stream.",
        troubleshooting: "Add an HTTP snapshot URL for this camera, or install ffmpeg on the Stayblz server.",
      });
    });
    child.on("close", (code) => {
      const bytes = asFrameBytes(Buffer.concat(chunks));
      const mime = bytes ? sniffMime(bytes) : null;
      if (code === 0 && bytes && mime) finish({ ok: true, bytes, mimeType: mime, source: "ffmpeg" });
      else {
        finish({
          ok: false,
          error: "Stayblz could not capture a frame from the stream.",
          troubleshooting: "Check the RTSP or HLS URL, username, and password, then test the connection again.",
        });
      }
    });
  });
}

export async function grabCameraFrame(camera: FrameCamera): Promise<FrameGrab> {
  const timeoutMs = cameraTimeouts().frameTimeoutMs;
  const run = async (): Promise<FrameGrab> => {
    if (grabOverride) return grabOverride(camera);
    if ((camera.brand === "spare_phone" || camera.stream_protocol === "device_upload") && !camera.snapshot_url && !camera.stream_url) {
      return {
        ok: false,
        error: "This spare-phone stall cam uploads frames from Stayblz.",
        troubleshooting: "Open the stall camera on the mounted phone and send a frame, or wait for the next upload.",
      };
    }
    if (camera.snapshot_url) {
      const snap = await fetchHttpFrame(camera.snapshot_url, timeoutMs);
      if (snap.ok) return snap;
      if (!camera.stream_url) return snap;
    }
    const stream = camera.stream_url;
    if (!stream) {
      return { ok: false, error: "This camera has no stream or snapshot URL.", troubleshooting: "Add a camera URL or use spare-phone stall cam mode." };
    }
    if (/^https?:/i.test(stream) && (camera.stream_protocol === "http_snapshot" || camera.stream_protocol === "mjpeg" || camera.brand === "mjpeg_snapshot")) {
      return fetchHttpFrame(stream, timeoutMs);
    }
    if (/^https?:/i.test(stream) && camera.stream_protocol !== "hls") {
      const http = await fetchHttpFrame(stream, timeoutMs);
      if (http.ok) return http;
    }
    return captureWithFfmpeg(stream, timeoutMs);
  };
  try {
    return await withTimeout(run(), timeoutMs, "Frame grab");
  } catch {
    return {
      ok: false,
      error: "The camera did not return a frame in time.",
      troubleshooting: "The stall camera timed out. Other stalls keep watching.",
    };
  }
}

export function decodeUploadedFrame(input: { imageBase64?: unknown; mimeType?: unknown; raw?: unknown; contentType?: string | null }): FrameGrab {
  const uploaded = asFrameBytes(input.raw);
  if (uploaded) {
    const mime = sniffMime(uploaded);
    if (!mime) return { ok: false, error: "Upload a JPG, PNG, or WebP stall frame.", troubleshooting: "Send a photo from the stall camera." };
    if (uploaded.length > MAX_FRAME_BYTES) return { ok: false, error: "That frame is too large.", troubleshooting: "Send a smaller stall photo." };
    return { ok: true, bytes: uploaded, mimeType: mime, source: "upload" };
  }
  const raw = typeof input.imageBase64 === "string" ? input.imageBase64.replace(/^data:[^;]+;base64,/, "") : "";
  if (!raw) return { ok: false, error: "Send a stall frame.", troubleshooting: "Upload a photo or capture one from the camera." };
  let bytes: Buffer;
  try {
    bytes = Buffer.from(raw, "base64");
  } catch {
    return { ok: false, error: "That frame could not be read.", troubleshooting: "Send a JPG, PNG, or WebP photo." };
  }
  return decodeUploadedFrame({ raw: bytes, contentType: typeof input.mimeType === "string" ? input.mimeType : null });
}
