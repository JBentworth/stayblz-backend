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

function runFfmpeg(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}`))));
  });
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
