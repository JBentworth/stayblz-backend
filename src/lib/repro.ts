import { randomBytes } from "node:crypto";
import type { Response } from "express";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { isUuid } from "../middleware/stable";
import { IMAGE_TYPES } from "./communityStorage";
import { milestoneReminders, pregnancyDates, type MilestoneKind } from "./reproTiming";
import { inventoryPedigree } from "./horsePedigree";

export const REPRO_IMAGE_TYPES = IMAGE_TYPES;
export const MAX_ULTRASOUND_BYTES = 10 * 1024 * 1024;

export const BILLING_PRESETS = [
  { id: "palp_ultrasound", label: "Palpation / ultrasound", category: "breeding", unitCents: 7500, description: "Mare palpation and ultrasound" },
  { id: "deslorelin", label: "Deslorelin / hormone", category: "breeding", unitCents: 4500, description: "Deslorelin or ovulation hormone" },
  { id: "embryo_flush", label: "Embryo flush", category: "breeding", unitCents: 35000, description: "Donor embryo flush" },
  { id: "et_transfer", label: "Embryo transfer", category: "breeding", unitCents: 25000, description: "Embryo transfer to recipient" },
  { id: "recip_lease", label: "Recipient lease / board", category: "breeding", unitCents: 150000, description: "Recipient mare lease or board" },
  { id: "live_cover", label: "Chute / collection / live cover", category: "breeding", unitCents: 20000, description: "Collection, chute fee, or live cover" },
  { id: "foaling", label: "Foaling fee", category: "breeding", unitCents: 50000, description: "Foaling attendance" },
] as const;

export function missingSchema(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  res.status(503).json({
    error: "Reproduction records are not on this database yet.",
    code: "schema_pending",
    migrationPending: true,
  });
  return true;
}

export const SERVICE_MODES = ["in_house", "outsourced"] as const;
export type ServiceMode = (typeof SERVICE_MODES)[number];
export const ICSI_STATUSES = ["scheduled", "aspirated", "in_lab", "embryos_frozen", "transferred", "failed", "canceled"] as const;
export type IcsiStatus = (typeof ICSI_STATUSES)[number];

const HYBRID_COLUMNS = ["service_mode", "provider_name", "location_name", "billing_client_id", "clinic_name", "lab_name", "icsi_session_id"] as const;

/** True when 202612310006 is not on the database yet. Existing reproduction tables can still be read. */
export function hybridSchemaGap(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  if (["42P01", "PGRST205"].includes(code) && /repro_icsi_sessions/i.test(message)) return true;
  return (
    ["42703", "PGRST204"].includes(code) ||
    /column .*(service_mode|provider_name|location_name|billing_client_id|icsi_session_id|clinic_name).* does not exist|Could not find the ['"]?(service_mode|provider_name|location_name|billing_client_id|icsi_session_id|clinic_name)/i.test(
      message,
    )
  );
}

export function stripHybrid(row: Record<string, unknown>) {
  const next = { ...row };
  for (const key of HYBRID_COLUMNS) delete next[key];
  return next;
}

export function parseServiceMode(value: unknown, fallback: ServiceMode): ServiceMode | null {
  if (value === undefined || value === null || value === "") return fallback;
  return value === "in_house" || value === "outsourced" ? value : null;
}

export function nullableClip(value: unknown, max: number) {
  if (value == null || value === "") return null;
  const text = clip(value, max);
  return text || null;
}

export function hybridOut(row: Record<string, unknown>, fallback: ServiceMode = "in_house") {
  return {
    serviceMode: row.service_mode === "outsourced" ? "outsourced" : row.service_mode === "in_house" ? "in_house" : fallback,
    providerName: nullableClip(row.provider_name, 120),
    locationName: nullableClip(row.location_name, 120),
  };
}

export function hybridWrite(
  body: Record<string, unknown>,
  options: { partial?: boolean; defaultMode?: ServiceMode } = {},
): { error: string } | { row: Record<string, unknown> } {
  const row: Record<string, unknown> = {};
  const fallback = options.defaultMode ?? "in_house";
  if (!options.partial || body.serviceMode !== undefined) {
    const mode = parseServiceMode(body.serviceMode, fallback);
    if (!mode) return { error: "Choose in-house or outsourced." };
    row.service_mode = mode;
  }
  if (!options.partial || body.providerName !== undefined) row.provider_name = nullableClip(body.providerName, 120);
  if (!options.partial || body.locationName !== undefined) row.location_name = nullableClip(body.locationName, 120);
  return { row };
}

type WriteResult = { data: any; error: { code?: string; message?: string } | null };

/** Insert or update a reproduction row. If hybrid columns are missing, retry without them. */
export async function writeWithHybridFallback(
  run: (row: Record<string, unknown>) => PromiseLike<WriteResult>,
  row: Record<string, unknown>,
): Promise<WriteResult> {
  const first = await run(row);
  if (!first.error || !hybridSchemaGap(first.error)) return first;
  return run(stripHybrid(row));
}

export function unavailable(res: Response) {
  return res.status(503).json({ error: "Reproduction records are unavailable. Please try again later." });
}

export function bad(res: Response, error: string, code = "invalid_input") {
  return res.status(400).json({ error, code });
}

export function notFound(res: Response, what = "That record") {
  return res.status(404).json({ error: `${what} was not found.`, code: "not_found" });
}

export function clip(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
}

export function asUuid(value: unknown) {
  return isUuid(value) ? value : null;
}

export function asInt(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

export function asNum(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return null;
  return value;
}

export function asBool(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

export function asIso(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function asDay(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return value;
}

export function dayOut(value: unknown) {
  if (value == null || value === "") return null;
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
}

export function horseName(inventory: unknown) {
  const name = inventory && typeof inventory === "object" ? (inventory as { horseName?: unknown }).horseName : null;
  return typeof name === "string" && name.trim() ? name.trim() : "Horse";
}

export function horseOwnership(inventory: unknown) {
  const row = inventory && typeof inventory === "object" ? (inventory as Record<string, unknown>) : {};
  return {
    ownership: row.ownership === "client" ? "client" : "stable",
    clientName: row.ownership === "client" && typeof row.clientName === "string" ? row.clientName : "",
    clientUserId: row.ownership === "client" && isUuid(row.clientUserId) ? row.clientUserId : null,
    billingClientId: isUuid(row.billingClientId) ? row.billingClientId : null,
  };
}

export async function loadStableHorse(stableId: string, horseId: string) {
  const { data, error } = await supabase
    .from("member_horses")
    .select("id,stable_id,inventory,owner_horse_id,created_by")
    .eq("id", horseId)
    .eq("stable_id", stableId)
    .maybeSingle();
  return { data, error };
}

export async function resolveBillingClient(stableId: string, horseId: string, requested: string | null) {
  if (requested) {
    const { data } = await supabase.from("billing_clients").select("id,name,email,phone").eq("id", requested).eq("stable_id", stableId).maybeSingle();
    return data ?? null;
  }
  const { data: owners } = await supabase
    .from("billing_horse_owners")
    .select("client_id")
    .eq("stable_id", stableId)
    .eq("horse_id", horseId)
    .limit(1);
  const clientId = owners?.[0]?.client_id as string | undefined;
  if (!clientId) return null;
  const { data } = await supabase.from("billing_clients").select("id,name,email,phone").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return data ?? null;
}

export function newShareToken() {
  return randomBytes(24).toString("base64url");
}

export function shareIsActive(row: { revoked_at?: string | null; expires_at?: string | null }, now = Date.now()) {
  if (row.revoked_at) return false;
  if (row.expires_at && Date.parse(row.expires_at) <= now) return false;
  return true;
}

export async function insertMilestones(input: {
  stableId: string;
  horseId: string;
  horseName: string;
  kind: MilestoneKind;
  at: Date;
  cycleId?: string | null;
  pregnancyId?: string | null;
  userId?: string | null;
}) {
  const rows = milestoneReminders(input.kind, input.at, input.horseName).map((item) => ({
    stable_id: input.stableId,
    member_horse_id: input.horseId,
    cycle_id: input.cycleId ?? null,
    pregnancy_id: input.pregnancyId ?? null,
    reminder_type: item.reminderType,
    title: item.title,
    due_at: item.dueAt,
    notes: item.notes,
    created_by: input.userId ?? null,
  }));
  if (!rows.length) return;
  await supabase.from("repro_reminders").insert(rows);
}

export async function ensurePregnancy(input: {
  stableId: string;
  carryingHorseId: string;
  donorHorseId?: string | null;
  stallionId?: string | null;
  stallionName?: string;
  cycleId?: string | null;
  embryoTransferId?: string | null;
  conceptionDate: string;
  userId?: string | null;
}) {
  const existing = await supabase
    .from("repro_pregnancies")
    .select("id")
    .eq("stable_id", input.stableId)
    .eq("carrying_horse_id", input.carryingHorseId)
    .in("status", ["in_foal", "foal_watch"])
    .maybeSingle();
  if (existing.data?.id) return existing.data.id as string;
  const dates = pregnancyDates(input.conceptionDate);
  const inserted = await supabase
    .from("repro_pregnancies")
    .insert({
      stable_id: input.stableId,
      carrying_horse_id: input.carryingHorseId,
      donor_horse_id: input.donorHorseId ?? null,
      stallion_id: input.stallionId ?? null,
      stallion_name: input.stallionName ?? "",
      cycle_id: input.cycleId ?? null,
      embryo_transfer_id: input.embryoTransferId ?? null,
      conception_date: input.conceptionDate,
      expected_foaling_date: dates.expectedFoalingDate,
      foal_watch_start_date: dates.foalWatchStartDate,
      created_by: input.userId ?? null,
    })
    .select("id")
    .single();
  return (inserted.data?.id as string | undefined) ?? null;
}

export function mareOut(row: Record<string, unknown>, horse?: Record<string, unknown> | null) {
  const inventory = horse?.inventory;
  const own = horseOwnership(inventory);
  return {
    id: row.id,
    memberHorseId: row.member_horse_id,
    horseName: horseName(inventory),
    ...inventoryPedigree(inventory),
    ownership: own.ownership,
    clientName: own.clientName,
    ownerHorseId: horse?.owner_horse_id ?? null,
    role: row.role,
    reproductiveStatus: row.reproductive_status,
    recipStatus: row.recip_status,
    recipSyncDate: dayOut(row.recip_sync_date),
    recipNotes: row.recip_notes,
    notes: row.notes,
    billingClientId: row.billing_client_id ?? own.billingClientId,
    ...hybridOut(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function cycleOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    memberHorseId: row.member_horse_id,
    seasonYear: row.season_year,
    cycleNumber: row.cycle_number,
    breedingMethod: row.breeding_method,
    stallionId: row.stallion_id,
    stallionName: row.stallion_name,
    stallionFarm: row.stallion_farm,
    stallionContact: row.stallion_contact,
    breedingDates: Array.isArray(row.breeding_dates) ? (row.breeding_dates as unknown[]).map((d) => dayOut(d)) : [],
    inductionAgent: row.induction_agent,
    inductionAt: row.induction_at,
    ovulationAt: row.ovulation_at,
    status: row.status,
    notes: row.notes,
    ...hybridOut(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function frozenEmbryoOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    ownership: row.ownership,
    billingClientId: row.billing_client_id,
    clientName: row.client_name,
    donorHorseId: row.donor_horse_id,
    donorMareName: row.donor_mare_name,
    stallionId: row.stallion_id,
    stallionName: row.stallion_name,
    origin: row.origin,
    grade: row.grade,
    stage: row.stage,
    sex: row.sex,
    freezeDate: dayOut(row.freeze_date),
    labName: row.lab_name,
    storageFacility: row.storage_facility,
    tankName: row.tank_name,
    canister: row.canister,
    caneCode: row.cane_code,
    strawId: row.straw_id,
    status: row.status,
    embryoTransferId: row.embryo_transfer_id,
    acquisitionCostCents: row.acquisition_cost_cents == null ? null : Number(row.acquisition_cost_cents),
    notes: row.notes,
    icsiSessionId: row.icsi_session_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function etOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    donorHorseId: row.donor_horse_id,
    cycleId: row.cycle_id,
    flushDate: dayOut(row.flush_date),
    embryoCount: row.embryo_count,
    embryoGrade: row.embryo_grade,
    embryoStage: row.embryo_stage,
    embryoSize: row.embryo_size,
    transferType: row.transfer_type,
    transferDate: dayOut(row.transfer_date),
    recipHorseId: row.recip_horse_id,
    outcome: row.outcome,
    notes: row.notes,
    billingChargeId: row.billing_charge_id,
    ...hybridOut(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function checkOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    memberHorseId: row.member_horse_id,
    cycleId: row.cycle_id,
    embryoTransferId: row.embryo_transfer_id,
    checkedAt: row.checked_at,
    checkedBy: row.checked_by,
    checkType: row.check_type,
    leftFollicleMm: row.left_follicle_mm == null ? null : Number(row.left_follicle_mm),
    rightFollicleMm: row.right_follicle_mm == null ? null : Number(row.right_follicle_mm),
    uterineEdemaGrade: row.uterine_edema_grade,
    cervixTone: row.cervix_tone,
    clPresent: row.cl_present,
    ovulationDetected: row.ovulation_detected,
    pregnancyStatus: row.pregnancy_status,
    gestationalDays: row.gestational_days,
    vesicleSizeMm: row.vesicle_size_mm == null ? null : Number(row.vesicle_size_mm),
    heartbeatDetected: row.heartbeat_detected,
    treatmentGiven: row.treatment_given,
    notes: row.notes,
    aiAnalysis: row.ai_analysis,
    billingChargeId: row.billing_charge_id,
    ...hybridOut(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function icsiSessionOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    donorMareId: row.donor_horse_id ?? null,
    donorName: row.donor_name,
    stallionName: row.stallion_name,
    aspirationDate: dayOut(row.aspiration_date),
    serviceMode: row.service_mode === "in_house" ? "in_house" : "outsourced",
    clinicName: nullableClip(row.clinic_name, 120),
    labName: nullableClip(row.lab_name, 120),
    oocytesCollected: row.oocytes_collected == null ? null : Number(row.oocytes_collected),
    oocytesMatured: row.oocytes_matured == null ? null : Number(row.oocytes_matured),
    cleavedCount: row.cleaved_count == null ? null : Number(row.cleaved_count),
    embryosProduced: row.embryos_produced == null ? null : Number(row.embryos_produced),
    status: row.status,
    ownership: row.ownership === "client" ? "client" : "stable",
    billingClientId: row.billing_client_id ?? null,
    notes: row.notes ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function reminderOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    memberHorseId: row.member_horse_id,
    cycleId: row.cycle_id,
    pregnancyId: row.pregnancy_id,
    reminderType: row.reminder_type,
    title: row.title,
    dueAt: row.due_at,
    status: row.status,
    notes: row.notes,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

export function pregnancyOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    carryingHorseId: row.carrying_horse_id,
    donorHorseId: row.donor_horse_id,
    stallionId: row.stallion_id,
    stallionName: row.stallion_name,
    cycleId: row.cycle_id,
    embryoTransferId: row.embryo_transfer_id,
    conceptionDate: dayOut(row.conception_date),
    expectedFoalingDate: dayOut(row.expected_foaling_date),
    foalWatchStartDate: dayOut(row.foal_watch_start_date),
    status: row.status,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function watchOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    pregnancyId: row.pregnancy_id,
    checkedAt: row.checked_at,
    checkedBy: row.checked_by,
    udderScore: row.udder_score,
    waxing: row.waxing,
    milkCalciumPpm: row.milk_calcium_ppm,
    milkPh: row.milk_ph == null ? null : Number(row.milk_ph),
    vulvaRelaxation: row.vulva_relaxation,
    tailheadRelaxation: row.tailhead_relaxation,
    temperatureF: row.temperature_f == null ? null : Number(row.temperature_f),
    alertLevel: row.alert_level,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

export function foalingOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    pregnancyId: row.pregnancy_id,
    foaledAt: row.foaled_at,
    presentation: row.presentation,
    assistanceNeeded: row.assistance_needed,
    foalSex: row.foal_sex,
    foalColor: row.foal_color,
    foalMarkings: row.foal_markings,
    birthWeightLbs: row.birth_weight_lbs == null ? null : Number(row.birth_weight_lbs),
    placentaPassedAt: row.placenta_passed_at,
    placentaIntact: row.placenta_intact,
    stoodAt: row.stood_at,
    nursedAt: row.nursed_at,
    iggLevel: row.igg_level == null ? null : Number(row.igg_level),
    vetNotes: row.vet_notes,
    billingChargeId: row.billing_charge_id,
    createdMemberHorseId: row.created_member_horse_id,
    createdOwnerHorseId: row.created_owner_horse_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mediaOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    checkId: row.check_id,
    memberHorseId: row.member_horse_id,
    fileName: row.file_name,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    url: `/api/workspace/reproduction/media/${row.id}`,
  };
}

export function shareOut(row: Record<string, unknown>) {
  const active = shareIsActive(row as { revoked_at?: string | null; expires_at?: string | null });
  return {
    id: row.id,
    memberHorseId: row.member_horse_id,
    billingClientId: row.billing_client_id,
    reportType: row.report_type,
    title: row.title,
    customNote: row.custom_note,
    includedCheckIds: row.included_check_ids ?? [],
    includedMediaIds: row.included_media_ids ?? [],
    pregnancyId: row.pregnancy_id,
    foalingRecordId: row.foaling_record_id,
    recipientName: row.recipient_name,
    recipientEmail: row.recipient_email,
    recipientPhone: row.recipient_phone,
    sentVia: row.sent_via,
    sentAt: row.sent_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    viewCount: row.view_count,
    active,
    sharePath: `/repro/share/${row.share_token}`,
    createdAt: row.created_at,
  };
}

export function clientCheckOut(row: Record<string, unknown>) {
  return {
    id: row.id,
    checkedAt: row.checked_at,
    checkType: row.check_type,
    leftFollicleMm: row.left_follicle_mm == null ? null : Number(row.left_follicle_mm),
    rightFollicleMm: row.right_follicle_mm == null ? null : Number(row.right_follicle_mm),
    uterineEdemaGrade: row.uterine_edema_grade,
    ovulationDetected: row.ovulation_detected,
    pregnancyStatus: row.pregnancy_status,
    gestationalDays: row.gestational_days,
    vesicleSizeMm: row.vesicle_size_mm == null ? null : Number(row.vesicle_size_mm),
    heartbeatDetected: row.heartbeat_detected,
    treatmentGiven: row.treatment_given,
  };
}
