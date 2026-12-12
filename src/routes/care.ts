import { createHash } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { notify } from "../lib/notify";
import { accountStore } from "../lib/accounts";
import { siteOrigin } from "../lib/site";
import { communityStorage } from "../lib/communityStorage";
import { PAPER_FILE_TYPES, contentDisposition } from "../lib/horsePapers";
import { horseAccess } from "../lib/communityHorses";
import { utahToday } from "../lib/appTime";
import {
  CareInputError,
  breedCode,
  breedLabel,
  claimMatchKey,
  newToken,
  recordInput,
  sendInput,
  tokenHash,
} from "../lib/careNetwork";

/**
 * Care network, phase 1. No bills are created and nothing is emailed or texted.
 * The sender shares a link from their own phone. Billing reads defaultPayer and canBill later.
 */
const claimLimit = authLimit("care-claim", 10, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const sendLimit = authLimit("care-send", 20, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const acceptLimit = authLimit("care-invite", 30, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const bad = (res: Response, error: unknown) =>
  res.status(400).json({ error: error instanceof CareInputError ? error.message : "Check the form and try again." });
const unavailable = (res: Response, error?: { code?: string; message?: string } | null) => {
  console.error(`[care] ${res.req?.method} ${res.req?.originalUrl}: ${error?.code ?? "?"} ${error?.message ?? ""}`);
  res.status(503).json({ error: "Horse care is temporarily unavailable. Please try again." });
};
const notFound = (res: Response, what = "That horse") => res.status(404).json({ error: `${what} isn't available.` });

async function leadHorse(res: Response, horseId: string, viewer: string) {
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,foaled_year,ownership_status,ownership_breed,registry,registration_number")
    .eq("id", horseId)
    .maybeSingle();
  if (error) {
    unavailable(res, error);
    return null;
  }
  if (!data || data.owner_id !== viewer) {
    notFound(res);
    return null;
  }
  return data;
}

async function logActivity(horseId: string, actorId: string | null, action: string, summary: string) {
  await supabase.from("care_activity").insert({ horse_id: horseId, actor_id: actorId, action, summary: summary.slice(0, 300) });
  accountStore.record(`care.${action}`, actorId, actorId, { horseId }).catch(() => undefined);
}

async function staffIds() {
  const { data, error } = await supabase.from("accounts").select("id").in("platform_role", ["admin", "superadmin"]).eq("status", "active");
  if (error) return [];
  return (data ?? []).map((row) => row.id as string);
}

async function firstName(id: string) {
  const { data } = await supabase.from("accounts").select("first_name").eq("id", id).maybeSingle();
  return (data?.first_name as string | undefined)?.trim() || "Someone";
}

function claimView(row: any) {
  return {
    id: row.id as string,
    horseId: row.horse_id as string,
    status: row.status as string,
    evidence: row.evidence as string,
    breed: row.breed as string,
    registry: row.registry as string,
    registrationNumber: row.registration_number as string,
    hasFile: !!row.file_path,
    createdAt: row.created_at as string,
  };
}

async function holdConflicts(claim: { id: string; horse_id: string; match_key: string }) {
  const { data, error } = await supabase
    .from("care_claims")
    .select("id,horse_id,claimant_id")
    .eq("match_key", claim.match_key)
    .in("status", ["claimed_pending", "held", "verified"]);
  if (error) throw error;
  const rows = data ?? [];
  const claimants = new Set(rows.map((row) => row.claimant_id as string));
  if (claimants.size < 2) return false;
  const ids = rows.map((row) => row.id as string);
  const horses = [...new Set(rows.map((row) => row.horse_id as string))];
  const { error: claimError } = await supabase.from("care_claims").update({ status: "held" }).in("id", ids);
  if (claimError) throw claimError;
  const { error: horseError } = await supabase.from("owner_horses").update({ ownership_status: "held" }).in("id", horses);
  if (horseError) throw horseError;
  return true;
}

/* ============================== Owner: claim, send, activity ============================== */

export const myHorses = Router();
myHorses.use(requireAuth);
myHorses.param("id", (req, res, next, id) => (isUuid(id) ? next() : notFound(res)));
myHorses.param("pid", (req, res, next, id) => (isUuid(id) ? next() : notFound(res, "That provider")));

const claimFile = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });

myHorses.post(
  "/:id/claim",
  claimLimit,
  (req, res, next) => {
    if (String(req.headers["content-type"] ?? "").includes("application/json")) return next();
    claimFile(req, res, (error?: any) => {
      if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
      if (error) return next(error);
      next();
    });
  },
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const horse = await leadHorse(res, req.params.id, viewer);
    if (!horse) return;
    if (horse.ownership_status === "verified") return res.status(409).json({ error: "This horse is already verified.", code: "already_verified" });
    const json = !Buffer.isBuffer(req.body);
    const source = json ? (req.body ?? {}) : req.query;
    const evidence = source.evidence;
    if (evidence !== "registration" && evidence !== "bill_of_sale" && evidence !== "transfer")
      return res.status(400).json({ error: "Choose a registration certificate, a bill of sale, or a transfer on Stayblz." });
    const breed = breedCode(source.breed) ?? breedCode(horse.breed);
    const onHorse = breedCode(horse.breed);
    if (!breed) return res.status(400).json({ error: "Choose Quarter Horse or Thoroughbred.", code: "breed_required" });
    if (onHorse && onHorse !== breed) return res.status(400).json({ error: "That breed doesn't match this horse.", code: "breed_mismatch" });
    const registry = typeof source.registry === "string" ? source.registry.trim().slice(0, 40) : "";
    const registrationNumber = typeof source.registrationNumber === "string" ? source.registrationNumber.trim().slice(0, 40) : "";
    if ((evidence === "registration" || evidence === "bill_of_sale") && json)
      return res.status(400).json({ error: "Upload the document with the claim." });
    let file: { path: string; name: string; type: string; size: number } | null = null;
    if (!json) {
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const allowed = PAPER_FILE_TYPES[type];
      const body = req.body as Buffer;
      if (!allowed || !Buffer.isBuffer(body) || !allowed.looksRight(body))
        return res.status(415).json({ error: "Upload a JPG, PNG, WebP or PDF." });
      const path = `claims/${horse.id}/${createHash("sha256").update(body).digest("hex").slice(0, 16)}-${Date.now()}.${allowed.extension}`;
      try {
        await communityStorage.upload(path, body, type);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      file = { path, name: `${evidence}.${allowed.extension}`, type, size: body.length };
    }
    const matchKey = claimMatchKey({
      name: horse.name,
      foaledYear: horse.foaled_year,
      breed,
      registry,
      registrationNumber,
    });
    const { data, error } = await supabase
      .from("care_claims")
      .insert({
        horse_id: horse.id,
        claimant_id: viewer,
        evidence,
        registry,
        registration_number: registrationNumber,
        breed,
        match_key: matchKey,
        file_path: file?.path ?? null,
        file_name: file?.name ?? null,
        file_type: file?.type ?? null,
        file_size: file?.size ?? null,
        status: "claimed_pending",
      })
      .select("id,horse_id,status,evidence,breed,registry,registration_number,file_path,match_key,created_at")
      .single();
    if (error || !data) {
      if (file) await communityStorage.remove([file.path]).catch(() => undefined);
      return unavailable(res, error);
    }
    let held = false;
    try {
      held = await holdConflicts(data);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!held) {
      await supabase
        .from("owner_horses")
        .update({ ownership_status: "claimed_pending", registry, registration_number: registrationNumber })
        .eq("id", horse.id);
    }
    await logActivity(horse.id, viewer, "claim", held ? "Claim held for review" : "Ownership claim submitted");
    notify({
      kind: "care",
      to: await staffIds(),
      actor: viewer,
      title: "Ownership claim to review",
      body: held ? `${horse.name} has more than one claim. Neither person is shown as the owner.` : `{actor} claimed ${horse.name}.`,
      link: "/admin/care",
      ref: `care-claim:${data.id}`,
    });
    const fresh = held ? { ...data, status: "held" } : data;
    res.status(201).json({ claim: claimView(fresh) });
  }),
);

myHorses.post(
  "/:id/claim/confirm",
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const { data: claim, error } = await supabase
      .from("care_claims")
      .select("id,horse_id,claimant_id,evidence,status,match_key")
      .eq("horse_id", req.params.id)
      .eq("evidence", "transfer")
      .in("status", ["claimed_pending", "held"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return unavailable(res, error);
    if (!claim) return notFound(res, "That claim");
    if (claim.claimant_id === viewer) return res.status(403).json({ error: "The previous owner confirms a transfer." });
    const { data: mine, error: mineError } = await supabase
      .from("owner_horses")
      .select("id,name,breed,foaled_year,registry,registration_number,ownership_breed")
      .eq("owner_id", viewer);
    if (mineError) return unavailable(res, mineError);
    const matches = (mine ?? []).some((row) => {
      if (row.id === claim.horse_id) return false;
      const breed = breedCode(row.ownership_breed) ?? breedCode(row.breed);
      if (!breed) return false;
      return claimMatchKey({
        name: row.name,
        foaledYear: row.foaled_year,
        breed,
        registry: row.registry ?? "",
        registrationNumber: row.registration_number ?? "",
      }) === claim.match_key;
    });
    if (!matches) return res.status(403).json({ error: "Only the previous owner of this horse can confirm the transfer." });
    const { data: horse } = await supabase.from("owner_horses").select("name").eq("id", claim.horse_id).maybeSingle();
    if (!horse) return notFound(res);
    const { error: updateError } = await supabase.from("care_claims").update({ transfer_from: viewer }).eq("id", claim.id);
    if (updateError) return unavailable(res, updateError);
    await logActivity(claim.horse_id, viewer, "transfer_confirmed", "Previous owner confirmed the transfer");
    notify({
      kind: "care",
      to: [claim.claimant_id],
      actor: viewer,
      title: "Transfer confirmed",
      body: `{actor} confirmed the transfer of ${horse.name}. Stayblz still reviews the claim.`,
      link: `/community/horses/${claim.horse_id}`,
      ref: `care-transfer:${claim.id}`,
    });
    res.json({ ok: true });
  }),
);

myHorses.post(
  "/:id/send",
  sendLimit,
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const horse = await leadHorse(res, req.params.id, viewer);
    if (!horse) return;
    let input;
    try {
      input = sendInput(req.body ?? {});
    } catch (error) {
      return bad(res, error);
    }
    if (input.paperIds.length) {
      const { data: papers, error } = await supabase.from("owner_horse_papers").select("id").eq("horse_id", horse.id).in("id", input.paperIds);
      if (error) return unavailable(res, error);
      if ((papers ?? []).length !== input.paperIds.length) return res.status(400).json({ error: "Choose papers that belong to this horse." });
    }
    let accountId: string | null = null;
    if (input.providerId) {
      if (!isUuid(input.providerId)) return res.status(400).json({ error: "Choose the person." });
      const { data } = await supabase.from("accounts").select("id,status").eq("id", input.providerId).maybeSingle();
      if (!data || data.status !== "active") return res.status(404).json({ error: "That person isn't on Stayblz." });
      accountId = data.id;
    } else if (input.email) {
      const { data } = await supabase.from("accounts").select("id,status").ilike("email", input.email).maybeSingle();
      if (data?.status === "active") accountId = data.id;
    }
    if (accountId === viewer) return res.status(400).json({ error: "You already have this horse." });
    const invite = accountId ? null : newToken();
    const expires = invite ? new Date(Date.now() + 14 * 864e5).toISOString() : null;
    const { data, error } = await supabase
      .from("care_providers")
      .insert({
        horse_id: horse.id,
        provider_type: input.providerType,
        account_id: accountId,
        invite_email: accountId ? "" : input.email,
        invite_phone: accountId ? "" : input.phone,
        access: input.access,
        paper_ids: input.paperIds,
        default_payer: input.defaultPayer,
        status: "pending",
        token_hash: invite?.hash ?? null,
        token_expires: expires,
        created_by: viewer,
      })
      .select("id,provider_type,access,default_payer,status,created_at")
      .single();
    if (error || !data) {
      if (error?.code === "23505") return res.status(409).json({ error: "That person already has this horse.", code: "already_sent" });
      return unavailable(res, error);
    }
    await logActivity(horse.id, viewer, "sent", `Sent to a ${input.providerType}`);
    const sender = await firstName(viewer);
    const link = invite ? `${siteOrigin()}/care/invite/${invite.token}?ref=${viewer}&utm_source=care&utm_medium=invite&utm_campaign=horse` : null;
    if (accountId) {
      notify({
        kind: "care",
        to: [accountId],
        actor: viewer,
        title: `${sender} sent you a horse`,
        body: `${horse.name} is waiting for you to accept.`,
        link: "/care/invites",
        ref: `care-send:${data.id}`,
      });
    }
    res.status(201).json({
      provider: {
        id: data.id,
        providerType: data.provider_type,
        access: data.access,
        defaultPayer: data.default_payer,
        status: data.status,
        canBill: data.access === "edit_records_and_bill",
        billingEnabled: false,
        createdAt: data.created_at,
      },
      link,
      suggestedText: link ? `${sender} sent you ${horse.name} on Stayblz. Open this link: ${link}` : null,
    });
  }),
);

myHorses.patch(
  "/:id/providers/:pid",
  asyncRoute(async (req, res) => {
    const horse = await leadHorse(res, req.params.id, me(req).id);
    if (!horse) return;
    const { data: row, error } = await supabase.from("care_providers").select("id,status,access").eq("id", req.params.pid).eq("horse_id", horse.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!row || row.status === "ended" || row.status === "declined") return notFound(res, "That provider");
    const end = req.body?.end === true || req.body?.status === "ended";
    const access = req.body?.access;
    if (!end && access !== undefined && !["view", "edit_records", "edit_records_and_bill"].includes(access))
      return res.status(400).json({ error: "Choose what they can do." });
    const patch: Record<string, unknown> = {};
    if (end) {
      patch.status = "ended";
      patch.ended_at = new Date().toISOString();
      patch.ended_by = me(req).id;
    }
    if (typeof access === "string") patch.access = access;
    if (!Object.keys(patch).length) return res.status(400).json({ error: "Nothing to change." });
    const { data, error: updateError } = await supabase.from("care_providers").update(patch).eq("id", row.id).select("id,status,access,default_payer").single();
    if (updateError || !data) return unavailable(res, updateError);
    await logActivity(horse.id, me(req).id, end ? "access_ended" : "access_changed", end ? "Provider access ended" : "Provider access changed");
    res.json({
      provider: { id: data.id, status: data.status, access: data.access, defaultPayer: data.default_payer, canBill: data.access === "edit_records_and_bill", billingEnabled: false },
    });
  }),
);

myHorses.get(
  "/:id/providers",
  asyncRoute(async (req, res) => {
    const horse = await leadHorse(res, req.params.id, me(req).id);
    if (!horse) return;
    const { data, error } = await supabase.from("care_providers").select("id,provider_type,account_id,access,default_payer,status,created_at,accepted_at,ended_at").eq("horse_id", horse.id).order("created_at");
    if (error) return unavailable(res, error);
    res.json({
      providers: (data ?? []).map((row) => ({
        id: row.id,
        providerType: row.provider_type,
        accountId: row.account_id,
        access: row.access,
        defaultPayer: row.default_payer,
        status: row.status,
        canBill: row.access === "edit_records_and_bill",
        billingEnabled: false,
        createdAt: row.created_at,
        acceptedAt: row.accepted_at,
        endedAt: row.ended_at,
      })),
    });
  }),
);

myHorses.get(
  "/:id/activity",
  asyncRoute(async (req, res) => {
    const horse = await leadHorse(res, req.params.id, me(req).id);
    if (!horse) return;
    const { data, error } = await supabase.from("care_activity").select("id,actor_id,action,summary,created_at").eq("horse_id", horse.id).order("created_at", { ascending: false }).limit(100);
    if (error) return unavailable(res, error);
    res.json({
      activity: (data ?? []).map((row) => ({
        id: row.id,
        actorId: row.actor_id,
        action: row.action,
        summary: row.summary,
        createdAt: row.created_at,
      })),
    });
  }),
);

/* ============================== Provider invites ============================== */

export const providerInvites = Router();
providerInvites.use(requireAuth);

async function myInvites(user: { id: string; email?: string | null }) {
  const email = (user.email ?? "").trim().toLowerCase();
  const columns = "id,horse_id,provider_type,access,status,token_expires,created_by,created_at,account_id,invite_email";
  const [byAccount, byEmail] = await Promise.all([
    supabase.from("care_providers").select(columns).eq("account_id", user.id).eq("status", "pending"),
    email ? supabase.from("care_providers").select(columns).eq("invite_email", email).eq("status", "pending") : Promise.resolve({ data: [], error: null }),
  ]);
  if (byAccount.error || byEmail.error) throw byAccount.error ?? byEmail.error;
  const map = new Map<string, any>();
  for (const row of [...(byAccount.data ?? []), ...(byEmail.data ?? [])]) map.set(row.id, row);
  return [...map.values()];
}

providerInvites.get(
  "/",
  asyncRoute(async (req, res) => {
    let rows;
    try {
      rows = await myInvites(me(req));
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
    const horses = [...new Set(rows.map((row) => row.horse_id as string))];
    const { data: names } = horses.length
      ? await supabase.from("owner_horses").select("id,name,breed").in("id", horses)
      : { data: [] };
    const byId = new Map((names ?? []).map((horse) => [horse.id, horse]));
    res.json({
      invites: rows.map((row) => ({
        id: row.id,
        horseId: row.horse_id,
        horseName: byId.get(row.horse_id)?.name ?? "Horse",
        breed: byId.get(row.horse_id)?.breed ?? "",
        providerType: row.provider_type,
        access: row.access,
        createdAt: row.created_at,
      })),
    });
  }),
);

async function acceptInvite(res: Response, row: any, viewer: string) {
  if (row.token_expires && Date.parse(row.token_expires) < Date.now()) return res.status(410).json({ error: "This invite has expired.", code: "expired" });
  const { data: horse, error: horseError } = await supabase.from("owner_horses").select("id,name,breed,sex,foaled_year").eq("id", row.horse_id).maybeSingle();
  if (horseError || !horse) return unavailable(res, horseError);
  let memberHorseId: string | null = null;
  let stableId: string | null = null;
  if (row.provider_type === "trainer") {
    const { data: stables, error } = await supabase.from("member_stables").select("id").eq("owner_id", viewer).order("created_at").limit(1);
    if (error) return unavailable(res, error);
    stableId = stables?.[0]?.id ?? null;
    if (!stableId) {
      const { data: created, error: createError } = await supabase.from("member_stables").insert({ name: "Barn", owner_id: viewer }).select("id").single();
      if (createError || !created) return unavailable(res, createError);
      stableId = created.id;
      const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", viewer).maybeSingle();
      const display = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.trim() || "Owner";
      await supabase.from("stable_memberships").insert({ stable_id: stableId, user_id: viewer, display_name: display, role: "owner" });
    }
    const age = horse.foaled_year ? Math.max(0, new Date().getUTCFullYear() - horse.foaled_year) : 0;
    const { data: inventory, error: inventoryError } = await supabase
      .from("member_horses")
      .insert({
        stable_id: stableId,
        owner_horse_id: horse.id,
        created_by: viewer,
        inventory: {
          horseName: horse.name,
          breed: horse.breed || "Thoroughbred",
          age,
          sex: horse.sex || "Not recorded",
          status: "Active",
          ownership: "client",
          clientName: "",
          clientUserId: null,
          stable: "Stable",
          valueUsd: 0,
          acquiredAt: utahToday(),
          saddlecloth: 0,
          silksColor: "#365b43",
          coatColor: "#704a32",
          maneColor: "#2f261e",
          blaze: false,
        },
        tracking: { status: "In training", condition: 0, trainer: "", jockey: "", form: "", lastWorkout: "", nextRace: null, location: "" },
      })
      .select("id")
      .single();
    if (inventoryError || !inventory) return unavailable(res, inventoryError);
    memberHorseId = inventory.id;
  }
  const { error } = await supabase
    .from("care_providers")
    .update({ status: "active", account_id: viewer, accepted_at: new Date().toISOString(), member_horse_id: memberHorseId, stable_id: stableId, token_hash: null })
    .eq("id", row.id)
    .eq("status", "pending");
  if (error) return unavailable(res, error);
  await logActivity(horse.id, viewer, "accepted", `Accepted as ${row.provider_type}`);
  notify({ kind: "care", to: [row.created_by], actor: viewer, title: "Invite accepted", body: `{actor} accepted ${horse.name}.`, link: `/community/horses/${horse.id}`, ref: `care-accept:${row.id}` });
  res.json({ ok: true, horseId: horse.id, providerType: row.provider_type });
}

providerInvites.post(
  "/accept",
  acceptLimit,
  asyncRoute(async (req, res) => {
    const token = req.body?.token;
    if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return res.status(400).json({ error: "That invite link isn't valid." });
    const { data, error } = await supabase.from("care_providers").select("id,horse_id,provider_type,status,token_expires,created_by,account_id,invite_email").eq("token_hash", tokenHash(token)).maybeSingle();
    if (error) return unavailable(res, error);
    if (!data || data.status !== "pending") return notFound(res, "That invite");
    return acceptInvite(res, data, me(req).id);
  }),
);

providerInvites.post(
  "/:id/accept",
  acceptLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That invite");
    let rows;
    try {
      rows = await myInvites(me(req));
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
    const row = rows.find((item) => item.id === req.params.id);
    if (!row) return notFound(res, "That invite");
    return acceptInvite(res, row, me(req).id);
  }),
);

providerInvites.post(
  "/:id/decline",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That invite");
    let rows;
    try {
      rows = await myInvites(me(req));
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
    const row = rows.find((item) => item.id === req.params.id);
    if (!row) return notFound(res, "That invite");
    const { error } = await supabase.from("care_providers").update({ status: "declined", ended_at: new Date().toISOString(), ended_by: me(req).id }).eq("id", row.id).eq("status", "pending");
    if (error) return unavailable(res, error);
    await logActivity(row.horse_id, me(req).id, "declined", "Invite declined");
    res.json({ ok: true });
  }),
);

/* ============================== Records (the horse keeps them) ============================== */

export const careRecords = Router();
careRecords.use(requireAuth);

function recordView(row: any) {
  return {
    id: row.id,
    horseId: row.horse_id,
    providerId: row.provider_id,
    authorId: row.author_id,
    kind: row.kind,
    recordOn: row.record_on,
    notes: row.notes,
    expiresOn: row.expires_on,
    shoeType: row.shoe_type,
    front: row.front,
    hind: row.hind,
    nextDue: row.next_due,
    createdAt: row.created_at,
  };
}

careRecords.get(
  "/:id/records",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res);
    const access = await horseAccess(horse, me(req).id).catch((err) => {
      unavailable(res, err);
      return undefined;
    });
    if (access === undefined) return;
    if (!access) return notFound(res);
    const { data, error: listError } = await supabase.from("care_records").select("*").eq("horse_id", horse.id).order("record_on", { ascending: false }).limit(200);
    if (listError) return unavailable(res, listError);
    res.json({ records: (data ?? []).map(recordView) });
  }),
);

careRecords.post(
  "/:id/records",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    let input;
    try {
      input = recordInput(req.body ?? {});
    } catch (error) {
      return bad(res, error);
    }
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res);
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access || (access.role === "provider" && access.level === "view")) return notFound(res);
    const { data, error: insertError } = await supabase
      .from("care_records")
      .insert({ ...input, horse_id: horse.id, provider_id: access.providerId ?? null, author_id: me(req).id })
      .select("*")
      .single();
    if (insertError || !data) return unavailable(res, insertError);
    if (access.providerId) {
      await supabase.from("care_providers").update({ last_record_at: new Date().toISOString() }).eq("id", access.providerId);
    }
    await logActivity(horse.id, me(req).id, "record", `Added a ${input.kind} record`);
    if (input.kind === "shoeing" && input.next_due) {
      const { data: trainers } = await supabase.from("care_providers").select("account_id").eq("horse_id", horse.id).eq("provider_type", "trainer").eq("status", "active");
      notify({
        kind: "care",
        to: [horse.owner_id, ...(trainers ?? []).map((row) => row.account_id as string)],
        actor: me(req).id,
        title: `Shoeing due ${input.next_due}`,
        body: `${horse.name} is next due on ${input.next_due}.`,
        link: `/community/horses/${horse.id}`,
        ref: `care-shoe:${data.id}`,
      });
    }
    res.status(201).json({ record: recordView(data) });
  }),
);

careRecords.post(
  "/:id/records/:record/files",
  express.raw({ type: () => true, limit: 10 * 1024 * 1024 }),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.record)) return notFound(res, "That record");
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res);
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access || (access.role === "provider" && access.level === "view")) return notFound(res);
    const { data: record, error: recordError } = await supabase.from("care_records").select("id").eq("id", req.params.record).eq("horse_id", horse.id).maybeSingle();
    if (recordError) return unavailable(res, recordError);
    if (!record) return notFound(res, "That record");
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const allowed = PAPER_FILE_TYPES[type];
    const file = req.body as Buffer;
    if (!allowed || !Buffer.isBuffer(file) || !allowed.looksRight(file)) return res.status(415).json({ error: "Upload a JPG, PNG, WebP or PDF." });
    const path = `care/${horse.id}/${record.id}-${Date.now()}.${allowed.extension}`;
    try {
      await communityStorage.upload(path, file, type);
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    const { data, error: saveError } = await supabase
      .from("care_record_files")
      .insert({ record_id: record.id, horse_id: horse.id, path, file_name: `record.${allowed.extension}`, content_type: type, size_bytes: file.length })
      .select("id,file_name,content_type,size_bytes")
      .single();
    if (saveError || !data) {
      await communityStorage.remove([path]).catch(() => undefined);
      return unavailable(res, saveError);
    }
    res.status(201).json({ file: { id: data.id, name: data.file_name, type: data.content_type, size: data.size_bytes } });
  }),
);

careRecords.get(
  "/:id/records/:record/files/:file",
  asyncRoute(async (req, res) => {
    if (![req.params.id, req.params.record, req.params.file].every(isUuid)) return notFound(res, "That file");
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res, "That file");
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access) return notFound(res, "That file");
    const { data: file, error: fileError } = await supabase
      .from("care_record_files")
      .select("path,content_type,file_name")
      .eq("id", req.params.file)
      .eq("record_id", req.params.record)
      .eq("horse_id", horse.id)
      .maybeSingle();
    if (fileError) return unavailable(res, fileError);
    if (!file) return notFound(res, "That file");
    let body: Buffer;
    try {
      body = await communityStorage.download(file.path);
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    res.setHeader("Content-Type", file.content_type);
    res.setHeader("Content-Length", String(body.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", contentDisposition(file.content_type.startsWith("image/") ? "inline" : "attachment", file.file_name));
    res.end(body);
  }),
);

/* ============================== Staff queue ============================== */

export const careAdmin = Router();
careAdmin.use(requireAuth, requireRole("admin"));

careAdmin.get(
  "/claims",
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "claimed_pending";
    if (!["claimed_pending", "held", "verified", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose a claim status." });
    const { data, error } = await supabase.from("care_claims").select("id,horse_id,claimant_id,status,evidence,breed,registry,registration_number,match_key,file_path,transfer_from,created_at").eq("status", status).order("created_at").limit(100);
    if (error) return unavailable(res, error);
    res.json({
      claims: (data ?? []).map((row) => ({
        id: row.id,
        horseId: row.horse_id,
        claimantId: row.claimant_id,
        status: row.status,
        evidence: row.evidence,
        breed: row.breed,
        registry: row.registry,
        registrationNumber: row.registration_number,
        matchKey: row.match_key,
        hasFile: !!row.file_path,
        transferFrom: row.transfer_from,
        createdAt: row.created_at,
      })),
    });
  }),
);

careAdmin.post(
  "/claims/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That claim");
    const decision = req.body?.decision;
    if (decision !== "verify" && decision !== "reject") return res.status(400).json({ error: "Choose verify or reject." });
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    const { data: claim, error } = await supabase.from("care_claims").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!claim || (claim.status !== "claimed_pending" && claim.status !== "held")) return notFound(res, "That claim");
    const status = decision === "verify" ? "verified" : "rejected";
    const { error: updateError } = await supabase
      .from("care_claims")
      .update({ status, decision_note: note, decided_by: me(req).id, decided_at: new Date().toISOString() })
      .eq("id", claim.id);
    if (updateError) return unavailable(res, updateError);
    if (decision === "verify") {
      await supabase
        .from("owner_horses")
        .update({ ownership_status: "verified", ownership_breed: claim.breed, breed: breedLabel(claim.breed), registry: claim.registry, registration_number: claim.registration_number })
        .eq("id", claim.horse_id);
      const { data: others } = await supabase.from("care_claims").select("id,horse_id").eq("match_key", claim.match_key).neq("id", claim.id).in("status", ["claimed_pending", "held"]);
      if (others?.length) {
        await supabase.from("care_claims").update({ status: "rejected", decided_by: me(req).id, decided_at: new Date().toISOString(), decision_note: "Another claim was verified." }).in("id", others.map((row) => row.id));
        await supabase.from("owner_horses").update({ ownership_status: "rejected" }).in("id", [...new Set(others.map((row) => row.horse_id))]);
      }
    } else {
      await supabase.from("owner_horses").update({ ownership_status: "rejected" }).eq("id", claim.horse_id).in("ownership_status", ["claimed_pending", "held"]);
    }
    await logActivity(claim.horse_id, me(req).id, status === "verified" ? "claim_verified" : "claim_rejected", note || status);
    notify({
      kind: "care",
      to: [claim.claimant_id],
      actor: me(req).id,
      title: status === "verified" ? "Ownership verified" : "Ownership claim declined",
      body: note || (status === "verified" ? "Stayblz verified this horse." : "Stayblz declined this claim."),
      link: `/community/horses/${claim.horse_id}`,
      ref: `care-decision:${claim.id}`,
    });
    res.json({ claim: { id: claim.id, status, breed: claim.breed } });
  }),
);

/* ============================== Public invite preview ============================== */

export const carePublic = Router();

carePublic.get(
  "/:token",
  asyncRoute(async (req, res) => {
    if (!/^[0-9a-f]{64}$/.test(req.params.token)) return notFound(res, "That invite");
    const { data, error } = await supabase
      .from("care_providers")
      .select("horse_id,created_by,status,token_expires")
      .eq("token_hash", tokenHash(req.params.token))
      .maybeSingle();
    if (error) return unavailable(res, error);
    if (!data || data.status !== "pending" || (data.token_expires && Date.parse(data.token_expires) < Date.now()))
      return notFound(res, "That invite");
    const [{ data: horse }, { data: sender }] = await Promise.all([
      supabase.from("owner_horses").select("name,breed").eq("id", data.horse_id).maybeSingle(),
      supabase.from("accounts").select("first_name").eq("id", data.created_by).maybeSingle(),
    ]);
    if (!horse) return notFound(res, "That invite");
    res.json({
      invite: {
        horseName: horse.name,
        breed: horse.breed,
        senderFirstName: (sender?.first_name as string | undefined)?.trim() || "Someone",
      },
    });
  }),
);
