/**
 * Client Foaling Tracker sharing.
 * Staff routes mount behind requireAuth + requireStable.
 * Client reads use signed-in Stayblz auth, or a share token.
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncRoute } from "../middleware/asyncRoute";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid, type StableRequest } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { featureOn } from "../lib/features";
import { notify } from "../lib/notify";
import { bad, clip, missingSchema, notFound, unavailable } from "../lib/repro";
import {
  SHARE_TABLE,
  addShareMares,
  asShare,
  boolOr,
  existingActiveShare,
  findActiveShareByToken,
  lookupPeople,
  maresForShares,
  newClientShareToken,
  normalizeEmail,
  replaceShareMares,
  resolveStableMares,
  sharePathFor,
  sharesForClient,
  staffShareOut,
  trackerForShares,
  type ShareRow,
} from "../lib/reproClientShares";

const staff = Router();
const client = Router();

const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;
const signedIn = (req: Request) => (req as AuthenticatedRequest).user;
const bodyOf = (req: Request) => (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {});
const textParam = (value: unknown) => (typeof value === "string" ? value : "");

function gate(req: Request, res: Response, next: () => void) {
  if (!featureOn("reproduction")) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
}

staff.use(gate);
client.use(gate);

const uuidList = z.array(z.string().uuid()).max(80);

const createBody = z.object({
  client_user_id: z.string().uuid().nullable().optional(),
  clientUserId: z.string().uuid().nullable().optional(),
  billing_client_id: z.string().uuid().nullable().optional(),
  billingClientId: z.string().uuid().nullable().optional(),
  client_name: z.string().max(120).optional(),
  clientName: z.string().max(120).optional(),
  client_email: z.string().max(254).optional(),
  clientEmail: z.string().max(254).optional(),
  mare_ids: uuidList.optional(),
  mareIds: uuidList.optional(),
  include_photo_checkins: z.boolean().optional(),
  includePhotoCheckins: z.boolean().optional(),
  include_shot_reminders: z.boolean().optional(),
  includeShotReminders: z.boolean().optional(),
  include_camera_snapshots: z.boolean().optional(),
  includeCameraSnapshots: z.boolean().optional(),
  notify_on_foaling_alerts: z.boolean().optional(),
  notifyOnFoalingAlerts: z.boolean().optional(),
  note: z.string().max(2000).nullable().optional(),
  send_invite_notice: z.boolean().optional(),
  sendInviteNotice: z.boolean().optional(),
});

const patchBody = createBody.extend({
  active: z.boolean().optional(),
});

function pickUuid(body: Record<string, unknown>, snake: string, camel: string) {
  const value = body[camel] ?? body[snake];
  return typeof value === "string" && isUuid(value) ? value : null;
}

function pickMareIds(body: Record<string, unknown>) {
  const raw = body.mareIds ?? body.mare_ids;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === "string" && isUuid(id));
}

async function loadShareMares(share: ShareRow) {
  const map = await maresForShares([share.id]);
  const ids = map.get(share.id) ?? [];
  if (!ids.length) return [] as Record<string, unknown>[];
  const { data, error } = await supabase.from("repro_mares").select("*").eq("stable_id", share.stable_id).in("id", ids);
  if (error) throw error;
  return (data ?? []) as Record<string, unknown>[];
}

async function billingClientOnStable(stableId: string, billingClientId: string | null) {
  if (!billingClientId) return null;
  const { data } = await supabase
    .from("billing_clients")
    .select("id,name,email")
    .eq("id", billingClientId)
    .eq("stable_id", stableId)
    .eq("archived", false)
    .maybeSingle();
  return data ?? null;
}

async function accountOnStayblz(userId: string | null) {
  if (!userId) return null;
  const { data } = await supabase.from("accounts").select("id,first_name,last_name,email,status").eq("id", userId).maybeSingle();
  if (!data || data.status !== "active") return null;
  return data;
}

function schemaFail(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (missingSchema(res, error)) return true;
  unavailable(res);
  return true;
}

staff.get(
  "/client-shares",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from(SHARE_TABLE).select("*").eq("stable_id", st(req).id).order("created_at", { ascending: false }).limit(200);
    if (error) return schemaFail(res, error);
    const shares = ((data ?? []) as Record<string, unknown>[]).map(asShare);
    const mareMap = await maresForShares(shares.map((share) => share.id));
    const mareIds = [...new Set([...mareMap.values()].flat())];
    const mares = mareIds.length
      ? (((await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).in("id", mareIds)).data ?? []) as Record<string, unknown>[])
      : [];
    const byId = new Map(mares.map((row) => [String(row.id), row]));
    const out = [];
    for (const share of shares) {
      const assigned = (mareMap.get(share.id) ?? []).map((id) => byId.get(id)).filter((row): row is Record<string, unknown> => !!row);
      out.push(await staffShareOut(share, assigned));
    }
    res.json({ shares: out });
  }),
);

staff.get(
  "/client-shares/lookup-members",
  asyncRoute(async (req, res) => {
    const q = textParam(req.query.q);
    res.json(await lookupPeople(st(req).id, q));
  }),
);

staff.post(
  "/client-shares",
  asyncRoute(async (req, res) => {
    const parsed = createBody.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the client share details.");
    const body = bodyOf(req);
    const mareIds = pickMareIds(body);
    if (!mareIds.length) return bad(res, "Choose at least one mare in this stable.");
    const resolved = await resolveStableMares(st(req).id, mareIds);
    if ("error" in resolved && resolved.error) return schemaFail(res, resolved.error);
    if ((resolved.missing ?? []).length || !(resolved.mares ?? []).length) return bad(res, "Choose mares that belong to this stable.");
    const clientUserId = pickUuid(body, "client_user_id", "clientUserId");
    const billingClientId = pickUuid(body, "billing_client_id", "billingClientId");
    if (billingClientId && !(await billingClientOnStable(st(req).id, billingClientId))) return bad(res, "Choose a billing client in this stable.");
    const account = await accountOnStayblz(clientUserId);
    if (clientUserId && !account) return bad(res, "Choose a Stayblz member.");
    const billing = await billingClientOnStable(st(req).id, billingClientId);
    const clientName =
      clip(body.clientName ?? body.client_name, 120) ||
      (account ? `${account.first_name ?? ""} ${account.last_name ?? ""}`.trim() : "") ||
      (billing?.name as string) ||
      "";
    if (!clientName) return bad(res, "Give the client's name.");
    const clientEmail = normalizeEmail(body.clientEmail ?? body.client_email) || normalizeEmail(account?.email) || normalizeEmail(billing?.email) || null;
    const existing = await existingActiveShare(st(req).id, clientUserId, billingClientId);
    if (existing.error) return schemaFail(res, existing.error);
    const toggles = {
      include_photo_checkins: boolOr(body.includePhotoCheckins ?? body.include_photo_checkins, existing.data?.include_photo_checkins ?? true),
      include_shot_reminders: boolOr(body.includeShotReminders ?? body.include_shot_reminders, existing.data?.include_shot_reminders ?? true),
      include_camera_snapshots: boolOr(body.includeCameraSnapshots ?? body.include_camera_snapshots, existing.data?.include_camera_snapshots ?? false),
      notify_on_foaling_alerts: boolOr(body.notifyOnFoalingAlerts ?? body.notify_on_foaling_alerts, existing.data?.notify_on_foaling_alerts ?? true),
    };
    const note = body.note === undefined ? existing.data?.note ?? null : clip(body.note, 2000) || null;
    const mareRowIds = (resolved.mares ?? []).map((row) => String(row.id));
    let share: ShareRow;
    let created = false;
    if (existing.data) {
      const updated = await supabase
        .from(SHARE_TABLE)
        .update({
          client_name: clientName,
          client_email: clientEmail,
          billing_client_id: billingClientId ?? existing.data.billing_client_id,
          ...toggles,
          note,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.data.id)
        .eq("stable_id", st(req).id)
        .select("*")
        .single();
      if (updated.error || !updated.data) return schemaFail(res, updated.error);
      const addError = await addShareMares(existing.data.id, mareRowIds);
      if (addError) return schemaFail(res, addError);
      share = asShare(updated.data as Record<string, unknown>);
    } else {
      const token = newClientShareToken();
      const inserted = await supabase
        .from(SHARE_TABLE)
        .insert({
          stable_id: st(req).id,
          client_user_id: clientUserId,
          billing_client_id: billingClientId,
          client_name: clientName,
          client_email: clientEmail,
          share_token: token,
          ...toggles,
          note,
          created_by: me(req).id,
        })
        .select("*")
        .single();
      if (inserted.error || !inserted.data) return schemaFail(res, inserted.error);
      const addError = await addShareMares(String(inserted.data.id), mareRowIds);
      if (addError) return schemaFail(res, addError);
      share = asShare(inserted.data as Record<string, unknown>);
      created = true;
    }
    const sendNotice = body.sendInviteNotice === true || body.send_invite_notice === true;
    if (sendNotice && share.client_user_id) {
      notify({
        kind: "reproduction",
        to: [share.client_user_id],
        actor: me(req).id,
        title: "Foaling Tracker shared with you",
        body: `${st(req).displayName || "Your barn"} shared live foaling tracking for your mares.`,
        link: "/foaling-tracker",
        ref: `repro-foaling-share:${share.id}`,
      });
    }
    const assigned = await loadShareMares(share);
    res.status(created ? 201 : 200).json({
      share: await staffShareOut(share, assigned),
      sharePath: sharePathFor(share.share_token),
      noticeSent: sendNotice && !!share.client_user_id,
    });
  }),
);

staff.patch(
  "/client-shares/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That share");
    const parsed = patchBody.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the client share details.");
    const body = bodyOf(req);
    const current = await supabase.from(SHARE_TABLE).select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (current.error) return schemaFail(res, current.error);
    if (!current.data) return notFound(res, "That share");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof body.active === "boolean") patch.active = body.active;
    if (body.includePhotoCheckins !== undefined || body.include_photo_checkins !== undefined) {
      patch.include_photo_checkins = boolOr(body.includePhotoCheckins ?? body.include_photo_checkins, true);
    }
    if (body.includeShotReminders !== undefined || body.include_shot_reminders !== undefined) {
      patch.include_shot_reminders = boolOr(body.includeShotReminders ?? body.include_shot_reminders, true);
    }
    if (body.includeCameraSnapshots !== undefined || body.include_camera_snapshots !== undefined) {
      patch.include_camera_snapshots = boolOr(body.includeCameraSnapshots ?? body.include_camera_snapshots, false);
    }
    if (body.notifyOnFoalingAlerts !== undefined || body.notify_on_foaling_alerts !== undefined) {
      patch.notify_on_foaling_alerts = boolOr(body.notifyOnFoalingAlerts ?? body.notify_on_foaling_alerts, true);
    }
    if (body.note !== undefined) patch.note = clip(body.note, 2000) || null;
    if (body.clientName !== undefined || body.client_name !== undefined) {
      const name = clip(body.clientName ?? body.client_name, 120);
      if (!name) return bad(res, "Give the client's name.");
      patch.client_name = name;
    }
    if (body.clientEmail !== undefined || body.client_email !== undefined) patch.client_email = normalizeEmail(body.clientEmail ?? body.client_email) || null;
    const updated = await supabase.from(SHARE_TABLE).update(patch).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (updated.error) return schemaFail(res, updated.error);
    if (!updated.data) return notFound(res, "That share");
    if (body.mareIds !== undefined || body.mare_ids !== undefined) {
      const mareIds = pickMareIds(body);
      const resolved = await resolveStableMares(st(req).id, mareIds);
      if ("error" in resolved && resolved.error) return schemaFail(res, resolved.error);
      if ((resolved.missing ?? []).length) return bad(res, "Choose mares that belong to this stable.");
      const replaceError = await replaceShareMares(req.params.id, (resolved.mares ?? []).map((row) => String(row.id)));
      if (replaceError) return schemaFail(res, replaceError);
    }
    const share = asShare(updated.data as Record<string, unknown>);
    res.json({ share: await staffShareOut(share, await loadShareMares(share)) });
  }),
);

staff.delete(
  "/client-shares/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That share");
    const updated = await supabase
      .from(SHARE_TABLE)
      .update({ active: false, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (updated.error) return schemaFail(res, updated.error);
    if (!updated.data) return notFound(res, "That share");
    res.json({ ok: true, share: await staffShareOut(asShare(updated.data as Record<string, unknown>), []) });
  }),
);

client.get(
  "/",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = signedIn(req);
    const loaded = await sharesForClient(user.id, user.email);
    if (loaded.error) return schemaFail(res, loaded.error);
    const payload = await trackerForShares(loaded.shares ?? []);
    res.json(payload);
  }),
);

client.get(
  "/token/:token",
  asyncRoute(async (req, res) => {
    const loaded = await findActiveShareByToken(textParam(req.params.token));
    if ("error" in loaded) {
      if (loaded.error === "schema") return missingSchema(res, { code: "42P01" });
      if (loaded.error === "unavailable") return unavailable(res);
      return notFound(res, "That Foaling Tracker");
    }
    const payload = await trackerForShares([loaded.data]);
    res.json(payload);
  }),
);

export const reproClientShareStaff = staff;
export const reproFoalingTrackerClient = client;
