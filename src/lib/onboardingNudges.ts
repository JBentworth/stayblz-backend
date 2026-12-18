/**
 * Day 1 and Day 3 Getting Started nudges.
 * Only an active Stayblz member who turned this category on during setup, has not finished
 * Getting Started, and has not dismissed it. One Day 1, then one Day 3, at least a day apart.
 * Bell and Web Push only. Race-day entries and results stay on the existing racing and
 * linked-horse jobs. This job does not read a barn's clients and does not text anyone.
 * `ONBOARDING_NUDGES=off` stops the timer. A missing migration is logged once.
 */
import { checklistFor } from "./dashboardGrowth";
import { onboardingHooksSettled, touchOnboardingState } from "./onboardingFunnel";
import { notify } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

const COPY = {
  day1: {
    title: "Finish getting started",
    body: "Your Getting Started list is still open on the dashboard. Follow a horse or turn on alerts and Stayblz can tell you when they run.",
    ref: "onboarding-nudge:day1",
  },
  day3: {
    title: "Your setup list is still open",
    body: "Getting Started takes a minute. Horses you follow can send race-day entries and results once alerts are on.",
    ref: "onboarding-nudge:day3",
  },
} as const;

function idList(data: unknown): string[] {
  const raw = Array.isArray(data)
    ? data
    : typeof data === "string"
      ? data.replace(/^\{|\}$/g, "").split(",").map((part) => part.trim()).filter(Boolean)
      : [];
  return raw.filter((id): id is string => isUuid(id));
}

async function claim(userId: string, slot: "day1" | "day3") {
  const { data, error } = await supabase.rpc("onboarding_nudge_claim", { p_user: userId, p_slot: slot });
  if (error) {
    if (schemaMissing(error)) warnOnce("onboarding-nudges", "[onboarding] nudges skipped (migration not applied)");
    return false;
  }
  return data === true || data === "t" || data === "true";
}

async function runSlot(slot: "day1" | "day3"): Promise<number> {
  const due = await supabase.rpc("onboarding_nudge_candidates", { p_slot: slot, p_limit: 40 });
  if (due.error) {
    if (schemaMissing(due.error)) warnOnce("onboarding-nudges", "[onboarding] nudges skipped (migration not applied)");
    else warnOnce("onboarding-nudges-error", "[onboarding] nudges skipped");
    return 0;
  }
  const copy = COPY[slot];
  let sent = 0;
  for (const id of idList(due.data)) {
    let finished = false;
    try {
      const list = await checklistFor(id, false);
      finished = list.completedCount >= list.totalCount;
    } catch {
      continue;
    }
    if (finished) {
      await touchOnboardingState(id, { complete: true });
      continue;
    }
    if (!(await claim(id, slot))) continue;
    notify({
      kind: "onboarding_nudge",
      to: [id],
      actor: null,
      title: copy.title,
      body: copy.body,
      link: "/dashboard",
      ref: copy.ref,
    });
    sent++;
  }
  return sent;
}

/** One pass. Day 1 first, then Day 3 for members whose Day 1 was at least a day ago. */
export async function runOnboardingNudges(): Promise<number> {
  await onboardingHooksSettled();
  const day1 = await runSlot("day1");
  const day3 = await runSlot("day3");
  return day1 + day3;
}

let timer: NodeJS.Timeout | null = null;

/** Every 15 minutes. `ONBOARDING_NUDGES=off` turns it off. */
export function startOnboardingNudges(): boolean {
  if (timer || process.env.ONBOARDING_NUDGES === "off") return false;
  const tick = () => void runOnboardingNudges().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
