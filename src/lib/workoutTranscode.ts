import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const nodeRequire = createRequire(__filename);

/** H.264 720p, faststart, plus a poster frame. Two threads so a 1080p encode does not fill a small server. */
export function mp4Args(input: string, output: string) {
  return [
    "-y", "-i", input,
    "-vf", "scale=-2:720",
    "-c:v", "libx264", "-preset", "veryfast",
    "-threads", "2", "-filter_threads", "1",
    "-x264-params", "threads=2:lookahead-threads=1",
    "-movflags", "+faststart",
    "-c:a", "aac", "-b:a", "128k",
    output,
  ];
}

export function posterArgs(input: string, output: string) {
  return ["-y", "-threads", "2", "-ss", "1", "-i", input, "-frames:v", "1", output];
}

export type FfmpegSource = "FFMPEG_PATH" | "PATH" | "ffmpeg-static";
export type FfmpegChoice = { path: string; source: FfmpegSource };

function isExecutable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function ensureExecutable(file: string) {
  try {
    chmodSync(file, 0o755);
    return isExecutable(file);
  } catch {
    return false;
  }
}

export function whichOnPath(name: string, pathEnv: string) {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** The binary ffmpeg-static downloaded during npm install. Not FFMPEG_BIN, so our own order stays in charge. */
export function bundledFfmpeg() {
  try {
    const root = path.dirname(nodeRequire.resolve("ffmpeg-static/package.json"));
    return path.join(root, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  } catch {
    return null;
  }
}

export type FfmpegResolveOptions = {
  env?: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
  /** Pass null to pretend the package binary is absent. Omit to use the installed one. */
  staticPath?: string | null;
};

/** FFMPEG_PATH, then an executable `ffmpeg` on PATH, then the bundled binary. */
export function resolveFfmpeg(options: FfmpegResolveOptions = {}): FfmpegChoice {
  const env = options.env ?? process.env;
  const which = options.which ?? ((name: string) => whichOnPath(name, env.PATH ?? ""));
  const configured = typeof env.FFMPEG_PATH === "string" ? env.FFMPEG_PATH.trim() : "";
  if (configured && (isExecutable(configured) || ensureExecutable(configured))) {
    return { path: configured, source: "FFMPEG_PATH" };
  }
  const onPath = which("ffmpeg");
  if (onPath) return { path: onPath, source: "PATH" };
  const bundled = options.staticPath === undefined ? bundledFfmpeg() : options.staticPath;
  if (bundled) {
    if (!isExecutable(bundled)) ensureExecutable(bundled);
    return { path: bundled, source: "ffmpeg-static" };
  }
  return { path: "ffmpeg", source: "PATH" };
}

export function logFfmpeg(options?: FfmpegResolveOptions) {
  const choice = resolveFfmpeg(options);
  console.log(`ffmpeg: ${choice.source} (${choice.path})`);
  return choice;
}

export type TranscodeResult = { mp4: Buffer; poster: Buffer };

/** A missing `ffmpeg` rejects (ENOENT). A hung encode is killed so one file cannot block the ingest. */
export function runCommand(command: string, args: string[], timeoutMs: number) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "ignore" });
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`${command} timed out`));
    }, timeoutMs);
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => {
      if (code === 0) finish();
      else finish(new Error(signal ? `${command} killed (${signal})` : `${command} ${code}`));
    });
  });
}

const FFMPEG_MS = 180_000;

function runFfmpeg(args: string[]) {
  return runCommand(resolveFfmpeg().path, args, FFMPEG_MS);
}

export async function transcodeWorkout(source: Buffer, run?: (source: Buffer) => Promise<TranscodeResult>): Promise<TranscodeResult> {
  if (run) return run(source);
  const dir = await mkdtemp(path.join(tmpdir(), "stayblz-work-"));
  const input = path.join(dir, "source.bin");
  const mp4 = path.join(dir, "work.mp4");
  const poster = path.join(dir, "poster.jpg");
  try {
    await writeFile(input, source);
    await runFfmpeg(mp4Args(input, mp4));
    await runFfmpeg(posterArgs(input, poster));
    return { mp4: await readFile(mp4), poster: await readFile(poster) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
