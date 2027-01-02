import { createHash } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { notify } from "../lib/notify";
import { suggestIndexForOwnerHorse } from "../lib/workoutIndex";
import { accountStore } from "../lib/accounts";
import { siteOrigin } from "../lib/site";
import { dropAdminReadCache, rememberAdminRead } from "../lib/adminReadCache";
import { communityStorage } from "../lib/communityStorage";
import { PAPER_FILE_TYPES, contentDisposition } from "../lib/horsePapers";
import { canSeeHorse, careVisitOpen, coOwnedIds, horseAccess, horseRole, ownerContext, type HorseAccess } from "../lib/communityHorses";
import { isMareSex, isPlaceholderHorseName, toInventoryMare, uniqueByIdAndName } from "../lib/inventoryMares";
import { racingAge, utahToday } from "../lib/appTime";
import {
  HOLD_MS,
  OWNERSHIP_DISCLAIMER,
  CareInputError,
  accessGrantError,
  breedCode,
  breedLabel,
  claimMatchKey,
  newToken,
  normalizeRegistry,
  recordInput,
  registryMatchesBreed,
  sendInput,
  tokenHash,
} from "../lib/careNetwork";
import { documentClaimAsEvidence, maybeAutoApproveTransfer } from "../lib/registryEvidence";
import { mountRegistryFilings } from "./registryFilings";
import { mountRegistryDocuments } from "./registryDocuments";
import { mountBreedEvidence } from "./breedEvidence";
import { featureGate, featureGateAny, featureOn } from "../lib/features";

/**
 * Care network, phase 1. No bills are created and nothing is emailed or texted.
 * The sender shares a link from their own phone. Billing reads defaultPayer and canBill later.
 */
const claimLimit = authLimit("care-claim", 10, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const sendLimit = authLimit("care-send", 20, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const acceptLimit = authLimit("care-invite", 30, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const transferLimit = authLimit("care-transfer", 10, 60 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const bad = (res: Response, error: unknown) =>
  res.status(400).json({ error: error instanceof CareInputError ? error.message : "Check the form and try again." });
const unavailable = (res: Response, error?: { code?: string; message?: string } | null) => {
  console.error(`[care] ${res.req?.method} ${res.req?.originalUrl}: ${error?.code ?? "?"} ${error?.message ?? ""}`);
  res.status(503).json({ error: "Horse care is temporarily unavailable. Please try again." });
};
const notFound = (res: Response, what = "That horse") => res.status(404).json({ error: `${what} isn't available.` });

/** Markings are the owner's record. An accepted co-owner can read them; anyone else is told the horse isn't available. */
async function viewHorse(res: Response, horseId: string, viewer: string) {
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,foaled_year,ownership_status,ownership_breed,ownership_frozen,registry,registration_number")
    .eq("id", horseId)
    .maybeSingle();
  if (error) {
    unavailable(res, error);
    return null;
  }
  if (!data) {
    notFound(res);
    return null;
  }
  if (data.owner_id === viewer) return data;
  const role = await horseRole(data, viewer).catch(() => null);
  if (!role) {
    notFound(res);
    return null;
  }
  return data;
}

async function leadHorse(res: Response, horseId: string, viewer: string) {
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,foaled_year,ownership_status,ownership_breed,ownership_frozen,registry,registration_number")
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
    documentType: (row.document_type as string | null) ?? null,
    documentName: (row.document_name as string | null) ?? "",
    hasFile: !!row.file_path,
    createdAt: row.created_at as string,
  };
}

async function holdConflicts(claim: { id: string; horse_id: string; match_key: string }) {
  const { data, error } = await supabase
    .from("care_claims")
    .select("id,horse_id,claimant_id")
    .eq("match_key", claim.match_key)
    .in("status", ["claim_pending", "held", "registry_documented"]);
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

/** Female horses this member owns or co-owns. Read only. Off means 404, and the site keeps the typed-in mare. */
myHorses.get(
  "/mares",
  featureGate("matingMareInventory"),
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    let shared: string[] = [];
    try {
      shared = await coOwnedIds(viewer);
    } catch (err) {
      return unavailable(res, err as { code?: string; message?: string });
    }
    const columns = "id,name,breed,sex,foaled_year,sire,dam,dam_sire,cover_image_id";
    const owned = await supabase.from("owner_horses").select(columns).eq("owner_id", viewer).limit(500);
    if (owned.error) return unavailable(res, owned.error);
    let extra: typeof owned.data = [];
    if (shared.length) {
      const more = await supabase.from("owner_horses").select(columns).in("id", shared).neq("owner_id", viewer);
      if (more.error) return unavailable(res, more.error);
      extra = more.data ?? [];
    }
    const mares = uniqueByIdAndName(
      [...(owned.data ?? []), ...(extra ?? [])].sort(
        (a, b) => Number(!!b.sire) + Number(!!b.dam_sire) - (Number(!!a.sire) + Number(!!a.dam_sire)) || String(a.id).localeCompare(String(b.id)),
      ),
    )
      .filter((row) => isMareSex(row.sex) && !isPlaceholderHorseName(row.name))
      .map((row) => toInventoryMare(row))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ mares });
  }),
);
myHorses.param("id", (req, res, next, id) => (isUuid(id) ? next() : notFound(res)));
myHorses.param("pid", (req, res, next, id) => (isUuid(id) ? next() : notFound(res, "That provider")));

myHorses.get(
  "/:id/markings",
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const horse = await supabase.from("owner_horses").select("id,owner_id,visibility").eq("id", req.params.id).maybeSingle();
    if (horse.error) return unavailable(res, horse.error);
    if (!horse.data) return notFound(res);
    if (horse.data.owner_id !== viewer) {
      const ctx = await ownerContext(viewer, horse.data.owner_id).catch(() => null);
      if (!ctx || !canSeeHorse(viewer, horse.data, ctx)) return notFound(res);
    }
    const found = await supabase.from("registry_filings").select("markings,markings_status").eq("owner_horse_id", horse.data.id).order("updated_at", { ascending: false }).limit(1);
    const row = found.error ? null : found.data?.[0];
    if (!row?.markings) return res.json({ status: null, markings: [], svg: "" });
    res.json({ status: row.markings_status ?? null, markings: row.markings, svg: "" });
  }),
);

myHorses.put(
  "/:id/markings/confirm",
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const horse = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (horse.error) return unavailable(res, horse.error);
    if (!horse.data || horse.data.owner_id !== viewer) return notFound(res);
    const description = typeof req.body?.description === "string" ? req.body.description.replace(/[\u0000-\u001f]/g, " ").replace(/[^\S\n]+/g, " ").trim().slice(0, 500) : "";
    const found = await supabase.from("registry_filings").select("id,markings,markings_status").eq("owner_horse_id", horse.data.id).order("updated_at", { ascending: false }).limit(1);
    if (found.error && /markings|registry_filings|42P01|42703|pgrst204|pgrst205|schema cache|does not exist/i.test(`${found.error.code ?? ""} ${found.error.message ?? ""}`)) {
      return res.json({ status: "confirmed", markings: description ? { description } : [], svg: "", noop: true });
    }
    if (found.error) return unavailable(res, found.error);
    const row = found.data?.[0];
    if (!row?.markings) {
      return res.json({ status: "confirmed", markings: description ? { description } : [], svg: "", noop: true });
    }
    const markings = description ? { ...(typeof row.markings === "object" && row.markings ? row.markings : {}), description } : row.markings;
    const saved = await supabase
      .from("registry_filings")
      .update({ markings, markings_status: "confirmed", updated_at: new Date().toISOString() })
      .eq("id", row.id)
      .select("markings,markings_status")
      .maybeSingle();
    if (saved.error && /markings_status|check constraint|23514|42703|pgrst204|schema cache|does not exist/i.test(`${saved.error.code ?? ""} ${saved.error.message ?? ""}`)) {
      return res.json({ status: row.markings_status ?? "needs_owner_confirmation", markings, svg: "", noop: true });
    }
    if (saved.error || !saved.data) return unavailable(res, saved.error);
    res.json({ status: saved.data.markings_status ?? "confirmed", markings: saved.data.markings, svg: "" });
  }),
);

const claimFile = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });

myHorses.post(
  "/:id/claim",
  featureGate("ownershipStates"),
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
    if (horse.ownership_status === "registry_documented")
      return res.status(409).json({ error: "A registry filing is already on file for this horse.", code: "already_documented" });
    const json = !Buffer.isBuffer(req.body);
    const source = json ? (req.body ?? {}) : req.query;
    const evidence = source.evidence;
    const filing = evidence === "registration" || evidence === "jc_transfer" || evidence === "aqha_transfer";
    if (!filing && evidence !== "bill_of_sale" && evidence !== "transfer")
      return res.status(400).json({ error: "Choose a registration certificate, a registry transfer, a bill of sale, or a transfer on Stayblz." });
    const breed = breedCode(source.breed) ?? breedCode(horse.breed);
    const onHorse = breedCode(horse.breed);
    if (!breed) return res.status(400).json({ error: "Choose Quarter Horse or Thoroughbred.", code: "breed_required" });
    if (onHorse && onHorse !== breed) return res.status(400).json({ error: "That breed doesn't match this horse.", code: "breed_mismatch" });
    const registry = normalizeRegistry(source.registry) ?? "";
    const registrationNumber = typeof source.registrationNumber === "string" ? source.registrationNumber.trim().slice(0, 40) : "";
    const documentName = typeof source.documentName === "string" ? source.documentName.trim().slice(0, 120) : "";
    if (filing && (!registry || !registryMatchesBreed(breed, registry)))
      return res.status(400).json({ error: "Use The Jockey Club for a Thoroughbred and AQHA for a Quarter Horse.", code: "registry_mismatch" });
    if (filing && (!registrationNumber || !documentName))
      return res.status(400).json({ error: "Enter the registration number and the name on the document." });
    if ((filing || evidence === "bill_of_sale") && json)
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
        document_type: filing ? evidence : null,
        registry,
        registration_number: registrationNumber,
        document_name: documentName,
        breed,
        match_key: matchKey,
        file_path: file?.path ?? null,
        file_name: file?.name ?? null,
        file_type: file?.type ?? null,
        file_size: file?.size ?? null,
        status: "claim_pending",
      })
      .select("id,horse_id,status,evidence,breed,registry,registration_number,document_type,document_name,file_path,match_key,created_at")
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
        .update({ ownership_status: "claim_pending", registry, registration_number: registrationNumber, document_name: documentName, ownership_document_type: filing ? evidence : null })
        .eq("id", horse.id);
      await suggestIndexForOwnerHorse({ id: horse.id, name: horse.name, breed: horse.breed }).catch(() => undefined);
    }
    await logActivity(horse.id, viewer, "claim", held ? "Claim held for review" : "Ownership claim submitted");
    notify({
      kind: "care",
      to: await staffIds(),
      actor: viewer,
      title: "Ownership claim to review",
      body: held ? `${horse.name} has more than one claim. Neither person is shown as the owner.` : `{actor} claimed ${horse.name}.`,
      link: "/administration",
      ref: `care-claim:${data.id}`,
    });
    const fresh = held ? { ...data, status: "held" } : data;
    res.status(201).json({ claim: claimView(fresh), disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

myHorses.post(
  "/:id/claim/confirm",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    const viewer = me(req).id;
    const { data: claim, error } = await supabase
      .from("care_claims")
      .select("id,horse_id,claimant_id,evidence,status,match_key")
      .eq("horse_id", req.params.id)
      .eq("evidence", "transfer")
      .in("status", ["claim_pending", "held"])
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
    res.json({ ok: true, documentsOwnership: false, disclaimer: OWNERSHIP_DISCLAIMER });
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
    if (featureOn("ownershipStates")) {
      const blocked = accessGrantError(horse.ownership_status, input.access, horse.ownership_frozen === true);
      if (blocked) return res.status(403).json(blocked);
    }
    if (input.paperIds.length) {
      if (input.paperIds.some((id) => !isUuid(id))) return res.status(400).json({ error: "Choose papers that belong to this horse." });
      const { data: papers, error } = await supabase.from("owner_horse_papers").select("id").eq("horse_id", horse.id).in("id", input.paperIds);
      if (error) return unavailable(res, error);
      if ((papers ?? []).length !== input.paperIds.length) return res.status(400).json({ error: "Choose papers that belong to this horse." });
    }
    if (input.recordIds.length) {
      if (input.recordIds.some((id) => !isUuid(id))) return res.status(400).json({ error: "Choose records that belong to this horse." });
      const { data: named, error } = await supabase.from("care_records").select("id").eq("horse_id", horse.id).in("id", input.recordIds);
      if (error) return unavailable(res, error);
      if ((named ?? []).length !== input.recordIds.length) return res.status(400).json({ error: "Choose records that belong to this horse." });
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
        record_ids: input.recordIds,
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
    if (!end && typeof access === "string") {
      if (featureOn("ownershipStates")) {
        const blocked = accessGrantError(horse.ownership_status, access, horse.ownership_frozen === true);
        if (blocked) return res.status(403).json(blocked);
      }
      patch.access = access;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: "Nothing to change." });
    const { data, error: updateError } = await supabase.from("care_providers").update(patch).eq("id", row.id).select("id,status,access,default_payer").single();
    if (updateError || !data) return unavailable(res, updateError);
    await logActivity(
      horse.id,
      me(req).id,
      end ? "access_ended" : "access_changed",
      end ? "Provider access ended" : `Provider access changed to ${data.access}`,
    );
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
  "/horses",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("care_providers")
      .select("id,horse_id,provider_type,access,status,last_record_at,accepted_at,created_at")
      .eq("account_id", me(req).id)
      .eq("status", "active");
    if (error) return unavailable(res, error);
    const open = (data ?? []).filter((row) => careVisitOpen(row));
    const ids = [...new Set(open.map((row) => row.horse_id as string))];
    const { data: horses, error: horseError } = ids.length
      ? await supabase.from("owner_horses").select("id,name,breed,sire,dam,dam_sire").in("id", ids)
      : { data: [], error: null };
    if (horseError) return unavailable(res, horseError);
    const byId = new Map((horses ?? []).map((horse) => [horse.id as string, horse]));
    res.json({
      horses: open.flatMap((row) => {
        const horse = byId.get(row.horse_id);
        if (!horse) return [];
        return [{
          horseId: horse.id,
          name: horse.name,
          breed: horse.breed,
          sire: horse.sire ?? "",
          dam: horse.dam ?? "",
          damSire: horse.dam_sire ?? "",
          providerType: row.provider_type,
          access: row.access,
        }];
      }),
    });
  }),
);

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
    const age = racingAge(horse.foaled_year) ?? 0;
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

/** Owners see every record. A provider sees only the records named on the invite, plus any they add later. */
function visibleRecords<T extends { id: string }>(access: HorseAccess, rows: T[]) {
  if (access.role !== "provider") return rows;
  const named = new Set(access.recordIds ?? []);
  return rows.filter((row) => named.has(row.id));
}

function canReadRecord(access: HorseAccess, recordId: string) {
  return access.role !== "provider" || (access.recordIds ?? []).includes(recordId);
}

/** Lead owners and providers sent edit access can add a record. Co-owners and view-only grants cannot. */
function canWriteRecords(access: HorseAccess) {
  if (access.role === "lead") return true;
  if (access.role === "provider") return access.level === "edit_records" || access.level === "edit_records_and_bill";
  return false;
}

const readOnly = (res: Response) => res.status(403).json({ error: "You can read this horse's care. Adding a record needs edit access." });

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
    const visible = visibleRecords(access, data ?? []);
    const ids = visible.map((row) => row.id);
    const filesByRecord = new Map<string, { id: string; name: string; type: string; size: number }[]>();
    if (ids.length) {
      const { data: files, error: fileError } = await supabase
        .from("care_record_files")
        .select("id,record_id,file_name,content_type,size_bytes")
        .eq("horse_id", horse.id)
        .in("record_id", ids);
      if (fileError) return unavailable(res, fileError);
      for (const file of files ?? []) {
        const list = filesByRecord.get(file.record_id) ?? [];
        list.push({ id: file.id, name: file.file_name, type: file.content_type, size: file.size_bytes });
        filesByRecord.set(file.record_id, list);
      }
    }
    res.json({
      records: visible.map((row) => ({ ...recordView(row), files: filesByRecord.get(row.id) ?? [] })),
    });
  }),
);

careRecords.get(
  "/:id/care",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id,name,breed").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res);
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access) return notFound(res);
    res.json({
      role: access.role,
      access: access.level,
      canWrite: canWriteRecords(access),
      canTransfer: access.role === "lead" && featureOn("transfers"),
      canSend: access.role === "lead",
      canClaim: access.role === "lead",
      horse: { id: horse.id, name: horse.name, breed: horse.breed },
    });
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
    if (!access) return notFound(res);
    if (!canWriteRecords(access)) return readOnly(res);
    const { data, error: insertError } = await supabase
      .from("care_records")
      .insert({ ...input, horse_id: horse.id, provider_id: access.providerId ?? null, author_id: me(req).id })
      .select("*")
      .single();
    if (insertError || !data) return unavailable(res, insertError);
    if (access.providerId) {
      const recordIds = [...new Set([...(access.recordIds ?? []), data.id as string])];
      await supabase.from("care_providers").update({ last_record_at: new Date().toISOString(), record_ids: recordIds }).eq("id", access.providerId);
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
    if (!access) return notFound(res);
    if (!canWriteRecords(access)) return readOnly(res);
    if (!canReadRecord(access, req.params.record)) return notFound(res, "That record");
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
    if (!access || !canReadRecord(access, req.params.record)) return notFound(res, "That file");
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

careRecords.patch(
  "/:id/records/:record",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.record)) return notFound(res, "That record");
    const notes = typeof req.body?.notes === "string" ? req.body.notes.trim() : "";
    if (notes.length > 4000) return res.status(400).json({ error: "Keep the name under 4000 characters." });
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res, "That record");
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access) return notFound(res, "That record");
    if (access.role !== "lead") return readOnly(res);
    const { data, error: updateError } = await supabase
      .from("care_records")
      .update({ notes })
      .eq("id", req.params.record)
      .eq("horse_id", horse.id)
      .select("*")
      .maybeSingle();
    if (updateError) return unavailable(res, updateError);
    if (!data) return notFound(res, "That record");
    res.json({ record: recordView(data) });
  }),
);

careRecords.delete(
  "/:id/records/:record",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || !isUuid(req.params.record)) return notFound(res, "That record");
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res, "That record");
    let access;
    try {
      access = await horseAccess(horse, me(req).id);
    } catch (err) {
      return unavailable(res, err as { message?: string });
    }
    if (!access) return notFound(res, "That record");
    if (access.role !== "lead") return readOnly(res);
    const { data: record, error: recordError } = await supabase
      .from("care_records")
      .select("id")
      .eq("id", req.params.record)
      .eq("horse_id", horse.id)
      .maybeSingle();
    if (recordError) return unavailable(res, recordError);
    if (!record) return notFound(res, "That record");
    const { data: files, error: fileError } = await supabase.from("care_record_files").select("path").eq("record_id", record.id).eq("horse_id", horse.id);
    if (fileError) return unavailable(res, fileError);
    const { error: deleteError } = await supabase.from("care_records").delete().eq("id", record.id).eq("horse_id", horse.id);
    if (deleteError) return unavailable(res, deleteError);
    await communityStorage.remove((files ?? []).map((file) => file.path)).catch(() => undefined);
    res.json({ ok: true });
  }),
);

/* ============================== Staff queue ============================== */

export const careAdmin = Router();
careAdmin.use(requireAuth, requireRole("admin"));
careAdmin.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.on("finish", () => {
      if (res.statusCode < 400) dropAdminReadCache("care:");
    });
  }
  next();
});

careAdmin.get(
  "/claims",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "claim_pending";
    if (!["claim_pending", "held", "registry_documented", "rejected"].includes(status))
      return res.status(400).json({ error: "Choose a claim status." });
    const started = Date.now();
    try {
      const claims = await rememberAdminRead(`care:claims:${status}`, async () => {
        const { data, error } = await supabase.from("care_claims").select("id,horse_id,claimant_id,status,evidence,breed,registry,registration_number,document_type,document_name,match_key,file_path,transfer_from,created_at").eq("status", status).order("created_at").limit(100);
        if (error) throw error;
        return (data ?? []).map((row) => ({
          id: row.id,
          horseId: row.horse_id,
          claimantId: row.claimant_id,
          status: row.status,
          evidence: row.evidence,
          breed: row.breed,
          registry: row.registry,
          registrationNumber: row.registration_number,
          documentType: row.document_type,
          documentName: row.document_name,
          matchKey: row.match_key,
          hasFile: !!row.file_path,
          transferFrom: row.transfer_from,
          createdAt: row.created_at,
        }));
      });
      res.set("Server-Timing", `admin-care-claims;dur=${Date.now() - started}`);
      res.json({ claims, disclaimer: OWNERSHIP_DISCLAIMER });
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
  }),
);

careAdmin.post(
  "/claims/:id",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That claim");
    const decision = req.body?.decision;
    if (decision !== "document" && decision !== "reject") return res.status(400).json({ error: "Choose document or reject." });
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    const { data: claim, error } = await supabase.from("care_claims").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!claim || (claim.status !== "claim_pending" && claim.status !== "held")) return notFound(res, "That claim");
    if (decision === "document") {
      const evidenceId = await documentClaimAsEvidence(claim, me(req).id, claim.file_path ?? "");
      if (!evidenceId)
        return res.status(409).json({
          error: "A bill of sale or a confirmation on Stayblz does not document ownership. Match a Jockey Club or AQHA filing.",
          code: "not_registry_filing",
          disclaimer: OWNERSHIP_DISCLAIMER,
        });
      if (note) await supabase.from("care_claims").update({ decision_note: note }).eq("id", claim.id);
      res.json({ claim: { id: claim.id, status: "registry_documented", breed: claim.breed }, disclaimer: OWNERSHIP_DISCLAIMER });
      return;
    }
    const { error: updateError } = await supabase
      .from("care_claims")
      .update({ status: "rejected", decision_note: note, decided_by: me(req).id, decided_at: new Date().toISOString() })
      .eq("id", claim.id);
    if (updateError) return unavailable(res, updateError);
    await supabase.from("owner_horses").update({ ownership_status: "rejected" }).eq("id", claim.horse_id).in("ownership_status", ["claim_pending", "held"]);
    await logActivity(claim.horse_id, me(req).id, "claim_rejected", note || "rejected");
    notify({
      kind: "care",
      to: [claim.claimant_id],
      actor: me(req).id,
      title: "Ownership claim declined",
      body: note || "Stayblz declined this claim. A registry filing is still required.",
      link: `/community/horses/${claim.horse_id}`,
      ref: `care-decision:${claim.id}`,
    });
    res.json({ claim: { id: claim.id, status: "rejected", breed: claim.breed }, disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

const OPEN_TRANSFER = ["buyer_requested", "owner_started", "both_confirmed", "staff_approved", "disputed"];

function transferView(row: any) {
  return {
    id: row.id as string,
    horseId: row.horse_id as string,
    sellerId: row.seller_id as string,
    buyerId: row.buyer_id as string,
    status: row.status as string,
    documentType: (row.document_type as string | null) ?? null,
    registry: (row.registry as string) ?? "",
    registrationNumber: (row.registration_number as string) ?? "",
    documentName: (row.document_name as string) ?? "",
    hasFile: !!row.file_path,
    sellerConfirmedAt: (row.seller_confirmed_at as string | null) ?? null,
    buyerConfirmedAt: (row.buyer_confirmed_at as string | null) ?? null,
    holdUntil: (row.hold_until as string | null) ?? null,
    completedAt: (row.completed_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

async function proofFromRequest(req: Request, res: Response, horseId: string, breed: "thoroughbred" | "quarter_horse") {
  const source = Buffer.isBuffer(req.body) ? req.query : (req.body ?? {});
  const documentType = source.documentType;
  const registry = normalizeRegistry(source.registry);
  const registrationNumber = typeof source.registrationNumber === "string" ? source.registrationNumber.trim().slice(0, 40) : "";
  const documentName = typeof source.documentName === "string" ? source.documentName.trim().slice(0, 120) : "";
  if (documentType !== "registration" && documentType !== "jc_transfer" && documentType !== "aqha_transfer") {
    res.status(400).json({ error: "Upload a Jockey Club or AQHA registration or transfer." });
    return null;
  }
  if (!registry || !registryMatchesBreed(breed, registry) || (documentType === "jc_transfer" && breed !== "thoroughbred") || (documentType === "aqha_transfer" && breed !== "quarter_horse")) {
    res.status(400).json({ error: "Use The Jockey Club for a Thoroughbred and AQHA for a Quarter Horse.", code: "registry_mismatch" });
    return null;
  }
  if (!registrationNumber || !documentName) {
    res.status(400).json({ error: "Enter the registration number and the name on the document." });
    return null;
  }
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ error: "Upload the registry transfer proof." });
    return null;
  }
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const allowed = PAPER_FILE_TYPES[type];
  if (!allowed || !allowed.looksRight(req.body)) {
    res.status(415).json({ error: "Upload a JPG, PNG, WebP or PDF." });
    return null;
  }
  const path = `transfers/${horseId}/${createHash("sha256").update(req.body).digest("hex").slice(0, 16)}-${Date.now()}.${allowed.extension}`;
  try {
    await communityStorage.upload(path, req.body, type);
  } catch {
    res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    return null;
  }
  return { documentType, registry, registrationNumber, documentName, path, name: `${documentType}.${allowed.extension}`, type, size: req.body.length };
}

myHorses.get(
  "/:id/transfers",
  featureGate("transfers"),
  asyncRoute(async (req, res) => {
    const horse = await leadHorse(res, req.params.id, me(req).id);
    if (!horse) return;
    const { data, error } = await supabase
      .from("ownership_transfers")
      .select("*")
      .eq("horse_id", horse.id)
      .in("status", OPEN_TRANSFER)
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) return unavailable(res, error);
    const row = data?.[0] ?? null;
    res.json({ transfer: row ? transferView(row) : null, disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

myHorses.post(
  "/:id/transfers",
  featureGate("transfers"),
  transferLimit,
  asyncRoute(async (req, res) => {
    const horse = await leadHorse(res, req.params.id, me(req).id);
    if (!horse) return;
    if (horse.ownership_status !== "registry_documented" || horse.ownership_frozen)
      return res.status(403).json({ error: "Only a registry filing can start a transfer.", code: "registry_required", disclaimer: OWNERSHIP_DISCLAIMER });
    const buyerId = req.body?.buyerId;
    if (!isUuid(buyerId) || buyerId === me(req).id) return res.status(400).json({ error: "Choose the buyer." });
    const { data: buyer } = await supabase.from("accounts").select("id,status").eq("id", buyerId).maybeSingle();
    if (!buyer || buyer.status !== "active") return res.status(404).json({ error: "That person isn't on Stayblz." });
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from("ownership_transfers")
      .insert({
        horse_id: horse.id,
        seller_id: me(req).id,
        buyer_id: buyerId,
        status: "owner_started",
        seller_confirmed_at: now,
      })
      .select("*")
      .single();
    if (error || !data) {
      if (error?.code === "23505") return res.status(409).json({ error: "A transfer is already open for this horse.", code: "transfer_open" });
      return unavailable(res, error);
    }
    await logActivity(horse.id, me(req).id, "transfer_started", "Documented owner started a transfer");
    notify({
      kind: "care",
      to: [buyerId],
      actor: me(req).id,
      title: "Ownership transfer to confirm",
      body: `${horse.name} was offered to you. Upload the registry transfer proof to confirm. Nothing is emailed.`,
      link: "/care/transfers",
      ref: `care-transfer:${data.id}`,
    });
    res.status(201).json({ transfer: transferView(data), disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

export const ownershipTransfers = Router();
ownershipTransfers.use(featureGate("transfers"));
ownershipTransfers.use(requireAuth);

const transferFile = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });
function acceptTransferFile(req: Request, res: Response, next: () => void) {
  if (String(req.headers["content-type"] ?? "").includes("application/json")) return next();
  transferFile(req, res, (error?: any) => {
    if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
    if (error) return next();
    next();
  });
}

ownershipTransfers.post(
  "/",
  transferLimit,
  acceptTransferFile,
  asyncRoute(async (req, res) => {
    const horseId = (Buffer.isBuffer(req.body) ? req.query.horseId : req.body?.horseId) as string;
    if (!isUuid(horseId)) return notFound(res);
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id,name,breed,ownership_breed,ownership_status,ownership_frozen").eq("id", horseId).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse || horse.ownership_status !== "registry_documented" || horse.ownership_frozen) return notFound(res);
    if (horse.owner_id === me(req).id) return res.status(400).json({ error: "The buyer requests a transfer of someone else's horse." });
    const breed = breedCode(horse.ownership_breed) ?? breedCode(horse.breed);
    if (!breed) return res.status(400).json({ error: "This horse has no Quarter Horse or Thoroughbred breed." });
    const proof = await proofFromRequest(req, res, horse.id, breed);
    if (!proof) return;
    const now = new Date().toISOString();
    const { data, error: insertError } = await supabase
      .from("ownership_transfers")
      .insert({
        horse_id: horse.id,
        seller_id: horse.owner_id,
        buyer_id: me(req).id,
        status: "buyer_requested",
        document_type: proof.documentType,
        registry: proof.registry,
        registration_number: proof.registrationNumber,
        document_name: proof.documentName,
        file_path: proof.path,
        file_name: proof.name,
        file_type: proof.type,
        file_size: proof.size,
        buyer_confirmed_at: now,
      })
      .select("*")
      .single();
    if (insertError || !data) {
      await communityStorage.remove([proof.path]).catch(() => undefined);
      if (insertError?.code === "23505") return res.status(409).json({ error: "A transfer is already open for this horse.", code: "transfer_open" });
      return unavailable(res, insertError);
    }
    await logActivity(horse.id, me(req).id, "transfer_requested", "Buyer requested a transfer and uploaded registry proof");
    notify({
      kind: "care",
      to: [horse.owner_id],
      actor: me(req).id,
      title: "Transfer request",
      body: `{actor} asked to take ${horse.name} and uploaded registry proof. You still have to confirm.`,
      link: "/care/transfers",
      ref: `care-transfer:${data.id}`,
    });
    res.status(201).json({ transfer: transferView(data), disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

ownershipTransfers.post(
  "/:id/confirm",
  transferLimit,
  acceptTransferFile,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That transfer");
    const { data: row, error } = await supabase.from("ownership_transfers").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!row || (row.status !== "owner_started" && row.status !== "buyer_requested")) return notFound(res, "That transfer");
    const viewer = me(req).id;
    const now = new Date().toISOString();
    const patch: Record<string, unknown> = { status: "both_confirmed" };
    if (row.status === "owner_started") {
      if (viewer !== row.buyer_id) return res.status(403).json({ error: "The buyer confirms this transfer." });
      const { data: horse } = await supabase.from("owner_horses").select("breed,ownership_breed").eq("id", row.horse_id).maybeSingle();
      const breed = breedCode(horse?.ownership_breed) ?? breedCode(horse?.breed);
      if (!breed) return res.status(400).json({ error: "This horse has no Quarter Horse or Thoroughbred breed." });
      const proof = await proofFromRequest(req, res, row.horse_id, breed);
      if (!proof) return;
      Object.assign(patch, {
        document_type: proof.documentType,
        registry: proof.registry,
        registration_number: proof.registrationNumber,
        document_name: proof.documentName,
        file_path: proof.path,
        file_name: proof.name,
        file_type: proof.type,
        file_size: proof.size,
        buyer_confirmed_at: now,
      });
    } else if (viewer !== row.seller_id) {
      return res.status(403).json({ error: "The current owner confirms this transfer." });
    } else {
      patch.seller_confirmed_at = now;
    }
    const { data, error: updateError } = await supabase.from("ownership_transfers").update(patch).eq("id", row.id).select("*").single();
    if (updateError || !data) return unavailable(res, updateError);
    await logActivity(row.horse_id, viewer, "transfer_confirmed", "Both parties confirmed the transfer");
    const auto = await maybeAutoApproveTransfer(data.id).catch(() => false);
    const { data: fresh } = await supabase.from("ownership_transfers").select("*").eq("id", data.id).maybeSingle();
    notify({
      kind: "care",
      to: auto ? [] : await staffIds(),
      actor: viewer,
      title: auto ? "Transfer hold started" : "Transfer ready for review",
      body: auto ? "A registry filing matched the buyer. The 72-hour hold has started." : "Both parties confirmed a transfer. Staff review is the fallback.",
      link: "/administration",
      ref: `care-transfer-review:${data.id}`,
    });
    res.json({ transfer: transferView(fresh ?? data), disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

ownershipTransfers.post(
  "/:id/dispute",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That transfer");
    const { data: row, error } = await supabase.from("ownership_transfers").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!row || row.status !== "staff_approved") return notFound(res, "That transfer");
    const viewer = me(req).id;
    if (viewer !== row.seller_id && viewer !== row.buyer_id) return res.status(403).json({ error: "Only the two parties can dispute this hold." });
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";
    const now = new Date().toISOString();
    await supabase.from("ownership_transfers").update({ status: "disputed", disputed_by: viewer, disputed_at: now, dispute_note: note }).eq("id", row.id);
    await supabase.from("owner_horses").update({ ownership_frozen: true }).eq("id", row.horse_id);
    await logActivity(row.horse_id, viewer, "transfer_disputed", note || "Transfer disputed during the hold");
    notify({
      kind: "care",
      to: [row.seller_id, row.buyer_id, ...(await staffIds())],
      actor: viewer,
      title: "Transfer disputed",
      body: "The horse is frozen. Ownership does not change until staff review the dispute.",
      link: `/community/horses/${row.horse_id}`,
      ref: `care-transfer-dispute:${row.id}`,
    });
    res.json({ ok: true, status: "disputed", disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

ownershipTransfers.post(
  "/:id/settle",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That transfer");
    const { data: row, error } = await supabase.from("ownership_transfers").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!row) return notFound(res, "That transfer");
    const viewer = me(req).id;
    if (viewer !== row.seller_id && viewer !== row.buyer_id) return res.status(403).json({ error: "Only the two parties can settle this transfer." });
    if (row.status === "completed") return res.json({ transfer: transferView(row), disclaimer: OWNERSHIP_DISCLAIMER });
    if (row.status === "disputed") return res.status(409).json({ error: "This transfer is frozen by a dispute.", code: "ownership_frozen" });
    if (row.status !== "staff_approved" || !row.hold_until || Date.parse(row.hold_until) > Date.now())
      return res.status(409).json({ error: "The 72-hour hold has not finished.", code: "hold", holdUntil: row.hold_until });
    const { data: horse } = await supabase.from("owner_horses").select("id,owner_id,ownership_frozen").eq("id", row.horse_id).maybeSingle();
    if (!horse || horse.ownership_frozen || horse.owner_id !== row.seller_id)
      return res.status(409).json({ error: "This horse can no longer change hands.", code: "ownership_frozen" });
    const now = new Date().toISOString();
    const { error: horseError } = await supabase
      .from("owner_horses")
      .update({
        owner_id: row.buyer_id,
        ownership_status: "registry_documented",
        registry: row.registry,
        registration_number: row.registration_number,
        document_name: row.document_name,
        ownership_document_type: row.document_type,
        ownership_reviewed_by: row.approved_by,
        ownership_reviewed_at: now,
        ownership_frozen: false,
      })
      .eq("id", row.horse_id)
      .eq("owner_id", row.seller_id);
    if (horseError) return unavailable(res, horseError);
    await supabase.from("ownership_transfers").update({ status: "completed", completed_at: now }).eq("id", row.id);
    await logActivity(row.horse_id, viewer, "transfer_completed", "Hold finished. The registry filing now names the buyer.");
    notify({
      kind: "care",
      to: [row.seller_id, row.buyer_id],
      actor: viewer,
      title: "Transfer recorded",
      body: "The hold finished with no dispute. Stayblz recorded the registry filing. It does not establish legal ownership.",
      link: `/community/horses/${row.horse_id}`,
      ref: `care-transfer-done:${row.id}`,
    });
    const { data: fresh } = await supabase.from("ownership_transfers").select("*").eq("id", row.id).maybeSingle();
    res.json({ transfer: transferView(fresh ?? row), disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

careAdmin.get(
  "/transfers",
  featureGate("transfers"),
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "both_confirmed";
    if (!["buyer_requested", "owner_started", "both_confirmed", "staff_approved", "disputed", "completed", "rejected", "cancelled"].includes(status))
      return res.status(400).json({ error: "Choose a transfer status." });
    const started = Date.now();
    try {
      const transfers = await rememberAdminRead(`care:transfers:${status}`, async () => {
        const { data, error } = await supabase.from("ownership_transfers").select("*").eq("status", status).order("created_at").limit(100);
        if (error) throw error;
        return (data ?? []).map(transferView);
      });
      res.set("Server-Timing", `admin-care-transfers;dur=${Date.now() - started}`);
      res.json({ transfers, disclaimer: OWNERSHIP_DISCLAIMER });
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
  }),
);

careAdmin.get(
  "/evidence",
  featureGateAny(["ownershipStates", "breedConfirmation"]),
  asyncRoute(async (req, res) => {
    const started = Date.now();
    try {
      const evidence = await rememberAdminRead("care:evidence", async () => {
        const { data, error } = await supabase.from("registry_evidence").select("id,registry,registration_number,owner_name_on_record,event,source,match_confidence,matched_at,owner_horse_id,needs_review,owner_mismatch,auth_strength,created_at").is("matched_at", null).order("created_at").limit(100);
        if (error) throw error;
        return (data ?? []).map((row) => ({
          id: row.id,
          registry: row.registry,
          registrationNumber: row.registration_number,
          ownerNameOnRecord: row.owner_name_on_record,
          event: row.event,
          source: row.source,
          matchConfidence: Number(row.match_confidence),
          ownerHorseId: row.owner_horse_id,
          needsReview: row.needs_review === true,
          ownerMismatch: row.owner_mismatch === true,
          authStrength: row.auth_strength,
          createdAt: row.created_at,
        }));
      });
      res.set("Server-Timing", `admin-care-evidence;dur=${Date.now() - started}`);
      res.json({ evidence, disclaimer: OWNERSHIP_DISCLAIMER });
    } catch (error) {
      return unavailable(res, error as { message?: string });
    }
  }),
);

careAdmin.post(
  "/transfers/:id",
  featureGate("transfers"),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That transfer");
    const decision = req.body?.decision;
    const { data: row, error } = await supabase.from("ownership_transfers").select("*").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!row) return notFound(res, "That transfer");
    const now = new Date().toISOString();
    if (decision === "approve") {
      if (row.status !== "both_confirmed" || !row.file_path) return res.status(409).json({ error: "Both parties and a registry filing are required.", code: "not_ready" });
      await supabase.from("registry_evidence").insert({
        owner_horse_id: row.horse_id,
        transfer_id: row.id,
        registry: row.registry,
        registration_number: row.registration_number,
        owner_name_on_record: row.document_name,
        event: "transfer",
        source: "staff_review",
        raw_reference: row.file_path,
        parsed: { documentType: row.document_type },
        match_confidence: 1,
        matched_at: now,
        reviewer: me(req).id,
      });
      const holdUntil = new Date(Date.now() + HOLD_MS).toISOString();
      await supabase.from("ownership_transfers").update({ status: "staff_approved", approved_by: me(req).id, approved_at: now, hold_until: holdUntil }).eq("id", row.id);
      await logActivity(row.horse_id, me(req).id, "transfer_approved", "Staff accepted the registry filing. The 72-hour hold has started.");
      notify({ kind: "care", to: [row.seller_id, row.buyer_id], actor: me(req).id, title: "Transfer hold started", body: "Staff accepted the filing. Either of you can dispute it during the next 72 hours.", link: `/community/horses/${row.horse_id}`, ref: `care-transfer-hold:${row.id}` });
      const { data: fresh } = await supabase.from("ownership_transfers").select("*").eq("id", row.id).maybeSingle();
      res.json({ transfer: transferView(fresh ?? row), disclaimer: OWNERSHIP_DISCLAIMER });
      return;
    }
    if (decision === "reject" || decision === "cancel") {
      if (!OPEN_TRANSFER.includes(row.status) && row.status !== "disputed") return notFound(res, "That transfer");
      await supabase.from("ownership_transfers").update({ status: decision === "reject" ? "rejected" : "cancelled" }).eq("id", row.id);
      await supabase.from("owner_horses").update({ ownership_frozen: false }).eq("id", row.horse_id);
      await logActivity(row.horse_id, me(req).id, decision === "reject" ? "transfer_rejected" : "transfer_cancelled", "Staff stopped the transfer. The current filing stays.");
      notify({ kind: "care", to: [row.seller_id, row.buyer_id], actor: me(req).id, title: "Transfer stopped", body: "Staff stopped this transfer. Ownership is unchanged.", link: `/community/horses/${row.horse_id}`, ref: `care-transfer-stop:${row.id}` });
      res.json({ ok: true, status: decision === "reject" ? "rejected" : "cancelled", disclaimer: OWNERSHIP_DISCLAIMER });
      return;
    }
    if (decision === "dispute") {
      if (row.status !== "staff_approved") return notFound(res, "That transfer");
      await supabase.from("ownership_transfers").update({ status: "disputed", disputed_by: me(req).id, disputed_at: now, dispute_note: "Staff disputed the hold." }).eq("id", row.id);
      await supabase.from("owner_horses").update({ ownership_frozen: true }).eq("id", row.horse_id);
      await logActivity(row.horse_id, me(req).id, "transfer_disputed", "Staff disputed the hold");
      notify({ kind: "care", to: [row.seller_id, row.buyer_id], actor: me(req).id, title: "Transfer disputed", body: "Staff froze this horse. Ownership does not change.", link: `/community/horses/${row.horse_id}`, ref: `care-transfer-dispute:${row.id}` });
      res.json({ ok: true, status: "disputed", disclaimer: OWNERSHIP_DISCLAIMER });
      return;
    }
    res.status(400).json({ error: "Choose approve, reject, cancel, or dispute." });
  }),
);

careAdmin.post(
  "/horses/:id/breed",
  featureGate("ownershipStates"),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res);
    const breed = typeof req.body?.breed === "string" ? req.body.breed.trim() : "";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!breed || breed.length > 60) return res.status(400).json({ error: "Enter the breed." });
    if (!reason || reason.length > 300) return res.status(400).json({ error: "Enter the reason for the breed change." });
    const { data: horse, error } = await supabase.from("owner_horses").select("id,name,breed,registry,ownership_status").eq("id", req.params.id).maybeSingle();
    if (error) return unavailable(res, error);
    if (!horse) return notFound(res);
    const code = breedCode(breed);
    const registry = normalizeRegistry(horse.registry);
    if (registry && (!code || !registryMatchesBreed(code, registry)))
      return res.status(400).json({ error: "That breed does not match this horse's registry.", code: "registry_mismatch" });
    const patch: Record<string, unknown> = { breed };
    if (code) patch.ownership_breed = code;
    const { error: updateError } = await supabase.from("owner_horses").update(patch).eq("id", horse.id);
    if (updateError) return unavailable(res, updateError);
    const { data: barns } = await supabase.from("member_horses").select("id,inventory").eq("owner_horse_id", horse.id);
    for (const barn of barns ?? []) {
      await supabase.from("member_horses").update({ inventory: { ...(barn.inventory ?? {}), breed } }).eq("id", barn.id);
    }
    await logActivity(horse.id, me(req).id, "breed_changed", `Breed changed from ${horse.breed || "blank"} to ${breed}. ${reason}`);
    res.json({ horseId: horse.id, breed, disclaimer: OWNERSHIP_DISCLAIMER });
  }),
);

mountRegistryFilings(myHorses);
mountRegistryDocuments(myHorses);
mountBreedEvidence(myHorses);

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
