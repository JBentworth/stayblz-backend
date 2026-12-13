/**
 * Stayblz TV "Alert me" planning. No email or SMS. The bell (and existing Web Push, when it is configured)
 * is the delivery. A later mobile push client can implement TvAlertDelivery.
 */

export const TV_TARGET_TYPES = ["track", "horse", "stream", "show", "all_live"] as const;
export type TvTargetType = (typeof TV_TARGET_TYPES)[number];

export const TV_ALERT_TYPES = ["live", "card", "stream_start", "stream_heads_up", "workout", "replay"] as const;
export type TvAlertType = (typeof TV_ALERT_TYPES)[number];

export const LIVE_NOW_TYPES = new Set<TvAlertType>(["live", "stream_start"]);

export interface TvAlertDelivery {
  send(alert: { userId: string; title: string; body: string; link: string; ref: string }): Promise<void>;
}

export function isTvTarget(value: unknown): value is TvTargetType {
  return typeof value === "string" && (TV_TARGET_TYPES as readonly string[]).includes(value);
}

/** One alert per person and target each clock hour. */
export function tvAlertRef(targetType: string, targetId: string, at: Date) {
  return `tv:${targetType}:${targetId}:${at.toISOString().slice(0, 13)}`;
}

export function tvLink(tab: "live" | "replays" | "workouts", clipId?: string) {
  if (clipId) return `/tv/workouts/${clipId}`;
  return `/tv?tab=${tab}`;
}

export function bundleLine(count: number, noun: string, place: string) {
  if (count <= 1) return null;
  return `${count} new ${noun} from ${place}`;
}

export function zonedHour(now: Date, timeZone: string) {
  const raw = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(now);
  const hour = Number(raw);
  return hour === 24 ? 0 : hour;
}

/** 10pm–7am in the person's zone. Returns when 7am arrives, or null during the day. */
export function quietUntil(now: Date, timeZone: string) {
  const hour = zonedHour(now, timeZone);
  if (hour >= 7 && hour < 22) return null;
  const waitHours = hour >= 22 ? 24 - hour + 7 : 7 - hour;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, minute: "numeric" }).format(now);
  const minute = Number(parts);
  return new Date(now.getTime() + waitHours * 3600_000 - minute * 60_000);
}

export function planTvAlert(input: {
  enabled: boolean;
  now: Date;
  timeZone: string;
  liveDuringQuiet: boolean;
  alertType: TvAlertType;
  alreadyThisHour: boolean;
}): { action: "skip" | "send" | "queue"; sendAfter: string | null } {
  if (!input.enabled || input.alreadyThisHour) return { action: "skip", sendAfter: null };
  const quiet = quietUntil(input.now, input.timeZone);
  if (!quiet) return { action: "send", sendAfter: null };
  if (LIVE_NOW_TYPES.has(input.alertType) && input.liveDuringQuiet) return { action: "send", sendAfter: null };
  return { action: "queue", sendAfter: quiet.toISOString() };
}

/** Heads-up at 15 minutes before a scheduled start, then the start itself. */
export function streamMoments(startAt: Date, now: Date, headsUp: boolean) {
  const until = startAt.getTime() - now.getTime();
  const moments: TvAlertType[] = [];
  if (headsUp && until <= 15 * 60_000 && until > 60_000) moments.push("stream_heads_up");
  if (until <= 0 && until > -60 * 60_000) moments.push("stream_start");
  return moments;
}
