import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { isPushEndpoint, pushConfig, pushTest } from "../lib/push";
import { forgetUser, rememberUser } from "../lib/userCache";
import { maskAlertPayload } from "../lib/secretMask";
import { markPushEnabled } from "../lib/alertStore";

/**
 * Notifications (signed in), mounted at /api/notifications. Every feature's alerts land here (guide: docs/notifications.md).
 *   GET  /settings            your choices, your categories (level per category) + whether Web Push works on this server
 *   POST /settings            change choices: enabled, chatMessages, chatRequests, chatMentions, chatReactions, paddockCalls,
 *                             previews, sound, prompted, and `categories: { key: "all" | "bell" | "off" }`
 *   GET  /alerts              alerts for the bell, newest first (+ how many are unread); ?since= for new ones;
 *                             ?all=1 = this app draws every kind (older apps send racing=1 and get the kinds they knew)
 *   POST /alerts/read         { ids: [...] } or { all: true }
 *   POST /push/subscribe      save this device's push subscription (from PushManager.subscribe)
 *   POST /push/unsubscribe    forget this device
 *   POST /push/test           send a test alert to your devices
 * Rows: notification_settings + push_subscriptions (202611170002_notifications.sql), chat_alerts (202611190003_chat_alerts.sql),
 * categories/kinds registry (202612030002_notifications_everywhere.sql).
 */
const router = Router();
router.use(requireAuth);
const me = (req: any) => (req as AuthenticatedRequest).user;
const unavailable = (res: Response) =>
  res.status(503).json({ error: "Notification settings are unavailable right now. Try again shortly." });

function logRpcFailed(rpc: string, error: unknown) {
  const row = error && typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : {};
  console.warn("[notifications] rpc_failed", {
    rpc,
    code: typeof row.code === "string" || typeof row.code === "number" ? row.code : null,
    message: typeof row.message === "string" ? row.message : null,
  });
}

function pushInfo() {
  const config = pushConfig();
  return { available: !!config, publicKey: config?.publicKey ?? null };
}

/** The categories this person can set (older databases without the registry: none, and the app hides the section). */
async function categoriesFor(userId: string) {
  const { data, error } = await supabase.rpc("notification_categories_for", { p_user: userId });
  return error || !Array.isArray(data) ? [] : data;
}

router.get(
  "/settings",
  asyncRoute(async (req, res) => {
    const id = me(req).id;
    try {
      res.json(await rememberUser(id, "notification-settings", async () => {
        const [settings, categories] = await Promise.all([
          supabase.rpc("notification_settings_get", { p_user: id }),
          categoriesFor(id),
        ]);
        if (settings.error) {
          logRpcFailed("notification_settings_get", settings.error);
          throw Object.assign(new Error("notification_settings_unavailable"), { logged: true });
        }
        return { settings: settings.data, categories, push: pushInfo() };
      }));
    } catch (error) {
      if (!(error && typeof error === "object" && (error as { logged?: boolean }).logged))
        logRpcFailed("notification_settings_get", error);
      unavailable(res);
    }
  }),
);

const refused = (res: Response) => res.status(400).json({ error: "Those settings couldn't be saved." });
const CATEGORY = /^[a-z][a-z_]{1,29}$/;
const LEVELS = ["all", "bell", "off"];
const KEYS = ["enabled", "chatMessages", "chatRequests", "chatMentions", "chatReactions", "paddockCalls", "previews", "sound", "prompted"];
router.post(
  "/settings",
  asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    const changes: Record<string, boolean> = {};
    let levels: Record<string, string> | null = null;
    for (const key of Object.keys(body)) {
      if (key === "categories") {
        const value = body.categories;
        if (!value || typeof value !== "object" || Array.isArray(value)) return refused(res);
        const entries = Object.entries(value);
        if (!entries.length || entries.length > 30 || entries.some(([k, v]) => !CATEGORY.test(k) || !LEVELS.includes(v as string)))
          return refused(res);
        levels = Object.fromEntries(entries) as Record<string, string>;
        continue;
      }
      if (!KEYS.includes(key) || typeof body[key] !== "boolean") return refused(res);
      changes[key] = body[key];
    }
    if (!Object.keys(changes).length && !levels) return res.status(400).json({ error: "Nothing to change." });
    const id = me(req).id;
    if (levels) {
      // The SQL refuses unknown categories, Chat/calls (their own switches) and levels below a category's minimum.
      const { error } = await supabase.rpc("notification_categories_set", { p_user: id, p_changes: levels });
      if (error) {
        if (String(error.message ?? "").includes("invalid_settings")) return refused(res);
        logRpcFailed("notification_categories_set", error);
        return unavailable(res);
      }
    }
    const settingsRpc = Object.keys(changes).length ? "notification_settings_set" : "notification_settings_get";
    const settings = Object.keys(changes).length
      ? await supabase.rpc("notification_settings_set", { p_user: id, p_changes: changes })
      : await supabase.rpc("notification_settings_get", { p_user: id });
    if (settings.error) {
      logRpcFailed(settingsRpc, settings.error);
      return unavailable(res);
    }
    forgetUser(id);
    res.json({ settings: settings.data, categories: await categoriesFor(id), push: pushInfo() });
  }),
);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get(
  "/alerts",
  asyncRoute(async (req, res) => {
    const since = typeof req.query.since === "string" && ISO.test(req.query.since) ? req.query.since : null;
    // racing=1: this app knows racing alerts (older apps would show them blank).
    // all=1: this app draws every kind (stables, community, security, news…).
    const all = req.query.all === "1";
    const racing = req.query.racing === "1" || all;
    const userId = me(req).id;
    const data = await rememberUser(userId, `alerts:${since ?? ""}:${racing ? 1 : 0}:${all ? 1 : 0}`, async () => {
      const listed = await supabase.rpc("chat_alerts_list", {
        p_user: userId,
        p_since: since,
        p_limit: 40,
        p_racing: racing,
        p_all: all,
      });
      if (listed.error) {
        logRpcFailed("chat_alerts_list", listed.error);
        throw Object.assign(new Error("chat_alerts_unavailable"), { logged: true });
      }
      return listed.data;
    }).catch((error) => {
      if (!(error && typeof error === "object" && (error as { logged?: boolean }).logged))
        logRpcFailed("chat_alerts_list", error);
      return null;
    });
    if (data == null) return unavailable(res);
    res.set("Cache-Control", "no-store");
    res.json(maskAlertPayload(data));
  }),
);

router.post(
  "/alerts/read",
  asyncRoute(async (req, res) => {
    const ids = req.body?.ids;
    const all = req.body?.all === true;
    if (!all && (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every((id) => typeof id === "string" && UUID.test(id))))
      return res.status(400).json({ error: "Nothing to mark as read." });
    const { data, error } = await supabase.rpc("chat_alerts_mark_read", { p_user: me(req).id, p_ids: all ? null : ids });
    if (error) return unavailable(res);
    forgetUser(me(req).id);
    res.json({ unread: data ?? 0 });
  }),
);

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;
function subscriptionInput(body: any) {
  const endpoint = body?.endpoint;
  const p256dh = body?.keys?.p256dh;
  const auth = body?.keys?.auth;
  // Only real browser push services (lib/push.ts): this server will POST to the address.
  if (!isPushEndpoint(endpoint)) return null;
  if (typeof p256dh !== "string" || p256dh.length < 20 || p256dh.length > 200 || !B64URL.test(p256dh)) return null;
  if (typeof auth !== "string" || auth.length < 8 || auth.length > 100 || !B64URL.test(auth)) return null;
  return { endpoint, p256dh, auth };
}

router.post(
  "/push/subscribe",
  asyncRoute(async (req, res) => {
    if (!pushConfig()) return res.status(409).json({ error: "Alerts when Stayblz is closed aren't switched on yet.", code: "push_unavailable" });
    const sub = subscriptionInput(req.body);
    if (!sub) return res.status(400).json({ error: "This browser's notification details weren't valid. Try again." });
    const agent = String(req.headers["user-agent"] ?? "").slice(0, 300) || null;
    const { data, error } = await supabase.rpc("push_subscription_save", {
      p_user: me(req).id,
      p_endpoint: sub.endpoint,
      p_p256dh: sub.p256dh,
      p_auth: sub.auth,
      p_agent: agent,
    });
    if (error) return unavailable(res);
    const source = typeof req.body?.source === "string" ? req.body.source.slice(0, 40) : "subscribe";
    void markPushEnabled(me(req).id, true, source).catch(() => undefined);
    res.status(201).json({ ok: true, devices: data });
  }),
);

router.post(
  "/push/unsubscribe",
  asyncRoute(async (req, res) => {
    const endpoint = req.body?.endpoint;
    if (typeof endpoint !== "string" || endpoint.length > 1000) return res.status(400).json({ error: "Unknown device." });
    const { error } = await supabase.rpc("push_subscription_remove", { p_user: me(req).id, p_endpoint: endpoint });
    if (error) return unavailable(res);
    const left = await supabase.from("push_subscriptions").select("endpoint", { count: "exact", head: true }).eq("user_id", me(req).id);
    if (!(left.count ?? 0)) void markPushEnabled(me(req).id, false).catch(() => undefined);
    res.json({ ok: true });
  }),
);

// A test alert, at most 5 per 10 minutes per person.
const tests = new Map<string, number[]>();
router.post(
  "/push/test",
  asyncRoute(async (req, res) => {
    const id = me(req).id;
    const now = Date.now();
    const recent = (tests.get(id) ?? []).filter((t) => now - t < 10 * 60_000);
    if (recent.length >= 5) return res.status(429).json({ error: "That's a few tests already. Wait a few minutes.", retryAfterSeconds: 600 });
    recent.push(now);
    tests.set(id, recent);
    if (tests.size > 5000) tests.delete(tests.keys().next().value!);
    const result = await pushTest(id);
    if (!result.available) return res.status(409).json({ error: "Alerts when Stayblz is closed aren't switched on yet.", code: "push_unavailable" });
    res.json(result);
  }),
);

export default router;
