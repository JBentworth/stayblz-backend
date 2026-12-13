import { Router, type Request } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import { isTvTarget } from "../lib/tvAlerts";
import { tvAlertMetrics } from "../lib/tvAlertSend";

const me = (req: Request) => (req as AuthenticatedRequest).user;

export const tvAlertRoutes = Router();
const member = [requireAuth, featureGate("tvAlerts")] as const;

tvAlertRoutes.get(
  "/alerts/mine",
  ...member,
  asyncRoute(async (req, res) => {
    const userId = me(req).id;
    const [{ data: subscriptions }, { data: preferences }] = await Promise.all([
      supabase.from("tv_alert_subscriptions").select("id,target_type,target_id,heads_up,starts_at,created_at").eq("user_id", userId).order("created_at", { ascending: false }),
      supabase.from("tv_alert_preferences").select("timezone,live_during_quiet").eq("user_id", userId).maybeSingle(),
    ]);
    res.json({
      subscriptions: subscriptions ?? [],
      preferences: {
        timezone: preferences?.timezone ?? "America/Denver",
        liveDuringQuiet: preferences?.live_during_quiet === true,
      },
    });
  }),
);

tvAlertRoutes.put(
  "/alerts/preferences",
  ...member,
  asyncRoute(async (req, res) => {
    const timezone = typeof req.body?.timezone === "string" ? req.body.timezone.trim() : "";
    if (!timezone || timezone.length > 64) return res.status(400).json({ error: "Say which timezone these quiet hours use." });
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
    } catch {
      return res.status(400).json({ error: "That timezone isn't recognized." });
    }
    const liveDuringQuiet = req.body?.liveDuringQuiet === true;
    const { error } = await supabase.from("tv_alert_preferences").upsert(
      { user_id: me(req).id, timezone, live_during_quiet: liveDuringQuiet, updated_at: new Date().toISOString() },
      { onConflict: "user_id" },
    );
    if (error) return res.status(503).json({ error: "Those alert settings couldn't be saved." });
    res.json({ timezone, liveDuringQuiet });
  }),
);

tvAlertRoutes.post(
  "/alerts",
  ...member,
  asyncRoute(async (req, res) => {
    const targetType = req.body?.targetType;
    const targetId = typeof req.body?.targetId === "string" ? req.body.targetId.trim().slice(0, 120) : "";
    if (!isTvTarget(targetType) || (targetType !== "all_live" && !targetId)) {
      return res.status(400).json({ error: "Say what you want alerts for." });
    }
    const headsUp = req.body?.headsUp === true;
    const startsAt = typeof req.body?.startsAt === "string" && !Number.isNaN(Date.parse(req.body.startsAt)) ? req.body.startsAt : null;
    const { data, error } = await supabase
      .from("tv_alert_subscriptions")
      .upsert(
        { user_id: me(req).id, target_type: targetType, target_id: targetType === "all_live" ? "" : targetId, heads_up: headsUp, starts_at: startsAt },
        { onConflict: "user_id,target_type,target_id" },
      )
      .select("id,target_type,target_id,heads_up,starts_at,created_at")
      .single();
    if (error || !data) return res.status(503).json({ error: "That alert couldn't be saved." });
    res.status(201).json({ subscription: data });
  }),
);

tvAlertRoutes.delete(
  "/alerts",
  ...member,
  asyncRoute(async (req, res) => {
    const targetType = req.body?.targetType;
    const targetId = typeof req.body?.targetId === "string" ? req.body.targetId.trim() : "";
    if (!isTvTarget(targetType)) return res.status(400).json({ error: "Say which alert to remove." });
    const { error } = await supabase
      .from("tv_alert_subscriptions")
      .delete()
      .eq("user_id", me(req).id)
      .eq("target_type", targetType)
      .eq("target_id", targetType === "all_live" ? "" : targetId);
    if (error) return res.status(503).json({ error: "That alert couldn't be removed." });
    res.json({ removed: true });
  }),
);

tvAlertRoutes.post(
  "/alerts/opened",
  ...member,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.body?.id)) return res.status(400).json({ error: "Say which alert you opened." });
    const { data, error } = await supabase
      .from("tv_alert_deliveries")
      .update({ status: "opened", opened_at: new Date().toISOString() })
      .eq("id", req.body.id)
      .eq("user_id", me(req).id)
      .select("id,alert_type,status")
      .maybeSingle();
    if (error || !data) return res.status(404).json({ error: "That alert isn't available." });
    res.json({ alert: data });
  }),
);

export const tvAlertAdmin = Router();
tvAlertAdmin.use(requireAuth, requireRole("admin"), featureGate("tvAlerts"));
tvAlertAdmin.get(
  "/metrics",
  asyncRoute(async (_req, res) => {
    res.json({ metrics: await tvAlertMetrics() });
  }),
);
