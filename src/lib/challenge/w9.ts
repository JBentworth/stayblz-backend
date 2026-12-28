import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { ChallengeUnavailable } from "./config";
import {
  createChallengeSignature,
  loadSignatureForUser,
  looksLikeFullTin,
  type SignatureMeta,
} from "./signatures";

export const TAX_CLASSIFICATIONS = [
  "individual",
  "c_corp",
  "s_corp",
  "partnership",
  "trust_estate",
  "llc",
  "other",
] as const;
export type TaxClassification = (typeof TAX_CLASSIFICATIONS)[number];

export const LLC_TAX_CLASSES = ["c_corp", "s_corp", "partnership"] as const;
export type LlcTaxClass = (typeof LLC_TAX_CLASSES)[number];

export const W9_STATUSES = ["submitted", "verified", "rejected"] as const;
export type W9Status = (typeof W9_STATUSES)[number];

export type W9Row = {
  id: string;
  user_id: string;
  legal_name: string;
  business_name: string | null;
  tax_classification: TaxClassification;
  llc_tax_class: LlcTaxClass | null;
  address_line1: string;
  city: string;
  state: string;
  postal_code: string;
  tin_type: "ssn" | "ein";
  tin_last4: string;
  document_url: string | null;
  signature_id: string;
  status: W9Status;
  review_notes: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  submitted_at: string;
  updated_at: string;
};

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

function isTaxClassification(value: unknown): value is TaxClassification {
  return typeof value === "string" && (TAX_CLASSIFICATIONS as readonly string[]).includes(value);
}

function isLlcTaxClass(value: unknown): value is LlcTaxClass {
  return typeof value === "string" && (LLC_TAX_CLASSES as readonly string[]).includes(value);
}

export function serializeW9(row: W9Row) {
  return {
    id: row.id,
    userId: row.user_id,
    legalName: row.legal_name,
    businessName: row.business_name,
    taxClassification: row.tax_classification,
    llcTaxClass: row.llc_tax_class,
    addressLine1: row.address_line1,
    city: row.city,
    state: row.state,
    postalCode: row.postal_code,
    tinType: row.tin_type,
    tinLast4: row.tin_last4,
    documentUrl: row.document_url,
    signatureId: row.signature_id,
    status: row.status,
    reviewNotes: row.review_notes,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
  };
}

function rejectFullTin(body: Record<string, unknown>) {
  const suspects = [
    body.ssn,
    body.ein,
    body.tin,
    body.taxId,
    body.tax_id,
    body.fullTin,
    body.full_tin,
    body.tinLast4,
    body.tin_last4,
  ];
  return suspects.some((value) => looksLikeFullTin(value) && String(value ?? "").replace(/\D/g, "").length !== 4);
}

export async function loadW9Status(userId: string | null): Promise<W9Status | "not_started"> {
  if (!userId) return "not_started";
  const { data, error } = await supabase
    .from("challenge_w9_submissions")
    .select("status")
    .eq("user_id", userId)
    .maybeSingle();
  throwIfMissing(error);
  if (!data) return "not_started";
  return (W9_STATUSES as readonly string[]).includes(data.status) ? (data.status as W9Status) : "not_started";
}

export async function isW9Verified(userId: string | null): Promise<boolean> {
  return (await loadW9Status(userId)) === "verified";
}

async function syncConnectW9(userId: string, status: "pending" | "verified" | "not_started") {
  const { data, error } = await supabase.from("challenge_connect_accounts").select("user_id").eq("user_id", userId).maybeSingle();
  throwIfMissing(error);
  if (data) {
    const { error: updateError } = await supabase
      .from("challenge_connect_accounts")
      .update({ w9_status: status, updated_at: new Date().toISOString() })
      .eq("user_id", userId);
    throwIfMissing(updateError);
    return;
  }
  const { error: insertError } = await supabase.from("challenge_connect_accounts").insert({
    user_id: userId,
    connect_status: "not_configured",
    w9_status: status,
  });
  throwIfMissing(insertError);
}

export async function submitChallengeW9(userId: string, body: Record<string, unknown>, meta: SignatureMeta = {}) {
  if (rejectFullTin(body)) {
    return { error: "Send only the last four digits of the SSN or EIN.", status: 400, code: "tin_last4_only" };
  }
  const legalName = String(body.legalName ?? body.legal_name ?? "").trim();
  const businessName = String(body.businessName ?? body.business_name ?? "").trim() || null;
  const taxClassification = body.taxClassification ?? body.tax_classification;
  const llcTaxClassRaw = body.llcTaxClass ?? body.llc_tax_class ?? null;
  const addressLine1 = String(body.addressLine1 ?? body.address_line1 ?? "").trim();
  const city = String(body.city ?? "").trim();
  const state = String(body.state ?? "")
    .trim()
    .toUpperCase();
  const postalCode = String(body.postalCode ?? body.postal_code ?? "").trim();
  const tinType = String(body.tinType ?? body.tin_type ?? "")
    .trim()
    .toLowerCase();
  const tinLast4 = String(body.tinLast4 ?? body.tin_last4 ?? "").trim();
  const documentUrl = String(body.documentUrl ?? body.document_url ?? "").trim() || null;

  if (!legalName) return { error: "legalName is required.", status: 400, code: "invalid_w9" };
  if (!isTaxClassification(taxClassification)) {
    return { error: "taxClassification is not a recognized W-9 class.", status: 400, code: "invalid_w9" };
  }
  let llcTaxClass: LlcTaxClass | null = null;
  if (taxClassification === "llc") {
    if (!isLlcTaxClass(llcTaxClassRaw)) {
      return { error: "llcTaxClass is required when taxClassification is llc.", status: 400, code: "invalid_w9" };
    }
    llcTaxClass = llcTaxClassRaw;
  }
  if (!addressLine1 || !city) return { error: "addressLine1 and city are required.", status: 400, code: "invalid_w9" };
  if (!/^[A-Z]{2}$/.test(state)) return { error: "state must be a two-letter code.", status: 400, code: "invalid_w9" };
  if (!/^[0-9]{5}(-[0-9]{4})?$/.test(postalCode)) {
    return { error: "postalCode must be a 5-digit ZIP or ZIP+4.", status: 400, code: "invalid_w9" };
  }
  if (tinType !== "ssn" && tinType !== "ein") {
    return { error: "tinType must be ssn or ein.", status: 400, code: "invalid_w9" };
  }
  if (!/^[0-9]{4}$/.test(tinLast4)) {
    return { error: "tinLast4 must be exactly four digits.", status: 400, code: "invalid_w9" };
  }
  if (documentUrl && !/^https:\/\//i.test(documentUrl)) {
    return { error: "documentUrl must be an https URL.", status: 400, code: "invalid_w9" };
  }

  let signatureId = String(body.signatureId ?? body.signature_id ?? "").trim();
  if (signatureId) {
    if (!isUuid(signatureId)) return { error: "signatureId is invalid.", status: 400, code: "invalid_w9" };
    const existing = await loadSignatureForUser(userId, signatureId);
    if (!existing) return { error: "That signature was not found.", status: 404, code: "not_found" };
    if (existing.document_type !== "w9_certification") {
      return { error: "signatureId must be a w9_certification signature.", status: 400, code: "invalid_w9" };
    }
  } else if (body.signature && typeof body.signature === "object" && !Array.isArray(body.signature)) {
    const inline = body.signature as Record<string, unknown>;
    const created = await createChallengeSignature(
      userId,
      {
        ...inline,
        documentType: "w9_certification",
        documentVersion: inline.documentVersion ?? inline.document_version ?? "w9-2026-v1",
        documentText:
          inline.documentText ??
          inline.document_text ??
          `W-9 certification for ${legalName}; TIN last4 ${tinLast4}; classification ${taxClassification}`,
        signerName: inline.signerName ?? inline.signer_name ?? legalName,
      },
      meta,
    );
    if ("error" in created) return created;
    signatureId = created.signature.id;
  } else {
    return { error: "signatureId or an inline signature is required.", status: 400, code: "invalid_w9" };
  }

  const now = new Date().toISOString();
  const row = {
    user_id: userId,
    legal_name: legalName,
    business_name: businessName,
    tax_classification: taxClassification,
    llc_tax_class: llcTaxClass,
    address_line1: addressLine1,
    city,
    state,
    postal_code: postalCode,
    tin_type: tinType,
    tin_last4: tinLast4,
    document_url: documentUrl,
    signature_id: signatureId,
    status: "submitted" as const,
    review_notes: null,
    reviewed_by: null,
    reviewed_at: null,
    submitted_at: now,
    updated_at: now,
  };

  const { data: existing, error: existingError } = await supabase
    .from("challenge_w9_submissions")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  throwIfMissing(existingError);

  const saved = existing
    ? await supabase.from("challenge_w9_submissions").update(row).eq("id", existing.id).select("*").single()
    : await supabase.from("challenge_w9_submissions").insert(row).select("*").single();
  throwIfMissing(saved.error);
  if (!saved.data) throw new ChallengeUnavailable();
  await syncConnectW9(userId, "pending");
  return { ok: true as const, w9: serializeW9(saved.data as W9Row) };
}

export async function loadMyW9(userId: string) {
  const { data, error } = await supabase.from("challenge_w9_submissions").select("*").eq("user_id", userId).maybeSingle();
  throwIfMissing(error);
  const w9 = data ? serializeW9(data as W9Row) : null;
  const w9Status = w9?.status ?? "not_started";

  const { data: ownership, error: ownershipError } = await supabase
    .from("challenge_ownership_verifications")
    .select("id")
    .eq("claimant_user_id", userId)
    .eq("verification_status", "verified")
    .limit(1);
  throwIfMissing(ownershipError);
  const ownershipVerified = (ownership ?? []).length > 0;

  const { data: connect, error: connectError } = await supabase
    .from("challenge_connect_accounts")
    .select("connect_status")
    .eq("user_id", userId)
    .maybeSingle();
  throwIfMissing(connectError);
  const stripeReady = connect?.connect_status === "ready";

  const blockingReasons: string[] = [];
  if (!ownershipVerified) blockingReasons.push("ownership_unverified");
  if (w9Status !== "verified") blockingReasons.push(w9Status === "submitted" ? "w9_pending_review" : w9Status === "rejected" ? "w9_rejected" : "w9_missing");
  if (!stripeReady) blockingReasons.push("stripe_not_ready");

  return {
    w9,
    payoutReadiness: {
      ownershipVerified,
      w9Status,
      stripeReady,
      eligibleForPayout: blockingReasons.length === 0,
      blockingReasons,
    },
  };
}

export async function listAdminW9(status?: string) {
  let query = supabase.from("challenge_w9_submissions").select("*").order("submitted_at", { ascending: true }).limit(500);
  const filter = status && (W9_STATUSES as readonly string[]).includes(status) ? status : undefined;
  if (filter) query = query.eq("status", filter);
  const { data, error } = await query;
  throwIfMissing(error);
  return { status: filter ?? "all", submissions: (data ?? []).map((row) => serializeW9(row as W9Row)) };
}

export async function reviewChallengeW9(reviewerId: string, submissionId: string, body: Record<string, unknown>) {
  if (!isUuid(submissionId)) return { error: "That W-9 was not found.", status: 404, code: "not_found" };
  const decisionRaw = String(body.decision ?? body.status ?? "").trim();
  const decision = decisionRaw === "approve" || decisionRaw === "verified" ? "verified" : decisionRaw === "reject" || decisionRaw === "rejected" ? "rejected" : "";
  const notes = String(body.reviewNotes ?? body.notes ?? body.review_notes ?? "").trim();
  if (!decision) return { error: "decision must be verified or rejected.", status: 400, code: "invalid_review" };
  if (!notes) return { error: "reviewNotes are required.", status: 400, code: "invalid_review" };

  const { data: existing, error } = await supabase.from("challenge_w9_submissions").select("*").eq("id", submissionId).maybeSingle();
  throwIfMissing(error);
  if (!existing) return { error: "That W-9 was not found.", status: 404, code: "not_found" };

  const now = new Date().toISOString();
  const { data, error: updateError } = await supabase
    .from("challenge_w9_submissions")
    .update({
      status: decision,
      review_notes: notes,
      reviewed_by: reviewerId,
      reviewed_at: now,
      updated_at: now,
    })
    .eq("id", submissionId)
    .select("*")
    .single();
  throwIfMissing(updateError);
  if (!data) throw new ChallengeUnavailable();
  await syncConnectW9(existing.user_id, decision === "verified" ? "verified" : "not_started");
  return { ok: true as const, w9: serializeW9(data as W9Row) };
}
