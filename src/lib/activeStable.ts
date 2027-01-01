import type { Request, Response } from "express";
import { cookie } from "./identity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export const ACTIVE_STABLE_COOKIE = "stayblz_active_stable";

const baseCookie = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production" || process.env.RENDER === "true",
  sameSite: "lax" as const,
  path: "/api",
});

/** Last barn this browser chose. Membership is still checked on every request. */
export function readActiveStableCookie(req: Request): string | null {
  const value = cookie(req, ACTIVE_STABLE_COOKIE);
  return isUuid(value) ? value : null;
}

export function writeActiveStableCookie(res: Response, stableId: string) {
  res.cookie(ACTIVE_STABLE_COOKIE, stableId, {
    ...baseCookie(),
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}
