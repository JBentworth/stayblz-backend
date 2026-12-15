import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { notify } from "../lib/notify";
import { horseRole } from "../lib/communityHorses";
import { CareInputError, newToken, tokenHash } from "../lib/careNetwork";
import { chargeInput, shareInput, stayBill, stayPatch } from "../lib/careShare";
import { careSimpleShareOn } from "../lib/features";
import { utahToday } from "../lib/appTime";
import { siteOrigin } from "../lib/site";

/**
 * Share a horse with a trainer, vet, or farrier without an ownership claim.
 * Off unless FEATURE_CARE_SIMPLE_SHARE is exactly "on".
 * A co-owner may invite. Care records stay read-only for a co-owner.
 * Nothing here sends email or SMS, and nothing takes a payment.
 */
export const careShareRoutes = Router();

function shareOn(_req: Request, res: Response, next: () => void) {
  if (!careSimpleShareOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
  next();
}

const guard = [requireAuth, shareOn] as const;

const me = (req: Request) => (req as AuthenticatedRequest).user;
const bad = (res: Response, error: unknown) =>
  res.status(400).json({ error: error instanceof CareInputError ? error.message : "Check the form and try again." });
const unavailable = (res: Response, error?: { message?: string } | null) => {
  if (error) console.warn("[care-share]", error.message);
  return res.status(503).json({ error: "Care is busy. Try again in a moment." });
};
const notFound = (res: Response) => res.status(404).json({ error: "That isn't available." });

type ShareRow = {
  id: string;
  horse_id: string;
  role: string;
  permission: string;
  invitee_account_id: string | null;
  invitee_name: string;
  invitee_email: string;
  invitee_phone: string;
  status: string;
  token_expires: string | null;
  day_rate_cents: number | null;
  arrived_at: string | null;
  left_at: string | null;
  access_after_leave: string;
  created_by: string;
  created_at: string;
  ended_at: string | null;
};

async function namesOf(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, string>();
  const { data, error } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique);
  if (error) throw error;
  return new Map((data ?? []).map((row) => [row.id as string, `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim() || "Stayblz member"]));
}

async function horseOf(id: string) {
  const { data, error } = await supabase.from("owner_horses").select("id,owner_id,name,breed,visibility").eq("id", id).maybeSingle();
  if (error) throw error;
  return data;
}

function ownerSide(role: string | null) {
  return role === "lead" || role === "coowner";
}

async function chargesOf(shareId: string) {
  const { data, error } = await supabase.from("care_charges").select("id,description,charged_on,amount_cents,created_by,created_at").eq("share_id", shareId).order("charged_on");
  if (error) throw error;
  return data ?? [];
}

async function eventsOf(shareId: string) {
  const { data, error } = await supabase.from("care_stay_events").select("id,field,old_value,new_value,changed_by,changed_at,needs_confirm,confirmed_by,confirmed_at").eq("share_id", shareId).order("changed_at");
  if (error) throw error;
  return data ?? [];
}

async function present(row: ShareRow, viewer: string) {
  const [charges, events, people] = await Promise.all([
    chargesOf(row.id),
    eventsOf(row.id),
    namesOf([row.created_by, row.invitee_account_id ?? ""]),
  ]);
  const eventPeople = await namesOf(events.flatMap((event) => [event.changed_by as string, (event.confirmed_by as string) || ""]));
  for (const [id, name] of eventPeople) people.set(id, name);
  const bill = stayBill({
    arrivedAt: row.arrived_at,
    leftAt: row.left_at,
    dayRateCents: row.day_rate_cents,
    charges: charges.map((charge) => ({ amountCents: charge.amount_cents as number })),
    today: utahToday(),
  });
  const invitee = row.invitee_account_id === viewer;
  const otherSide = (changedBy: string) => (invitee ? changedBy !== row.invitee_account_id : changedBy === row.invitee_account_id);
  return {
    id: row.id,
    horseId: row.horse_id,
    role: row.role,
    permission: row.permission,
    name: row.invitee_name || (row.invitee_account_id ? people.get(row.invitee_account_id) : "") || "Invited",
    email: row.invitee_email,
    phone: row.invitee_phone,
    accountId: row.invitee_account_id,
    status: row.status,
    arrivedAt: row.arrived_at ? String(row.arrived_at).slice(0, 10) : null,
    leftAt: row.left_at ? String(row.left_at).slice(0, 10) : null,
    accessAfterLeave: row.access_after_leave,
    dayRateCents: row.day_rate_cents,
    createdAt: row.created_at,
    endedAt: row.ended_at,
    bill,
    events: events.map((event) => ({
      id: event.id,
      field: event.field,
      from: event.old_value,
      to: event.new_value,
      changedBy: people.get(event.changed_by) ?? "Stayblz member",
      changedAt: event.changed_at,
      needsConfirm: event.needs_confirm === true && !event.confirmed_at,
      confirmedBy: event.confirmed_by ? people.get(event.confirmed_by) ?? "Stayblz member" : null,
      confirmedAt: event.confirmed_at,
      canConfirm: event.needs_confirm === true && !event.confirmed_at && event.changed_by !== viewer && otherSide(event.changed_by as string),
    })),
    charges: charges.map((charge) => ({
      id: charge.id,
      description: charge.description,
      date: String(charge.charged_on).slice(0, 10),
      amountCents: charge.amount_cents,
      createdAt: charge.created_at,
    })),
  };
}

careShareRoutes.get(
  "/care-shares/assigned",
  ...guard,
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const { data, error } = await supabase
      .from("care_shares")
      .select("*")
      .eq("invitee_account_id", viewer)
      .in("status", ["invited", "active"])
      .order("created_at", { ascending: false });
    if (error) return unavailable(res, error);
    const rows = (data ?? []) as ShareRow[];
    const horseIds = [...new Set(rows.map((row) => row.horse_id))];
    const { data: horses, error: horseError } = horseIds.length
      ? await supabase.from("owner_horses").select("id,name,owner_id,breed").in("id", horseIds)
      : { data: [], error: null };
    if (horseError) return unavailable(res, horseError);
    const byHorse = new Map((horses ?? []).map((horse) => [horse.id as string, horse]));
    const owners = await namesOf((horses ?? []).map((horse) => horse.owner_id as string)).catch((err) => {
      unavailable(res, err);
      return null;
    });
    if (!owners) return;
    const listed = [];
    for (const row of rows) {
      const horse = byHorse.get(row.horse_id);
      if (!horse) continue;
      const view = await present(row, viewer);
      listed.push({
        ...view,
        horseName: horse.name,
        breed: horse.breed,
        ownerName: owners.get(horse.owner_id) ?? "Stayblz member",
      });
    }
    res.json({ horses: listed, rule: stayBill({ arrivedAt: null, leftAt: null, dayRateCents: null, charges: [], today: utahToday() }).rule });
  }),
);

careShareRoutes.post(
  "/care-shares/accept",
  ...guard,
  asyncRoute(async (req, res) => {
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return res.status(400).json({ error: "That invite link isn't valid." });
    const { data, error } = await supabase.from("care_shares").select("*").eq("token_hash", tokenHash(token)).maybeSingle();
    if (error) return unavailable(res, error);
    if (!data || data.status !== "invited") return notFound(res);
    return activate(res, data as ShareRow, me(req).id);
  }),
);

careShareRoutes.get(
  "/horses/:id/shares",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    const horse = await horseOf(req.params.id).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (horse === undefined) return;
    if (!horse) return notFound(res);
    const viewer = me(req).id;
    const role = await horseRole(horse, viewer);
    const { data, error } = await supabase.from("care_shares").select("*").eq("horse_id", horse.id).order("created_at");
    if (error) return unavailable(res, error);
    const rows = ((data ?? []) as ShareRow[]).filter((row) => ownerSide(role) || row.invitee_account_id === viewer);
    if (!ownerSide(role) && !rows.length) return notFound(res);
    const shares = [];
    for (const row of rows) shares.push(await present(row, viewer));
    res.json({
      shares,
      canInvite: ownerSide(role),
      canWriteRecords: role === "lead",
      rule: stayBill({ arrivedAt: null, leftAt: null, dayRateCents: null, charges: [], today: utahToday() }).rule,
    });
  }),
);

careShareRoutes.post(
  "/horses/:id/shares",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    const horse = await horseOf(req.params.id).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (horse === undefined) return;
    if (!horse) return notFound(res);
    const viewer = me(req).id;
    const role = await horseRole(horse, viewer);
    if (!ownerSide(role)) return res.status(403).json({ error: "The person who added this horse, or a co-owner, can share it." });
    let input;
    try {
      input = shareInput(req.body ?? {});
    } catch (error) {
      return bad(res, error);
    }
    let accountId: string | null = null;
    let name = input.name;
    if (input.memberId) {
      if (!isUuid(input.memberId)) return res.status(400).json({ error: "Choose the person." });
      const { data } = await supabase.from("accounts").select("id,status,first_name,last_name,email").eq("id", input.memberId).maybeSingle();
      if (!data || data.status !== "active") return res.status(404).json({ error: "That person isn't on Stayblz." });
      accountId = data.id;
      name = name || `${data.first_name ?? ""} ${data.last_name ?? ""}`.trim();
    } else if (input.email) {
      const { data } = await supabase.from("accounts").select("id,status,first_name,last_name").ilike("email", input.email).maybeSingle();
      if (data?.status === "active") {
        accountId = data.id;
        name = name || `${data.first_name ?? ""} ${data.last_name ?? ""}`.trim();
      }
    }
    if (accountId === viewer || accountId === horse.owner_id) return res.status(400).json({ error: "That person already has this horse." });
    const invite = accountId ? null : newToken();
    const { data, error } = await supabase
      .from("care_shares")
      .insert({
        horse_id: horse.id,
        role: input.role,
        permission: input.permission,
        invitee_account_id: accountId,
        invitee_name: name,
        invitee_email: accountId ? "" : input.email,
        invitee_phone: accountId ? "" : input.phone,
        status: "invited",
        token_hash: invite?.hash ?? null,
        token_expires: invite ? new Date(Date.now() + 14 * 864e5).toISOString() : null,
        day_rate_cents: input.dayRateCents,
        arrived_at: input.arrivedAt,
        created_by: viewer,
      })
      .select("*")
      .single();
    if (error || !data) {
      if (error?.code === "23505") return res.status(409).json({ error: "That person already has this horse." });
      return unavailable(res, error);
    }
    const link = invite ? `${siteOrigin()}/care/share/${invite.token}` : null;
    if (accountId) {
      notify({
        kind: "care",
        to: [accountId],
        actor: viewer,
        title: `${horse.name} was shared with you`,
        body: `Accept to see ${horse.name} and the stay.`,
        link: "/account/assigned",
        ref: `care-share:${data.id}`,
      });
    }
    if (input.arrivedAt) {
      await supabase.from("care_stay_events").insert({
        share_id: data.id,
        field: "arrived_at",
        old_value: "",
        new_value: input.arrivedAt,
        changed_by: viewer,
        needs_confirm: true,
      });
    }
    res.status(201).json({
      share: await present(data as ShareRow, viewer),
      link,
      suggestedText: link ? `You're invited to ${horse.name} on Stayblz. Open this link: ${link}` : null,
    });
  }),
);

async function loadShare(horseId: string, shareId: string) {
  const { data, error } = await supabase.from("care_shares").select("*").eq("id", shareId).eq("horse_id", horseId).maybeSingle();
  if (error) throw error;
  return data as ShareRow | null;
}

async function party(row: ShareRow, viewer: string) {
  const horse = await horseOf(row.horse_id);
  if (!horse) return { horse: null, role: null as string | null, invitee: false };
  const role = await horseRole(horse, viewer);
  return { horse, role, invitee: row.invitee_account_id === viewer };
}

careShareRoutes.post(
  "/horses/:id/shares/:shareId/accept",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.shareId)) return notFound(res);
    const row = await loadShare(req.params.id, req.params.shareId).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (row === undefined) return;
    if (!row || row.status !== "invited") return notFound(res);
    const viewer = me(req);
    const email = (viewer.email ?? "").trim().toLowerCase();
    const mine = row.invitee_account_id === viewer.id || (!row.invitee_account_id && email && row.invitee_email === email);
    if (!mine) return notFound(res);
    return activate(res, row, viewer.id);
  }),
);

function expired(value: string | Date | null) {
  if (!value) return false;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) && time < Date.now();
}

async function activate(res: Response, row: ShareRow, viewer: string) {
  if (expired(row.token_expires as string | Date | null)) return res.status(410).json({ error: "This invite has expired." });
  const { data, error } = await supabase
    .from("care_shares")
    .update({ status: "active", invitee_account_id: viewer, token_hash: null })
    .eq("id", row.id)
    .eq("status", "invited")
    .select("*")
    .single();
  if (error || !data) return unavailable(res, error);
  const horse = await horseOf(row.horse_id);
  notify({
    kind: "care",
    to: [row.created_by],
    actor: viewer,
    title: "Share accepted",
    body: `{actor} accepted ${horse?.name ?? "the horse"}.`,
    link: `/account/horses/${row.horse_id}/care`,
    ref: `care-share-accept:${row.id}`,
  });
  res.json({ ok: true, share: await present(data as ShareRow, viewer) });
}

careShareRoutes.delete(
  "/horses/:id/shares/:shareId",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.shareId)) return notFound(res);
    const row = await loadShare(req.params.id, req.params.shareId).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (row === undefined) return;
    if (!row || row.status === "ended") return notFound(res);
    const { horse, role } = await party(row, me(req).id);
    if (!horse || !ownerSide(role)) return res.status(403).json({ error: "The person who added this horse, or a co-owner, can remove access." });
    const now = new Date().toISOString();
    const { error } = await supabase.from("care_shares").update({ status: "ended", ended_at: now, ended_by: me(req).id, token_hash: null }).eq("id", row.id);
    if (error) return unavailable(res, error);
    await supabase.from("care_stay_events").insert({
      share_id: row.id,
      field: "status",
      old_value: row.status,
      new_value: "ended",
      changed_by: me(req).id,
      needs_confirm: false,
    });
    if (row.invitee_account_id) {
      notify({
        kind: "care",
        to: [row.invitee_account_id],
        actor: me(req).id,
        title: "Access ended",
        body: `You no longer have ${horse.name}.`,
        link: "/account/assigned",
        ref: `care-share-end:${row.id}`,
      });
    }
    res.json({ ok: true, status: "ended" });
  }),
);

careShareRoutes.patch(
  "/horses/:id/shares/:shareId",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.shareId)) return notFound(res);
    const row = await loadShare(req.params.id, req.params.shareId).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (row === undefined) return;
    if (!row || row.status === "ended") return notFound(res);
    const viewer = me(req).id;
    const { horse, role, invitee } = await party(row, viewer);
    if (!horse || (!ownerSide(role) && !invitee)) return notFound(res);
    let input;
    try {
      input = stayPatch(req.body ?? {});
    } catch (error) {
      return bad(res, error);
    }
    if (input.endAccess && !ownerSide(role)) return res.status(403).json({ error: "The owner chooses whether access stays view-only or ends." });
    const patch: Record<string, unknown> = {};
    const events: { field: string; old_value: string; new_value: string; needs_confirm: boolean }[] = [];
    const note = (field: string, previous: string, next: string, confirm: boolean) => {
      const from = String(previous ?? "").slice(0, 40);
      const to = String(next ?? "").slice(0, 40);
      if (from === to) return;
      events.push({ field, old_value: from, new_value: to, needs_confirm: confirm });
    };
    if (input.arrivedAt !== undefined) {
      note("arrived_at", row.arrived_at ?? "", input.arrivedAt ?? "", true);
      patch.arrived_at = input.arrivedAt;
    }
    if (input.leftAt !== undefined) {
      note("left_at", row.left_at ?? "", input.leftAt ?? "", true);
      patch.left_at = input.leftAt;
    }
    if (input.dayRateCents !== undefined) {
      note("day_rate_cents", row.day_rate_cents == null ? "" : String(row.day_rate_cents), input.dayRateCents == null ? "" : String(input.dayRateCents), false);
      patch.day_rate_cents = input.dayRateCents;
    }
    const leaving = input.leftAt !== undefined && input.leftAt;
    if (leaving && input.endAccess === "end") {
      patch.status = "ended";
      patch.ended_at = new Date().toISOString();
      patch.ended_by = viewer;
      patch.access_after_leave = "end";
      patch.token_hash = null;
      note("status", row.status, "ended", false);
    } else if (leaving && ownerSide(role)) {
      patch.permission = "view";
      patch.access_after_leave = "view";
      note("permission", row.permission, "view", false);
    }
    const arrived = (patch.arrived_at === undefined ? row.arrived_at : patch.arrived_at) as string | null;
    const left = (patch.left_at === undefined ? row.left_at : patch.left_at) as string | null;
    if (arrived && left && left < arrived) return res.status(400).json({ error: "The departure date can't be before the arrival date." });
    if (!events.length) return res.status(400).json({ error: "Nothing to change." });
    const { data, error } = await supabase.from("care_shares").update(patch).eq("id", row.id).select("*").single();
    if (error || !data) return unavailable(res, error);
    for (const event of events) {
      const saved = await supabase.from("care_stay_events").insert({ ...event, share_id: row.id, changed_by: viewer });
      if (saved.error) return unavailable(res, saved.error);
    }
    const other = invitee ? [row.created_by] : row.invitee_account_id ? [row.invitee_account_id] : [];
    if (events.some((event) => event.needs_confirm) && other.length) {
      notify({
        kind: "care",
        to: other,
        actor: viewer,
        title: "Confirm the stay dates",
        body: `{actor} changed the stay for ${horse.name}.`,
        link: invitee ? `/account/horses/${horse.id}/care` : "/account/assigned",
        ref: `care-stay:${row.id}:${Date.now()}`,
      });
    }
    res.json({ share: await present(data as ShareRow, viewer) });
  }),
);

careShareRoutes.post(
  "/horses/:id/shares/:shareId/confirm",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.shareId)) return notFound(res);
    const row = await loadShare(req.params.id, req.params.shareId).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (row === undefined) return;
    if (!row) return notFound(res);
    const viewer = me(req).id;
    const { horse, role, invitee } = await party(row, viewer);
    if (!horse || (!ownerSide(role) && !invitee)) return notFound(res);
    const { data: open, error } = await supabase.from("care_stay_events").select("id,changed_by").eq("share_id", row.id).eq("needs_confirm", true).is("confirmed_at", null);
    if (error) return unavailable(res, error);
    const mine = (open ?? []).filter((event) => {
      if (event.changed_by === viewer) return false;
      if (invitee) return event.changed_by !== row.invitee_account_id;
      return event.changed_by === row.invitee_account_id;
    });
    if (!mine.length) return res.json({ ok: true, confirmed: 0, share: await present(row, viewer) });
    const now = new Date().toISOString();
    const { error: updateError } = await supabase.from("care_stay_events").update({ confirmed_by: viewer, confirmed_at: now }).in("id", mine.map((event) => event.id));
    if (updateError) return unavailable(res, updateError);
    res.json({ ok: true, confirmed: mine.length, share: await present(row, viewer) });
  }),
);

careShareRoutes.post(
  "/horses/:id/shares/:shareId/charges",
  ...guard,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.shareId)) return notFound(res);
    const row = await loadShare(req.params.id, req.params.shareId).catch((error) => {
      unavailable(res, error);
      return undefined;
    });
    if (row === undefined) return;
    if (!row || row.status === "ended") return notFound(res);
    const viewer = me(req).id;
    const { role, invitee } = await party(row, viewer);
    if (!ownerSide(role) && !invitee) return notFound(res);
    let input;
    try {
      input = chargeInput(req.body ?? {});
    } catch (error) {
      return bad(res, error);
    }
    const { error } = await supabase.from("care_charges").insert({
      share_id: row.id,
      description: input.description,
      charged_on: input.chargedOn,
      amount_cents: input.amountCents,
      created_by: viewer,
    });
    if (error) return unavailable(res, error);
    const fresh = await loadShare(row.horse_id, row.id);
    if (!fresh) return notFound(res);
    res.status(201).json({ share: await present(fresh, viewer) });
  }),
);
