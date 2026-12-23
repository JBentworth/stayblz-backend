import type { NextFunction, Request, Response } from "express";
import { supabase } from "../lib/supabase";
import type { AuthenticatedRequest } from "./auth";
export interface StableRequest extends AuthenticatedRequest {
  stable: {
    id: string;
    role: "owner" | "manager" | "member";
    displayName: string;
  };
}
export const isUuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Omitted, blank, or a literal null is not a chosen stable. */
export function omittedStableId(value: unknown) {
  if (value == null) return true;
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  const folded = trimmed.toLowerCase();
  return folded === "null" || folded === "undefined" || folded === "none";
}

/** The first real stable id on the request. Blank values are skipped, not rejected. */
export function readOptionalStableId(req: Request) {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
  const query = req.query ?? {};
  const candidates = [body.stableId, body.stable_id, body.stable, query.stableId, query.stable, req.get("X-Stayblz-Stable")];
  for (const value of candidates) {
    if (omittedStableId(value)) continue;
    if (isUuid(value)) return value;
  }
  return null;
}

function requestPath(req: Request) {
  const joined = `${req.baseUrl || ""}${req.path || ""}`;
  return (req.originalUrl || joined).split("?")[0];
}

/**
 * Horse public info and listing drafts belong to the horse's owner.
 * A missing stable must not turn into "Choose a stable you belong to."
 */
export function horsePublicInfoWithoutStable(req: Request) {
  if (req.method !== "POST") return false;
  const url = requestPath(req);
  if (url.endsWith("/lookup-public") || url.endsWith("/public-facts") || url.endsWith("/ai-fill")) return true;
  return (
    url === "/api/ai/listing" ||
    url === "/api/ai/listing-writer" ||
    url === "/api/ai/listing_writer" ||
    url === "/api/ai/feed-draft" ||
    url === "/api/ai/feed_draft" ||
    url.endsWith("/ai/listing") ||
    url.endsWith("/ai/listing-writer") ||
    url.endsWith("/ai/listing_writer") ||
    url.endsWith("/ai/feed-draft") ||
    url.endsWith("/ai/feed_draft")
  );
}

export async function requireStable(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const user = (req as AuthenticatedRequest).user;
  if (horsePublicInfoWithoutStable(req)) {
    (req as StableRequest).stable = { id: "", role: "member", displayName: user.displayName };
    next();
    return;
  }
  if (user.passwordSetupRequired) {
    res
      .status(403)
      .json({ error: "Set your account password before opening a stable." });
    return;
  }
  const headerId = req.get("X-Stayblz-Stable");
  const queryId = typeof req.query.stable === "string" ? req.query.stable : "";
  const id = isUuid(headerId) ? headerId : isUuid(queryId) ? queryId : "";
  if (!isUuid(id)) {
    if (req.originalUrl.includes("/feature-consents")) {
      (req as StableRequest).stable = { id: "", role: "member", displayName: user.displayName };
      next();
      return;
    }
    res
      .status(403)
      .json({
        error: "Choose a stable you belong to.",
        code: "stable_required",
      });
    return;
  }
  try {
    const { data, error } = await supabase
      .from("stable_memberships")
      .select("role,display_name")
      .eq("stable_id", id)
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    if (!data || !["owner", "manager", "member"].includes(data.role)) {
      res
        .status(403)
        .json({
          error: "You do not have access to this stable.",
          code: "stable_access_denied",
        });
      return;
    }
    (req as StableRequest).stable = {
      id,
      role: data.role,
      displayName: user.displayName,
    };
    next();
  } catch {
    res
      .status(503)
      .json({
        error: "Stable services are unavailable. Please try again later.",
      });
  }
}
export function requireStableManager(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (!["owner", "manager"].includes((req as StableRequest).stable.role)) {
    res
      .status(403)
      .json({
        error: "Only this stable’s owner or managers can make this change.",
      });
    return;
  }
  next();
}
