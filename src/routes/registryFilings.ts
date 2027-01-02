import { createHash } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import type { AuthenticatedRequest } from "../middleware/auth";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { PAPER_FILE_TYPES } from "../lib/horsePapers";
import { CareInputError, OWNERSHIP_DISCLAIMER, breedCode, registryForBreed } from "../lib/careNetwork";
import { documentById, documentsForBreed, membershipStanding, prefillFromHorse, publicDocument, type MembershipStanding } from "../lib/registryFilings";
import { featureGate, featureOn } from "../lib/features";
import { ingestRegistryEvidence } from "../lib/registryEvidence";
import { IMAGE_TYPES } from "../lib/communityStorage";
import { checkFilingPhoto, extractMarkings, isPhotoAngle, markingsReady, missingPhotoAngles, type PhotoAngle } from "../lib/filingPhotos";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const unavailable = (res: Response) => res.status(503).json({ error: "Horse care is temporarily unavailable. Please try again." });
const notFound = (res: Response) => res.status(404).json({ error: "That horse isn't available." });

async function leadHorse(res: Response, horseId: string, viewer: string) {
  let loaded = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,location,registration_number,ownership_status")
    .eq("id", horseId)
    .maybeSingle();
  if (loaded.error) {
    loaded = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,location,registration_number,ownership_status")
      .eq("id", horseId)
      .maybeSingle();
  }
  const { data, error } = loaded;
  if (error) {
    unavailable(res);
    return null;
  }
  if (!data || data.owner_id !== viewer) {
    notFound(res);
    return null;
  }
  return data;
}

async function log(horseId: string, actorId: string, action: string, summary: string) {
  await supabase.from("care_activity").insert({ horse_id: horseId, actor_id: actorId, action, summary: summary.slice(0, 300) });
}

function filingView(row: any, files: any[] = []) {
  const doc = documentById(row.document_type);
  return {
    id: row.id,
    horseId: row.owner_horse_id,
    registry: row.registry,
    documentType: row.document_type,
    title: doc?.title ?? row.document_type,
    status: row.status,
    prefill: row.prefill ?? {},
    submittedVia: row.submitted_via,
    submittedAt: row.submitted_at,
    evidenceId: row.evidence_id,
    fee: doc ? (doc.feeStatus === "confirmed" ? doc.fee : "check current fee") : "check current fee",
    files: files.map((file) => ({ id: file.id, name: file.file_name, type: file.content_type, size: file.size_bytes, angle: file.angle ?? null })),
    markings: row.markings && row.markings_status ? { description: row.markings.description ?? row.markings, status: row.markings_status } : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function filesFor(filingId: string) {
  const { data } = await supabase.from("registry_filing_files").select("id,file_name,content_type,size_bytes,angle,check_ok,check_skipped,path").eq("filing_id", filingId).order("created_at");
  return data ?? [];
}

const upload = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });
const photoLimit = authLimit("filing-photo-check", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

function photosRequired(res: Response, missing: string[]) {
  return res.status(422).json({
    error: "Add a front, rear, left, and right photo before this filing can be signed or sent.",
    code: "photos_required",
    missing,
  });
}

async function requirePhotos(res: Response, filingId: string) {
  const files = await filesFor(filingId);
  const missing = missingPhotoAngles(files.map((file) => file.angle));
  if (missing.length) {
    photosRequired(res, missing);
    return null;
  }
  return files;
}

/** Filings the owner prepares and sends themselves. The server does not email a registry. */
export function mountRegistryFilings(router: Router) {
  router.use("/:id/filings", featureGate("registryFilings"));
  router.use("/:id/filing-photos", featureGate("registryFilings"));
  router.post(
    "/:id/filing-photos/check",
    photoLimit,
    (req, res, next) => {
      upload(req, res, (error?: any) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const angle = req.query.angle;
      if (!isPhotoAngle(angle)) return res.status(400).json({ error: "Choose front, rear, left, right, or three-quarter." });
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const body = req.body as Buffer;
      if (!IMAGE_TYPES[type] || !Buffer.isBuffer(body) || !IMAGE_TYPES[type](body))
        return res.status(415).json({ error: "Upload a JPG, PNG, or WebP photo." });
      const result = await checkFilingPhoto(body, type, angle);
      const filingId = typeof req.query.filing === "string" ? req.query.filing : "";
      let markings = null;
      if (isUuid(filingId)) {
        const { data: filing } = await supabase.from("registry_filings").select("id,status").eq("id", filingId).eq("owner_horse_id", horse.id).maybeSingle();
        if (!filing || filing.status === "confirmed") return notFound(res);
        const path = `filings/${horse.id}/${createHash("sha256").update(body).digest("hex").slice(0, 16)}-${angle}.${type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg"}`;
        try {
          await communityStorage.upload(path, body, type);
        } catch {
          return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
        }
        const previous = await supabase.from("registry_filing_files").select("id,path").eq("filing_id", filing.id).eq("angle", angle);
        if (previous.data?.length) {
          await communityStorage.remove(previous.data.map((file) => file.path)).catch(() => undefined);
          await supabase.from("registry_filing_files").delete().eq("filing_id", filing.id).eq("angle", angle);
        }
        await supabase.from("registry_filing_files").insert({
          filing_id: filing.id,
          horse_id: horse.id,
          path,
          file_name: `${angle}.${path.split(".").pop()}`,
          content_type: type,
          size_bytes: body.length,
          angle,
          check_ok: result.ok,
          check_issues: result.issues,
          check_skipped: result.skipped === true,
        });
        const files = await filesFor(filing.id);
        if (markingsReady(files) && !result.skipped) {
          const shots: { file: Buffer; contentType: string; angle: PhotoAngle }[] = [];
          for (const file of files) {
            if (!isPhotoAngle(file.angle) || file.angle === "three_quarter") continue;
            try {
              shots.push({ file: await communityStorage.download(file.path), contentType: file.content_type, angle: file.angle });
            } catch {
              shots.length = 0;
              break;
            }
          }
          const drawn = shots.length === 4 ? await extractMarkings(shots) : null;
          if (drawn) {
            markings = drawn;
            await supabase.from("registry_filings").update({ markings: { description: drawn.description }, markings_status: drawn.status, updated_at: new Date().toISOString() }).eq("id", filing.id);
            await log(horse.id, me(req).id, "filing_markings", "Markings drawn from the four photos. The owner still confirms them.");
          }
        }
      }
      res.json({ ok: result.ok, issues: result.issues, ...(result.skipped ? { skipped: true } : {}), ...(markings ? { markings } : {}) });
    }),
  );
  router.get(
    "/:id/filings/documents",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const breed = breedCode(horse.breed);
      const registry = breed ? registryForBreed(breed) : null;
      let standing: MembershipStanding = "none";
      if (featureOn("registryMemberships") && registry) {
        const { data } = await supabase.from("registry_memberships").select("expires_on,term").eq("account_id", me(req).id).eq("registry", registry).maybeSingle();
        if (data) standing = membershipStanding(data.expires_on, data.term);
      }
      res.json({
        breed: horse.breed,
        registry,
        membershipStatus: standing,
        documents: documentsForBreed(horse.breed).map((doc) => publicDocument(doc, standing)),
        disclaimer: OWNERSHIP_DISCLAIMER,
      });
    }),
  );

  router.get(
    "/:id/filings",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data, error } = await supabase.from("registry_filings").select("*").eq("owner_horse_id", horse.id).order("created_at", { ascending: false });
      if (error) return unavailable(res);
      const filings = [];
      for (const row of data ?? []) filings.push(filingView(row, await filesFor(row.id)));
      res.json({ filings, disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );

  router.post(
    "/:id/filings",
    asyncRoute(async (req, res) => {
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const breed = breedCode(horse.breed);
      if (!breed) return res.status(400).json({ error: "Choose Quarter Horse or Thoroughbred before starting a registry filing.", code: "breed_required" });
      const documentType = req.body?.documentType;
      const doc = typeof documentType === "string" ? documentById(documentType) : undefined;
      if (!doc || doc.excluded || doc.breed !== breed || doc.registry !== registryForBreed(breed))
        return res.status(400).json({ error: "That form is not for this horse's breed.", code: "breed_mismatch" });
      const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", me(req).id).maybeSingle();
      const ownerName = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.replace(/\s+/g, " ").trim();
      const now = new Date().toISOString();
      const { data, error } = await supabase
        .from("registry_filings")
        .insert({
          owner_horse_id: horse.id,
          created_by: me(req).id,
          registry: doc.registry,
          document_type: doc.id,
          status: "draft",
          prefill: prefillFromHorse(doc, horse, ownerName),
          updated_at: now,
        })
        .select("*")
        .single();
      if (error || !data) return unavailable(res);
      await log(horse.id, me(req).id, "filing_started", `Started ${doc.title}`);
      res.status(201).json({ filing: filingView(data), disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );

  router.patch(
    "/:id/filings/:filing",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.filing)) return notFound(res);
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data: row, error } = await supabase.from("registry_filings").select("*").eq("id", req.params.filing).eq("owner_horse_id", horse.id).maybeSingle();
      if (error) return unavailable(res);
      if (!row || row.status === "submitted" || row.status === "confirmed") return notFound(res);
      const doc = documentById(row.document_type);
      const prefill = { ...(row.prefill ?? {}) };
      if (req.body?.prefill && typeof req.body.prefill === "object") {
        for (const [key, value] of Object.entries(req.body.prefill as Record<string, unknown>)) {
          if (!doc?.prefillFields.includes(key) || typeof value !== "string") continue;
          prefill[key] = value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200);
        }
      }
      let status = row.status;
      if (req.body?.status === "draft" || req.body?.status === "ready_to_sign") status = req.body.status;
      if (status === "ready_to_sign" && !(await requirePhotos(res, row.id))) return;
      const { data, error: updateError } = await supabase
        .from("registry_filings")
        .update({ prefill, status, updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .select("*")
        .single();
      if (updateError || !data) return unavailable(res);
      await log(horse.id, me(req).id, "filing_updated", `Updated ${doc?.title ?? "a filing"}`);
      res.json({ filing: filingView(data, await filesFor(data.id)), disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );

  router.post(
    "/:id/filings/:filing/files",
    (req, res, next) => {
      upload(req, res, (error?: any) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.filing)) return notFound(res);
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data: row, error } = await supabase.from("registry_filings").select("id,status").eq("id", req.params.filing).eq("owner_horse_id", horse.id).maybeSingle();
      if (error) return unavailable(res);
      if (!row || row.status === "confirmed") return notFound(res);
      const angle = typeof req.query.angle === "string" ? req.query.angle : null;
      if (angle !== null && !isPhotoAngle(angle)) return res.status(400).json({ error: "Choose front, rear, left, right, or three-quarter." });
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const allowed = PAPER_FILE_TYPES[type];
      const body = req.body as Buffer;
      if (!allowed || !Buffer.isBuffer(body) || !allowed.looksRight(body)) return res.status(415).json({ error: "Upload a JPG, PNG, WebP or PDF." });
      const path = `filings/${horse.id}/${createHash("sha256").update(body).digest("hex").slice(0, 16)}-${Date.now()}.${allowed.extension}`;
      try {
        await communityStorage.upload(path, body, type);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      if (angle) {
        const previous = await supabase.from("registry_filing_files").select("id,path").eq("filing_id", row.id).eq("angle", angle);
        if (previous.data?.length) {
          await communityStorage.remove(previous.data.map((file) => file.path)).catch(() => undefined);
          await supabase.from("registry_filing_files").delete().eq("filing_id", row.id).eq("angle", angle);
        }
      }
      const { data, error: insertError } = await supabase
        .from("registry_filing_files")
        .insert({ filing_id: row.id, horse_id: horse.id, path, file_name: `${angle ?? "filing"}.${allowed.extension}`, content_type: type, size_bytes: body.length, angle })
        .select("id,file_name,content_type,size_bytes,angle")
        .single();
      if (insertError || !data) {
        await communityStorage.remove([path]).catch(() => undefined);
        return unavailable(res);
      }
      await log(horse.id, me(req).id, "filing_file", "Added a file to a registry filing");
      res.status(201).json({ file: { id: data.id, name: data.file_name, type: data.content_type, size: data.size_bytes } });
    }),
  );

  router.post(
    "/:id/filings/:filing/submit",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.filing)) return notFound(res);
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const via = req.body?.submittedVia ?? req.body?.via;
      if (via !== "portal" && via !== "mail" && via !== "email")
        return res.status(400).json({ error: "Choose portal, mail, or email. Stayblz does not send it." });
      const { data: row, error } = await supabase.from("registry_filings").select("*").eq("id", req.params.filing).eq("owner_horse_id", horse.id).maybeSingle();
      if (error) return unavailable(res);
      if (!row || (row.status !== "draft" && row.status !== "ready_to_sign")) return notFound(res);
      if (!(await requirePhotos(res, row.id))) return;
      const breed = breedCode(horse.breed);
      if (!breed || registryForBreed(breed) !== row.registry) return res.status(409).json({ error: "This form no longer matches the horse's breed.", code: "breed_mismatch" });
      const now = new Date().toISOString();
      const { data, error: updateError } = await supabase
        .from("registry_filings")
        .update({ status: "submitted", submitted_via: via, submitted_at: now, updated_at: now })
        .eq("id", row.id)
        .select("*")
        .single();
      if (updateError || !data) return unavailable(res);
      await log(horse.id, me(req).id, "filing_submitted", `Marked ${documentById(row.document_type)?.title ?? "a filing"} as sent by ${via}`);
      res.json({ filing: filingView(data, await filesFor(data.id)), disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );

  router.post(
    "/:id/filings/:filing/confirm",
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.filing)) return notFound(res);
      const horse = await leadHorse(res, req.params.id, me(req).id);
      if (!horse) return;
      const { data: row, error } = await supabase.from("registry_filings").select("*").eq("id", req.params.filing).eq("owner_horse_id", horse.id).maybeSingle();
      if (error) return unavailable(res);
      if (!row || row.status !== "submitted") return notFound(res);
      const body = req.body ?? {};
      let result;
      try {
        result = typeof body.raw === "string" && body.raw.trim()
          ? await ingestRegistryEvidence({ source: "registry_email", raw: body.raw, messageId: `filing:${row.id}` })
          : await ingestRegistryEvidence({
              source: "registry_feed",
              registry: row.registry,
              registrationNumber: body.registrationNumber,
              ownerNameOnRecord: body.ownerNameOnRecord,
              event: body.event ?? "registration",
              messageId: `filing:${row.id}`,
            });
      } catch (err) {
        if (err instanceof CareInputError) return res.status(400).json({ error: err.message });
        return unavailable(res);
      }
      const now = new Date().toISOString();
      await supabase.from("registry_filings").update({ status: "confirmed", evidence_id: result.evidence.id, updated_at: now }).eq("id", row.id);
      await log(horse.id, me(req).id, "filing_confirmed", "Registry confirmation attached");
      res.json({ filingId: row.id, status: "confirmed", evidence: result.evidence, outcome: result.outcome, disclaimer: OWNERSHIP_DISCLAIMER });
    }),
  );
}
