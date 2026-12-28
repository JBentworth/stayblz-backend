/**
 * Per-type engagement alert switches. Unset means on (staging default).
 * Set the env var to off, false, 0, or no to stop that type. ALERT_RULES=off skips quiet hours,
 * the daily push cap, and bundling, and keeps the earlier notify() push path.
 */
const OFF = new Set(["off", "false", "0", "no"]);

export const ALERT_TYPES = [
  "tv_live",
  "follow_got",
  "racing_follow",
  "new_members",
  "welcome",
  "horse_added",
  "results_ready",
  "nomination_due",
  "win_back",
  "week_summary",
  "community",
  "chat",
  "push_nudge",
] as const;

export type AlertType = (typeof ALERT_TYPES)[number];

export const ALERT_ENV: Record<AlertType, string> = {
  tv_live: "ALERT_TV_LIVE",
  follow_got: "ALERT_FOLLOW_GOT",
  racing_follow: "ALERT_RACING_FOLLOW",
  new_members: "ALERT_NEW_MEMBERS",
  welcome: "ALERT_WELCOME",
  horse_added: "ALERT_HORSE_ADDED",
  results_ready: "ALERT_RESULTS_READY",
  nomination_due: "ALERT_NOMINATION_DUE",
  win_back: "ALERT_WIN_BACK",
  week_summary: "ALERT_WEEK_SUMMARY",
  community: "ALERT_COMMUNITY",
  chat: "ALERT_CHAT",
  push_nudge: "ALERT_PUSH_NUDGE",
};

export function alertRulesOn() {
  const raw = (process.env.ALERT_RULES ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

export function alertTypeOn(type: AlertType) {
  const raw = (process.env[ALERT_ENV[type]] ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

export function alertSchedulerOn() {
  const raw = (process.env.ALERT_SCHEDULER ?? "").trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

export function bundleWindowMs() {
  const raw = Number(process.env.ALERT_BUNDLE_MS ?? 10 * 60_000);
  return Number.isFinite(raw) && raw >= 0 && raw <= 60 * 60_000 ? raw : 10 * 60_000;
}

export function liveLeadMinutes() {
  const raw = Number(process.env.ALERT_LIVE_LEAD_MINUTES ?? 15);
  return Number.isInteger(raw) && raw >= 1 && raw <= 120 ? raw : 15;
}

export const HIGH_VALUE_TYPES = new Set<AlertType>(["tv_live", "racing_follow", "nomination_due", "follow_got"]);

export const ENGAGEMENT_KINDS = new Set([
  "community",
  "tv_live",
  "follow_got",
  "new_members",
  "welcome",
  "horse_added",
  "results_ready",
  "win_back",
  "week_summary",
  "push_nudge",
  "weekly_racing_digest",
  "nomination",
  "race_entry",
  "race_scratch",
  "race_result",
  "workout",
]);

export function kindToAlertType(kind: string): AlertType | null {
  if (kind === "tv_live") return "tv_live";
  if (kind === "follow_got") return "follow_got";
  if (kind === "new_members") return "new_members";
  if (kind === "welcome") return "welcome";
  if (kind === "horse_added") return "horse_added";
  if (kind === "results_ready") return "results_ready";
  if (kind === "win_back") return "win_back";
  if (kind === "week_summary" || kind === "weekly_racing_digest") return "week_summary";
  if (kind === "push_nudge") return "push_nudge";
  if (kind === "community") return "community";
  if (kind === "nomination") return "nomination_due";
  if (kind === "race_entry" || kind === "race_scratch" || kind === "race_result" || kind === "workout") return "racing_follow";
  if (kind === "message" || kind === "reply" || kind === "mention") return "chat";
  return null;
}
