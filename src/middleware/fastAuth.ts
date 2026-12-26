import type { NextFunction, Request, Response } from "express";
import { accessToken } from "../lib/identity";

/**
 * Signed-out callers never need a provider or database round trip.
 * Demo and test sessions still send a Bearer token, so they continue to requireAuth.
 */
export function rejectMissingSession(req: Request, res: Response, next: NextFunction) {
  if (accessToken(req)) {
    next();
    return;
  }
  res.status(401).json({ error: "Sign in to continue." });
}
