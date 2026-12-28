// Unclaimed stallions: admins list horses from public farm information, with no personal owner.
// A signed-in farm representative claims the farm (every unclaimed horse there) or one horse.
// Breeding requests on an unclaimed listing are held; they are not sent to the admin who posted it.
import { Router, type Request, type Response } from "express";
import express from "express";
import { requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { supabase } from "../lib/supabase";
import { accountStore, roleRank } from "../lib/accounts";
import { notify } from "../lib/notify";
import {
  StallionInputError,
  claimInput,
  farmContactInput,
  publishProblem,
  externalPhotoInput,
  sourceInput,
  stallionInput,
  stallionKey,
} from "../lib/stallionInput";
import { linkPlatformFarm } from "../lib/stallionFarms";
import { listingAccess, needsPlan } from "../lib/stallionAccess";
import { IMPORT_BATCH, photosFromImport, readImportFile } from "../lib/stallionImport";
import { applyImportPhotos, importPhotoOptions, photoTotals } from "../lib/stallionPhotoRehost";
import { claimAndAttach, fileIds } from "./stallionFiles";
import { loadProfile, stallionsDown } from "./stallionsPublic";
import { rememberAuctionMatches, rememberAuctionMatch } from "../lib/auction/match";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const isAdmin = (req: Request) => roleRank(me(req).role) >= roleRank("admin");
const perUser = (req: Request) => (req as Partial<AuthenticatedRequest>).user?.id ?? null;
const claimLimit = authLimit("stallion-claim", 10, 60 * 60_000, perUser);
const importLimit = authLimit("stallion-import", 20, 60 * 60_000, perUser);
const badInput = (res: Response, e: unknown) =>
  res.status(400).json({ error: e instanceof StallionInputError ? e.message : "Check the form and try again." });
const notFound = (res: Response) => res.status(404).json({ error: "Stallion not found." });

const HELD_NOTICE =
  "This farm isn't on Stayblz yet, so this wasn't sent as a chat. Use the farm's phone, email or website. Your request is saved, and the farm will see it if they claim the listing.";

function claimError(res: Response, error: { message?: string; code?: string }) {
  const reason = error?.message ?? "";
  const send = (status: number, errorText: string, code: string) => res.status(status).json({ error: errorText, code });
  if (reason.includes("stallion_claims_pending"))
    return send(409, "Some stallions at this farm already have a claim waiting. Resolve those before claiming the whole farm.", "stallion_claims_pending");
  if (reason.includes("farm_claim_pending")) return send(409, "A claim for this farm is already waiting for review.", "farm_claim_pending");
  if (reason.includes("stallion_claim_pending") || reason.includes("claim_pending"))
    return send(409, "A claim is already waiting for review.", "claim_pending");
  if (reason.includes("already_owner")) return send(409, "You already manage this.", "already_owner");
  if (reason.includes("farm_already_claimed")) return send(409, "This farm is already on Stayblz.", "already_claimed");
  if (reason.includes("not_unclaimed") || reason.includes("stallion_already_claimed"))
    return send(409, "This stallion is already claimed.", "not_unclaimed");
  if (reason.includes("claim_not_pending")) return send(409, "That claim has already been decided.", "claim_not_pending");
  if (reason.includes("need_reason")) return send(400, "Say why this claim is rejected.", "need_reason");
  if (reason.includes("claimant_gone")) return send(409, "The person who sent this claim no longer has an account.", "claimant_gone");
  if (reason.includes("claim_not_found") || reason.includes("farm_not_found") || reason.includes("stallion_not_found"))
    return res.status(404).json({ error: "That listing wasn't found." });
  return stallionsDown(res, error);
}

async function show(req: Request, res: Response, id: string, status = 200) {
  const { data, error } = await loadProfile(id, me(req).id, isAdmin(req));
  if (error || !data) return stallionsDown(res, error);
  res.status(status).json({ stallion: data });
}

async function submitClaim(req: Request, res: Response, scope: "farm" | "stallion", ids: { farmId: string | null; stallionId: string | null }) {
  let input;
  try {
    input = claimInput(req.body);
  } catch (e) {
    return badInput(res, e);
  }
  const { data, error } = await supabase.rpc("stallion_claim_submit", {
    p_user: me(req).id,
    p_scope: scope,
    p_farm: ids.farmId,
    p_stallion: ids.stallionId,
    p_contact_name: input.contactName,
    p_role: input.roleAtFarm,
    p_phone: input.phone,
    p_email: input.email,
    p_website: input.website,
    p_note: input.note,
    p_evidence: input.evidence,
  });
  if (error) return claimError(res, error);
  void accountStore.record(scope === "farm" ? "stallion.farm_claim_submitted" : "stallion.claim_submitted", me(req).id, me(req).id, {
    claim: data?.id,
    farm: data?.farmId ?? null,
    stallion: data?.stallionId ?? null,
  });
  res.status(201).json({ claim: data });
}

function afterDecision(req: Request, data: any) {
  const claim = data?.claim;
  if (!claim || claim.status === "rejected") {
    if (claim?.status === "rejected")
      notify({
        kind: "stallion",
        to: [claim.claimantId],
        actor: me(req).id,
        title: "Claim not approved",
        body: data?.farmName ? `Stayblz didn't approve the claim for ${data.farmName}. ${claim.decisionNote}` : `Stayblz didn't approve your claim. ${claim.decisionNote}`,
        link: claim.stallionId ? `/stallions/${claim.stallionId}` : "/stallions",
        ref: `claim:${claim.id}:rejected`,
      });
    return;
  }
  const count = Number(data.stallionCount) || 0;
  const requests = Number(data.requestCount) || 0;
  const name = data.farmName || claim.stallionName || "your stallions";
  notify({
    kind: "stallion",
    to: [claim.claimantId],
    actor: me(req).id,
    title: "Claim approved",
    body: count
      ? `You now manage ${count} stallion${count === 1 ? "" : "s"} at ${name}.${requests ? ` ${requests} breeding request${requests === 1 ? " was" : "s were"} waiting.` : ""}`
      : `You now manage ${name} on Stayblz.`,
    link: "/stallions/manage",
    ref: `claim:${claim.id}:approved`,
  });
  const senders: string[] = Array.isArray(data.senderIds) ? data.senderIds : [];
  for (const sender of senders) {
    notify({
      kind: "stallion",
      to: [sender],
      actor: null,
      title: `${name} is on Stayblz`,
      body: `Your breeding request is with them now. Open your requests to see it.`,
      link: "/stallions/requests",
      ref: `claim:${claim.id}:sender:${sender}`,
    });
  }
}

/** Routes that must be registered before /:id. */
export function mountUnclaimedRoutes(router: Router) {
  router.post(
    "/unclaimed",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      let input;
      let photo;
      try {
        input = stallionInput(req.body, { attest: "public" });
        photo = externalPhotoInput(req.body);
      } catch (e) {
        return badInput(res, e);
      }
      const files = fileIds(req.body);
      if (typeof files === "string") return res.status(400).json({ error: files });
      const contact = farmContactInput(req.body);
      const source = sourceInput(req.body);
      const publish = req.body?.publish === true;
      if (publish) {
        const problem = publishProblem(input);
        if (problem) return res.status(400).json({ error: problem });
      }
      const access = await listingAccess(me(req));
      if (!access.allowed) return needsPlan(res, access.plan);
      let farmId: string;
      try {
        farmId = await linkPlatformFarm(me(req).id, { name: input.farm, location: input.location, region: input.region, ...contact }, true);
      } catch (e) {
        if (e instanceof StallionInputError) return badInput(res, e);
        return stallionsDown(res, e as any);
      }
      const now = new Date().toISOString();
      // A farm that already claimed its listing owns new public horses too, so requests are not held.
      const { data: farm, error: farmError } = await supabase.from("stallion_farms").select("owner_id").eq("id", farmId).maybeSingle();
      if (farmError) return stallionsDown(res, farmError);
      let ownerId: string | null = null;
      let ownerName = "";
      let confirmed: string | null = null;
      if (farm?.owner_id) {
        const { data: account, error: accountError } = await supabase.from("accounts").select("first_name,last_name").eq("id", farm.owner_id).maybeSingle();
        if (accountError) return stallionsDown(res, accountError);
        ownerId = farm.owner_id as string;
        ownerName = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 120) || "Stayblz member";
        confirmed = now;
      }
      const { data, error } = await supabase
        .from("stallions")
        .insert({
          ...input,
          owner_id: ownerId,
          owner_name: ownerName,
          owner_confirmed_at: confirmed,
          claimed: ownerId !== null,
          posted_by: me(req).id,
          acquired_by_claim: ownerId !== null,
          farm_id: farmId,
          source: source.source,
          source_url: source.source_url,
          source_updated_at: now,
          ...(photo ?? {}),
          status: publish ? "published" : "draft",
          published_at: publish ? now : null,
        })
        .select("id")
        .single();
      if (error || !data) return stallionsDown(res, error);
      try {
        const problem = await claimAndAttach(me(req).id, data.id, files.mediaIds, files.documentIds, false);
        if (problem) {
          await supabase.from("stallions").delete().eq("id", data.id);
          return res.status(400).json({ error: problem });
        }
      } catch (e) {
        await supabase.from("stallion_files").update({ stallion_id: null }).eq("stallion_id", data.id);
        await supabase.from("stallions").delete().eq("id", data.id);
        return stallionsDown(res, e as any);
      }
      void accountStore.record("stallion.unclaimed_created", null, me(req).id, { stallion: data.id, farm: farmId });
      await rememberAuctionMatch("stallion", data.id);
      await show(req, res, data.id, 201);
    }),
  );

  router.get(
    "/unclaimed",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      const page = typeof req.query.page === "string" && /^\d+$/.test(req.query.page) ? Number(req.query.page) : 0;
      const { data, error } = await supabase.rpc("stallions_unclaimed", { p_q: q, p_page: page });
      if (error) return stallionsDown(res, error);
      res.json(data ?? { stallions: [], total: 0, page: 0, more: false });
    }),
  );

  // The body is read here, after the admin check, so a guest cannot make the server accept a large file.
  router.post(
    "/import",
    requireRole("admin"),
    importLimit,
    express.json({ limit: "8mb" }),
    asyncRoute(async (req, res) => {
      let file;
      try {
        file = readImportFile(req.body);
      } catch (e) {
        return badInput(res, e);
      }
      const photoOptions = importPhotoOptions(req.body);
      const results: { row: number; status: string; message?: string; stallionId?: string; photo?: string; photoReason?: string }[] = [
        ...file.errors.map((e) => ({ row: e.row, status: "error", message: e.message })),
      ];
      let batches = 0;
      for (let i = 0; i < file.rows.length; i += IMPORT_BATCH) {
        const batch = file.rows.slice(i, i + IMPORT_BATCH);
        batches++;
        const { data, error } = await supabase.rpc("stallion_import_batch", { p_actor: me(req).id, p_rows: batch });
        if (error) {
          console.error(`[stallions] import batch: ${error.code ?? "?"} ${error.message ?? ""}`);
          return res.status(503).json({
            error: "The import stopped part way through. Run the same file again: horses already saved are updated, not duplicated.",
            code: "import_failed",
            imported: { ...summary(results), ...photoTotals(results) },
          });
        }
        const batchResults = (data?.results as { row: number; status: string; stallionId?: string; message?: string; photo?: string; photoReason?: string }[]) ?? [];
        const disciplineRows = batch
          .map((row) => {
            const result = batchResults.find((item) => item.row === row.row);
            if (!result?.stallionId || !row.discipline) return null;
            return { row: row.row, stallionId: result.stallionId, discipline: row.discipline };
          })
          .filter((row): row is { row: number; stallionId: string; discipline: string } => !!row);
        if (disciplineRows.length) {
          const { error: disciplineError } = await supabase.rpc("stallion_apply_import_discipline", { p_rows: disciplineRows });
          if (disciplineError) {
            console.error(`[stallions] import discipline: ${disciplineError.code ?? "?"} ${disciplineError.message ?? ""}`);
            return stallionsDown(res, disciplineError);
          }
        }
        const photos = photosFromImport(batch, batchResults);
        if (photos.length) {
          let outcomes;
          try {
            outcomes = await applyImportPhotos(photos, photoOptions);
          } catch (photoError) {
            return stallionsDown(res, photoError as { code?: string; message?: string });
          }
          const byRow = new Map(outcomes.map((item) => [item.row, item]));
          for (const result of batchResults) {
            const outcome = byRow.get(result.row);
            if (!outcome || outcome.result === "blank") continue;
            result.photo = outcome.result;
            if (outcome.reason) result.photoReason = outcome.reason;
            if (outcome.result === "skipped_owner_photo") {
              const note = "His uploaded photo was left as it is.";
              result.message = result.message ? `${result.message} ${note}` : note;
            } else if (outcome.result === "failed" && outcome.reason) {
              const note = `The photo was not copied (${outcome.reason}).`;
              result.message = result.message ? `${result.message} ${note}` : note;
            }
          }
        }
        results.push(...batchResults);
      }
      results.sort((a, b) => a.row - b.row);
      await rememberAuctionMatches(
        "stallion",
        results.map((row) => row.stallionId).filter((id): id is string => !!id),
      );
      const totals = summary(results);
      void accountStore.record("stallion.imported", null, me(req).id, { ...totals, batches, ...photoTotals(results) });
      res.status(file.errors.length && !file.rows.length ? 400 : 200).json({
        format: file.format,
        batches,
        ...totals,
        ...photoTotals(results),
        results,
      });
    }),
  );

  // Discipline only. Claimed and unclaimed Quarter Horses can be classified without changing any other field.
  router.post(
    "/discipline",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      if (!rows.length || rows.length > 800) return res.status(400).json({ error: "Send up to 800 stallion ids and a discipline." });
      const ready = [];
      for (const [index, row] of rows.entries()) {
        const stallionId = typeof row?.stallionId === "string" ? row.stallionId : "";
        const discipline = typeof row?.discipline === "string" ? row.discipline.trim().toLowerCase() : "";
        if (!isUuid(stallionId) || !["racing", "barrel", "performance", "other"].includes(discipline))
          return res.status(400).json({ error: `Row ${index + 1} needs a stallion id and racing, barrel, performance, or other.` });
        ready.push({ row: index + 1, stallionId, discipline });
      }
      const { data, error } = await supabase.rpc("stallion_apply_import_discipline", { p_rows: ready });
      if (error) return stallionsDown(res, error);
      res.json({ results: data ?? [] });
    }),
  );

  router.get(
    "/claims/mine",
    asyncRoute(async (req, res) => {
      const { data, error } = await supabase.rpc("stallion_claims_list", { p_status: "", p_claimant: me(req).id });
      if (error) return stallionsDown(res, error);
      res.json({ claims: data ?? [] });
    }),
  );

  router.get(
    "/claims",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      const status = ["pending", "approved", "rejected", "withdrawn"].includes(String(req.query.status)) ? String(req.query.status) : "pending";
      const { data, error } = await supabase.rpc("stallion_claims_list", { p_status: status, p_claimant: null });
      if (error) return stallionsDown(res, error);
      res.json({ status, claims: data ?? [] });
    }),
  );

  router.post(
    "/claims/:id/decide",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: "That claim wasn't found." });
      const decision = req.body?.decision === "approve" || req.body?.decision === "reject" ? req.body.decision : "";
      if (!decision) return res.status(400).json({ error: "Choose approve or reject." });
      const { data, error } = await supabase.rpc("stallion_claim_decide", {
        p_actor: me(req).id,
        p_claim: req.params.id,
        p_decision: decision,
        p_note: typeof req.body?.note === "string" ? req.body.note : "",
        p_display: "",
      });
      if (error) return claimError(res, error);
      const claim = data?.claim;
      void accountStore.record(decision === "approve" ? "stallion.claim_approved" : "stallion.claim_rejected", claim?.claimantId ?? null, me(req).id, {
        claim: claim?.id,
        scope: claim?.scope,
        farm: claim?.farmId ?? null,
        stallions: data?.stallionCount ?? 0,
        requests: data?.requestCount ?? 0,
      });
      afterDecision(req, data);
      res.json({ claim, stallionCount: data?.stallionCount ?? 0, requestCount: data?.requestCount ?? 0 });
    }),
  );

  router.post(
    "/claims/:id/withdraw",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: "That claim wasn't found." });
      const { data, error } = await supabase
        .from("stallion_claims")
        .update({ status: "withdrawn", updated_at: new Date().toISOString() })
        .eq("id", req.params.id)
        .eq("claimant_id", me(req).id)
        .eq("status", "pending")
        .select("id,farm_id,stallion_id")
        .maybeSingle();
      if (error) return stallionsDown(res, error);
      if (!data) return res.status(404).json({ error: "That claim isn't waiting any more." });
      void accountStore.record("stallion.claim_withdrawn", me(req).id, me(req).id, { claim: data.id });
      res.json({ ok: true });
    }),
  );

  router.get(
    "/farms/:id",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: "Farm not found." });
      const page = typeof req.query.page === "string" && /^\d+$/.test(req.query.page) ? Number(req.query.page) : 0;
      const { data, error } = await supabase.rpc("stallion_farm_page", { p_id: req.params.id, p_viewer: me(req).id, p_staff: isAdmin(req), p_page: page });
      if (error) return stallionsDown(res, error);
      if (!data) return res.status(404).json({ error: "Farm not found." });
      res.json({ farm: data });
    }),
  );

  router.patch(
    "/farms/:id",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: "Farm not found." });
      const { data: farm, error } = await supabase.from("stallion_farms").select("*").eq("id", req.params.id).maybeSingle();
      if (error) return stallionsDown(res, error);
      if (!farm) return res.status(404).json({ error: "Farm not found." });
      const owner = farm.owner_id === me(req).id;
      if (!owner && !isAdmin(req)) return res.status(403).json({ error: "Claim this farm before changing its contact details." });
      const sent = req.body ?? {};
      let contact;
      try {
        contact = farmContactInput({
          farmPhone: sent.phone !== undefined || sent.farmPhone !== undefined ? (sent.phone ?? sent.farmPhone) : farm.phone,
          farmEmail: sent.email !== undefined || sent.farmEmail !== undefined ? (sent.email ?? sent.farmEmail) : farm.email,
          farmWebsite: sent.website !== undefined || sent.farmWebsite !== undefined ? (sent.website ?? sent.farmWebsite) : farm.website,
        });
      } catch (e) {
        return badInput(res, e);
      }
      const location = typeof req.body?.location === "string" ? req.body.location.replace(/\s+/g, " ").trim() : farm.location;
      if (location.length > 80) return res.status(400).json({ error: "The location can be up to 80 characters." });
      const patch: Record<string, unknown> = { phone: contact.phone, email: contact.email, website: contact.website, location, updated_at: new Date().toISOString() };
      if (typeof req.body?.name === "string" && req.body.name.trim() && req.body.name.trim() !== farm.name) {
        if (farm.owner_id) return res.status(403).json({ error: "The farm's name stays as it was listed. You can change the phone, email and website." });
        if (!isAdmin(req)) return res.status(403).json({ error: "Claim this farm before changing its contact details." });
        const name = req.body.name.replace(/\s+/g, " ").trim();
        if (name.length > 80 || /[<>]/.test(name)) return res.status(400).json({ error: "Check the farm's name." });
        const nameKey = stallionKey(name);
        const { data: clash } = await supabase
          .from("stallion_farms")
          .select("id")
          .eq("origin", "platform")
          .eq("name_key", nameKey)
          .eq("region", farm.region)
          .neq("id", farm.id)
          .maybeSingle();
        if (clash) return res.status(409).json({ error: "Another farm in that region already uses this name." });
        patch.name = name;
        patch.name_key = nameKey;
      }
      const { error: updateError } = await supabase.from("stallion_farms").update(patch).eq("id", farm.id);
      if (updateError) {
        if (updateError.code === "23505") return res.status(409).json({ error: "Another farm in that region already uses this name." });
        return stallionsDown(res, updateError);
      }
      if (patch.name) await supabase.from("stallions").update({ farm: patch.name, updated_at: patch.updated_at }).eq("farm_id", farm.id);
      const { data, error: readError } = await supabase.rpc("stallion_farm_page", { p_id: farm.id, p_viewer: me(req).id, p_staff: isAdmin(req), p_page: 0 });
      if (readError || !data) return stallionsDown(res, readError);
      res.json({ farm: data });
    }),
  );

  router.post(
    "/farms/:id/claim",
    claimLimit,
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return res.status(404).json({ error: "Farm not found." });
      await submitClaim(req, res, "farm", { farmId: req.params.id, stallionId: null });
    }),
  );

  router.post(
    "/:id/claim",
    claimLimit,
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return notFound(res);
      const { data: row, error } = await supabase.from("stallions").select("id,claimed,farm_id,owner_id").eq("id", req.params.id).maybeSingle();
      if (error) return stallionsDown(res, error);
      if (!row) return notFound(res);
      if (row.claimed) return res.status(409).json({ error: "This stallion is already claimed.", code: "not_unclaimed" });
      const oneHorse = req.body?.scope === "stallion";
      if (!oneHorse && !row.farm_id) return res.status(400).json({ error: "This stallion isn't attached to a farm, so claim him on his own.", code: "no_farm" });
      if (oneHorse) await submitClaim(req, res, "stallion", { farmId: row.farm_id, stallionId: row.id });
      else await submitClaim(req, res, "farm", { farmId: row.farm_id, stallionId: null });
    }),
  );
}

function summary(results: { status: string }[]) {
  const count = (status: string) => results.filter((r) => r.status === status).length;
  const created = count("created");
  const createdAssigned = count("created_assigned");
  const updated = count("updated");
  const updatedAssigned = count("updated_assigned");
  return {
    rows: results.length,
    created,
    createdAssigned,
    updated,
    updatedAssigned,
    assigned: createdAssigned + updatedAssigned,
    skippedClaimed: count("skipped_claimed"),
    duplicates: count("duplicate"),
    errors: count("error"),
  };
}

export { HELD_NOTICE };
