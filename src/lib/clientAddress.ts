import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";

/**
 * Who is really on the other end of a request (docs/security.md → "Visitor address").
 *
 * Production traffic arrives as browser → Vercel (`/api/*` rewrite) → nginx on AWS EC2 (since 2026-12-02; Render
 * before) → this API, so `req.ip` (the trusted hop, `TRUST_PROXY`) is a Vercel address that many visitors share. Vercel puts the visitor's own address in
 * `x-real-ip` / `x-forwarded-for`, but anyone calling the Render host directly could write those headers too.
 *
 * So they are believed only when the request also carries `x-stayblz-proxy` equal to `STAYBLZ_PROXY_SECRET`,
 * a header Vercel sets on every `/api` request it forwards (its `set` replaces anything the visitor sent).
 * Without the secret configured, everything stays as it was: the connecting address is used.
 */
const HEADER = "x-stayblz-proxy";

function secret(): string {
  return (process.env.STAYBLZ_PROXY_SECRET ?? "").trim();
}

/** True when the request came through our own Vercel proxy (checked in constant time). */
export function viaOurProxy(req: Request): boolean {
  const expected = secret();
  if (expected.length < 32) return false;
  const sent = req.get(HEADER);
  if (typeof sent !== "string" || sent.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(sent), Buffer.from(expected));
}

/** The visitor's address: Vercel's report when the proxy secret matches, else the connecting address. */
export function visitorAddress(req: Request): string {
  if (viaOurProxy(req)) {
    // Vercel writes the visitor as the first X-Forwarded-For entry; a server in front of the API (nginx on AWS)
    // adds its own entries after it, and usually replaces X-Real-IP with Vercel's address, so that comes second.
    const first = (req.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
    if (isIP(first)) return first;
    const real = (req.get("x-real-ip") ?? "").trim();
    if (isIP(real)) return real;
  }
  return req.ip ?? "unknown";
}

/**
 * With `STAYBLZ_PROXY_REQUIRED=true` (and a secret set), requests that skip the Vercel proxy are refused,
 * so the API's own address (api.stayblz-app.com) can't be used to get around the website's protections. The
 * deploy health check, the status page and the payment processor's webhooks still answer directly.
 */
export function directCallRefused(req: Request): boolean {
  if (process.env.STAYBLZ_PROXY_REQUIRED !== "true" || secret().length < 32) return false;
  if (req.path === "/api/health" || req.path === "/api/status") return false;
  // Payment processors call their webhook on the API directly (signature-checked in routes/billingWebhook.ts).
  if (req.path.startsWith("/api/billing/webhook/")) return false;
  return !viaOurProxy(req);
}
