/**
 * iPhone-safe copies of user videos. Off unless CHAT_VIDEO_TRANSCODE is exactly "on".
 * The original stays in place until the transcode succeeds. A missing ffmpeg, a failed
 * probe, or a failed encode leaves the original and logs one line. Message send never waits.
 */
import { spawn } from "node:child_process";
import { accessSync, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { resolveFfmpeg, whichOnPath } from "./workoutTranscode";

export const PLAY_SUFFIX = ".play.mp4";

export function chatVideoTranscodeOn(env: NodeJS.ProcessEnv = process.env) {
  return (env.CHAT_VIDEO_TRANSCODE ?? "").trim().toLowerCase() === "on";
}

export function playPath(storagePath: string) {
  return storagePath.endsWith(PLAY_SUFFIX) ? storagePath : storagePath + PLAY_SUFFIX;
}

export function withPlayCopies(paths: string[]) {
  return [...new Set(paths.flatMap((storagePath) => [storagePath, playPath(storagePath)]))];
}

export function mp4FileName(name: string) {
  const base = name.replace(/\.[^.]+$/, "").trim() || "video";
  return `${base}.mp4`;
}

export type VideoProbe = {
  codec: string;
  level: number | null;
  pixFmt: string;
  width: number;
  height: number;
  fps: number | null;
  audioCodec: string | null;
  faststart: boolean;
};

export function iphoneSafe(probe: VideoProbe) {
  if (probe.codec !== "h264") return false;
  if (probe.level == null || probe.level > 42) return false;
  if (probe.pixFmt !== "yuv420p") return false;
  if (Math.max(probe.width, probe.height) > 1920) return false;
  if (!probe.faststart) return false;
  if (probe.audioCodec && probe.audioCodec !== "aac") return false;
  return true;
}

/** H.264 level_idc from the avcC box. 41 means level 4.1. */
export function levelFromAvcc(bytes: Buffer) {
  const at = bytes.indexOf(Buffer.from("avcC"));
  if (at < 0 || at + 8 > bytes.length) return null;
  const level = bytes[at + 7];
  return level > 0 ? level : null;
}

/** moov before mdat. A file with no mdat is not treated as faststart. */
export function hasFaststart(bytes: Buffer) {
  let offset = 0;
  let sawMoov = false;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
    let header = 8;
    if (size === 1) {
      if (offset + 16 > bytes.length) return false;
      const big = bytes.readBigUInt64BE(offset + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return false;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < header) return false;
    if (type === "moov") sawMoov = true;
    if (type === "mdat") return sawMoov;
    offset += size;
  }
  return false;
}

function runCapture(command: string, args: string[], timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      if (!settled) {
        settled = true;
        reject(new Error(`${path.basename(command)} timed out`));
      }
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 200_000) stdout = stdout.slice(0, 200_000);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 200_000) stderr = stderr.slice(0, 200_000);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function readLevel(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value);
    return parsed > 0 && parsed < 10 ? Math.round(parsed * 10) : parsed;
  }
  return null;
}

async function levelFromFfmpeg(file: string) {
  const result = await runCapture(resolveFfmpeg().path, ["-hide_banner", "-i", file], 30_000);
  const text = result.stderr;
  const dotted = /(?:level\s+|,\s*)(\d\.\d)\b/i.exec(text);
  if (dotted) return Math.round(Number(dotted[1]) * 10);
  const plain = /level\s+(\d{2})\b/i.exec(text);
  return plain ? Number(plain[1]) : null;
}

function resolveFfprobe() {
  const configured = (process.env.FFPROBE_PATH ?? "").trim();
  if (configured) {
    try {
      accessSync(configured);
      return configured;
    } catch {
      /* Fall through to ffprobe beside ffmpeg, then PATH. */
    }
  }
  const ffmpeg = resolveFfmpeg().path;
  const beside = path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  if (beside !== ffmpeg) {
    try {
      accessSync(beside);
      return beside;
    } catch {
      /* The bundled ffmpeg build does not ship ffprobe. */
    }
  }
  return whichOnPath("ffprobe", process.env.PATH ?? "");
}

function fpsOf(raw: string | undefined) {
  if (!raw || raw === "0/0") return null;
  const [num, den] = raw.split("/").map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return num / den;
}

export async function probeVideoFile(file: string): Promise<VideoProbe> {
  const bytes = await readFile(file);
  const ffprobe = resolveFfprobe();
  if (ffprobe) {
    const result = await runCapture(
      ffprobe,
      ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file],
      30_000,
    );
    if (result.code !== 0) throw new Error("ffprobe failed");
    const parsed = JSON.parse(result.stdout) as {
      streams?: { codec_type?: string; codec_name?: string; level?: number; pix_fmt?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string }[];
    };
    const video = (parsed.streams ?? []).find((stream) => stream.codec_type === "video");
    const audio = (parsed.streams ?? []).find((stream) => stream.codec_type === "audio");
    if (!video?.codec_name || !video.width || !video.height) throw new Error("no video stream");
    let level = readLevel(video.level);
    if (level == null) level = levelFromAvcc(bytes);
    if (level == null) level = await levelFromFfmpeg(file);
    return {
      codec: video.codec_name,
      level,
      pixFmt: video.pix_fmt ?? "",
      width: video.width,
      height: video.height,
      fps: fpsOf(video.avg_frame_rate) ?? fpsOf(video.r_frame_rate),
      audioCodec: audio?.codec_name ?? null,
      faststart: hasFaststart(bytes),
    };
  }
  const ffmpeg = resolveFfmpeg().path;
  const result = await runCapture(ffmpeg, ["-hide_banner", "-i", file], 30_000);
  const text = result.stderr;
  const video = /Video:\s*([a-zA-Z0-9_]+)[^,]*,\s*([a-zA-Z0-9_]+)[^,]*,\s*(\d+)x(\d+)/.exec(text);
  if (!video) throw new Error("ffmpeg probe failed");
  const level = /level\s+(\d+(?:\.\d+)?)/i.exec(text);
  const audio = /Audio:\s*([a-zA-Z0-9_]+)/.exec(text);
  const fps = /([\d.]+)\s+fps/.exec(text);
  const levelNumber = level ? Math.round(Number(level[1]) * (level[1].includes(".") ? 10 : 1)) : levelFromAvcc(bytes);
  return {
    codec: video[1] === "h264" ? "h264" : video[1],
    level: levelNumber,
    pixFmt: video[2],
    width: Number(video[3]),
    height: Number(video[4]),
    fps: fps ? Number(fps[1]) : null,
    audioCodec: audio?.[1] ?? null,
    faststart: hasFaststart(bytes),
  };
}

export function transcodeArgs(input: string, output: string, probe: VideoProbe) {
  const short = Math.min(probe.width, probe.height);
  const scale =
    short > 1080
      ? probe.width >= probe.height
        ? "scale=-2:1080"
        : "scale=1080:-2"
      : "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  const filters = probe.fps != null && probe.fps > 30 ? `${scale},fps=30` : scale;
  const args = [
    "-y",
    "-i",
    input,
    "-vf",
    filters,
    "-c:v",
    "libx264",
    "-profile:v",
    "main",
    "-level",
    "4.1",
    "-pix_fmt",
    "yuv420p",
    "-tag:v",
    "avc1",
    "-preset",
    "veryfast",
    "-threads",
    "2",
    "-movflags",
    "+faststart",
  ];
  if (probe.audioCodec) args.push("-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2");
  else args.push("-an");
  args.push(output);
  return args;
}

export async function transcodeToIphone(source: Buffer): Promise<{ changed: boolean; body: Buffer; before: VideoProbe; after: VideoProbe | null }> {
  const dir = await mkdtemp(path.join(tmpdir(), "stayblz-chat-video-"));
  const input = path.join(dir, "source.bin");
  try {
    await writeFile(input, source);
    return await transcodePathToIphone(input, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function transcodePathToIphone(input: string, dir: string): Promise<{ changed: boolean; body: Buffer; before: VideoProbe; after: VideoProbe | null }> {
  const output = path.join(dir, "play.mp4");
  const before = await probeVideoFile(input);
  const source = await readFile(input);
  if (iphoneSafe(before)) return { changed: false, body: source, before, after: before };
  const ffmpeg = resolveFfmpeg().path;
  const encoded = await runCapture(ffmpeg, transcodeArgs(input, output, before), 180_000);
  if (encoded.code !== 0) throw new Error("ffmpeg transcode failed");
  const body = await readFile(output);
  const after = await probeVideoFile(output);
    if (!iphoneSafe(after)) throw new Error("transcoded video is still not iPhone-safe: " + JSON.stringify(after));
  return { changed: true, body, before, after };
}

export async function writeStream(stream: Readable, dest: string, limit: number) {
  let seen = 0;
  stream.on("data", (chunk: Buffer) => {
    seen += chunk.length;
    if (seen > limit) stream.destroy(new Error("video is too large to transcode"));
  });
  await pipeline(stream, createWriteStream(dest));
}

type VideoJob = {
  label: string;
  load: (dest: string) => Promise<void>;
  save: (body: Buffer) => Promise<void>;
};

let chain: Promise<void> = Promise.resolve();

/** Runs one video at a time. Never throws to the caller. */
export function queueVideoTranscode(job: VideoJob) {
  if (!chatVideoTranscodeOn()) return;
  chain = chain.then(async () => {
    try {
      const dir = await mkdtemp(path.join(tmpdir(), "stayblz-chat-video-"));
      try {
        const input = path.join(dir, "source.bin");
        await job.load(input);
        const result = await transcodePathToIphone(input, dir);
        if (!result.changed) return;
        await job.save(result.body);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "failed";
      console.warn(`[chat-video] ${job.label}: ${message}`);
    }
  });
}

export function chatVideoJobsDone() {
  return chain;
}
