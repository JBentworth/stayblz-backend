import { createHash } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable } from "./config";

export const SIGNATURE_DOCUMENT_TYPES = [
  "stallion_agreement",
  "nomination_rules",
  "w9_certification",
  "payout_terms",
] as const;
export type SignatureDocumentType = (typeof SIGNATURE_DOCUMENT_TYPES)[number];

export const SIGNATURE_METHODS = ["typed", "drawn"] as const;
export type SignatureMethod = (typeof SIGNATURE_METHODS)[number];

export const TYPED_SIGNATURE_MAX = 200;
/** Decoded PNG/JPEG bytes. An iPhone Retina canvas drawing is often 200–500 KB. */
export const DRAWN_SIGNATURE_BYTES_MAX = 1_048_576;
/** Data-URL characters for a 1 MB image, including the `data:image/...;base64,` prefix. */
export const DRAWN_SIGNATURE_MAX = 1_500_000;
export const DOCUMENT_TEXT_MAX = 100_000;
export const CHALLENGE_ESIGN_JSON_LIMIT = "2mb";

export type SignatureRow = {
  id: string;
  user_id: string;
  document_type: SignatureDocumentType;
  document_version: string;
  document_hash: string;
  signer_name: string;
  signer_email: string;
  signature_method: SignatureMethod;
  signature_data: string;
  consent_accepted: boolean;
  reference_id: string | null;
  ip_address: string | null;
  user_agent: string | null;
  signed_at: string;
  created_at: string;
};

export type SignatureMeta = {
  ipAddress?: string | null;
  userAgent?: string | null;
  signerEmail?: string | null;
};

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export function isSignatureDocumentType(value: unknown): value is SignatureDocumentType {
  return typeof value === "string" && (SIGNATURE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

export function isSignatureMethod(value: unknown): value is SignatureMethod {
  return typeof value === "string" && (SIGNATURE_METHODS as readonly string[]).includes(value);
}

export function hashDocument(documentText: string): string {
  return createHash("sha256").update(documentText, "utf8").digest("hex");
}

export function looksLikeFullTin(value: unknown): boolean {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 9;
}

export function validateSignatureData(method: SignatureMethod, raw: unknown): { data: string } | { error: string } {
  const data = String(raw ?? "");
  if (!data.trim()) return { error: "signatureData is required." };
  if (method === "typed") {
    const typed = data.trim();
    if (typed.length > TYPED_SIGNATURE_MAX) return { error: `Typed signatures must be ${TYPED_SIGNATURE_MAX} characters or fewer.` };
    return { data: typed };
  }
  if (data.length > DRAWN_SIGNATURE_MAX) return { error: `Drawn signatures must be ${DRAWN_SIGNATURE_MAX} characters or fewer.` };
  const drawn = data.trim();
  const dataUrl = /^data:image\/(png|jpeg|jpg|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(drawn);
  const svg = drawn.startsWith("<svg") && drawn.includes("</svg>");
  if (!dataUrl && !svg) {
    return { error: "Drawn signatures must be a bounded PNG, JPEG, or SVG payload." };
  }
  if (dataUrl && !/^data:image\/svg\+xml;/i.test(drawn)) {
    const raw = drawn.slice(drawn.indexOf(",") + 1).replace(/\s+/g, "");
    const bytes = Buffer.from(raw, "base64");
    if (bytes.length > DRAWN_SIGNATURE_BYTES_MAX) {
      return { error: `Drawn signatures must be ${DRAWN_SIGNATURE_BYTES_MAX} bytes or fewer.` };
    }
  }
  return { data: drawn };
}

export function serializeSignature(row: SignatureRow) {
  return {
    id: row.id,
    userId: row.user_id,
    documentType: row.document_type,
    documentVersion: row.document_version,
    documentHash: row.document_hash,
    signerName: row.signer_name,
    signerEmail: row.signer_email,
    signatureMethod: row.signature_method,
    signatureData: row.signature_data,
    consentAccepted: row.consent_accepted,
    referenceId: row.reference_id,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    signedAt: row.signed_at,
    createdAt: row.created_at,
  };
}

async function accountEmail(userId: string, fallback?: string | null): Promise<string> {
  const { data, error } = await supabase.from("accounts").select("email").eq("id", userId).maybeSingle();
  throwIfMissing(error);
  const email = String(data?.email || fallback || "").trim();
  return email;
}

export async function createChallengeSignature(
  userId: string,
  body: Record<string, unknown>,
  meta: SignatureMeta = {},
) {
  if (body.consentAccepted !== true && body.consent_accepted !== true) {
    return { error: "consentAccepted must be true.", status: 400, code: "consent_required" };
  }
  const signerName = String(body.signerName ?? body.signer_name ?? "").trim();
  if (!signerName) return { error: "signerName is required.", status: 400, code: "invalid_signature" };
  const signatureMethod = body.signatureMethod ?? body.signature_method;
  if (!isSignatureMethod(signatureMethod)) {
    return { error: "signatureMethod must be typed or drawn.", status: 400, code: "invalid_signature" };
  }
  const documentType = body.documentType ?? body.document_type;
  if (!isSignatureDocumentType(documentType)) {
    return {
      error: "documentType must be stallion_agreement, nomination_rules, w9_certification, or payout_terms.",
      status: 400,
      code: "invalid_signature",
    };
  }
  const documentVersion = String(body.documentVersion ?? body.document_version ?? "2026-v1").trim() || "2026-v1";
  if (documentVersion.length > 64) {
    return { error: "documentVersion is too long.", status: 400, code: "invalid_signature" };
  }
  const documentText = String(body.documentText ?? body.document_text ?? body.documentContent ?? "").trim();
  if (!documentText) {
    return { error: "documentText is required so Stayblz can store a SHA-256 document hash.", status: 400, code: "invalid_signature" };
  }
  if (documentText.length > DOCUMENT_TEXT_MAX) {
    return { error: "documentText is too long.", status: 400, code: "invalid_signature" };
  }
  const signature = validateSignatureData(signatureMethod, body.signatureData ?? body.signature_data);
  if ("error" in signature) return { error: signature.error, status: 400, code: "invalid_signature" };

  const signerEmail = String(body.signerEmail ?? body.signer_email ?? meta.signerEmail ?? "").trim() || (await accountEmail(userId, meta.signerEmail));
  if (!signerEmail || !signerEmail.includes("@")) {
    return { error: "A signer email is required.", status: 400, code: "invalid_signature" };
  }

  const now = new Date().toISOString();
  const referenceId = String(body.referenceId ?? body.reference_id ?? "").trim() || null;
  const { data, error } = await supabase
    .from("challenge_signatures")
    .insert({
      user_id: userId,
      document_type: documentType,
      document_version: documentVersion,
      document_hash: hashDocument(documentText),
      signer_name: signerName,
      signer_email: signerEmail,
      signature_method: signatureMethod,
      signature_data: signature.data,
      consent_accepted: true,
      reference_id: referenceId,
      ip_address: meta.ipAddress ? String(meta.ipAddress).slice(0, 64) : null,
      user_agent: meta.userAgent ? String(meta.userAgent).slice(0, 300) : null,
      signed_at: now,
      created_at: now,
    })
    .select("*")
    .single();
  throwIfMissing(error);
  if (!data) throw new ChallengeUnavailable();
  return { ok: true as const, signature: serializeSignature(data as SignatureRow) };
}

export async function listMySignatures(userId: string) {
  const { data, error } = await supabase
    .from("challenge_signatures")
    .select("*")
    .eq("user_id", userId)
    .order("signed_at", { ascending: false })
    .limit(200);
  throwIfMissing(error);
  return { signatures: (data ?? []).map((row) => serializeSignature(row as SignatureRow)) };
}

export async function loadSignatureForUser(userId: string, signatureId: string) {
  const { data, error } = await supabase
    .from("challenge_signatures")
    .select("*")
    .eq("id", signatureId)
    .eq("user_id", userId)
    .maybeSingle();
  throwIfMissing(error);
  return data as SignatureRow | null;
}
