import { monitorEventLoopDelay } from "node:perf_hooks";
import type { NextFunction, Request, Response } from "express";

/**
 * How fast the API has been answering lately, for the public Status page ("is it my internet or Stayblz?").
 * Only timings are kept (no paths, people or addresses), in memory, for the last five minutes.
 * Left out, because their time says nothing about the server: requests that wait on purpose (chat, alerts and
 * call long-polls), uploads (they last as long as the sender's connection takes) and files being sent out
 * (photos, videos, downloads: they last as long as the receiver's connection takes). What is left is ordinary
 * page data: JSON answers.
 */
const WINDOW_MS = 5 * 60_000;
const MAX_SAMPLES = 2000;
const samples: { at: number; ms: number; failed: boolean }[] = [];

const UPLOAD_BYTES = 64 * 1024;
const waitsOnPurpose = (req: Request) =>
  req.path.startsWith("/api/paddock/live/") ||
  typeof req.query.wait === "string" ||
  req.path === "/api/health" ||
  req.path === "/api/status";
const isUpload = (req: Request) => Number(req.headers["content-length"] ?? 0) > UPLOAD_BYTES;

export function measureRequests(req: Request, res: Response, next: NextFunction) {
  if (!req.path.startsWith("/api/") || waitsOnPurpose(req) || isUpload(req)) return next();
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    if (!String(res.getHeader("content-type") ?? "").includes("json")) return;
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    samples.push({ at: Date.now(), ms, failed: res.statusCode >= 500 });
    if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
  });
  next();
}

// How long the server's single thread makes work wait (a busy or stuck server shows here first).
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();
const loopTimer = setInterval(() => loop.reset(), WINDOW_MS);
loopTimer.unref();

export interface ServerSpeed {
  /** Half of recent requests answered faster than this (ms); null = no requests in the last five minutes. */
  typicalMs: number | null;
  /** 95 in 100 answered faster than this. */
  slowMs: number | null;
  /** Requests measured in the window. */
  requests: number;
  /** Share of them that failed on our side (0–100). */
  errorPercent: number;
  /** Average wait before the server could start a piece of work. */
  busyMs: number;
  windowMinutes: number;
}

export function serverSpeed(now = Date.now()): ServerSpeed {
  const recent = samples.filter((s) => now - s.at <= WINDOW_MS);
  const sorted = recent.map((s) => s.ms).sort((a, b) => a - b);
  const at = (share: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]) : null);
  const mean = loop.mean / 1e6;
  return {
    typicalMs: at(0.5),
    slowMs: at(0.95),
    requests: recent.length,
    errorPercent: recent.length ? Math.round((recent.filter((s) => s.failed).length / recent.length) * 1000) / 10 : 0,
    // The timer itself wakes every 20 ms; anything above that is real waiting.
    busyMs: Number.isFinite(mean) ? Math.max(0, Math.round(mean - 20)) : 0,
    windowMinutes: WINDOW_MS / 60_000,
  };
}

/** Tests. */
export function resetServerSpeed() {
  samples.length = 0;
}
