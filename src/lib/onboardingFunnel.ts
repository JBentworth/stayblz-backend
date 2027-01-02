/**
 * Getting Started telemetry and the member's growth-automation flags.
 * A missing migration is logged once. Nothing here messages a barn's clients.
 */
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

const SLUG = /^[a-z][a-z0-9_]*$/;
const META_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const STEPS = ["profile", "follow_horse", "enable_alerts", "share_or_invite"] as const;

export interface OnboardingEventInput {
  eventType: string;
  stepKey: string | null;
  channel: string | null;
  surface: string | null;
  completedCount: number | null;
  metadata: Record<string, string | number | boolean | null>;
}

export interface FunnelStep {
  stepKey: string;
  views: number;
  clicks: number;
  completions: number;
  dismissals: number;
}

export interface FunnelSummary {
  events: number;
  views: number;
  clicks: number;
  completions: number;
  dismissals: number;
  steps: FunnelStep[];
  topShareChannels: { channel: string; count: number }[];
}

export interface StateFlags {
  share?: boolean;
  alerts?: boolean;
  horse?: boolean;
  dismiss?: boolean;
  complete?: boolean;
}

export function emptyFunnel(): FunnelSummary {
  return {
    events: 0,
    views: 0,
    clicks: 0,
    completions: 0,
    dismissals: 0,
    steps: STEPS.map((stepKey) => ({ stepKey, views: 0, clicks: 0, completions: 0, dismissals: 0 })),
    topShareChannels: [],
  };
}

function slug(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const text = value.trim().toLowerCase();
  if (!text) return undefined;
  if (text.length > max || !SLUG.test(text)) return null;
  return text;
}

function metadata(value: unknown): Record<string, string | number | boolean | null> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source);
  if (keys.length > 20) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of keys) {
    if (!META_KEY.test(key)) return null;
    const item = source[key];
    if (item === null || typeof item === "boolean") out[key] = item;
    else if (typeof item === "string" && item.length <= 200) out[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) out[key] = item;
    else return null;
  }
  if (JSON.stringify(out).length > 2000) return null;
  return out;
}

const STEP_ALIAS: Record<string, string> = {
  follow: "follow_horse",
  alerts: "enable_alerts",
  invite: "share_or_invite",
  share: "share_or_invite",
};

function eventName(raw: Record<string, unknown>) {
  const value = raw.eventType ?? raw.event_type ?? raw.event;
  if (typeof value !== "string") return slug(value, 64);
  return slug(value.replace(/-/g, "_"), 64);
}

/** Accepts the Getting Started event body. The website sends `event`; older callers send `eventType`. */
export function parseOnboardingEvent(body: unknown): { ok: true; value: OnboardingEventInput } | { ok: false } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const raw = body as Record<string, unknown>;
  const eventType = eventName(raw);
  if (!eventType) return { ok: false };
  const stepRaw = slug(raw.stepKey ?? raw.step_key, 40);
  const step = stepRaw ? STEP_ALIAS[stepRaw] ?? stepRaw : stepRaw;
  const channel = slug(raw.channel, 32);
  const surface = slug(raw.surface, 40);
  if (step === null || channel === null || surface === null) return { ok: false };
  let completedCount: number | null = null;
  const count = raw.completedCount ?? raw.completed_count;
  if (count !== undefined && count !== null) {
    const parsed = typeof count === "number" ? count : typeof count === "string" && /^\d+$/.test(count) ? Number(count) : NaN;
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 20) return { ok: false };
    completedCount = parsed;
  }
  const meta = metadata(raw.metadata);
  if (!meta) return { ok: false };
  return {
    ok: true,
    value: { eventType, stepKey: step ?? null, channel: channel ?? null, surface: surface ?? null, completedCount, metadata: meta },
  };
}

export function eventCompleted(event: OnboardingEventInput) {
  if (event.metadata.completed === true) return true;
  return (
    event.eventType === "completed" ||
    event.eventType === "step_completed" ||
    event.eventType === "onboarding_step_completed" ||
    event.eventType === "onboarding_completed" ||
    event.eventType === "onboarding_share_completed" ||
    event.eventType === "onboarding_alerts_enabled" ||
    event.eventType === "onboarding_horse_followed" ||
    event.eventType.endsWith("_completed")
  );
}

export function shareCompleted(event: OnboardingEventInput) {
  if (event.eventType === "onboarding_share_completed") return true;
  return event.stepKey === "share_or_invite" && eventCompleted(event);
}

export function alertsEnabled(event: OnboardingEventInput) {
  if (event.eventType === "onboarding_alerts_enabled") return true;
  return event.stepKey === "enable_alerts" && eventCompleted(event);
}

export function horseFollowed(event: OnboardingEventInput) {
  if (event.eventType === "onboarding_horse_followed") return true;
  return event.stepKey === "follow_horse" && eventCompleted(event);
}

/** View and click telemetry does not change the Getting Started checklist. */
export function eventChangesGrowth(event: OnboardingEventInput) {
  return (
    shareCompleted(event) ||
    alertsEnabled(event) ||
    horseFollowed(event) ||
    flowDismissed(event) ||
    eventCompleted(event)
  );
}

/** Closing the whole setup list. Dismissing one step stays in the funnel and does not stop nudges. */
export function flowDismissed(event: OnboardingEventInput) {
  return (
    event.eventType === "onboarding_dismissed" ||
    event.eventType === "checklist_dismissed" ||
    event.eventType === "setup_dismissed" ||
    (event.metadata.dismissed === true && !event.stepKey)
  );
}

function storedStep(event: OnboardingEventInput) {
  if (event.stepKey) return event.stepKey;
  if (event.eventType === "onboarding_share_completed") return "share_or_invite";
  if (event.eventType === "onboarding_alerts_enabled") return "enable_alerts";
  if (event.eventType === "onboarding_horse_followed") return "follow_horse";
  return null;
}

export async function touchOnboardingState(userId: string, flags: StateFlags): Promise<boolean> {
  if (!isUuid(userId)) return false;
  const { error } = await supabase.rpc("onboarding_state_touch", {
    p_user: userId,
    p_share: !!flags.share,
    p_alerts: !!flags.alerts,
    p_horse: !!flags.horse,
    p_dismiss: !!flags.dismiss,
    p_complete: !!flags.complete,
  });
  if (error) {
    if (schemaMissing(error)) warnOnce("onboarding-state", "[onboarding] state skipped (migration not applied)");
    else warnOnce("onboarding-state-error", "[onboarding] state skipped");
    return false;
  }
  return true;
}

let pending: Promise<unknown> = Promise.resolve();

/**
 * The member followed a horse (My racing, Virtual Stable, or the watchlist).
 * Race-day entries and results keep going through the existing racing and linked-horse jobs.
 * This only records that those jobs now apply to this member. It does not send an alert.
 */
export function noteHorseFollowed(userId: string) {
  pending = pending.then(() => touchOnboardingState(userId, { horse: true })).catch(() => undefined);
}

export function onboardingHooksSettled() {
  return pending;
}

async function optInReturnNudges(userId: string) {
  const { error } = await supabase.rpc("notification_categories_set", {
    p_user: userId,
    p_changes: { onboarding_return: "all" },
  });
  if (error && schemaMissing(error)) warnOnce("onboarding-state", "[onboarding] state skipped (migration not applied)");
}

/** Stores one event and updates share / opt-in / follow flags when the event says so. */
export async function recordOnboardingEvent(userId: string, event: OnboardingEventInput): Promise<{ saved: boolean; shareCompleted: boolean }> {
  const stepKey = storedStep(event);
  const row: Record<string, unknown> = {
    user_id: userId,
    event_type: event.eventType,
    metadata: event.metadata,
  };
  if (stepKey) row.step_key = stepKey;
  if (event.channel) row.channel = event.channel;
  if (event.surface) row.surface = event.surface;
  if (event.completedCount !== null) row.completed_count = event.completedCount;
  const inserted = await supabase.from("onboarding_events").insert(row);
  if (inserted.error) {
    if (schemaMissing(inserted.error)) warnOnce("onboarding-events", "[onboarding] events skipped (migration not applied)");
    else warnOnce("onboarding-events-error", "[onboarding] event not saved");
    return { saved: false, shareCompleted: false };
  }
  const share = shareCompleted(event);
  const alerts = alertsEnabled(event);
  const horse = horseFollowed(event);
  const dismiss = flowDismissed(event);
  const complete = event.eventType === "onboarding_completed" || (event.completedCount !== null && event.completedCount >= 4);
  const [touched] = await Promise.all([
    touchOnboardingState(userId, { share, alerts, horse, dismiss, complete }),
    alerts ? optInReturnNudges(userId) : Promise.resolve(),
  ]);
  return { saved: true, shareCompleted: share && touched };
}

function num(value: unknown) {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/** Aggregated counts from onboarding_events. Zeros when the table is empty or not migrated yet. */
export async function funnelSummary(): Promise<{ summary: FunnelSummary; missing: boolean; failed: boolean }> {
  const { data, error } = await supabase.rpc("onboarding_funnel_summary", {});
  if (error) {
    if (schemaMissing(error)) {
      warnOnce("onboarding-funnel", "[onboarding] funnel skipped (migration not applied)");
      return { summary: emptyFunnel(), missing: true, failed: false };
    }
    warnOnce("onboarding-funnel-error", "[onboarding] funnel skipped");
    return { summary: emptyFunnel(), missing: false, failed: true };
  }
  const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  if (!raw) return { summary: emptyFunnel(), missing: false, failed: false };
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .filter((step): step is Record<string, unknown> => !!step && typeof step === "object")
        .map((step) => ({
          stepKey: typeof step.stepKey === "string" ? step.stepKey : "",
          views: num(step.views),
          clicks: num(step.clicks),
          completions: num(step.completions),
          dismissals: num(step.dismissals),
        }))
        .filter((step) => step.stepKey)
    : emptyFunnel().steps;
  const channels = Array.isArray(raw.topShareChannels)
    ? raw.topShareChannels
        .filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
        .map((row) => ({ channel: typeof row.channel === "string" ? row.channel : "", count: num(row.count) }))
        .filter((row) => row.channel && row.count > 0)
    : [];
  return {
    summary: {
      events: num(raw.events),
      views: num(raw.views),
      clicks: num(raw.clicks),
      completions: num(raw.completions),
      dismissals: num(raw.dismissals),
      steps,
      topShareChannels: channels,
    },
    missing: false,
    failed: false,
  };
}
