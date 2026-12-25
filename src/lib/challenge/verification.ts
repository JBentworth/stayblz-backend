import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { ChallengeUnavailable } from "./config";
import {
  OWNERSHIP_ROLES,
  PROOF_DOCUMENT_TYPES,
  type OwnershipRole,
  type OwnershipStatus,
  type ProofDocumentType,
} from "./types";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

const ROLE_DOCUMENTS: Record<OwnershipRole, readonly ProofDocumentType[]> = {
  owner: ["aqha_registration", "jockey_club_registration", "transfer_papers"],
  stallion_owner: ["aqha_registration", "jockey_club_registration", "transfer_papers", "stallion_farm_agreement"],
  stallion_farm: ["stallion_farm_agreement", "aqha_registration", "jockey_club_registration"],
  breeder: ["aqha_registration", "jockey_club_registration", "transfer_papers"],
  trainer: ["trainer_license"],
  jockey: ["jockey_license"],
};

export type VerificationRow = {
  id: string;
  claimant_user_id: string;
  horse_id: string | null;
  stallion_slot_id: string | null;
  role: OwnershipRole;
  proof_document_type: ProofDocumentType;
  document_reference: string;
  legal_entity_name: string | null;
  race_record_match_status: string;
  verification_status: OwnershipStatus;
  reviewer_id: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  audit_trail: unknown;
  created_at: string;
  updated_at: string;
};

function asAudit(raw: unknown): Record<string, unknown>[] {
  return Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
}

export function serializeVerification(row: VerificationRow) {
  return {
    id: row.id,
    claimantUserId: row.claimant_user_id,
    horseId: row.horse_id,
    stallionSlotId: row.stallion_slot_id,
    role: row.role,
    proofDocumentType: row.proof_document_type,
    documentReference: row.document_reference,
    legalEntityName: row.legal_entity_name,
    raceRecordMatchStatus: row.race_record_match_status,
    verificationStatus: row.verification_status,
    reviewerId: row.reviewer_id,
    reviewedAt: row.reviewed_at,
    reviewNotes: row.review_notes,
    auditTrail: asAudit(row.audit_trail),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isRole(value: unknown): value is OwnershipRole {
  return typeof value === "string" && (OWNERSHIP_ROLES as readonly string[]).includes(value);
}

function isProof(value: unknown): value is ProofDocumentType {
  return typeof value === "string" && (PROOF_DOCUMENT_TYPES as readonly string[]).includes(value);
}

async function raceRecordMatch(horseId: string | null, documentReference: string): Promise<"unmatched" | "matched" | "mismatch"> {
  if (!horseId) return "unmatched";
  const { data: horse, error } = await supabase
    .from("owner_horses")
    .select("id,registration_number")
    .eq("id", horseId)
    .maybeSingle();
  throwIfMissing(error);
  const { data: nomination, error: nomError } = await supabase
    .from("challenge_nominations")
    .select("registration_number")
    .eq("horse_id", horseId)
    .maybeSingle();
  throwIfMissing(nomError);
  const stored = String(nomination?.registration_number || horse?.registration_number || "")
    .trim()
    .toUpperCase();
  if (!stored) return "unmatched";
  const submitted = documentReference.trim().toUpperCase();
  if (submitted.includes(stored) || stored.includes(submitted)) return "matched";
  return "mismatch";
}

export async function submitOwnershipVerification(userId: string, body: Record<string, unknown>) {
  const role = body.role;
  const proofDocumentType = body.proofDocumentType ?? body.proof_document_type;
  const documentReference = String(body.documentReference ?? body.document_reference ?? "").trim();
  const legalEntityName = body.legalEntityName ?? body.legal_entity_name;
  const horseId = body.horseId ?? body.horse_id;
  const stallionSlotId = body.stallionSlotId ?? body.stallion_slot_id ?? body.sireSlotId;

  if (!isRole(role)) {
    return { error: "role must be owner, stallion_owner, stallion_farm, breeder, trainer, or jockey.", status: 400, code: "invalid_role" };
  }
  if (!isProof(proofDocumentType)) {
    return { error: "proofDocumentType is not a recognized ownership document.", status: 400, code: "invalid_document" };
  }
  if (!ROLE_DOCUMENTS[role].includes(proofDocumentType)) {
    return { error: `proofDocumentType ${proofDocumentType} is not accepted for role ${role}.`, status: 400, code: "invalid_document" };
  }
  if (!documentReference) {
    return { error: "documentReference is required.", status: 400, code: "invalid_document" };
  }
  const horse = isUuid(horseId) ? horseId : null;
  const stallion = isUuid(stallionSlotId) ? stallionSlotId : null;
  if (!horse && !stallion) {
    return { error: "horseId or stallionSlotId is required.", status: 400, code: "invalid_reference" };
  }
  if ((role === "owner" || role === "breeder" || role === "trainer" || role === "jockey") && !horse) {
    return { error: "horseId is required for this role.", status: 400, code: "invalid_reference" };
  }
  if ((role === "stallion_owner" || role === "stallion_farm") && !stallion && !horse) {
    return { error: "stallionSlotId is required for this role.", status: 400, code: "invalid_reference" };
  }

  if (horse) {
    const { data, error } = await supabase.from("owner_horses").select("id").eq("id", horse).maybeSingle();
    throwIfMissing(error);
    if (!data) return { error: "That horse was not found.", status: 404, code: "not_found" };
  }
  if (stallion) {
    const { data, error } = await supabase.from("challenge_stallion_slots").select("id").eq("id", stallion).maybeSingle();
    throwIfMissing(error);
    if (!data) return { error: "That stallion slot was not found.", status: 404, code: "not_found" };
  }

  const matchStatus = await raceRecordMatch(horse, documentReference);
  const now = new Date().toISOString();
  const audit = [
    {
      at: now,
      actorUserId: userId,
      action: "submitted",
      role,
      proofDocumentType,
      raceRecordMatchStatus: matchStatus,
    },
  ];
  const { data, error } = await supabase
    .from("challenge_ownership_verifications")
    .insert({
      claimant_user_id: userId,
      horse_id: horse,
      stallion_slot_id: stallion,
      role,
      proof_document_type: proofDocumentType,
      document_reference: documentReference,
      legal_entity_name: legalEntityName ? String(legalEntityName).trim() : null,
      race_record_match_status: matchStatus,
      verification_status: "pending_verification",
      audit_trail: audit,
      created_at: now,
      updated_at: now,
    })
    .select("*")
    .single();
  throwIfMissing(error);
  if (!data) throw new ChallengeUnavailable();
  return { verification: serializeVerification(data as VerificationRow) };
}

export async function listMyVerifications(userId: string) {
  const { data, error } = await supabase
    .from("challenge_ownership_verifications")
    .select("*")
    .eq("claimant_user_id", userId)
    .order("created_at", { ascending: false })
    .limit(200);
  throwIfMissing(error);
  return { verifications: (data ?? []).map((row) => serializeVerification(row as VerificationRow)) };
}

export async function listAdminVerifications(status?: string) {
  let query = supabase.from("challenge_ownership_verifications").select("*").order("created_at", { ascending: true }).limit(500);
  const filter = status && ["pending_verification", "verified", "rejected"].includes(status) ? status : "pending_verification";
  query = query.eq("verification_status", filter);
  const { data, error } = await query;
  throwIfMissing(error);
  return { status: filter, verifications: (data ?? []).map((row) => serializeVerification(row as VerificationRow)) };
}

export async function reviewOwnershipVerification(reviewerId: string, verificationId: string, body: Record<string, unknown>) {
  if (!isUuid(verificationId)) return { error: "That verification was not found.", status: 404, code: "not_found" };
  const decisionRaw = String(body.decision ?? body.status ?? "").trim();
  const decision = decisionRaw === "approve" || decisionRaw === "verified" ? "verified" : decisionRaw === "reject" || decisionRaw === "rejected" ? "rejected" : "";
  const notes = String(body.notes ?? body.reviewNotes ?? body.review_notes ?? "").trim();
  if (!decision) return { error: "decision must be verified or rejected.", status: 400, code: "invalid_review" };
  if (!notes) return { error: "Review notes are required for the audit trail.", status: 400, code: "invalid_review" };

  const { data: existing, error } = await supabase
    .from("challenge_ownership_verifications")
    .select("*")
    .eq("id", verificationId)
    .maybeSingle();
  throwIfMissing(error);
  if (!existing) return { error: "That verification was not found.", status: 404, code: "not_found" };

  const now = new Date().toISOString();
  const audit = [
    ...asAudit(existing.audit_trail),
    { at: now, actorUserId: reviewerId, action: decision, notes },
  ];
  const { data, error: updateError } = await supabase
    .from("challenge_ownership_verifications")
    .update({
      verification_status: decision,
      reviewer_id: reviewerId,
      reviewed_at: now,
      review_notes: notes,
      audit_trail: audit,
      updated_at: now,
    })
    .eq("id", verificationId)
    .select("*")
    .single();
  throwIfMissing(updateError);
  if (!data) throw new ChallengeUnavailable();
  return { verification: serializeVerification(data as VerificationRow) };
}

function rolesForStakeholder(stakeholder: string): OwnershipRole[] {
  if (stakeholder === "owner") return ["owner"];
  if (stakeholder === "breeder") return ["breeder"];
  if (stakeholder === "stallion") return ["stallion_owner", "stallion_farm"];
  if (stakeholder === "trainer") return ["trainer"];
  if (stakeholder === "jockey") return ["jockey"];
  return [];
}

export async function lookupOwnershipStatus(input: {
  userId: string | null;
  stakeholder: string;
  horseId: string;
  stallionSlotId?: string | null;
}): Promise<OwnershipStatus> {
  if (!input.userId) return "unverified";
  const roles = rolesForStakeholder(input.stakeholder);
  if (!roles.length) return "unverified";
  const { data, error } = await supabase
    .from("challenge_ownership_verifications")
    .select("verification_status,role,horse_id,stallion_slot_id,created_at")
    .eq("claimant_user_id", input.userId)
    .in("role", roles)
    .order("created_at", { ascending: false })
    .limit(50);
  throwIfMissing(error);
  const matches = (data ?? []).filter((row) => {
    if (input.stakeholder === "stallion") {
      return row.stallion_slot_id === input.stallionSlotId || row.horse_id === input.horseId;
    }
    return row.horse_id === input.horseId;
  });
  if (matches.some((row) => row.verification_status === "verified")) return "verified";
  if (matches.some((row) => row.verification_status === "pending_verification")) return "pending_verification";
  if (matches.some((row) => row.verification_status === "rejected")) return "rejected";
  return "unverified";
}

export async function isOwnershipVerified(input: {
  userId: string | null;
  stakeholder: string;
  horseId: string;
  stallionSlotId?: string | null;
}): Promise<boolean> {
  return (await lookupOwnershipStatus(input)) === "verified";
}
