/**
 * Fill the shared Challenge reads after boot so the Challenge page is not the cold path.
 * Tests skip this. A failed warm-up leaves the next visitor on the normal load.
 */
import { loadChallengeActivity } from "./activity";
import { loadPublicFeeConfig } from "./catalog";
import { loadPoolSummary } from "./ranking";
import { challengeReadKey, rememberChallengeRead } from "./readCache";
import { loadSlotScarcity } from "./slots";

async function warmChallengeReads() {
  await Promise.all([
    rememberChallengeRead(challengeReadKey("config"), () => loadPublicFeeConfig()),
    rememberChallengeRead(challengeReadKey("slots", { breed: "ALL" }), () => loadSlotScarcity("ALL")),
    rememberChallengeRead(challengeReadKey("pool-summary", { breed: "ALL" }), () => loadPoolSummary(undefined, undefined, "ALL")),
    rememberChallengeRead(challengeReadKey("activity", { breed: "ALL" }), () => loadChallengeActivity(undefined)),
  ]);
}

export function startChallengeWarm() {
  if (process.env.NODE_ENV === "test") return false;
  const run = () => {
    void import("../bootQueue.js").then(({ enqueueWarmJob }) => enqueueWarmJob("challenge-warm", () => warmChallengeReads())).catch(() => undefined);
  };
  const first = setTimeout(run, 1_500);
  first.unref?.();
  const timer = setInterval(run, 40_000);
  timer.unref?.();
  return true;
}
