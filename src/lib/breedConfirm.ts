import { featureOn } from "./features";
import { supabase } from "./supabase";
import {
  BREED_MATCH_THRESHOLD,
  breedCode,
  breedFlags,
  breedLabel,
  normalizePersonName,
  normalizeRegistration,
  registrationFits,
  registryMatchesBreed,
  similarity,
  type RegistryCode,
} from "./careNetwork";
import type { CertificateFields } from "./certificateExtract";

export type BreedDecision = {
  confidence: number;
  review: boolean;
  applied: boolean;
  ownerMismatch: boolean;
  reason: string;
};

type HorseRow = {
  id: string;
  owner_id: string;
  name: string;
  breed: string;
  sire: string | null;
  dam: string | null;
  foaled_year: number | null;
  registration_number: string;
  registry: string;
  ownership_status: string;
};

function fieldScore(certificate: string, horse: string) {
  if (!certificate.trim() || !horse.trim()) return 0;
  return similarity(certificate, horse);
}

/** Name, sire and dam each have to clear 0.95. A missing name cannot confirm. */
export function pedigreeConfidence(fields: CertificateFields, horse: { name: string; sire?: string | null; dam?: string | null }) {
  const name = fieldScore(fields.horseName, horse.name);
  const sire = fieldScore(fields.sire, horse.sire ?? "");
  const dam = fieldScore(fields.dam, horse.dam ?? "");
  if (!fields.horseName || !fields.sire || !fields.dam) return Math.min(name, sire, dam);
  return Math.min(name, sire, dam);
}

export async function judgeBreedEvidence(input: {
  horse: HorseRow;
  fields: CertificateFields;
  ownerName: string;
  source: "certificate_upload" | "registry_email";
  rawReference: string;
  authStrength: "strong" | "unverified";
  file?: { path: string; name: string; type: string; size: number };
}): Promise<BreedDecision & { evidenceId: string }> {
  const registry = input.fields.registry;
  const breed = breedCode(input.fields.breed) ?? breedCode(input.horse.breed);
  const number = normalizeRegistration(input.fields.registrationNumber);
  const pedigree = pedigreeConfidence(input.fields, input.horse);
  const formatOk = !!registry && registrationFits(registry, number);
  const registryOk = !!registry && !!breed && registryMatchesBreed(breed, registry);
  const strong = input.source === "certificate_upload" || input.authStrength === "strong";
  const ownerScore = similarity(input.fields.recordedOwner, input.ownerName);
  const ownerMismatch = !!input.fields.recordedOwner && ownerScore < BREED_MATCH_THRESHOLD;
  let review = !strong || !registryOk || !formatOk || pedigree < BREED_MATCH_THRESHOLD;
  let reason = review
    ? "Held for staff. The certificate did not clear the breed, name, sire, dam and number checks."
    : "Breed confirmed from the registry record.";
  if (!strong && input.source === "registry_email") reason = "Held for staff. The registry email was not a verified direct forward.";

  const taken = !review && registry
    ? await supabase
        .from("owner_horses")
        .select("id")
        .eq("registry", registry)
        .eq("registration_number", number)
        .neq("id", input.horse.id)
        .limit(1)
    : { data: [] as { id: string }[] };
  if ((taken.data ?? []).length) {
    review = true;
    reason = "Held for staff. That registration number is already on another horse.";
  }

  const confidence = review ? Math.min(pedigree, 0.94) : Math.max(pedigree, ownerMismatch ? pedigree : 1);
  const now = new Date().toISOString();
  const { data: evidence, error } = await supabase
    .from("registry_evidence")
    .insert({
      owner_horse_id: input.horse.id,
      registry: registry ?? (breed === "quarter_horse" ? "AQHA" : "JC"),
      registration_number: number || "UNKNOWN",
      owner_name_on_record: (input.fields.recordedOwner || input.ownerName || "Unknown").slice(0, 120),
      event: "registration",
      source: input.source,
      raw_reference: input.rawReference.slice(0, 200),
      parsed: {
        horseName: input.fields.horseName,
        breed: input.fields.breed,
        sire: input.fields.sire,
        dam: input.fields.dam,
        foalYear: input.fields.foalYear,
      },
      match_confidence: Number(confidence.toFixed(4)),
      matched_at: review ? null : now,
      needs_review: review,
      owner_mismatch: !review && ownerMismatch,
      auth_strength: input.authStrength,
    })
    .select("id")
    .single();
  if (error || !evidence) throw error ?? new Error("evidence");

  if (!review && registry && breed) {
    const patch: Record<string, unknown> = {
      breed_source: "registry_confirmed",
      breed: breedLabel(breed),
      ownership_breed: breed,
      registry,
      registration_number: number,
    };
    if (!ownerMismatch) {
      patch.ownership_status = "registry_documented";
      patch.ownership_reviewed_at = now;
      patch.document_name = input.fields.recordedOwner || input.ownerName;
      patch.ownership_document_type = "registration";
    }
    const { error: horseError } = await supabase.from("owner_horses").update(patch).eq("id", input.horse.id);
    if (horseError) throw horseError;
    if (input.file) {
      await supabase.from("owner_horse_papers").insert({
        horse_id: input.horse.id,
        added_by: input.horse.owner_id,
        kind: "registration",
        label: `${registry} registration`,
        number: number.slice(0, 40),
        notes: "Registration certificate",
        file_path: input.file.path,
        file_name: input.file.name.slice(0, 120),
        file_type: input.file.type,
        file_size: input.file.size,
      });
    }
  }
  await supabase.from("care_activity").insert({
    horse_id: input.horse.id,
    actor_id: input.horse.owner_id,
    action: review ? "breed_review" : ownerMismatch ? "breed_owner_flag" : "breed_confirmed",
    summary: reason.slice(0, 300),
  });
  return { confidence, review, applied: !review, ownerMismatch: !review && ownerMismatch, reason, evidenceId: evidence.id as string };
}

export type BreedConfirmStatus = "confirmed" | "in_review" | "no_match";

type BreedEvidence = { needs_review?: boolean | null; matched_at?: string | null; owner_mismatch?: boolean | null };

/** The label the profile shows after a reload. Confirmed wins. An open review stays in review. */
export function breedConfirmState(breed: string | null | undefined, source: string | null | undefined, evidence?: BreedEvidence | null) {
  const flags = breedFlags(breed, source);
  if (flags.breedConfirmed) {
    return {
      ...flags,
      breedConfirmStatus: "confirmed" as BreedConfirmStatus,
      breedConfirmReason: evidence?.owner_mismatch
        ? "The name on the certificate does not match the Stayblz owner, so ownership is unchanged."
        : null,
    };
  }
  if (evidence?.needs_review && !evidence.matched_at) {
    return { ...flags, breedConfirmStatus: "in_review" as BreedConfirmStatus, breedConfirmReason: null };
  }
  if (evidence && !evidence.matched_at && evidence.needs_review === false) {
    return { ...flags, breedConfirmStatus: "no_match" as BreedConfirmStatus, breedConfirmReason: "The certificate did not match this horse." };
  }
  return { ...flags, breedConfirmStatus: null, breedConfirmReason: null };
}

/** Newest registry evidence for each horse. The profile uses it to keep the breed label. */
export async function latestBreedEvidence(horseIds: string[]) {
  const map = new Map<string, BreedEvidence>();
  if (!horseIds.length || !featureOn("breedConfirmation")) return map;
  const { data, error } = await supabase
    .from("registry_evidence")
    .select("owner_horse_id,needs_review,matched_at,owner_mismatch,created_at")
    .in("owner_horse_id", horseIds);
  if (error) throw error;
  const rows = [...(data ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  for (const row of rows) {
    const id = row.owner_horse_id as string | null;
    if (!id || map.has(id)) continue;
    map.set(id, row);
  }
  return map;
}

export function forwardingAddress(token: string) {
  const domain = (process.env.REGISTRY_INBOUND_DOMAIN || "stayblz-app.com").trim().replace(/^@/, "");
  return `reg-${token}@${domain}`;
}

const STRONG_DOMAIN = /(?:^|@)(?:aqha\.org|registry\.jockeyclub\.com|jockeyclub\.com)\b/i;

/** A direct forward counts only when the original sender's domain passed DKIM. */
export function inboundStrength(from: string, authenticationResults: string): "strong" | "unverified" {
  const auth = authenticationResults.toLowerCase();
  const domainOk = STRONG_DOMAIN.test(from);
  const dkim = /dkim=pass/.test(auth) && /header\.d=(?:aqha\.org|registry\.jockeyclub\.com|jockeyclub\.com)/.test(auth);
  return domainOk && dkim ? "strong" : "unverified";
}

export function tokenFromAddress(address: string) {
  const match = /reg-([0-9a-f]{32})@/i.exec(address);
  return match?.[1]?.toLowerCase() ?? null;
}

export { normalizePersonName, type RegistryCode };
