import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { utahToday } from "../appTime";
import { ChallengeUnavailable, loadChallengeConfig, roundMoney } from "./config";
import {
  breedColumnMissing,
  breedMatches,
  normalizeStoredBreed,
  selectWithBreedFallback,
  type ChallengeBreed,
} from "./breed";
import { poolFromInflows } from "./payouts";
import { quarterBounds } from "./quarters";
import { frontendWaveId } from "./slots";
import { foundingSlotsRemaining, stallionAnnualFee, waveTierForSlot, type WaveTier } from "./waves";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function asDate(value: unknown): string | null {
  const text = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function addDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function addYears(isoDate: string, years: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return date.toISOString().slice(0, 10);
}

function displayName(row: { first_name?: string | null; last_name?: string | null } | undefined): string | null {
  if (!row) return null;
  const name = `${row.first_name ?? ""} ${row.last_name ?? ""}`.trim();
  return name || null;
}

type SlotRow = {
  id: string;
  slot_number: number;
  stallion_name: string;
  equibase_sire_id: string;
  owner_user_id: string | null;
  status: string;
  enrollment_year: number | null;
  annual_fee_paid: boolean | null;
  created_at: string | null;
  breed: ChallengeBreed;
  wave_tier?: string | null;
  is_founding_slot?: boolean | null;
  locked_renewal_fee?: number | string | null;
  mares_bred_per_year?: number | null;
};

type NominationRow = {
  id: string;
  horse_id: string;
  sire_slot_id: string;
  dam_name: string;
  foal_year: number;
  age_category: string;
  status: string;
  nomination_fee_paid: boolean | null;
  qtr_sustaining_paid: boolean | null;
  sustaining_paid_on: string | null;
  active_quarter: string | null;
  breed: ChallengeBreed;
};

type LedgerRow = {
  amount: number | string;
  quarter_id: string;
  stallion_slot_id: string | null;
  nomination_id: string | null;
  breed?: string | null;
};

type WaitlistRow = {
  id: string;
  stallion_name: string;
  equibase_sire_id: string;
  status: string;
  breed?: string | null;
};

const SLOT_COLUMNS =
  "id,slot_number,stallion_name,equibase_sire_id,owner_user_id,status,enrollment_year,annual_fee_paid,created_at,breed,wave_tier,is_founding_slot,locked_renewal_fee,mares_bred_per_year";
const SLOT_COLUMNS_BREED =
  "id,slot_number,stallion_name,equibase_sire_id,owner_user_id,status,enrollment_year,annual_fee_paid,created_at,breed";
const SLOT_COLUMNS_BASE =
  "id,slot_number,stallion_name,equibase_sire_id,owner_user_id,status,enrollment_year,annual_fee_paid,created_at";

async function loadSlots(): Promise<SlotRow[]> {
  const withWave = await supabase.from("challenge_stallion_slots").select(SLOT_COLUMNS).order("slot_number").limit(5000);
  if (!withWave.error) {
    return ((withWave.data ?? []) as SlotRow[]).map((row) => ({ ...row, breed: normalizeStoredBreed(row.breed) }));
  }
  if (!breedColumnMissing(withWave.error) && withWave.error.code !== "42703" && withWave.error.code !== "PGRST204") {
    throwIfMissing(withWave.error);
    throw withWave.error;
  }
  return selectWithBreedFallback<Omit<SlotRow, "breed">>(
    "challenge_stallion_slots",
    SLOT_COLUMNS_BREED,
    SLOT_COLUMNS_BASE,
    (query) => query.order("slot_number"),
    5000,
  );
}

async function loadNominations(): Promise<NominationRow[]> {
  return selectWithBreedFallback<Omit<NominationRow, "breed">>(
    "challenge_nominations",
    "id,horse_id,sire_slot_id,dam_name,foal_year,age_category,status,nomination_fee_paid,qtr_sustaining_paid,sustaining_paid_on,active_quarter,breed",
    "id,horse_id,sire_slot_id,dam_name,foal_year,age_category,status,nomination_fee_paid,qtr_sustaining_paid,sustaining_paid_on,active_quarter",
    (query) => query,
    5000,
  );
}

async function loadLedger(slots: SlotRow[], nominations: NominationRow[]): Promise<Array<LedgerRow & { breed: ChallengeBreed }>> {
  const slotBreed = new Map(slots.map((slot) => [slot.id, slot.breed]));
  const nominationBreed = new Map(nominations.map((row) => [row.id, row.breed]));
  const withBreed = await supabase
    .from("challenge_fee_ledger")
    .select("amount,quarter_id,stallion_slot_id,nomination_id,breed")
    .limit(5000);
  if (!withBreed.error) {
    return ((withBreed.data ?? []) as LedgerRow[]).map((row) => ({
      ...row,
      breed: normalizeStoredBreed(
        row.breed ??
          (row.stallion_slot_id ? slotBreed.get(row.stallion_slot_id) : null) ??
          (row.nomination_id ? nominationBreed.get(row.nomination_id) : null),
      ),
    }));
  }
  if (!breedColumnMissing(withBreed.error)) {
    throwIfMissing(withBreed.error);
    throw withBreed.error;
  }
  const fallback = await supabase
    .from("challenge_fee_ledger")
    .select("amount,quarter_id,stallion_slot_id,nomination_id")
    .limit(5000);
  throwIfMissing(fallback.error);
  return ((fallback.data ?? []) as LedgerRow[]).map((row) => ({
    ...row,
    breed: normalizeStoredBreed(
      (row.stallion_slot_id ? slotBreed.get(row.stallion_slot_id) : null) ??
        (row.nomination_id ? nominationBreed.get(row.nomination_id) : null),
    ),
  }));
}

async function loadWaitlist(slots: SlotRow[], breed: ChallengeBreed): Promise<number> {
  const withBreed = await supabase
    .from("challenge_slot_waitlist")
    .select("id,stallion_name,equibase_sire_id,status,breed")
    .eq("status", "waiting")
    .limit(1000);
  if (!withBreed.error) {
    return ((withBreed.data ?? []) as WaitlistRow[]).filter((row) => breedMatches(row.breed, breed)).length;
  }
  if (!breedColumnMissing(withBreed.error)) {
    throwIfMissing(withBreed.error);
    throw withBreed.error;
  }
  const fallback = await supabase
    .from("challenge_slot_waitlist")
    .select("id,stallion_name,equibase_sire_id,status")
    .eq("status", "waiting")
    .limit(1000);
  throwIfMissing(fallback.error);
  const names = new Set(slots.filter((slot) => slot.breed === breed).map((slot) => slot.stallion_name.trim().toLowerCase()));
  const sires = new Set(slots.filter((slot) => slot.breed === breed).map((slot) => slot.equibase_sire_id.trim().toLowerCase()));
  return ((fallback.data ?? []) as WaitlistRow[]).filter((row) => {
    const name = row.stallion_name.trim().toLowerCase();
    const sire = row.equibase_sire_id.trim().toLowerCase();
    if (names.has(name) || sires.has(sire)) return true;
    return breed === "QH";
  }).length;
}

function renewalDateFor(slot: SlotRow): string | null {
  const created = asDate(slot.created_at);
  if (created) return addYears(created, 1);
  if (slot.enrollment_year) return `${slot.enrollment_year + 1}-01-01`;
  return null;
}

function slotPrice(slot: SlotRow, config: Awaited<ReturnType<typeof loadChallengeConfig>>): number {
  if (slot.locked_renewal_fee != null && Number.isFinite(Number(slot.locked_renewal_fee))) {
    return roundMoney(Number(slot.locked_renewal_fee));
  }
  return stallionAnnualFee(slot.slot_number, slot.mares_bred_per_year ?? 25, config);
}

function nominationPaymentStatus(row: NominationRow, today: string, quarterStart: string | null): "on_time" | "late" | "missing" {
  if (!row.nomination_fee_paid) return "missing";
  if (row.status === "late_buy_in") return "late";
  if (!row.qtr_sustaining_paid && quarterStart && today > quarterStart) return "late";
  return "on_time";
}

function slotPaymentStatus(slot: SlotRow, today: string): "on_time" | "late" | "missing" {
  if (slot.annual_fee_paid) return "on_time";
  if (slot.status === "grace_period") return "late";
  const renewal = renewalDateFor(slot);
  if (renewal && today > renewal) return "late";
  return "missing";
}

async function loadAccountNames(ids: string[]): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data, error } = await supabase.from("accounts").select("id,first_name,last_name").in("id", unique).limit(5000);
  throwIfMissing(error);
  return new Map((data ?? []).map((row) => [row.id as string, displayName(row)]));
}

async function loadHorseNames(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data, error } = await supabase.from("owner_horses").select("id,name").in("id", unique).limit(5000);
  throwIfMissing(error);
  return new Map((data ?? []).map((row) => [row.id as string, String(row.name ?? "")]));
}

export async function loadChallengeAdminOverview(breed: ChallengeBreed) {
  const config = await loadChallengeConfig();
  const today = utahToday();
  const bounds = quarterBounds(config.activeQuarter);
  const horizon = addDays(today, 60);
  const [slots, nominations] = await Promise.all([loadSlots(), loadNominations()]);
  const breedSlots = slots.filter((slot) => slot.breed === breed);
  const breedNominations = nominations.filter((row) => row.breed === breed);
  const filledSlots = breedSlots.filter((slot) => slot.status === "pending" || slot.status === "active" || slot.status === "grace_period");
  const foundingClaimed = filledSlots.filter((slot) => slot.is_founding_slot === true || slot.slot_number <= config.foundingWaveSlots).length;
  const ledger = (await loadLedger(slots, nominations)).filter((row) => row.breed === breed);
  const cashCollected = roundMoney(ledger.reduce((sum, row) => sum + asNumber(row.amount), 0));
  const { bonusPool, adminReserve } = poolFromInflows(cashCollected, config);
  const waitlistCount = await loadWaitlist(slots, breed);

  const foalMap = new Map<string, { crop: number; stage: string; count: number }>();
  for (const row of breedNominations) {
    const key = `${row.foal_year}:${row.age_category}`;
    const current = foalMap.get(key) ?? { crop: row.foal_year, stage: row.age_category, count: 0 };
    current.count += 1;
    foalMap.set(key, current);
  }

  const payments = { onTime: 0, late: 0, missing: 0 };
  for (const slot of filledSlots) {
    const status = slotPaymentStatus(slot, today);
    if (status === "on_time") payments.onTime += 1;
    else if (status === "late") payments.late += 1;
    else payments.missing += 1;
  }
  for (const row of breedNominations) {
    const status = nominationPaymentStatus(row, today, bounds?.start ?? null);
    if (status === "on_time") payments.onTime += 1;
    else if (status === "late") payments.late += 1;
    else payments.missing += 1;
  }

  const renewalsDueIn60Days = filledSlots.filter((slot) => {
    const renewal = renewalDateFor(slot);
    return !!renewal && renewal >= today && renewal <= horizon;
  }).length;

  const nextDeadlines = [
    bounds ? { kind: "quarter_end", date: bounds.end, label: `${config.activeQuarter} ends` } : null,
    bounds ? { kind: "sustaining_due", date: bounds.start, label: `${config.activeQuarter} sustaining fee` } : null,
    ...filledSlots
      .map((slot) => {
        const date = renewalDateFor(slot);
        return date ? { kind: "slot_renewal", date, label: `${slot.stallion_name} renewal` } : null;
      })
      .filter((item): item is { kind: string; date: string; label: string } => !!item && item.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 5),
  ].filter((item): item is { kind: string; date: string; label: string } => !!item);

  const syncRuns = await supabase
    .from("challenge_sync_runs")
    .select("source,race_date,fetched,matched,upserted,unmatched,created_at")
    .order("created_at", { ascending: false })
    .limit(200);
  throwIfMissing(syncRuns.error);
  const lastBySource = new Map<string, Record<string, unknown>>();
  for (const row of syncRuns.data ?? []) {
    const source = String(row.source ?? "unknown");
    if (!lastBySource.has(source)) lastBySource.set(source, row as Record<string, unknown>);
  }

  const participantIds = new Set<string>();
  for (const slot of breedSlots) if (slot.owner_user_id) participantIds.add(slot.owner_user_id);
  const horseIds = breedNominations.map((row) => row.horse_id);
  if (horseIds.length) {
    const horses = await supabase.from("owner_horses").select("id,owner_id").in("id", horseIds).limit(5000);
    throwIfMissing(horses.error);
    for (const horse of horses.data ?? []) if (horse.owner_id) participantIds.add(horse.owner_id);
  }

  const [w9, ownership, connect] = await Promise.all([
    supabase.from("challenge_w9_submissions").select("user_id,status").limit(5000),
    supabase.from("challenge_ownership_verifications").select("claimant_user_id,verification_status,horse_id,stallion_slot_id").limit(5000),
    supabase.from("challenge_connect_accounts").select("user_id,connect_status").limit(5000),
  ]);
  throwIfMissing(w9.error);
  throwIfMissing(ownership.error);
  throwIfMissing(connect.error);

  const w9Counts = { submitted: 0, verified: 0, rejected: 0, missing: 0 };
  const w9ByUser = new Map((w9.data ?? []).map((row) => [row.user_id as string, String(row.status)]));
  for (const userId of participantIds) {
    const status = w9ByUser.get(userId);
    if (status === "submitted" || status === "verified" || status === "rejected") w9Counts[status] += 1;
    else w9Counts.missing += 1;
  }

  const slotIds = new Set(breedSlots.map((slot) => slot.id));
  const horseIdSet = new Set(horseIds);
  const ownershipCounts = { pending: 0, verified: 0, rejected: 0 };
  for (const row of ownership.data ?? []) {
    const inBreed =
      (row.stallion_slot_id && slotIds.has(row.stallion_slot_id)) || (row.horse_id && horseIdSet.has(row.horse_id));
    if (!inBreed) continue;
    if (row.verification_status === "verified") ownershipCounts.verified += 1;
    else if (row.verification_status === "rejected") ownershipCounts.rejected += 1;
    else ownershipCounts.pending += 1;
  }

  const connectCounts = { notConfigured: 0, pending: 0, ready: 0, restricted: 0 };
  const connectByUser = new Map((connect.data ?? []).map((row) => [row.user_id as string, String(row.connect_status)]));
  for (const userId of participantIds) {
    const status = connectByUser.get(userId) ?? "not_configured";
    if (status === "ready") connectCounts.ready += 1;
    else if (status === "pending") connectCounts.pending += 1;
    else if (status === "restricted") connectCounts.restricted += 1;
    else connectCounts.notConfigured += 1;
  }

  return {
    breed,
    slots: {
      filled: filledSlots.length,
      cap: config.foundingWaveSlots,
      foundingRemaining: foundingSlotsRemaining(foundingClaimed, config.foundingWaveSlots),
      foundingCap: config.foundingWaveSlots,
      uncapped: true,
    },
    waitlistCount,
    renewalsDueIn60Days,
    foals: [...foalMap.values()].sort((a, b) => a.crop - b.crop || a.stage.localeCompare(b.stage)),
    payments,
    cashCollected,
    adminReserve,
    currentPool: bonusPool,
    nextDeadlines,
    syncHealth: [...lastBySource.entries()].map(([source, row]) => ({
      source,
      lastRunAt: row.created_at ?? null,
      raceDate: row.race_date ?? null,
      fetched: asNumber(row.fetched),
      matched: asNumber(row.matched),
      upserted: asNumber(row.upserted),
      unmatched: asNumber(row.unmatched),
    })),
    verification: {
      w9: w9Counts,
      ownership: ownershipCounts,
      connect: connectCounts,
    },
  };
}

export async function loadChallengeAdminSlots(breed: ChallengeBreed) {
  const config = await loadChallengeConfig();
  const slots = (await loadSlots()).filter((slot) => slot.breed === breed);
  const names = await loadAccountNames(slots.map((slot) => slot.owner_user_id ?? "").filter(Boolean));
  return {
    breed,
    slots: slots.map((slot) => {
      const waveTier = ((slot.wave_tier as WaveTier | undefined) ?? waveTierForSlot(slot.slot_number, config)) as WaveTier;
      return {
        slotId: slot.id,
        slotNumber: slot.slot_number,
        holder: {
          userId: slot.owner_user_id,
          name: slot.owner_user_id ? names.get(slot.owner_user_id) ?? null : null,
        },
        stallionName: slot.stallion_name,
        equibaseSireId: slot.equibase_sire_id,
        wave: frontendWaveId(waveTier),
        waveTier,
        price: slotPrice(slot, config),
        lockedRenewalFee: slot.locked_renewal_fee == null ? null : Number(slot.locked_renewal_fee),
        renewalDate: renewalDateFor(slot),
        status: slot.status,
        breed: slot.breed,
      };
    }),
  };
}

export async function loadChallengeAdminNominations(
  breed: ChallengeBreed,
  filters: { crop?: string; stage?: string; paymentStatus?: string; status?: string },
) {
  const config = await loadChallengeConfig();
  const today = utahToday();
  const bounds = quarterBounds(config.activeQuarter);
  const [slots, nominations] = await Promise.all([loadSlots(), loadNominations()]);
  const slotById = new Map(slots.map((slot) => [slot.id, slot]));
  const breedRows = nominations.filter((row) => row.breed === breed);
  const horseNames = await loadHorseNames(breedRows.map((row) => row.horse_id));
  const crop = filters.crop && /^\d{4}$/.test(filters.crop) ? Number(filters.crop) : null;
  const stage = filters.stage?.trim() || null;
  const paymentStatus = filters.paymentStatus?.trim() || null;
  const status = filters.status?.trim() || null;

  const rows = breedRows
    .map((row) => {
      const pay = nominationPaymentStatus(row, today, bounds?.start ?? null);
      const slot = slotById.get(row.sire_slot_id);
      return {
        nominationId: row.id,
        horseId: row.horse_id,
        horseName: horseNames.get(row.horse_id) ?? null,
        crop: row.foal_year,
        stage: row.age_category,
        paymentStatus: pay,
        nominationFeePaid: !!row.nomination_fee_paid,
        qtrSustainingPaid: !!row.qtr_sustaining_paid,
        status: row.status,
        breed: row.breed,
        sireSlotId: row.sire_slot_id,
        stallionName: slot?.stallion_name ?? null,
        damName: row.dam_name,
      };
    })
    .filter((row) => (crop == null ? true : row.crop === crop))
    .filter((row) => (stage ? row.stage === stage : true))
    .filter((row) => (paymentStatus ? row.paymentStatus === paymentStatus : true))
    .filter((row) => (status ? row.status === status : true));

  return {
    breed,
    filters: {
      crop: crop,
      stage,
      paymentStatus,
      status,
    },
    nominations: rows,
  };
}

export async function loadChallengeAdminAuditLog(input: { breed?: ChallengeBreed | null; page?: number; pageSize?: number }) {
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 50)));
  const { data, error } = await supabase
    .from("challenge_admin_audit_log")
    .select("id,actor_user_id,action,entity_type,entity_id,breed,before_json,after_json,created_at")
    .order("created_at", { ascending: false })
    .limit(1000);
  throwIfMissing(error);
  const filtered = (data ?? []).filter((row) => !input.breed || !row.breed || row.breed === input.breed);
  const from = (page - 1) * pageSize;
  return {
    breed: input.breed ?? null,
    page,
    pageSize,
    total: filtered.length,
    entries: filtered.slice(from, from + pageSize).map((row) => ({
      id: row.id,
      actorUserId: row.actor_user_id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      breed: row.breed,
      before: row.before_json,
      after: row.after_json,
      createdAt: row.created_at,
    })),
  };
}
