import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { loadPrefs, markOpened, recordAppEvent, savePrefs, unsubscribeEmail } from "../lib/alertStore";
import { forgetUserKey, rememberUser } from "../lib/userCache";
import { readAlertToken } from "../lib/alertSign";
import { supabase } from "../lib/supabase";
import { schemaMissing } from "../lib/schemaGap";
import { siteOrigin } from "../lib/site";
import { telnyxWebhook } from "./smsWebhook";

const router = Router();
const admin = Router();

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

router.get(
  "/open",
  asyncRoute(async (req, res) => {
    const id = typeof req.query.id === "string" ? req.query.id : "";
    const to = typeof req.query.to === "string" ? req.query.to : "/dashboard";
    const path = to.startsWith("/") && !to.startsWith("//") ? to : "/dashboard";
    if (isUuid(id)) await markOpened(id, null);
    const ref = typeof req.query.ref === "string" ? req.query.ref : "";
    if (ref) await recordAppEvent(null, "alert_opened", { ref, to: path });
    res.redirect(302, `${siteOrigin()}${path}`);
  }),
);

router.get(
  "/unsubscribe",
  asyncRoute(async (req, res) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const parts = readAlertToken(token);
    if (!parts || !isUuid(parts[0])) return void res.status(400).json({ error: "That unsubscribe link isn't valid." });
    await unsubscribeEmail(parts[0], parts[1] || null);
    await recordAppEvent(parts[0], "email_unsubscribe", { category: parts[1] ?? null });
    res.json({ ok: true });
  }),
);

router.post(
  "/unsubscribe",
  asyncRoute(async (req, res) => {
    const token = typeof req.body?.token === "string" ? req.body.token : typeof req.query.token === "string" ? req.query.token : "";
    const parts = readAlertToken(token);
    if (!parts || !isUuid(parts[0])) return void res.status(400).json({ error: "That unsubscribe link isn't valid." });
    await unsubscribeEmail(parts[0], parts[1] || null);
    res.json({ ok: true });
  }),
);

router.post("/sms/inbound", ...telnyxWebhook);

router.use(requireAuth);

router.get(
  "/prefs",
  asyncRoute(async (req, res) => {
    const id = me(req).id;
    const started = Date.now();
    const prefs = await rememberUser(id, "alert-prefs", () => loadPrefs(id));
    res.set("Server-Timing", `alert-prefs;dur=${Date.now() - started}`);
    res.json({ prefs });
  }),
);

router.post(
  "/prefs",
  asyncRoute(async (req, res) => {
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (typeof body.timezone === "string") patch.timezone = body.timezone;
    if (Number.isInteger(body.quietStart)) patch.quietStart = body.quietStart;
    if (Number.isInteger(body.quietEnd)) patch.quietEnd = body.quietEnd;
    if (Number.isInteger(body.dailyPushCap)) patch.dailyPushCap = body.dailyPushCap;
    if (typeof body.liveRacing === "boolean") patch.liveRacing = body.liveRacing;
    const prefs = await savePrefs(me(req).id, patch);
    forgetUserKey(me(req).id, "alert-prefs");
    res.json({ prefs });
  }),
);

router.post(
  "/events",
  asyncRoute(async (req, res) => {
    const event = typeof req.body?.event === "string" ? req.body.event : "";
    const props = req.body?.props && typeof req.body.props === "object" ? req.body.props : {};
    if (event === "alert_opened" || event === "push_prompt" || event === "track_view") {
      await recordAppEvent(me(req).id, event, props);
      if (event === "alert_opened" && typeof props.deliveryId === "string") await markOpened(props.deliveryId, me(req).id);
    }
    res.json({ ok: true });
  }),
);

router.post(
  "/sms-opt-in",
  asyncRoute(async (req, res) => {
    const on = req.body?.on !== false;
    const source = typeof req.body?.source === "string" ? req.body.source.slice(0, 40) : "settings";
    const { data, error } = await supabase.rpc("alert_set_sms_opt_in", { p_user: me(req).id, p_on: on, p_source: source });
    if (error) return void res.status(schemaMissing(error) ? 503 : 400).json({ error: "SMS alerts aren't available yet." });
    if (on && data !== true && data !== "t" && data !== "true") {
      return void res.status(400).json({ error: "Verify a phone number before turning on SMS alerts." });
    }
    res.json({ ok: true, on });
  }),
);

router.post(
  "/push-opt-in",
  asyncRoute(async (req, res) => {
    const source = typeof req.body?.source === "string" ? req.body.source.slice(0, 40) : "settings";
    await supabase.rpc("alert_set_push_enabled", { p_user: me(req).id, p_on: true, p_source: source });
    await recordAppEvent(me(req).id, "push_opt_in", { source });
    res.json({ ok: true });
  }),
);

admin.use(requireAuth, requireRole("admin"));
admin.get(
  "/metrics",
  asyncRoute(async (req: Request, res: Response) => {
    const day = typeof req.query.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day) ? req.query.day : new Date().toISOString().slice(0, 10);
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from("alert_deliveries")
      .select("alert_type,channel,opened_at,created_at")
      .gte("created_at", `${day}T00:00:00Z`)
      .lt("created_at", `${next}T00:00:00Z`)
      .limit(5000);
    if (error) return void res.status(503).json({ error: "Alert metrics aren't available yet." });
    const byType: Record<string, { sent: number; opened: number; push: number; email: number; sms: number; bell: number }> = {};
    for (const row of data ?? []) {
      const key = String(row.alert_type);
      byType[key] ??= { sent: 0, opened: 0, push: 0, email: 0, sms: 0, bell: 0 };
      byType[key].sent++;
      if (row.opened_at) byType[key].opened++;
      if (row.channel === "push") byType[key].push++;
      if (row.channel === "email") byType[key].email++;
      if (row.channel === "sms") byType[key].sms++;
      if (row.channel === "bell") byType[key].bell++;
    }
    const [{ count: active }, { count: withPush }, { data: sources }] = await Promise.all([
      supabase.from("accounts").select("id", { count: "exact", head: true }).eq("status", "active"),
      supabase.from("accounts").select("id", { count: "exact", head: true }).eq("status", "active").eq("push_enabled", true),
      supabase.from("accounts").select("push_opt_in_source").eq("status", "active").limit(2000),
    ]);
    const optInsBySource: Record<string, number> = {};
    for (const row of sources ?? []) {
      if (!row.push_opt_in_source) continue;
      const source = String(row.push_opt_in_source);
      optInsBySource[source] = (optInsBySource[source] ?? 0) + 1;
    }
    const activeUsers = active ?? 0;
    const pushUsers = withPush ?? 0;
    res.json({
      day,
      types: byType,
      pushOptIn: {
        activeUsers,
        usersWithPush: pushUsers,
        rate: activeUsers ? pushUsers / activeUsers : 0,
        bySource: optInsBySource,
      },
      fallback: {
        email: (data ?? []).filter((row: { channel: string }) => row.channel === "email").length,
        sms: (data ?? []).filter((row: { channel: string }) => row.channel === "sms").length,
      },
    });
  }),
);

export { admin as alertAdminRoutes };
export default router;
