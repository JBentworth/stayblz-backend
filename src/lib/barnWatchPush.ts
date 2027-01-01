/**
 * Barn Watch Web Push. Uses VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY, then the existing
 * PUSH_VAPID_* pair. Missing keys skip push. Subscriptions stay in memory until the
 * additive migration is applied; a restart loses them.
 */
import webpush from "web-push";
import { isPushEndpoint } from "./push";

export type BarnWatchPushSub = {
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
};

const subscriptions = new Map<string, BarnWatchPushSub>();
let configuredFor = "";

export function resetBarnWatchPush() {
  subscriptions.clear();
  configuredFor = "";
}

export function barnWatchVapid() {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || process.env.PUSH_VAPID_PUBLIC_KEY || "").trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY || process.env.PUSH_VAPID_PRIVATE_KEY || "").trim();
  const contact = (process.env.VAPID_CONTACT || process.env.PUSH_CONTACT || "mailto:support@stayblz-app.com").trim();
  if (!publicKey || !privateKey) return null;
  if (configuredFor !== publicKey + privateKey + contact) {
    try {
      webpush.setVapidDetails(contact, publicKey, privateKey);
      configuredFor = publicKey + privateKey + contact;
    } catch {
      return null;
    }
  }
  return { publicKey };
}

export function parsePushSubscription(body: unknown): { endpoint: string; p256dh: string; auth: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const row = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = row.endpoint;
  const p256dh = row.keys?.p256dh;
  const auth = row.keys?.auth;
  if (!isPushEndpoint(endpoint)) return null;
  if (typeof p256dh !== "string" || p256dh.length < 20 || p256dh.length > 200) return null;
  if (typeof auth !== "string" || auth.length < 8 || auth.length > 100) return null;
  return { endpoint, p256dh, auth };
}

export function saveBarnWatchPush(userId: string, sub: { endpoint: string; p256dh: string; auth: string }) {
  subscriptions.set(sub.endpoint, {
    userId,
    endpoint: sub.endpoint,
    p256dh: sub.p256dh,
    auth: sub.auth,
    createdAt: new Date().toISOString(),
  });
  return { ok: true, endpoint: sub.endpoint };
}

export function removeBarnWatchPush(userId: string, endpoint: string) {
  const current = subscriptions.get(endpoint);
  if (!current || current.userId !== userId) return false;
  subscriptions.delete(endpoint);
  return true;
}

export function pushSubscriptionsFor(userId: string) {
  return [...subscriptions.values()].filter((row) => row.userId === userId);
}

export const barnWatchPushSender = {
  send: (target: BarnWatchPushSub, payload: string) =>
    webpush.sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      payload,
      { TTL: 60 * 10, urgency: "high" },
    ),
};

export async function sendBarnWatchPush(userId: string, payload: Record<string, unknown>) {
  if (!barnWatchVapid()) return { sent: 0, skipped: true, reason: "vapid_missing" as const };
  const targets = pushSubscriptionsFor(userId);
  let sent = 0;
  for (const target of targets) {
    try {
      await barnWatchPushSender.send(target, JSON.stringify(payload));
      sent += 1;
    } catch (error) {
      const status = Number((error as { statusCode?: number })?.statusCode ?? 0);
      if (status === 404 || status === 410) subscriptions.delete(target.endpoint);
    }
  }
  return { sent, skipped: false as const, devices: targets.length };
}
