import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** H.264 720p, faststart, plus a poster frame. Tests pass their own runner and never call ffmpeg. */
export function mp4Args(input: string, output: string) {
  return ["-y", "-i", input, "-vf", "scale=-2:720", "-c:v", "libx264", "-preset", "veryfast", "-movflags", "+faststart", "-c:a", "aac", "-b:a", "128k", output];
}

export function posterArgs(input: string, output: string) {
  return ["-y", "-ss", "1", "-i", input, "-frames:v", "1", output];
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
  return runCommand("ffmpeg", args, FFMPEG_MS);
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
