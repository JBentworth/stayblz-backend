import type { Request, Response, NextFunction } from 'express';
import { visitorAddress } from '../lib/clientAddress';
const attempts = new Map<string, { count: number; expires: number }>();

function sweep(now: number) {
  for (const [key, bucket] of attempts)
    if (bucket.expires <= now) attempts.delete(key);
}

/** Test-only: drop in-memory rate-limit buckets so one case cannot starve the next. */
export function resetAuthLimits() {
  attempts.clear();
}

function tooMany(res: Response, expires: number, now: number) {
  const retryAfterSeconds = Math.max(1, Math.ceil((expires - now) / 1000));
  res.setHeader('Retry-After', retryAfterSeconds);
  res.status(429).json({
    code: 'auth_rate_limited',
    retryAfterSeconds,
    error: 'Too many attempts. Please try again later.',
  });
}

/**
 * Fixed-window limit, per visitor address by default (lib/clientAddress.ts). `max` may be a function so tests
 * and env can tune it. `keyOf` limits by something else instead (such as the email address a request is about);
 * when it returns null the request isn't counted.
 */
export function authLimit(
  action: string,
  max: number | (() => number),
  windowMs: number,
  keyOf?: (req: Request) => string | null,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const limit = typeof max === 'function' ? max() : max;
    const subject = keyOf ? keyOf(req) : visitorAddress(req);
    if (!Number.isFinite(limit) || limit <= 0 || subject === null) {
      next();
      return;
    }
    const now = Date.now();
    sweep(now);
    const key = `${action}:${subject}`;
    const bucket = attempts.get(key) ?? { count: 0, expires: now + windowMs };
    if (bucket.count >= limit || (!attempts.has(key) && attempts.size >= 10000)) {
      tooMany(res, bucket.expires, now);
      return;
    }
    bucket.count++;
    attempts.set(key, bucket);
    next();
  };
}

/**
 * Counts only failures (wrong passwords, wrong codes) for one subject, such as an account. Unlike `authLimit`,
 * a person who gets it right is never slowed down, and a success clears their count.
 *
 *   const guard = failureGuard("login-account", 10, 15 * 60_000);
 *   if (guard.refuse(res, key)) return;   // answers 429 when the subject is locked
 *   ...wrong password → guard.fail(key)   ...success → guard.clear(key)
 */
export function failureGuard(action: string, max: number | (() => number), windowMs: number) {
  const limit = () => (typeof max === 'function' ? max() : max);
  const keyFor = (subject: string) => `fail:${action}:${subject}`;
  return {
    /** Answers 429 and returns true while this subject has used up its failures. */
    refuse(res: Response, subject: string | null): boolean {
      const most = limit();
      if (!subject || !Number.isFinite(most) || most <= 0) return false;
      const now = Date.now();
      const bucket = attempts.get(keyFor(subject));
      if (!bucket || bucket.expires <= now || bucket.count < most) return false;
      tooMany(res, bucket.expires, now);
      return true;
    },
    fail(subject: string | null) {
      if (!subject) return;
      const now = Date.now();
      sweep(now);
      if (attempts.size >= 10000) return;
      const key = keyFor(subject);
      const bucket = attempts.get(key);
      if (bucket && bucket.expires > now) bucket.count++;
      else attempts.set(key, { count: 1, expires: now + windowMs });
    },
    clear(subject: string | null) {
      if (subject) attempts.delete(keyFor(subject));
    },
  };
}

/**
 * Whole-API ceiling per visitor (default 1200 requests/minute). Until the Vercel proxy secret is set up
 * (docs/security.md), visitors behind the same Vercel address share it, so this is a flood guard, not a
 * per-person limit. Set API_RATE_LIMIT_PER_MINUTE to tune it, or 0 to switch it off. Off in automated tests.
 */
export const apiLimit = authLimit(
  'api',
  () => {
    const configured = process.env.API_RATE_LIMIT_PER_MINUTE;
    if (configured !== undefined) return Number(configured);
    return process.env.NODE_ENV === 'test' ? 0 : 1200;
  },
  60_000,
);
