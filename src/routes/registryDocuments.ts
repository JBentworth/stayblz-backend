import { createHash, randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { contentDisposition } from "../lib/horsePapers";
import { horseAccess } from "../lib/communityHorses";
import { featureGate } from "../lib/features";
import { extractCertificate } from "../lib/certificateExtract";
import { judgeBreedEvidence } from "../lib/breedConfirm";
import { breedCode, registryForBreed } from "../lib/careNetwork";
import {
  cardSurcharge,
  catalogDocument,
  documentsForHorseBreed,
  prefillCoverage,
  publicFees,
  registryOf,
  submissionMethods,
  submissionSteps,
  valueRows,
  type CatalogDocument,
} from "../lib/registryCatalog";
import { markingsFieldValues, type HorseMarkings } from "../lib/markings";
import { fillRegistryPdf, pdfAsset } from "../lib/registryPdf";
import { prefillValues, type PrefillBody } from "../lib/registryPrefill";

const OPEN = ["buyer_requested", "owner_started", "both_confirmed", "staff_approved", "disputed"];
const DOC_TYPES = ["registration_certificate", "coggins", "health_certificate", "vet_record", "bill_of_sale", "lease", "insurance", "other"] as const;
const STATUSES = ["draft", "downloaded", "signed_uploaded", "submitted", "accepted", "returned"] as const;
const METHODS = ["online", "mail", "fax", "email"] as const;

const FILE_TYPES: Record<string, { extension: string; looksRight: (b: Buffer) => boolean }> = {
  "image/jpeg": { extension: "jpg", looksRight: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/png": { extension: "png", looksRight: (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/heic": { extension: "heic", looksRight: heic },
  "image/heif": { extension: "heif", looksRight: heic },
  "application/pdf": { extension: "pdf", looksRight: (b) => b.length > 5 && b.subarray(0, 5).toString("ascii") === "%PDF-" },
};

function heic(b: Buffer) {
  if (b.length < 12 || b.toString("ascii", 4, 8) !== "ftyp") return false;
  return ["heic", "heix", "hevc", "mif1", "msf1"].includes(b.toString("ascii", 8, 12));
}

const me = (req: Request) => (req as AuthenticatedRequest).user;
const notFound = (res: Response) => res.status(404).json({ error: "That horse isn't available." });
const unavailable = (res: Response) => res.status(503).json({ error: "Registry documents are temporarily unavailable. Please try again." });
const upload = express.raw({ type: () => true, limit: 20 * 1024 * 1024 });

type Horse = {
  id: string;
  owner_id: string;
  name: string;
  breed: string;
  sex: string;
  color: string;
  sire: string;
  dam: string;
  location: string;
  registration_number: string;
  description: string;
  foaled_year: number | null;
  registry: string;
  ownership_status: string;
};

async function openHorse(res: Response, horseId: string, viewer: string, write: boolean) {
  if (!isUuid(horseId)) {
    notFound(res);
    return null;
  }
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,sex,color,sire,dam,location,registration_number,description,foaled_year,registry,ownership_status")
    .eq("id", horseId)
    .maybeSingle();
  if (error) {
    unavailable(res);
    return null;
  }
  const access = data ? await horseAccess(data, viewer) : null;
  if (!data || !access || (write && access.role === "provider")) {
    notFound(res);
    return null;
  }
  return { horse: data as Horse, access };
}

function clean(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function day(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  return value;
}

function expiring(expiresOn: string | null) {
  if (!expiresOn) return { expiring: false, expired: false };
  const end = Date.parse(`${String(expiresOn).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(end)) return { expiring: false, expired: false };
  const start = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
  const days = Math.round((end - start) / 86400000);
  return { expiring: days >= 0 && days <= 30, expired: days < 0 };
}

function documentView(doc: CatalogDocument, values: Record<string, string>, filing: Record<string, unknown> | null, horseName: string) {
  const fees = publicFees(doc);
  const coverage = prefillCoverage(doc, values);
  const methods = submissionMethods(doc, horseName);
  return {
    key: doc.key,
    title: doc.title,
    category: doc.category,
    purpose: doc.purpose,
    officialPageUrl: doc.official_page_url,
    onlineUrl: doc.online_option_url,
    pdfUrl: doc.pdf_url,
    fillable: !!pdfAsset(doc.key),
    whoSigns: doc.who_signs,
    notarizationRequired: doc.notarization_required,
    submission: {
      methods,
      methodTypes: methods.map((method) => method.type),
      steps: submissionSteps(doc, horseName),
      mailAddress: doc.submission.mail_address ?? null,
      fax: doc.submission.fax ?? null,
      email: methods.find((method) => method.type === "email")?.to ?? null,
      notes: doc.submission.notes ?? "",
    },
    fees: fees.fees,
    feeNote: fees.feeNote,
    rush: doc.rush_option?.amount_usd ? { amountUsd: doc.rush_option.amount_usd, label: doc.rush_option.label ?? "", sourceUrl: doc.rush_option.source_url ?? null, verifiedOn: doc.verified_on } : null,
    cardSurcharge: cardSurcharge(doc),
    prefill: coverage,
    filing: filing ? filingView(filing) : null,
    verifiedOn: doc.verified_on,
    formNumber: doc.form_number_version ?? null,
  };
}

function filingView(row: Record<string, unknown>) {
  return {
    status: row.status,
    method: row.method ?? null,
    submittedOn: typeof row.submitted_on === "string" ? row.submitted_on.slice(0, 10) : row.submitted_on ?? null,
    trackingNumber: row.tracking_number || null,
    updatedAt: row.updated_at,
  };
}

function documentFileView(row: Record<string, unknown>) {
  const dates = expiring((row.expires_on as string | null) ?? null);
  return {
    id: row.id,
    type: row.doc_type,
    title: row.title,
    documentOn: row.document_on ?? null,
    expiresOn: row.expires_on ?? null,
    expiring: dates.expiring,
    expired: dates.expired,
    notes: row.notes,
    visibility: row.visibility,
    uploadedBy: row.uploaded_by,
    file: { name: row.file_name, type: row.file_type, size: row.file_size },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function contextFor(horse: Horse, body: PrefillBody) {
  const [{ data: owner }, { data: membership }, { data: chip }, { data: transfer }] = await Promise.all([
    supabase.from("accounts").select("first_name,last_name,email,city").eq("id", horse.owner_id).maybeSingle(),
    supabase.from("registry_memberships").select("member_id,registry").eq("account_id", horse.owner_id),
    supabase.from("owner_horse_papers").select("number").eq("horse_id", horse.id).eq("kind", "microchip").order("created_at", { ascending: false }).limit(1),
    supabase.from("ownership_transfers").select("buyer_id,seller_id,status").eq("horse_id", horse.id).in("status", OPEN).order("created_at", { ascending: false }).limit(1),
  ]);
  const code = breedCode(horse.breed);
  const registry = code ? registryForBreed(code) : null;
  const ownerMember = (membership ?? []).find((row) => row.registry === registry)?.member_id ?? "";
  const open = transfer?.[0];
  const buyerId = open && open.buyer_id !== horse.owner_id ? open.buyer_id : open?.seller_id !== horse.owner_id ? open?.seller_id : null;
  const { data: buyer } = buyerId
    ? await supabase.from("accounts").select("first_name,last_name,email,city").eq("id", buyerId).maybeSingle()
    : { data: null };
  const { data: buyerMembership } = buyerId
    ? await supabase.from("registry_memberships").select("member_id").eq("account_id", buyerId).eq("registry", registry ?? "").maybeSingle()
    : { data: null };
  return prefillValues({
    horse,
    owner: {
      name: `${owner?.first_name ?? ""} ${owner?.last_name ?? ""}`.replace(/\s+/g, " ").trim(),
      email: owner?.email ?? "",
      city: owner?.city ?? "",
    },
    ownerMemberId: String(ownerMember ?? ""),
    microchip: chip?.[0]?.number ?? "",
    buyer: {
      name: `${buyer?.first_name ?? ""} ${buyer?.last_name ?? ""}`.replace(/\s+/g, " ").trim(),
      email: buyer?.email ?? "",
      city: buyer?.city ?? "",
      memberId: buyerMembership?.member_id ?? "",
    },
    body,
  });
}

function methodAllowed(doc: CatalogDocument, method: string) {
  if (method === "fax") return !!doc.submission.fax;
  return submissionMethods(doc).some((item) => item.type === method);
}

function readBody(req: Request): PrefillBody {
  const body = (req.body ?? {}) as PrefillBody;
  const names = Array.isArray(body.proposedNames) ? body.proposedNames.filter((item) => typeof item === "string") : [];
  const overnight = body.choices?.overnight;
  const membership = body.choices?.membership;
  return {
    proposedNames: names,
    choices: {
      rush: body.choices?.rush === true,
      overnight: overnight === "us" || overnight === "international" || overnight === "two_day" ? overnight : null,
      membership: membership === "12-month" || membership === "36-month" || membership === "life" ? membership : null,
    },
    confirmedDates: Array.isArray(body.confirmedDates) ? body.confirmedDates.filter((item) => typeof item === "string") : [],
    breeding: body.breeding,
    lease: body.lease,
  };
}

async function confirmedMarkings(horseId: string): Promise<HorseMarkings | null> {
  const { data } = await supabase
    .from("horse_registration_markings")
    .select("status,face,left_fore,right_fore,left_hind,right_hind,description")
    .eq("horse_id", horseId)
    .maybeSingle();
  if (!data || data.status !== "confirmed") return null;
  const face = Array.isArray(data.face) ? data.face : [];
  return {
    face,
    legs: {
      leftFore: data.left_fore,
      rightFore: data.right_fore,
      leftHind: data.left_hind,
      rightHind: data.right_hind,
    },
    description: data.description ?? "",
  };
}

async function remember(horseId: string, key: string, userId: string, status: string) {
  const now = new Date().toISOString();
  const { data: existing } = await supabase.from("registry_document_filings").select("id,status").eq("horse_id", horseId).eq("document_key", key).maybeSingle();
  if (!existing) {
    await supabase.from("registry_document_filings").insert({ horse_id: horseId, document_key: key, status, updated_by: userId, updated_at: now });
    return;
  }
  if (existing.status === "accepted" && status === "downloaded") return;
  await supabase.from("registry_document_filings").update({ status, updated_by: userId, updated_at: now }).eq("id", existing.id);
}

/** Registry forms for one horse, plus the private document vault. Stayblz never files them. */
export function mountRegistryDocuments(router: Router) {
  router.use("/:id/registry-documents", featureGate("registryDocumentCenter"));
  router.use("/:id/documents", featureGate("registryDocumentCenter"));

  router.get(
    "/:id/registry-documents",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, false);
      if (!opened) return;
      if (!breedCode(opened.horse.breed)) return res.status(422).json({ error: "Set this horse to Quarter Horse or Thoroughbred.", code: "breed_required" });
      const values = await contextFor(opened.horse, {});
      const { data: filings } = await supabase.from("registry_document_filings").select("*").eq("horse_id", opened.horse.id);
      const byKey = new Map((filings ?? []).map((row) => [row.document_key as string, row]));
      const groups = new Map<string, ReturnType<typeof documentView>[]>();
      for (const doc of documentsForHorseBreed(opened.horse.breed)) {
        const list = groups.get(doc.category) ?? [];
        list.push(documentView(doc, values, (byKey.get(doc.key) as Record<string, unknown> | undefined) ?? null, opened.horse.name));
        groups.set(doc.category, list);
      }
      res.json({
        breed: breedCode(opened.horse.breed) === "quarter_horse" ? "Quarter Horse" : "Thoroughbred",
        registry: registryOf(opened.horse.breed),
        groups: [...groups.entries()].map(([category, documents]) => ({ category, documents })),
      });
    }),
  );

  router.post(
    "/:id/registry-documents/:key/prefill",
    authLimit("registry-prefill", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, true);
      if (!opened) return;
      const doc = catalogDocument(req.params.key);
      const code = breedCode(opened.horse.breed);
      if (!doc || !code || (doc.breed === "Quarter Horse") !== (code === "quarter_horse")) return notFound(res);
      const body = readBody(req);
      const values = await contextFor(opened.horse, body);
      const markings = doc.key === "aqha_registration_application" ? await confirmedMarkings(opened.horse.id) : null;
      if (markings) Object.assign(values, markingsFieldValues(markings));
      await remember(opened.horse.id, doc.key, me(req).id, "downloaded");
      if (!pdfAsset(doc.key)) {
        return res.json({
          mode: "values",
          officialUrl: doc.online_option_url || doc.official_page_url,
          pdfUrl: doc.pdf_url,
          values: valueRows(doc, values),
          missing: prefillCoverage(doc, values).missing,
          submission: { steps: submissionSteps(doc) },
        });
      }
      const pdf = await fillRegistryPdf(doc.key, values, body.confirmedDates ?? [], markings);
      if (!pdf) return unavailable(res);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", contentDisposition("attachment", `${doc.key}.pdf`));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.end(pdf);
    }),
  );

  router.post(
    "/:id/registry-documents/:key/status",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, true);
      if (!opened) return;
      const doc = catalogDocument(req.params.key);
      const code = breedCode(opened.horse.breed);
      if (!doc || !code || (doc.breed === "Quarter Horse") !== (code === "quarter_horse")) return notFound(res);
      const status = req.body?.status;
      if (!STATUSES.includes(status)) return res.status(400).json({ error: "Choose a filing status." });
      const method = req.body?.method;
      if (status === "submitted" && !METHODS.includes(method)) return res.status(400).json({ error: "Choose how you sent it: online, mail, fax, or email." });
      if (status === "submitted" && !methodAllowed(doc, method)) {
        return res.status(422).json({ error: "That form is not sent that way.", code: "method_not_allowed" });
      }
      const submittedOn = day(req.body?.submittedOn);
      if (submittedOn === undefined) return res.status(400).json({ error: "Check the date." });
      const now = new Date().toISOString();
      const patch = {
        horse_id: opened.horse.id,
        document_key: doc.key,
        status,
        method: METHODS.includes(method) ? method : null,
        submitted_on: submittedOn,
        tracking_number: clean(req.body?.trackingNumber, 80),
        updated_by: me(req).id,
        updated_at: now,
      };
      const { data: existing } = await supabase.from("registry_document_filings").select("id").eq("horse_id", opened.horse.id).eq("document_key", doc.key).maybeSingle();
      const saved = existing
        ? await supabase.from("registry_document_filings").update(patch).eq("id", existing.id).select("*").single()
        : await supabase.from("registry_document_filings").insert(patch).select("*").single();
      if (saved.error || !saved.data) return unavailable(res);
      res.json({ filing: filingView(saved.data), submission: { steps: submissionSteps(doc) } });
    }),
  );

  router.get(
    "/:id/documents",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, false);
      if (!opened) return;
      let query = supabase.from("horse_documents").select("*").eq("horse_id", opened.horse.id).is("deleted_at", null).order("created_at", { ascending: false });
      if (opened.access.role === "provider") query = query.eq("visibility", "care");
      const { data, error } = await query;
      if (error) return unavailable(res);
      res.json({ documents: (data ?? []).map((row) => documentFileView(row)) });
    }),
  );

  router.post(
    "/:id/documents",
    authLimit("horse-document-upload", 40, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
    (req, res, next) => {
      upload(req, res, (error?: { type?: string }) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 20 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, true);
      if (!opened) return;
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const allowed = FILE_TYPES[type];
      const body = req.body as Buffer;
      if (!allowed || !Buffer.isBuffer(body) || !allowed.looksRight(body)) return res.status(415).json({ error: "Upload a PDF, JPG, PNG, or HEIC." });
      const docType = req.query.type;
      if (typeof docType !== "string" || !DOC_TYPES.includes(docType as (typeof DOC_TYPES)[number])) return res.status(400).json({ error: "Choose the kind of document." });
      const title = clean(req.query.title, 120);
      if (!title) return res.status(400).json({ error: "Name this document." });
      const visibility = req.query.visibility === "care" ? "care" : "owner";
      const documentOn = day(req.query.documentOn);
      const expiresOn = day(req.query.expiresOn);
      if (documentOn === undefined || expiresOn === undefined) return res.status(400).json({ error: "Check the date." });
      const id = randomUUID();
      const stored = `documents/${opened.horse.id}/${id}.${allowed.extension}`;
      try {
        await communityStorage.upload(stored, body, type);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      const { data, error } = await supabase
        .from("horse_documents")
        .insert({
          id,
          horse_id: opened.horse.id,
          uploaded_by: me(req).id,
          doc_type: docType,
          title,
          document_on: documentOn,
          expires_on: expiresOn,
          notes: clean(req.query.notes, 1000),
          visibility,
          file_path: stored,
          file_name: `${title}.${allowed.extension}`.slice(0, 120),
          file_type: type,
          file_size: body.length,
        })
        .select("*")
        .single();
      if (error || !data) return unavailable(res);
      if (docType === "registration_certificate") await confirmBreed(opened.horse, body, type, stored, title);
      res.status(201).json({ document: documentFileView(data) });
    }),
  );

  router.patch(
    "/:id/documents/:doc",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, true);
      if (!opened || !isUuid(req.params.doc)) return opened ? notFound(res) : undefined;
      const { data: row, error } = await supabase.from("horse_documents").select("*").eq("id", req.params.doc).eq("horse_id", opened.horse.id).is("deleted_at", null).maybeSingle();
      if (error) return unavailable(res);
      if (!row) return notFound(res);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (req.body?.title !== undefined) {
        const title = clean(req.body.title, 120);
        if (!title) return res.status(400).json({ error: "Name this document." });
        patch.title = title;
      }
      if (req.body?.notes !== undefined) patch.notes = clean(req.body.notes, 1000);
      if (req.body?.type !== undefined) {
        if (!DOC_TYPES.includes(req.body.type)) return res.status(400).json({ error: "Choose the kind of document." });
        patch.doc_type = req.body.type;
      }
      if (req.body?.visibility !== undefined) patch.visibility = req.body.visibility === "care" ? "care" : "owner";
      if (req.body?.documentOn !== undefined) {
        const value = day(req.body.documentOn);
        if (value === undefined) return res.status(400).json({ error: "Check the date." });
        patch.document_on = value;
      }
      if (req.body?.expiresOn !== undefined) {
        const value = day(req.body.expiresOn);
        if (value === undefined) return res.status(400).json({ error: "Check the date." });
        patch.expires_on = value;
      }
      const { data, error: updateError } = await supabase.from("horse_documents").update(patch).eq("id", row.id).select("*").single();
      if (updateError || !data) return unavailable(res);
      res.json({ document: documentFileView(data) });
    }),
  );

  router.delete(
    "/:id/documents/:doc",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, true);
      if (!opened || !isUuid(req.params.doc)) return opened ? notFound(res) : undefined;
      const { data, error } = await supabase
        .from("horse_documents")
        .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", req.params.doc)
        .eq("horse_id", opened.horse.id)
        .is("deleted_at", null)
        .select("id")
        .maybeSingle();
      if (error) return unavailable(res);
      if (!data) return notFound(res);
      res.json({ ok: true });
    }),
  );

  router.get(
    "/:id/documents/:doc/file",
    asyncRoute(async (req, res) => {
      const opened = await openHorse(res, req.params.id, me(req).id, false);
      if (!opened || !isUuid(req.params.doc)) return opened ? notFound(res) : undefined;
      const { data, error } = await supabase.from("horse_documents").select("*").eq("id", req.params.doc).eq("horse_id", opened.horse.id).is("deleted_at", null).maybeSingle();
      if (error) return unavailable(res);
      if (!data || (opened.access.role === "provider" && data.visibility !== "care")) return notFound(res);
      let body: Buffer;
      try {
        body = await communityStorage.download(data.file_path);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      res.setHeader("Content-Type", data.file_type);
      res.setHeader("Content-Length", String(body.length));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", contentDisposition(data.file_type === "application/pdf" ? "attachment" : "inline", data.file_name));
      res.end(body);
    }),
  );
}

async function confirmBreed(horse: Horse, file: Buffer, type: string, stored: string, title: string) {
  try {
    const fields = await extractCertificate(file, type);
    const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", horse.owner_id).maybeSingle();
    const ownerName = `${account?.first_name ?? ""} ${account?.last_name ?? ""}`.replace(/\s+/g, " ").trim();
    await judgeBreedEvidence({
      horse,
      fields: fields ?? { registry: null, registrationNumber: "", horseName: "", breed: "", sire: "", dam: "", foalYear: null, recordedOwner: "" },
      ownerName,
      source: "certificate_upload",
      rawReference: stored,
      authStrength: "strong",
      file: { path: stored, name: title.slice(0, 120), type, size: file.length },
    });
  } catch {
    // The copy is already stored. Breed confirmation can be retried from the certificate route.
  }
}

export const registryDocumentTypes = DOC_TYPES;
