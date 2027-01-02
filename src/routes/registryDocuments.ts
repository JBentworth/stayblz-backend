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
  AQHA_EMAIL_ATTACHMENT_MAX_BYTES,
  AQHA_MAIL_OVERNIGHT,
  AQHA_MAIL_USPS,
  AQHA_REGISTRATION_EMAIL,
  cardSurcharge,
  catalogDocument,
  documentsForHorseBreed,
  originalCertificateHint,
  mailOnly,
  officialFormUrl,
  paymentRequired,
  prefillCoverage,
  publicFees,
  registryOf,
  submissionMethods,
  submissionSteps,
  valueRows,
  wizardFields,
  type CatalogDocument,
} from "../lib/registryCatalog";
import { fillRegistryPdf, pdfAsset, pdfMap, signatureSpots, signerNameFor, valuesPdf, type FillSignature } from "../lib/registryPdf";
import { prefillValues, proposedNameList, type PrefillBody, type PrefillCard, type PrefillOwner } from "../lib/registryPrefill";
import { loadOwnerContact } from "../lib/registryOwner";
import { loadSignature, pngFromPayload } from "../lib/registrySignature";
import { paperFileOf, storeReturnedPaper, storeSubmittedCopy } from "../lib/registryPapers";
import { sendTransactionalEmail, stayblzEmailHtml, transactionalEmailConfigured } from "../lib/transactionalEmail";
import { MAX_PAPER_BYTES } from "../lib/horsePapers";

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
  state_bred?: string | null;
  cover_date?: string | null;
};

async function openHorse(res: Response, horseId: string, viewer: string, write: boolean) {
  if (!isUuid(horseId)) {
    notFound(res);
    return null;
  }
  const columns = "id,owner_id,name,breed,sex,color,sire,dam,location,registration_number,description,foaled_year,registry,ownership_status,state_bred,cover_date";
  let loaded = await supabase.from("owner_horses").select(columns).eq("id", horseId).maybeSingle();
  if (loaded.error && /state_bred|cover_date|42703|pgrst204|schema cache|could not find/i.test(`${loaded.error.code ?? ""} ${loaded.error.message ?? ""}`)) {
    loaded = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,color,sire,dam,location,registration_number,description,foaled_year,registry,ownership_status")
      .eq("id", horseId)
      .maybeSingle();
  }
  if (loaded.error) {
    loaded = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,color,sire,dam,location,registration_number,description,foaled_year,registry,ownership_status")
      .eq("id", horseId)
      .maybeSingle();
  }
  const { data, error } = loaded;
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

function documentView(doc: CatalogDocument, values: Record<string, string>, filing: Record<string, unknown> | null, horseName: string, foaledYear: number | null = null) {
  const fees = publicFees(doc);
  const coverage = prefillCoverage(doc, values);
  const methods = submissionMethods(doc, horseName);
  const certificate = originalCertificateHint(doc, foaledYear);
  const emailTo = methods.find((method) => method.type === "email")?.to ?? null;
  return {
    key: doc.key,
    title: doc.title,
    category: doc.category,
    purpose: doc.purpose,
    officialPageUrl: doc.official_page_url,
    officialFormUrl: officialFormUrl(doc),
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
      mailUsps: doc.registry === "AQHA" ? AQHA_MAIL_USPS : null,
      mailOvernight: doc.registry === "AQHA" ? AQHA_MAIL_OVERNIGHT : null,
      fax: doc.submission.fax ?? null,
      email: emailTo,
      maxAttachmentBytes: emailTo === AQHA_REGISTRATION_EMAIL ? AQHA_EMAIL_ATTACHMENT_MAX_BYTES : null,
      notes: doc.submission.notes ?? "",
    },
    foaledYear,
    originalCertificateRequired: certificate.originalCertificateRequired,
    originalCertificateHint: certificate.hint,
    originalCertificateRule: certificate.rule,
    fees: fees.fees,
    feeNote: fees.feeNote,
    rush: doc.rush_option?.amount_usd && (pdfMap(doc.key)?.checks ?? []).some((row) => row.source === "choice.rush") ? { amountUsd: doc.rush_option.amount_usd, label: doc.rush_option.label ?? "", sourceUrl: doc.rush_option.source_url ?? null, verifiedOn: doc.verified_on } : null,
    rushAvailable: (pdfMap(doc.key)?.checks ?? []).some((row) => row.source === "choice.rush"),
    mareOnly: doc.key === "aqha_embryo_transfer_enrollment",
    signerName: values["owner.full_name"] || null,
    cardSurcharge: cardSurcharge(doc),
    prefill: coverage,
    filing: filing ? filingView(filing) : null,
    signaturesRequired: Math.max(1, signatureSpots(doc.key).filter((spot) => spot.owner && !/cardholder/i.test(spot.who)).length || 1),
    signatureSpots: signatureSpots(doc.key),
    fields: wizardFields(doc),
    ownerEmail: values["owner.email"] || null,
    replyToEmail: values["owner.email"] || null,
    mailOnly: mailOnly(doc),
    paymentRequired: paymentRequired(doc),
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
    emailedAt: row.emailed_at ?? null,
    emailedTo: row.emailed_to || null,
    papersReceivedAt: row.papers_received_at ?? null,
    paperId: row.paper_id ?? null,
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

async function coOwnerIds(horseId: string, leadId: string) {
  const { data } = await supabase.from("owner_horse_members").select("account_id,status").eq("horse_id", horseId).eq("status", "accepted");
  return [leadId, ...(data ?? []).map((row) => row.account_id as string).filter((id) => id && id !== leadId)];
}

async function contextFor(horse: Horse, body: PrefillBody) {
  const code = breedCode(horse.breed);
  const registry = code ? registryForBreed(code) : null;
  const [{ data: chip }, { data: transfer }, ownerIds] = await Promise.all([
    supabase.from("owner_horse_papers").select("number").eq("horse_id", horse.id).eq("kind", "microchip").order("created_at", { ascending: false }).limit(1),
    supabase.from("ownership_transfers").select("buyer_id,seller_id,status").eq("horse_id", horse.id).in("status", OPEN).order("created_at", { ascending: false }).limit(1),
    coOwnerIds(horse.id, horse.owner_id),
  ]);
  const owners = await Promise.all(ownerIds.map((id) => loadOwnerContact(id, registry)));
  const owner = owners[0] ?? (await loadOwnerContact(horse.owner_id, registry));
  const open = transfer?.[0];
  const buyerId = open && open.buyer_id !== horse.owner_id ? open.buyer_id : open?.seller_id !== horse.owner_id ? open?.seller_id : null;
  const buyer = buyerId ? await loadOwnerContact(buyerId, registry) : null;
  return prefillValues({
    horse,
    owner: {
      name: owner.name,
      firstName: owner.firstName,
      lastName: owner.lastName,
      email: owner.email,
      city: owner.city,
      state: owner.state,
      zip: owner.zip,
      address: owner.address,
      address2: owner.address2,
      phone: owner.phone,
      country: owner.country,
      memberId: owner.memberId,
    },
    ownerMemberId: owner.memberId,
    microchip: chip?.[0]?.number ?? "",
    buyer: {
      name: buyer?.name ?? "",
      email: buyer?.email ?? "",
      city: buyer?.city ?? "",
      state: buyer?.state ?? "",
      zip: buyer?.zip ?? "",
      address: buyer?.address ?? "",
      address2: buyer?.address2 ?? "",
      phone: buyer?.phone ?? "",
      country: buyer?.country ?? "",
      memberId: buyer?.memberId ?? "",
    },
    owners: body.owners?.length ? body.owners : owners,
    body,
  });
}

function methodAllowed(doc: CatalogDocument, method: string) {
  if (method === "fax") return !!doc.submission.fax;
  return submissionMethods(doc).some((item) => item.type === method);
}

function readAnswers(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== "string") continue;
    const cleanKey = key.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120);
    if (!cleanKey) continue;
    out[cleanKey] = item.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200);
    const compact = cleanKey.replace(/[^\w.:-]/g, "");
    if (compact && compact !== cleanKey) out[compact] = out[cleanKey];
  }
  return out;
}

function readOwners(value: unknown): PrefillOwner[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 6).map((item) => {
    const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    return {
      name: clean(row.name, 120),
      firstName: clean(row.firstName ?? row.first_name, 60),
      lastName: clean(row.lastName ?? row.last_name, 60),
      email: clean(row.email, 254),
      address: clean(row.address, 120),
      city: clean(row.city, 80),
      state: clean(row.state, 40),
      zip: clean(row.zip, 20),
      phone: clean(row.phone, 40),
      memberId: clean(row.memberId ?? row.member_id, 40),
    };
  }).filter((owner) => owner.name || owner.firstName || owner.lastName);
}

function readCard(value: unknown): PrefillCard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  return {
    number: clean(row.number ?? row.cardNumber, 24),
    exp: clean(row.exp ?? row.expDate, 8),
    name: clean(row.name ?? row.cardholderName, 80),
    zip: clean(row.zip ?? row.billingZip, 20),
    phone: clean(row.phone, 40),
    brand: clean(row.brand, 20),
  };
}

function readBody(req: Request): PrefillBody {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const choices = (body.choices ?? {}) as Record<string, unknown>;
  const overnight = choices.overnight;
  const membership = choices.membership;
  const payment = body.paymentMethod;
  const speed = body.speed;
  return {
    proposedNames: proposedNameList(body.proposedNames as PrefillBody["proposedNames"]),
    choices: {
      rush: choices.rush === true || speed === true || speed === "rush",
      overnight: overnight === "us" || overnight === "international" || overnight === "two_day" ? overnight : null,
      membership: membership === "12-month" || membership === "36-month" || membership === "life" ? membership : null,
    },
    speed: speed === true || speed === "rush" ? "rush" : speed === "standard" ? "standard" : null,
    confirmedDates: Array.isArray(body.confirmedDates) ? body.confirmedDates.filter((item) => typeof item === "string") : [],
    confirmDate: body.confirmDate === true,
    fillDate: body.fillDate === true,
    answers: readAnswers(body.answers),
    owners: readOwners(body.owners),
    paymentMethod: payment === "card" || payment === "general_account" || payment === "aqha_account" || payment === "check" || payment === "money_order" || payment === "hand" ? payment : null,
    card: payment === "card" ? readCard(body.card) : undefined,
    applySignature: body.applySignature === true || body.sign === true,
    signedRoles: Array.isArray(body.signedRoles) && body.signedRoles.length
      ? body.signedRoles.filter((item) => typeof item === "string").slice(0, 8)
      : Array.isArray(body.signatures)
        ? body.signatures.flatMap((item) => (item && typeof item === "object" && typeof (item as { who?: unknown }).who === "string" ? [(item as { who: string }).who] : [])).slice(0, 8)
        : [],
    signedSpotIds: Array.isArray(body.signedSpotIds) ? body.signedSpotIds.filter((item) => typeof item === "string").slice(0, 8) : [],
    signatures: readRoleSignatures(body.signatures),
    breeding: body.breeding as PrefillBody["breeding"],
    lease: body.lease as PrefillBody["lease"],
  };
}

async function signatureFor(userId: string, body: PrefillBody, raw: Record<string, unknown>): Promise<FillSignature | null> {
  if (raw.signature && typeof raw.signature === "object") {
    const row = raw.signature as Record<string, unknown>;
    if (row.method === "typed" && typeof row.typedName === "string" && row.typedName.trim()) {
      return { method: "typed", typedName: clean(row.typedName, 120) };
    }
    const png = pngFromPayload(row.pngBase64 ?? row.signaturePng);
    if (row.method === "drawn" && png) return { method: "drawn", png };
  }
  if (!body.applySignature) return null;
  try {
    const loaded = await loadSignature(userId);
    if (!loaded.signature) return null;
    if (loaded.signature.method === "typed") return { method: "typed", typedName: loaded.signature.typedName };
    const png = pngFromPayload(loaded.signature.pngBase64);
    return png ? { method: "drawn", png } : null;
  } catch {
    return null;
  }
}

function readRoleSignatures(value: unknown): NonNullable<PrefillBody["signatures"]> {
  if (!Array.isArray(value)) return [];
  const rows: NonNullable<PrefillBody["signatures"]> = [];
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.who !== "string" || !row.who.trim()) continue;
    if (row.method === "typed" && typeof row.typedName === "string" && row.typedName.trim()) {
      rows.push({ who: row.who.trim(), method: "typed", typedName: row.typedName.trim() });
    } else if (row.method === "drawn" && typeof row.pngBase64 === "string" && row.pngBase64) {
      rows.push({ who: row.who.trim(), method: "drawn", pngBase64: row.pngBase64 });
    }
  }
  return rows;
}

function roleSignaturesOf(body: PrefillBody): { who: string; signature: FillSignature }[] {
  const rows: { who: string; signature: FillSignature }[] = [];
  for (const row of body.signatures ?? []) {
    if (row.method === "typed" && row.typedName) rows.push({ who: row.who, signature: { method: "typed", typedName: row.typedName } });
    else if (row.method === "drawn") {
      const png = pngFromPayload(row.pngBase64);
      if (png) rows.push({ who: row.who, signature: { method: "drawn", png } });
    }
  }
  return rows;
}

async function filledPdf(key: string, values: Record<string, string>, body: PrefillBody, req: Request, userId: string) {
  const roleSignatures = roleSignaturesOf(body);
  const signature = (await signatureFor(userId, body, (req.body ?? {}) as Record<string, unknown>)) ?? roleSignatures[0]?.signature ?? null;
  return fillRegistryPdf(key, values, body.confirmedDates ?? [], {
    fillDate: body.confirmDate === true || body.fillDate === true,
    signature,
    payment: { method: body.paymentMethod, card: body.card },
    signedRoles: body.signedRoles,
    signedSpotIds: body.signedSpotIds,
    roleSignatures,
  });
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
      if (opened.access.role === "provider") {
        const ids = opened.access.paperIds ?? [];
        const { data, error } = ids.length
          ? await supabase.from("owner_horse_papers").select("id,kind,label,number").eq("horse_id", opened.horse.id).in("id", ids)
          : { data: [], error: null };
        if (error) return unavailable(res);
        return res.json({
          breed: breedCode(opened.horse.breed) === "quarter_horse" ? "Quarter Horse" : "Thoroughbred",
          registry: registryOf(opened.horse.breed),
          groups: [],
          papers: (data ?? []).map((row) => ({ id: row.id, kind: row.kind, label: row.label, number: row.number })),
        });
      }
      const values = await contextFor(opened.horse, {});
      const { data: filings } = await supabase.from("registry_document_filings").select("*").eq("horse_id", opened.horse.id);
      const byKey = new Map((filings ?? []).map((row) => [row.document_key as string, row]));
      const groups = new Map<string, ReturnType<typeof documentView>[]>();
      for (const doc of documentsForHorseBreed(opened.horse.breed)) {
        const list = groups.get(doc.category) ?? [];
        list.push(documentView(doc, values, (byKey.get(doc.key) as Record<string, unknown> | undefined) ?? null, opened.horse.name, opened.horse.foaled_year));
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
      if (doc.key === "aqha_embryo_transfer_enrollment" && !/^(mare|filly)$/i.test(opened.horse.sex ?? "")) {
        return res.status(422).json({ error: "Embryo Transfer Enrollment is only for a mare.", code: "mare_required" });
      }
      const body = readBody(req);
      const values = await contextFor(opened.horse, body);
      await remember(opened.horse.id, doc.key, me(req).id, "downloaded");
      if (!pdfAsset(doc.key)) {
        if (doc.registry === "AQHA") {
          const rows = valueRows(doc, values);
          const signature = await signatureFor(me(req).id, body, (req.body ?? {}) as Record<string, unknown>);
          const pdf = await valuesPdf({
            title: doc.title,
            horseName: opened.horse.name,
            rows,
            signature,
          });
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader("Content-Disposition", contentDisposition("attachment", `${doc.key}.pdf`));
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Cache-Control", "private, no-store");
          res.setHeader("X-Stayblz-Form-Mode", "values");
          res.setHeader("X-Stayblz-Pdf-Final", signature ? "1" : "0");
          res.setHeader("X-Stayblz-Official-Form-Url", officialFormUrl(doc) ?? "");
          res.setHeader("X-Stayblz-Signer-Name", signerNameFor(doc.key, values, { signature, signedRoles: body.signedRoles, signedSpotIds: body.signedSpotIds, payment: { method: body.paymentMethod } }));
          return res.end(pdf);
        }
        return res.json({
          mode: "values",
          officialUrl: officialFormUrl(doc),
          officialFormUrl: officialFormUrl(doc),
          pdfUrl: doc.pdf_url,
          values: valueRows(doc, values),
          missing: prefillCoverage(doc, values).missing,
          submission: { steps: submissionSteps(doc) },
        });
      }
      const pdf = await filledPdf(doc.key, values, body, req, me(req).id);
      if (!pdf) return unavailable(res);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", contentDisposition("attachment", `${doc.key}.pdf`));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Stayblz-Pdf-Final", body.applySignature ? "1" : "0");
      res.setHeader("X-Stayblz-Official-Form-Url", officialFormUrl(doc) ?? "");
      res.setHeader("X-Stayblz-Signer-Name", signerNameFor(doc.key, values, { signature: body.applySignature ? { method: "typed", typedName: values["owner.full_name"] } : null, signedRoles: body.signedRoles, signedSpotIds: body.signedSpotIds, payment: { method: body.paymentMethod } }));
      res.end(pdf);
    }),
  );

  router.post(
    "/:id/registry-documents/:key/email-aqha",
    authLimit("registry-email-aqha", 10, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
    asyncRoute(async (req, res) => {
      const horseId = req.params.id;
      const documentKey = req.params.key;
      if (typeof horseId !== "string" || typeof documentKey !== "string") return notFound(res);
      const opened = await openHorse(res, horseId, me(req).id, true);
      if (!opened) return;
      const doc = catalogDocument(documentKey);
      const code = breedCode(opened.horse.breed);
      if (!doc || !code || (doc.breed === "Quarter Horse") !== (code === "quarter_horse")) return notFound(res);
      if (doc.key === "aqha_embryo_transfer_enrollment" && !/^(mare|filly)$/i.test(opened.horse.sex ?? "")) {
        return res.status(422).json({ error: "Embryo Transfer Enrollment is only for a mare.", code: "mare_required" });
      }
      const email = submissionMethods(doc, opened.horse.name).find((method) => method.type === "email");
      if (!email?.to) return res.status(422).json({ error: "That form is not sent by email.", code: "method_not_allowed" });
      const body = readBody(req);
      const values = await contextFor(opened.horse, body);
      const signature = await signatureFor(me(req).id, { ...body, applySignature: body.applySignature !== false }, (req.body ?? {}) as Record<string, unknown>);
      if (!signature) return res.status(422).json({ error: "Sign the form before emailing AQHA.", code: "signature_required", signaturesRequired: 1 });
      const pdf = pdfAsset(doc.key)
        ? await filledPdf(doc.key, values, { ...body, applySignature: true }, req, me(req).id)
        : doc.registry === "AQHA"
          ? await valuesPdf({ title: doc.title, horseName: opened.horse.name, rows: valueRows(doc, values), signature })
          : null;
      if (!pdf && !pdfAsset(doc.key) && doc.registry !== "AQHA") return res.status(422).json({ error: "That form has no stored PDF to email.", code: "pdf_missing" });
      if (!pdf) return unavailable(res);
      const formOwnerEmail = clean(values["owner.email"], 254);
      const account = await loadOwnerContact(me(req).id, "AQHA");
      const ownerEmail = formOwnerEmail || account.email || me(req).email || "";
      const buyerEmail = clean(values["buyer.email"], 254);
      const replyEmail = ownerEmail && ownerEmail !== buyerEmail ? ownerEmail : account.email || me(req).email || ownerEmail;
      const filename = `${doc.key}-${opened.horse.name.replace(/[^\w.-]+/g, "_").slice(0, 40) || "horse"}.pdf`;
      if (email.to === AQHA_REGISTRATION_EMAIL && pdf.length > AQHA_EMAIL_ATTACHMENT_MAX_BYTES) {
        return res.status(413).json({
          error: "AQHA accepts registration email attachments totaling 10 MB or smaller.",
          code: "attachment_too_large",
          maxAttachmentBytes: AQHA_EMAIL_ATTACHMENT_MAX_BYTES,
        });
      }
      if (!transactionalEmailConfigured() && process.env.NODE_ENV !== "test") {
        return res.status(503).json({ error: "Email is not configured on this server.", code: "email_unavailable", retry: true });
      }
      const certificate = originalCertificateHint(doc, opened.horse.foaled_year);
      const sent = await sendTransactionalEmail({
        to: email.to,
        cc: replyEmail ? [replyEmail] : undefined,
        replyTo: replyEmail || undefined,
        subject: `${opened.horse.name} — ${doc.title}`.slice(0, 140),
        text: `${account.name || "A Stayblz owner"} sent the signed ${doc.title} for ${opened.horse.name}.${certificate.hint ? ` ${certificate.hint}` : ""}`,
        html: stayblzEmailHtml({
          preview: `Signed ${doc.title} for ${opened.horse.name}`,
          kicker: "AQHA filing",
          title: doc.title,
          bodyHtml: `<p style="margin:0 0 14px;font:16px/1.5 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">The signed form for ${opened.horse.name} is attached.</p>`,
          buttonLabel: "Open Stayblz",
          buttonUrl: "https://stayblz-app.com",
          footer: "Stayblz emailed this filing at the owner's request.",
        }),
        attachments: [{ filename, content: pdf.toString("base64") }],
      });
      const dryRun = process.env.NODE_ENV === "test" && process.env.TRANSACTIONAL_EMAIL_LIVE !== "on";
      if (!sent.sent && !dryRun) {
        const message =
          sent.reason === "off" ? "Email is not configured on this server."
          : sent.reason === "provider" ? "AQHA's mail provider refused the message. Try again."
          : "The email could not be sent. Try again or print and mail the form.";
        return res.status(503).json({ error: message, code: "email_failed", reason: sent.reason ?? "error", retry: true });
      }
      let savedCopy: { id: string; kind: string; label: string } | null = null;
      try {
        const paper = await storeSubmittedCopy({
          horseId: opened.horse.id,
          ownerId: me(req).id,
          documentKey: doc.key,
          title: doc.title,
          file: { body: Buffer.from(pdf), type: "application/pdf", name: filename },
          number: opened.horse.registration_number,
        });
        savedCopy = { id: paper.id, kind: paper.kind, label: paper.label };
      } catch (error) {
        return res.status(503).json({
          error: "The form was emailed, but the submitted copy could not be saved on the horse. Retry saving or upload it under Registration & papers.",
          code: "copy_not_saved",
          emailedTo: email.to,
          retry: true,
          detail: error instanceof Error ? error.message : "save_failed",
        });
      }
      const now = new Date().toISOString();
      await remember(opened.horse.id, doc.key, me(req).id, "submitted");
      const extra = { method: "email", submitted_on: now.slice(0, 10), emailed_at: now, emailed_to: email.to, paper_id: savedCopy.id, updated_at: now };
      const marked = await supabase.from("registry_document_filings").update(extra).eq("horse_id", opened.horse.id).eq("document_key", doc.key).select("*").maybeSingle();
      if (marked.error) {
        await supabase.from("registry_document_filings").update({ method: "email", submitted_on: now.slice(0, 10), updated_at: now }).eq("horse_id", opened.horse.id).eq("document_key", doc.key);
      }
      const { data: filing } = await supabase.from("registry_document_filings").select("*").eq("horse_id", opened.horse.id).eq("document_key", doc.key).maybeSingle();
      res.json({
        ok: true,
        emailedTo: email.to,
        cc: replyEmail || null,
        replyTo: replyEmail || null,
        filename,
        sentAt: now,
        submittedAt: now,
        savedToHorse: true,
        savedCopy,
        originalCertificateRequired: certificate.originalCertificateRequired,
        originalCertificateHint: certificate.hint,
        filing: filing ? filingView(filing as Record<string, unknown>) : null,
        officialFormUrl: officialFormUrl(doc),
        signerName: signerNameFor(doc.key, values, { signature: { method: "typed", typedName: values["owner.full_name"] }, signedRoles: body.signedRoles, signedSpotIds: body.signedSpotIds, payment: { method: body.paymentMethod } }),
      });
    }),
  );

  const papersUpload = express.raw({ type: () => true, limit: MAX_PAPER_BYTES });
  router.post(
    "/:id/registry-documents/:key/papers",
    authLimit("registry-papers", 20, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null),
    (req, res, next) => {
      papersUpload(req, res, (error?: { type?: string }) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      const horseId = req.params.id;
      const documentKey = req.params.key;
      if (typeof horseId !== "string" || typeof documentKey !== "string") return notFound(res);
      const opened = await openHorse(res, horseId, me(req).id, true);
      if (!opened) return;
      const doc = catalogDocument(documentKey);
      const code = breedCode(opened.horse.breed);
      if (!doc || !code || (doc.breed === "Quarter Horse") !== (code === "quarter_horse")) return notFound(res);
      const contentType = req.headers["content-type"];
      if (typeof contentType !== "string") return res.status(415).json({ error: "Upload a JPG, PNG, WebP, or PDF of the processed papers." });
      const type = contentType.split(";")[0].trim().toLowerCase();
      if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "That file couldn't be read." });
      const uploaded = Buffer.from(req.body);
      const queryName = typeof req.query.name === "string" ? req.query.name : `registration.${type === "application/pdf" ? "pdf" : "jpg"}`;
      const file = paperFileOf(uploaded, type, queryName);
      if (!file) return res.status(415).json({ error: "Upload a JPG, PNG, WebP, or PDF of the processed papers." });
      try {
        const paper = await storeReturnedPaper({
          horseId: opened.horse.id,
          ownerId: me(req).id,
          documentKey: doc.key,
          file,
          label: `${doc.title} papers`,
          number: opened.horse.registration_number,
        });
        const { data: filing } = await supabase.from("registry_document_filings").select("*").eq("horse_id", opened.horse.id).eq("document_key", doc.key).maybeSingle();
        res.status(201).json({
          paper: { id: paper.id, kind: paper.kind, label: paper.label, number: paper.number, file: { name: paper.file_name, type: paper.file_type, size: paper.file_size } },
          filing: filing ? filingView(filing as Record<string, unknown>) : null,
          papersPath: `/api/horse-papers/${opened.horse.id}`,
        });
      } catch (error) {
        if ((error as { code?: string }).code === "too_many") return res.status(409).json({ error: "A horse can keep up to 40 papers. Delete an old one first.", code: "too_many" });
        return unavailable(res);
      }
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
      let listed = await query;
      if (listed.error) listed = await query;
      const { data, error } = listed;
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
