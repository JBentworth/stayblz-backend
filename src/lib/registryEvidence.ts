import { supabase } from "./supabase";
import { notify } from "./notify";
import { parseRegistryMessage } from "./registryParsers";
import {
  CareInputError,
  MATCH_THRESHOLD,
  OWNERSHIP_DISCLAIMER,
  breedCode,
  breedLabel,
  normalizePersonName,
  normalizeRegistration,
  normalizeRegistry,
  registryMatchesBreed,
  type RegistryCode,
  type RegistryEvent,
} from "./careNetwork";
import { evidenceRecordConfidence } from "./evidenceConfidence";

export { OWNERSHIP_DISCLAIMER };

const OPEN_CLAIM = ["claim_pending", "held"];
const AUTO_SOURCES = new Set(["registry_email", "registry_feed"]);

export type EvidenceInput = {
  registry: RegistryCode;
  registrationNumber: string;
  ownerNameOnRecord: string;
  event: RegistryEvent;
  source: "staff_review" | "registry_email" | "registry_feed";
  rawReference: string;
  parsed: Record<string, unknown>;
  reviewer: string | null;
};

function personName(row: { first_name?: string | null; last_name?: string | null } | null | undefined) {
  return `${row?.first_name ?? ""} ${row?.last_name ?? ""}`.replace(/\s+/g, " ").trim();
}

function documentType(event: RegistryEvent, registry: RegistryCode) {
  if (event === "transfer") return registry === "JC" ? "jc_transfer" : "aqha_transfer";
  if (event === "ownership_confirmation") return "ownership_confirmation";
  return "registration";
}

async function log(horseId: string, actorId: string | null, action: string, summary: string) {
  await supabase.from("care_activity").insert({
    horse_id: horseId,
    actor_id: actorId,
    action,
    summary: summary.slice(0, 300),
  });
}

/** How sure this filing is about one claimant. 1 is an exact registry, number, and name match. */
export function matchConfidence(input: {
  registry: RegistryCode;
  registrationNumber: string;
  ownerName: string;
  breed: "thoroughbred" | "quarter_horse";
  claimNumber: string;
  claimantName: string;
}) {
  if (!registryMatchesBreed(input.breed, input.registry)) return 0;
  const numberOk = normalizeRegistration(input.registrationNumber) === normalizeRegistration(input.claimNumber) && normalizeRegistration(input.claimNumber) !== "";
  const nameOk = normalizePersonName(input.ownerName) === normalizePersonName(input.claimantName) && normalizePersonName(input.claimantName) !== "";
  if (numberOk && nameOk) return 1;
  if (numberOk || nameOk) return 0.5;
  return 0;
}

async function rejectSiblings(matchKey: string, keepId: string, note: string) {
  const { data: others } = await supabase.from("care_claims").select("id,horse_id").eq("match_key", matchKey).neq("id", keepId).in("status", OPEN_CLAIM);
  if (!others?.length) return;
  const now = new Date().toISOString();
  await supabase.from("care_claims").update({ status: "rejected", decided_at: now, decision_note: note }).in("id", others.map((row) => row.id));
  await supabase.from("owner_horses").update({ ownership_status: "rejected" }).in("id", [...new Set(others.map((row) => row.horse_id))]);
}

/** Copy a matched filing onto the horse. The status is derived from the evidence row. */
export async function applyDocumentedEvidence(evidenceId: string, horseId: string, reviewer: string | null) {
  const { data: evidence, error } = await supabase.from("registry_evidence").select("*").eq("id", evidenceId).maybeSingle();
  if (error || !evidence) throw error ?? new Error("missing evidence");
  if (Number(evidence.match_confidence) < MATCH_THRESHOLD) return false;
  const breed = evidence.registry === "JC" ? "thoroughbred" : "quarter_horse";
  const now = new Date().toISOString();
  const { error: horseError } = await supabase
    .from("owner_horses")
    .update({
      ownership_status: "registry_documented",
      ownership_breed: breed,
      breed: breedLabel(breed),
      registry: evidence.registry,
      registration_number: evidence.registration_number,
      document_name: evidence.owner_name_on_record,
      ownership_document_type: documentType(evidence.event, evidence.registry),
      ownership_reviewed_by: reviewer,
      ownership_reviewed_at: now,
    })
    .eq("id", horseId);
  if (horseError) throw horseError;
  if (evidence.claim_id) {
    await supabase
      .from("care_claims")
      .update({
        status: "registry_documented",
        document_type: documentType(evidence.event, evidence.registry),
        registry: evidence.registry,
        registration_number: evidence.registration_number,
        document_name: evidence.owner_name_on_record,
        decided_by: reviewer,
        decided_at: now,
      })
      .eq("id", evidence.claim_id);
    const { data: claim } = await supabase.from("care_claims").select("match_key,claimant_id").eq("id", evidence.claim_id).maybeSingle();
    if (claim?.match_key) await rejectSiblings(claim.match_key, evidence.claim_id, "A registry filing matched another claim.");
    if (claim?.claimant_id) {
      notify({
        kind: "care",
        to: [claim.claimant_id],
        actor: reviewer,
        title: "Registry filing matched",
        body: "A Jockey Club or AQHA record matches this horse. Stayblz does not establish legal ownership.",
        link: `/community/horses/${horseId}`,
        ref: `care-evidence:${evidenceId}`,
      });
    }
  }
  await log(horseId, reviewer, "registry_matched", `${evidence.registry} ${evidence.event} matched ${evidence.owner_name_on_record}`);
  return true;
}

async function scoreClaims(evidence: EvidenceInput) {
  const { data: claims, error } = await supabase
    .from("care_claims")
    .select("id,horse_id,claimant_id,breed,registration_number,match_key,status")
    .in("status", OPEN_CLAIM)
    .limit(200);
  if (error) throw error;
  const ids = [...new Set((claims ?? []).map((row) => row.claimant_id as string))];
  const { data: accounts } = ids.length
    ? await supabase.from("accounts").select("id,first_name,last_name").in("id", ids)
    : { data: [] };
  const names = new Map((accounts ?? []).map((row) => [row.id as string, personName(row)]));
  return (claims ?? []).map((claim) => ({
    claim,
    confidence: matchConfidence({
      registry: evidence.registry,
      registrationNumber: evidence.registrationNumber,
      ownerName: evidence.ownerNameOnRecord,
      breed: claim.breed,
      claimNumber: claim.registration_number,
      claimantName: names.get(claim.claimant_id) ?? "",
    }),
  }));
}

async function autoDocument(evidenceId: string, evidence: EvidenceInput) {
  if (!AUTO_SOURCES.has(evidence.source) || evidence.event === "transfer") return "queued" as const;
  const scored = await scoreClaims(evidence);
  const exact = scored.filter((row) => row.confidence >= MATCH_THRESHOLD);
  const sameNumber = scored.filter(
    (row) => normalizeRegistration(row.claim.registration_number) === normalizeRegistration(evidence.registrationNumber) && row.claim.registration_number,
  );
  if (exact.length !== 1 || sameNumber.length !== 1) {
    if (sameNumber.length > 1) {
      const ids = sameNumber.map((row) => row.claim.id as string);
      const horses = [...new Set(sameNumber.map((row) => row.claim.horse_id as string))];
      await supabase.from("care_claims").update({ status: "held" }).in("id", ids);
      await supabase.from("owner_horses").update({ ownership_status: "held" }).in("id", horses);
    }
    return "queued" as const;
  }
  const claim = exact[0].claim;
  const now = new Date().toISOString();
  await supabase
    .from("registry_evidence")
    .update({ owner_horse_id: claim.horse_id, claim_id: claim.id, match_confidence: 1, matched_at: now })
    .eq("id", evidenceId);
  await applyDocumentedEvidence(evidenceId, claim.horse_id, null);
  return "documented" as const;
}

export async function maybeAutoApproveTransfer(transferId: string) {
  const { data: transfer, error } = await supabase.from("ownership_transfers").select("*").eq("id", transferId).maybeSingle();
  if (error || !transfer || transfer.status !== "both_confirmed") return false;
  if (!transfer.registration_number || !transfer.registry) return false;
  const { data: horse } = await supabase.from("owner_horses").select("id,breed,ownership_breed").eq("id", transfer.horse_id).maybeSingle();
  const breed = breedCode(horse?.ownership_breed) ?? breedCode(horse?.breed);
  if (!breed || !registryMatchesBreed(breed, transfer.registry)) return false;
  const { data: buyer } = await supabase.from("accounts").select("first_name,last_name").eq("id", transfer.buyer_id).maybeSingle();
  const { data: rows, error: evidenceError } = await supabase
    .from("registry_evidence")
    .select("*")
    .eq("event", "transfer")
    .in("source", ["registry_email", "registry_feed"])
    .eq("registry", transfer.registry)
    .is("matched_at", null)
    .limit(50);
  if (evidenceError) throw evidenceError;
  const hit = (rows ?? []).find((row) => {
    return (
      matchConfidence({
        registry: row.registry,
        registrationNumber: row.registration_number,
        ownerName: row.owner_name_on_record,
        breed,
        claimNumber: transfer.registration_number,
        claimantName: personName(buyer),
      }) >= MATCH_THRESHOLD
    );
  });
  if (!hit) return false;
  const now = new Date().toISOString();
  const holdUntil = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
  await supabase.from("registry_evidence").update({
    owner_horse_id: transfer.horse_id,
    transfer_id: transfer.id,
    match_confidence: 1,
    matched_at: now,
  }).eq("id", hit.id);
  await supabase.from("ownership_transfers").update({
    status: "staff_approved",
    approved_at: now,
    hold_until: holdUntil,
  }).eq("id", transfer.id).eq("status", "both_confirmed");
  await log(transfer.horse_id, null, "transfer_auto_approved", "Registry transfer filing matched the buyer. The 72-hour hold has started.");
  notify({
    kind: "care",
    to: [transfer.seller_id, transfer.buyer_id],
    title: "Transfer hold started",
    body: "A registry transfer matches the buyer. Either of you can dispute it during the next 72 hours.",
    link: `/community/horses/${transfer.horse_id}`,
    ref: `care-transfer-hold:${transfer.id}`,
  });
  return true;
}

export async function insertEvidence(input: EvidenceInput, confidence: number) {
  const { data, error } = await supabase
    .from("registry_evidence")
    .insert({
      registry: input.registry,
      registration_number: input.registrationNumber,
      owner_name_on_record: input.ownerNameOnRecord,
      event: input.event,
      source: input.source,
      raw_reference: input.rawReference,
      parsed: input.parsed,
      match_confidence: confidence,
      reviewer: input.reviewer,
    })
    .select("id,registry,registration_number,owner_name_on_record,event,source,match_confidence,matched_at,owner_horse_id")
    .single();
  if (error || !data) throw error ?? new Error("evidence");
  return data;
}

export function evidenceView(row: any) {
  return {
    id: row.id as string,
    registry: row.registry as string,
    registrationNumber: row.registration_number as string,
    ownerNameOnRecord: row.owner_name_on_record as string,
    event: row.event as string,
    source: row.source as string,
    matchConfidence: evidenceRecordConfidence(row),
    matchedAt: (row.matched_at as string | null) ?? null,
    ownerHorseId: (row.owner_horse_id as string | null) ?? null,
  };
}

/** Store a registry email or feed notice and match it. Staff review is the fallback. */
export async function ingestRegistryEvidence(body: Record<string, unknown>) {
  const source = body.source;
  if (source !== "registry_email" && source !== "registry_feed") throw new CareInputError("Choose a registry email or a registry feed.");
  let registry: RegistryCode | null = null;
  let registrationNumber = "";
  let ownerNameOnRecord = "";
  let event: RegistryEvent | null = null;
  let parsed: Record<string, unknown> = {};
  if (source === "registry_email") {
    if (typeof body.raw !== "string" || !body.raw.trim()) throw new CareInputError("Paste the registry message.");
    const notice = parseRegistryMessage(body.raw);
    if (!notice) throw new CareInputError("That message is not a Jockey Club or AQHA confirmation this server can read yet.");
    registry = notice.registry;
    registrationNumber = notice.registrationNumber;
    ownerNameOnRecord = notice.ownerNameOnRecord;
    event = notice.event;
    parsed = notice.fields;
  } else {
    registry = normalizeRegistry(body.registry);
    registrationNumber = typeof body.registrationNumber === "string" ? normalizeRegistration(body.registrationNumber).slice(0, 40) : "";
    ownerNameOnRecord = typeof body.ownerNameOnRecord === "string" ? body.ownerNameOnRecord.trim().slice(0, 120) : "";
    const rawEvent = typeof body.event === "string" ? body.event : "";
    event = rawEvent === "registration" || rawEvent === "transfer" || rawEvent === "ownership_confirmation" ? rawEvent : null;
    parsed = body.parsed && typeof body.parsed === "object" ? (body.parsed as Record<string, unknown>) : {};
    if (!registry || !registrationNumber || !ownerNameOnRecord || !event) throw new CareInputError("Enter the registry, registration number, owner name, and event.");
  }
  const rawReference = typeof body.messageId === "string" ? body.messageId.trim().slice(0, 200) : "";
  const input: EvidenceInput = { registry, registrationNumber, ownerNameOnRecord, event, source, rawReference, parsed, reviewer: null };
  const scored = event === "transfer" ? await scoreClaims(input) : await scoreClaims(input);
  const matched = scored.reduce((max, row) => Math.max(max, row.confidence), 0);
  const complete = input.registry && input.registrationNumber && input.ownerNameOnRecord ? 0.7 : input.registry && input.registrationNumber ? 0.5 : 0;
  const best = Math.max(matched, complete);
  const row = await insertEvidence(input, best);
  const outcome = event === "transfer" ? await autoApproveFromEvidence(row.id, input) : await autoDocument(row.id, input);
  const { data: fresh } = await supabase.from("registry_evidence").select("id,registry,registration_number,owner_name_on_record,event,source,match_confidence,matched_at,owner_horse_id").eq("id", row.id).maybeSingle();
  return { evidence: evidenceView(fresh ?? row), outcome, disclaimer: OWNERSHIP_DISCLAIMER };
}

async function autoApproveFromEvidence(evidenceId: string, evidence: EvidenceInput) {
  if (evidence.event !== "transfer") return "queued" as const;
  const { data: transfers, error } = await supabase.from("ownership_transfers").select("id").eq("status", "both_confirmed").eq("registry", evidence.registry).limit(50);
  if (error) throw error;
  const hits: string[] = [];
  for (const transfer of transfers ?? []) {
    const before = transfer.id as string;
    const approved = await maybeAutoApproveTransfer(before);
    if (approved) hits.push(before);
  }
  if (hits.length === 1) {
    await supabase.from("registry_evidence").update({ transfer_id: hits[0] }).eq("id", evidenceId);
    return "transfer_hold" as const;
  }
  return "queued" as const;
}

/** Staff fallback: a claim documents a horse only when its filing becomes evidence. */
export async function documentClaimAsEvidence(claim: any, reviewer: string, fileReference: string) {
  const registry = normalizeRegistry(claim.registry);
  const breed = claim.breed as "thoroughbred" | "quarter_horse";
  const filing = claim.evidence === "registration" || claim.evidence === "jc_transfer" || claim.evidence === "aqha_transfer";
  if (!filing || !claim.file_path || !registry || !registryMatchesBreed(breed, registry) || !claim.registration_number || !claim.document_name)
    return null;
  const event: RegistryEvent = claim.evidence === "registration" ? "registration" : "transfer";
  const { data: account } = await supabase.from("accounts").select("first_name,last_name").eq("id", claim.claimant_id).maybeSingle();
  const confidence = matchConfidence({
    registry,
    registrationNumber: claim.registration_number,
    ownerName: claim.document_name,
    breed,
    claimNumber: claim.registration_number,
    claimantName: personName(account),
  });
  // Staff matched the document. The name on the document is the name they accepted.
  // Automatic ingest still requires the account name. Staff review records their own match.
  const staffConfidence = registry && claim.registration_number && claim.document_name ? 1 : confidence;
  if (staffConfidence < MATCH_THRESHOLD) return null;
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("registry_evidence")
    .insert({
      owner_horse_id: claim.horse_id,
      claim_id: claim.id,
      registry,
      registration_number: claim.registration_number,
      owner_name_on_record: claim.document_name,
      event,
      source: "staff_review",
      raw_reference: fileReference.slice(0, 200),
      parsed: { evidence: claim.evidence },
      match_confidence: 1,
      matched_at: now,
      reviewer,
    })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("evidence");
  await applyDocumentedEvidence(data.id, claim.horse_id, reviewer);
  return data.id as string;
}
