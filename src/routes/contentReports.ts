import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { reportsOn } from "../lib/features";
import { supabase } from "../lib/supabase";
import { schemaMissing, warnOnce } from "../lib/schemaGap";

const router = Router();
const TARGETS = new Set(["post", "profile", "message", "listing", "user"]);
const REASONS = new Set(["spam", "harassment", "scam", "inappropriate", "other"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hidden(res: Response) {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
}

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

async function reportsReady(res: Response) {
  const { error } = await supabase.from("content_reports").select("id").limit(1);
  if (!error) return true;
  if (schemaMissing(error)) {
    warnOnce("content-reports-schema", "[reports] migration 202701080001 is not applied");
    res.status(503).json({ error: "Reports are not ready yet.", code: "schema_pending" });
    return false;
  }
  res.status(503).json({ error: "Reports are unavailable. Try again shortly.", code: "reports_unavailable" });
  return false;
}

router.post(
  "/reports",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!reportsOn()) return hidden(res);
    if (!(await reportsReady(res))) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const targetType = typeof body.targetType === "string" ? body.targetType : "";
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
    const reason = typeof body.reason === "string" ? body.reason : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 1000) : "";
    if (!TARGETS.has(targetType) || !targetId || targetId.length > 80 || !REASONS.has(reason)) {
      res.status(400).json({ error: "Choose what to report and why.", code: "invalid_report" });
      return;
    }
    const inserted = await supabase
      .from("content_reports")
      .insert({
        reporter_id: me(req).id,
        target_type: targetType,
        target_id: targetId,
        reason,
        note,
      })
      .select("id,status,created_at")
      .single();
    if (inserted.error) {
      res.status(503).json({ error: "The report could not be saved.", code: "reports_unavailable" });
      return;
    }
    res.status(201).json({ report: inserted.data });
  }),
);

router.get(
  "/admin/reports",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    if (!reportsOn()) return hidden(res);
    if (!(await reportsReady(res))) return;
    const { data, error } = await supabase
      .from("content_reports")
      .select("id,reporter_id,target_type,target_id,reason,note,status,resolution,created_at,resolved_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) {
      res.status(503).json({ error: "Reports could not be loaded.", code: "reports_unavailable" });
      return;
    }
    res.json({ reports: data ?? [] });
  }),
);

router.post(
  "/admin/reports/:id/resolve",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    if (!reportsOn()) return hidden(res);
    if (!(await reportsReady(res))) return;
    if (!UUID.test(req.params.id)) {
      res.status(404).json({ error: "That report wasn't found." });
      return;
    }
    const action = typeof req.body?.action === "string" ? req.body.action : "";
    const resolution = typeof req.body?.resolution === "string" ? req.body.resolution.trim().slice(0, 500) : "";
    if (action !== "dismiss" && action !== "hide") {
      res.status(400).json({ error: "Choose dismiss or hide.", code: "invalid_report" });
      return;
    }
    const found = await supabase.from("content_reports").select("id,target_type,target_id,status").eq("id", req.params.id).maybeSingle();
    if (!found.data) {
      res.status(404).json({ error: "That report wasn't found." });
      return;
    }
    if (action === "hide" && found.data.target_type === "post" && UUID.test(found.data.target_id)) {
      await supabase.from("community_posts").update({ hidden_at: new Date().toISOString() }).eq("id", found.data.target_id);
    }
    const updated = await supabase
      .from("content_reports")
      .update({
        status: action === "hide" ? "actioned" : "dismissed",
        resolution,
        resolved_by: me(req).id,
        resolved_at: new Date().toISOString(),
      })
      .eq("id", req.params.id)
      .select("id,status,resolution,resolved_at")
      .single();
    if (updated.error) {
      res.status(503).json({ error: "The report could not be updated.", code: "reports_unavailable" });
      return;
    }
    res.json({ report: updated.data });
  }),
);

export default router;
