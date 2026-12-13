/**
 * Account deletion, reports, blocks, and native push tokens for the iOS and Android apps.
 * Each route is off unless its flag is exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { featureGate } from "../lib/features";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { notify } from "../lib/notify";
import { forgetAccount } from "../lib/sessionCache";
import { accessToken, clearSession } from "../lib/identity";
import { destroySession } from "../middleware/auth";

const REASONS = new Set(["spam", "harassment", "scam", "inappropriate", "other"]);
const TARGETS = new Set(["post", "profile", "message", "listing"]);

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

export const deleteAccount = [
  requireAuth,
  featureGate("accountDeletion"),
  asyncRoute(async (req: Request, res: Response) => {
    if (req.body?.confirm !== "DELETE") {
      return res.status(400).json({ error: "Type DELETE to close this account." });
    }
    const userId = me(req).id;
    const { error } = await supabase.rpc("delete_my_account", { p_user: userId });
    if (error) return res.status(503).json({ error: "The account could not be closed." });
    const token = accessToken(req);
    clearSession(res);
    if (token) destroySession(token);
    forgetAccount(userId);
    if (token) {
      await supabase.auth.admin.signOut(token, "global").catch(() => undefined);
      await supabase.auth.admin.updateUserById(userId, { ban_duration: "876000h" }).catch(() => undefined);
    }
    res.json({ ok: true });
  }),
];

const reports = Router();
reports.use(requireAuth, featureGate("reports"));
reports.post(
  "/",
  authLimit("content-report", 8, 60 * 60_000),
  asyncRoute(async (req: Request, res: Response) => {
    const targetType = req.body?.targetType;
    const targetId = req.body?.targetId;
    const reason = req.body?.reason;
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    if (!TARGETS.has(targetType) || !isUuid(targetId) || !REASONS.has(reason)) {
      return res.status(400).json({ error: "Choose what you are reporting and why." });
    }
    const { data, error } = await supabase
      .from("content_reports")
      .insert({ reporter_id: me(req).id, target_type: targetType, target_id: targetId, reason, note })
      .select("id")
      .single();
    if (error || !data) return res.status(503).json({ error: "The report could not be saved." });
    const staff = await supabase.from("accounts").select("id").in("platform_role", ["admin", "superadmin"]).eq("status", "active");
    notify({
      kind: "community",
      to: (staff.data ?? []).map((row) => row.id as string),
      title: "New report",
      body: "A member reported something on Stayblz.",
      link: "/admin",
      ref: `report:${data.id}`,
    });
    res.status(201).json({ id: data.id });
  }),
);

export const reportRoutes = reports;

const adminReports = Router();
adminReports.use(requireAuth, requireRole("admin"), featureGate("reports"));
adminReports.get(
  "/",
  asyncRoute(async (_req, res) => {
    const { data, error } = await supabase
      .from("content_reports")
      .select("id,target_type,target_id,reason,note,status,created_at")
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return res.status(503).json({ error: "Reports could not be loaded." });
    res.json({ reports: data ?? [] });
  }),
);
adminReports.post(
  "/:id/resolve",
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That report is not on file." });
    const { data, error } = await supabase
      .from("content_reports")
      .update({ status: "resolved", resolved_by: me(req).id, resolved_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("status", "open")
      .select("id")
      .maybeSingle();
    if (error) return res.status(503).json({ error: "The report could not be updated." });
    if (!data) return res.status(404).json({ error: "That report is not open." });
    res.json({ id: data.id, status: "resolved" });
  }),
);

export const reportAdminRoutes = adminReports;

const users = Router();
users.use(requireAuth, featureGate("reports"));
users.post(
  "/:id/block",
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id) || req.params.id === me(req).id) {
      return res.status(400).json({ error: "Choose someone else to block." });
    }
    const { error } = await supabase.rpc("chat_block_set", { p_user: me(req).id, p_other: req.params.id, p_block: true });
    if (error) return res.status(503).json({ error: "That person could not be blocked." });
    res.json({ blocked: true });
  }),
);
users.delete(
  "/:id/block",
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That person is not on file." });
    const { error } = await supabase.rpc("chat_block_set", { p_user: me(req).id, p_other: req.params.id, p_block: false });
    if (error) return res.status(503).json({ error: "That block could not be removed." });
    res.json({ blocked: false });
  }),
);

export const userBlockRoutes = users;

const push = Router();
push.use(requireAuth, featureGate("nativePush"));
push.post(
  "/native-token",
  asyncRoute(async (req: Request, res: Response) => {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    const platform = req.body?.platform;
    if ((platform !== "ios" && platform !== "android") || token.length < 16 || token.length > 4096) {
      return res.status(400).json({ error: "Send the device token and whether it is ios or android." });
    }
    const { error } = await supabase.from("native_push_tokens").upsert(
      { user_id: me(req).id, token, platform },
      { onConflict: "token" },
    );
    if (error) return res.status(503).json({ error: "The device could not be saved." });
    res.json({ ok: true });
  }),
);
push.delete(
  "/native-token",
  asyncRoute(async (req: Request, res: Response) => {
    const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
    if (!token) return res.status(400).json({ error: "Send the device token." });
    await supabase.from("native_push_tokens").delete().eq("user_id", me(req).id).eq("token", token);
    res.json({ ok: true });
  }),
);

export const nativePushRoutes = push;
