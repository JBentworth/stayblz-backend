/**
 * One process, one PostgREST pool. A horse page used to open a handful of reads, and opening a few
 * horses also asked for posts, notifications and updates. The pool answers 503 when it is full, and
 * the routes say "temporarily unavailable".
 *
 * The cap is on when `DB_REQUEST_GATE` is unset, empty, or exactly `on`. Exactly `off` turns it off.
 * Any other value, including `ON`, also leaves it off, so a typo does not silently change a server
 * that set the switch on purpose. `DB_REQUEST_GATE_LIMIT` is how many database calls may be in
 * flight (default 16, at most 64).
 *
 * A call that finds the cap full waits up to 2 seconds for a free slot, then fails. It does not sit
 * behind a call that is already hung on the 15 second abort. Reads that fail fast (502/503/504) are
 * tried once more. A read that already took 2 seconds, a timeout, and a full cap are not tried again.
 * Background jobs share a quarter of the cap so live reads, billing, and nominations keep headroom.
 * Barn Watch alert work uses a priority lane: two slots stay reserved from background jobs, the
 * lane itself is capped (6 of 16), and a tagged call waits up to 8 seconds before DatabaseBusyError.
 * When Barn Watch and other waiters are both queued, freed slots alternate. The global cap stays 16.
 * Session account reads skip this queue so a full pool cannot fail sign-in verification.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { NextFunction, Request, Response } from "express";

type Fetch = typeof globalThis.fetch;

const deadlines = new AsyncLocalStorage<number>();
const acquireWaits = new AsyncLocalStorage<number>();
const httpRequests = new AsyncLocalStorage<boolean>();
const backgroundJobs = new AsyncLocalStorage<boolean>();
const barnWatchJobs = new AsyncLocalStorage<boolean>();
const sessionReads = new AsyncLocalStorage<boolean>();
const QUEUE_MS = 2_000;
const BARN_WATCH_QUEUE_MS = 8_000;
const BARN_WATCH_RESERVED_SLOTS = 2;
const BARN_WATCH_LANE_CAP = 6;
const SLOW_MS = 2_000;

let liveHttp = 0;

/** How many HTTP requests are still open. Sibling-race warm-up waits while this is above zero. */
export function liveHttpCount() {
  return liveHttp;
}

/**
 * Background jobs share the one API thread. Wait briefly for live requests to finish
 * before starting more CPU or database work. After maxMs the job still runs.
 */
export async function waitWhileRequestsRun(maxMs = 8_000) {
  const started = Date.now();
  while (liveHttp > 0 && Date.now() - started < maxMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
}

/** Live HTTP work keeps the full PostgREST cap. Background jobs share the rest. */
export function markHttpRequest(_req: Request, res: Response, next: NextFunction) {
  liveHttp += 1;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    liveHttp = Math.max(0, liveHttp - 1);
  };
  res.on("finish", finish);
  res.on("close", finish);
  httpRequests.run(true, next);
}

/** Keep a sibling-race warm-up from taking the live request's PostgREST slots. */
export function runAsBackground<T>(work: () => Promise<T>): Promise<T> {
  return backgroundJobs.run(true, work);
}

/** Tests: treat the following database calls as a live HTTP request. */
export function runAsHttp<T>(work: () => Promise<T>): Promise<T> {
  return httpRequests.run(true, work);
}

/** Barn Watch ingest, escalation, watchdog, acknowledgement, and notification sends. */
export function runAsBarnWatch<T>(work: () => Promise<T>): Promise<T> {
  return barnWatchJobs.run(true, work);
}

/**
 * Session verification reads the account row on every signed-in request.
 * That read must not fail just because the PostgREST queue is full.
 */
export function runAsSessionRead<T>(work: () => Promise<T>): Promise<T> {
  return sessionReads.run(true, work);
}

export function liveHttpRequest() {
  return !!httpRequests.getStore() && !backgroundJobs.getStore();
}

export function barnWatchTagged() {
  return !!barnWatchJobs.getStore();
}

function reservedSlots(max: number) {
  if (max <= 0) return 0;
  return Math.min(BARN_WATCH_RESERVED_SLOTS, Math.max(0, max - 1));
}

function barnWatchLaneCap(max: number) {
  if (max <= 0) return 0;
  return Math.min(BARN_WATCH_LANE_CAP, max);
}

function backgroundLimit(max: number) {
  if (max <= 0) return 0;
  if (process.env.NODE_ENV === "test") return max;
  // A page request can start fire-and-forget work that inherits the HTTP store.
  // Background tagging wins, so that work stays on the smaller slice.
  if (backgroundJobs.getStore() && !barnWatchJobs.getStore()) {
    const shared = Math.max(2, Math.floor(max / 4));
    return Math.min(shared, Math.max(0, max - reservedSlots(max)));
  }
  if (httpRequests.getStore() && !barnWatchJobs.getStore()) return max;
  if (barnWatchJobs.getStore()) return max;
  // Background and unscoped jobs share a quarter of the pool so live reads,
  // billing, and nominations keep headroom on the single API process.
  // Two slots stay reserved so Barn Watch can still write while background is full.
  const shared = Math.max(2, Math.floor(max / 4));
  return Math.min(shared, Math.max(0, max - reservedSlots(max)));
}

export class DatabaseBusyError extends Error {
  constructor() {
    super("database_busy");
    this.name = "DatabaseBusyError";
  }
}

/** Auth and other hot checks use this so one slow query is not allowed the full 15 seconds. */
export function withDatabaseDeadline<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const cap = Date.now() + Math.max(1, ms);
  const outer = deadlines.getStore();
  return deadlines.run(outer === undefined ? cap : Math.min(outer, cap), work);
}

/** AI Fill and other optional reads skip a full pool instead of waiting the default 2 seconds. */
export function withAcquireTimeout<T>(ms: number, work: () => Promise<T>): Promise<T> {
  return acquireWaits.run(Math.max(1, ms), work);
}

function limit() {
  const raw = (process.env.DB_REQUEST_GATE ?? "").trim();
  if (raw === "off" || (raw !== "" && raw !== "on")) return 0;
  const n = Number(process.env.DB_REQUEST_GATE_LIMIT ?? 16);
  return Number.isFinite(n) && n >= 1 ? Math.min(64, Math.floor(n)) : 16;
}

let active = 0;
let barnWatchActive = 0;
let lastGranted: "barnWatch" | "other" | null = null;
const waiters: Array<{ go: () => void; http: boolean; barnWatch: boolean }> = [];

function barnWatchCanTake(globalMax: number) {
  return active < globalMax && barnWatchActive < barnWatchLaneCap(globalMax);
}

function takeWaiter() {
  const globalMax = limit();
  const barnIndex = barnWatchCanTake(globalMax) ? waiters.findIndex((waiter) => waiter.barnWatch) : -1;
  const otherIndex = waiters.findIndex((waiter) => !waiter.barnWatch && (waiter.http || backgroundLimit(globalMax) > active));
  const httpIndex = waiters.findIndex((waiter) => waiter.http && !waiter.barnWatch);
  const fallbackOther = otherIndex >= 0 ? otherIndex : waiters.findIndex((waiter) => !waiter.barnWatch);
  if (barnIndex >= 0 && fallbackOther >= 0) {
    const pickBarn = lastGranted !== "barnWatch";
    return waiters.splice(pickBarn ? barnIndex : fallbackOther, 1)[0];
  }
  if (barnIndex >= 0) return waiters.splice(barnIndex, 1)[0];
  if (httpIndex >= 0) return waiters.splice(httpIndex, 1)[0];
  if (fallbackOther >= 0) return waiters.splice(fallbackOther, 1)[0];
  return undefined;
}

function grant(barnWatch: boolean) {
  active += 1;
  if (barnWatch) barnWatchActive += 1;
  lastGranted = barnWatch ? "barnWatch" : "other";
}

function acquire(): Promise<void> {
  const globalMax = limit();
  if (globalMax <= 0) return Promise.resolve();
  const barnWatch = !!barnWatchJobs.getStore();
  const background = !!backgroundJobs.getStore() && !barnWatch;
  const http = !!httpRequests.getStore() && !background;
  const barnWatchQueued = waiters.some((waiter) => waiter.barnWatch);
  const httpQueued = waiters.some((waiter) => waiter.http && !waiter.barnWatch);
  const otherQueued = waiters.some((waiter) => !waiter.barnWatch);
  let canTake = false;
  if (barnWatch) {
    canTake = barnWatchCanTake(globalMax) && !(otherQueued && lastGranted === "barnWatch");
  } else if (http) {
    canTake = active < globalMax && !(barnWatchQueued && lastGranted !== "barnWatch" && barnWatchCanTake(globalMax));
  } else {
    const max = backgroundLimit(globalMax);
    canTake = active < max && !barnWatchQueued && !httpQueued;
  }
  if (canTake) {
    grant(barnWatch);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = {
      http,
      barnWatch,
      go: () => {
        clearTimeout(timer);
        grant(barnWatch);
        resolve();
      },
    };
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      reject(new DatabaseBusyError());
    }, acquireWaits.getStore() ?? (barnWatch ? BARN_WATCH_QUEUE_MS : QUEUE_MS));
    waiters.push(waiter);
  });
}

function release() {
  if (limit() <= 0) return;
  const barnWatch = !!barnWatchJobs.getStore();
  active = Math.max(0, active - 1);
  if (barnWatch) barnWatchActive = Math.max(0, barnWatchActive - 1);
  const next = takeWaiter();
  if (next) next.go();
}

function methodOf(input: RequestInfo | URL, init?: RequestInit) {
  const raw = init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
  return String(raw || "GET").toUpperCase();
}

function requestUrl(input: RequestInfo | URL) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  return String(input);
}

/** Sign-in checks are not PostgREST. Holding a pool slot for them starves page reads. */
function usesDatabaseGate(input: RequestInfo | URL) {
  if (sessionReads.getStore()) return false;
  return !requestUrl(input).includes("/auth/v1/");
}

const read = (method: string) => method === "GET" || method === "HEAD";

/** A 15s abort that is tried again makes one slow read take about 30s. Timeouts are not retried. */
function timedOut(error: unknown) {
  const name = (error as { name?: string } | null)?.name ?? "";
  return name === "TimeoutError" || name === "AbortError" || error instanceof DatabaseBusyError;
}

function withTimeout(init: RequestInit | undefined): RequestInit | undefined {
  const cap = deadlines.getStore();
  const budget = cap === undefined ? 15_000 : Math.max(1, cap - Date.now());
  if (init?.signal && cap === undefined) return init;
  const timeout = AbortSignal.timeout(budget);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return { ...init, signal };
}

async function once(base: Fetch, input: RequestInfo | URL, init: RequestInit | undefined) {
  if (!usesDatabaseGate(input)) return base(input, init);
  await acquire();
  try {
    return await base(input, init);
  } finally {
    release();
  }
}

/** The fetch Supabase uses. Reads that fail fast on a busy pool are tried once more. Writes are not. */
export function databaseFetch(base: Fetch): Fetch {
  return async (input, init) => {
    const method = methodOf(input, init);
    const send = () => once(base, input, withTimeout(init));
    const started = Date.now();
    try {
      const first = await send();
      if (!read(method) || (first.status !== 502 && first.status !== 503 && first.status !== 504)) return first;
      if (Date.now() - started >= SLOW_MS) return first;
      await first.body?.cancel().catch(() => undefined);
      return send();
    } catch (error) {
      if (!read(method) || timedOut(error)) throw error;
      return send();
    }
  };
}

/** Tests. */
export function resetDatabaseGate() {
  active = 0;
  barnWatchActive = 0;
  lastGranted = null;
  waiters.length = 0;
}
