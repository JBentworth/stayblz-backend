import type { NextFunction, Request, Response } from "express";
import { optionalAuth, type AuthenticatedRequest } from "./auth";

/** Jason Berry's Stayblz account. Used when RACING_CHALLENGE_ALLOWED_USER_IDS is unset. */
export const RACING_CHALLENGE_DEFAULT_USER_ID = "fee2bc5f-3d44-4e28-a92f-635c3e97876a";

const HIDDEN = { error: "Not found." };

export function racingChallengeAllowedUserIds(): Set<string> {
  const raw = (process.env.RACING_CHALLENGE_ALLOWED_USER_IDS ?? "").trim();
  const source = raw || RACING_CHALLENGE_DEFAULT_USER_ID;
  return new Set(
    source
      .split(",")
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function racingChallengeUserAllowed(userId: string | undefined | null): boolean {
  if (!userId) return false;
  return racingChallengeAllowedUserIds().has(userId.trim().toLowerCase());
}

function hide(res: Response) {
  res.status(404).json(HIDDEN);
}

/**
 * Supreme Q Racing Challenge stays hidden until launch.
 * Allowed signed-in accounts continue. Everyone else, including anonymous callers, gets 404.
 */
export function requireRacingChallengeAccess(req: Request, res: Response, next: NextFunction): void {
  optionalAuth(req, res, () => {
    const user = (req as Partial<AuthenticatedRequest>).user;
    if (!racingChallengeUserAllowed(user?.id)) {
      hide(res);
      return;
    }
    next();
  });
}
