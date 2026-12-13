import { supabase } from "./supabase";
import { bumpPeople } from "./chatLive";
import { deliver, pushConfig, type Target } from "./push";
import { pushNativeAlerts } from "./nativePush";
import { isUuid } from "../middleware/stable";

/**
 * The one way a feature tells people something (guide: docs/notifications.md). The SQL (notify_people in
 * 202612030002_notifications_everywhere.sql) decides who really gets it:
 *   - only active accounts, never the person who did it, staff-only kinds only for admins;
 *   - each person's setting for that category: "all" = bell + device, "bell" = bell only, "off" = nothing;
 *   - a `ref` makes it once only (the same person never gets the same thing twice).
 * Then this file wakes their open apps (the bell updates at once) and sends Web Push to their devices.
 *
 * Callers fire and forget (`notify({...})`): it never throws, never slows the request, and runs in order.
 * Stayblz Chat (lib/chatAlerts.ts), racing, billing, horse and member alerts keep their own SQL, which saves into the
 * same list with the same settings.
 *
 * Adding a feature: register its kind in a migration (notification_kinds; a new category if none fits), add it to
 * NOTIFY_KINDS below, then call notify() right after the action succeeds — only with people who are part of it.
 */
export const NOTIFY_KINDS = ["call", "security", "stable", "community", "stallion", "marketplace", "news", "task", "care", "workout", "search"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export interface Notice {
  kind: NotifyKind;
  /** Who it is for: the people this is about, never "everyone who might be interested". */
  to: Iterable<string | null | undefined>;
  /** Who did it (left out of `to` automatically; their name is shown). Null = Stayblz itself. */
  actor?: string | null;
  /** Short heading, e.g. "New sign-in". "{actor}" becomes the actor's name (also in `body`). */
  title: string;
  /** One or two plain sentences. */
  body: string;
  /** Where tapping goes: a path on this site. */
  link: string;
  /** Same ref (per person and kind) = saved once only. */
  ref?: string | null;
  /** False: save to the bell only (something else already pushed it, e.g. a Paddock invite rings separately). */
  push?: boolean;
}

interface SavedAlert {
  id: string;
  userId: string;
  kind: string;
  category?: string;
  title: string | null;
  body: string;
  link: string | null;
}

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "…" : flat;
};

/** Push for alerts SQL already saved: one per device. Shared with notifyEveryone. */
async function pushSaved(alerts: SavedAlert[], targets: (Target & { alertId?: string })[], kind: string) {
  if (!alerts.length || !targets.length || !pushConfig()) return 0;
  const byId = new Map(alerts.map((a) => [a.id, a]));
  const devices = new Map<string, Target & { alertId?: string }>();
  for (const t of targets) if (t.alertId && byId.has(t.alertId)) devices.set(t.endpoint, t);
  return deliver([...devices.values()], (t) => {
    const a = byId.get((t as Target & { alertId: string }).alertId)!;
    return {
      kind: "alert",
      alert: kind,
      alertId: a.id,
      tag: `${kind}-${a.id}`,
      url: a.link ?? "/dashboard",
      title: a.title ?? "Stayblz",
      body: a.body,
    };
  });
}

export async function sendNotice(notice: Notice) {
  try {
    const to = [...new Set([...notice.to].filter((id): id is string => isUuid(id)))].filter((id) => id !== notice.actor);
    if (!to.length || !NOTIFY_KINDS.includes(notice.kind)) return { saved: 0, pushed: 0 };
    const { data, error } = await supabase.rpc("notify_people", {
      p_kind: notice.kind,
      p_users: to,
      p_actor: isUuid(notice.actor) ? notice.actor : null,
      p_title: clip(notice.title, 120),
      p_body: clip(notice.body, 300),
      p_link: notice.link,
      p_ref: notice.ref ? notice.ref.slice(0, 160) : null,
    });
    if (error || !data) {
      if (error) console.warn(`[notify] ${notice.kind} alert not saved`);
      return { saved: 0, pushed: 0 };
    }
    const alerts: SavedAlert[] = Array.isArray(data.alerts) ? data.alerts : [];
    // Open apps update their bell at once (the unread long-poll wakes up).
    bumpPeople(alerts.map((a) => a.userId));
    const pushed = notice.push === false ? 0 : await pushSaved(alerts, Array.isArray(data.targets) ? data.targets : [], notice.kind);
    if (notice.push !== false) {
      await pushNativeAlerts(alerts.map((alert) => ({
        userId: alert.userId,
        title: alert.title ?? "Stayblz",
        body: alert.body,
        url: alert.link ?? "/dashboard",
      })));
    }
    return { saved: alerts.length, pushed };
  } catch {
    return { saved: 0, pushed: 0 };
  }
}

let pending: Promise<unknown> = Promise.resolve();

/** Fire and forget, in order. Never throws. */
export function notify(notice: Notice) {
  pending = pending.then(() => sendNotice(notice));
}

/** Look things up first (a stable's name, its managers…), then send: same queue, same order as notify(). */
export function notifyAfter(work: () => Promise<Notice | null | undefined>) {
  pending = pending.then(async () => {
    try {
      const notice = await work();
      if (notice) await sendNotice(notice);
    } catch {
      /* Nothing to send. */
    }
  });
}

/**
 * Stayblz news (a published Updates post) for every active member, once per post. Most people keep news on "bell
 * only" (the default), so only those who chose "device + bell" get a push.
 */
export function notifyEveryone(notice: { title: string; body: string; link: string; ref: string }) {
  pending = pending.then(async () => {
    try {
      const { data, error } = await supabase.rpc("notify_everyone", {
        p_kind: "news",
        p_title: clip(notice.title, 120),
        p_body: clip(notice.body, 300),
        p_link: notice.link,
        p_ref: notice.ref.slice(0, 160),
      });
      if (error || !data) return;
      const targets: (Target & { alertId: string })[] = Array.isArray(data.targets) ? data.targets : [];
      bumpPeople(new Set(targets.map((t) => t.userId!).filter(Boolean)));
      if (!targets.length || !pushConfig()) return;
      const devices = new Map(targets.map((t) => [t.endpoint, t]));
      await deliver([...devices.values()], (t) => ({
        kind: "alert",
        alert: "news",
        alertId: (t as Target & { alertId: string }).alertId,
        tag: `news-${notice.ref}`,
        url: notice.link,
        title: clip(notice.title, 120),
        body: clip(notice.body, 300),
      }));
      await pushNativeAlerts([...new Set(targets.map((t) => t.userId).filter((id): id is string => !!id))].map((userId) => ({
        userId,
        title: clip(notice.title, 120),
        body: clip(notice.body, 300),
        url: notice.link,
      })));
    } catch {
      /* News is never worth failing a request over. */
    }
  });
}

/** Resolves when everything queued so far has been handled (tests). */
export function notifySettled() {
  return pending;
}
