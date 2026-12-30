import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import type { OwnershipStatus } from "./types";
import { W9_STATUSES } from "./w9";
import { breedColumnMissing, normalizeStoredBreed, parseBreedFilter } from "./breed";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

type ConnectRow = {
  user_id: string;
  stripe_account_id: string | null;
  connect_status: string | null;
  w9_status: string | null;
};

type VerificationLite = {
  claimant_user_id: string;
  verification_status: string;
  role: string;
  horse_id: string | null;
  stallion_slot_id: string | null;
  created_at: string;
};

function rolesForStakeholder(stakeholder: string): string[] {
  if (stakeholder === "owner") return ["owner"];
  if (stakeholder === "breeder") return ["breeder"];
  if (stakeholder === "stallion") return ["stallion_owner", "stallion_farm"];
  if (stakeholder === "trainer") return ["trainer"];
  if (stakeholder === "jockey") return ["jockey"];
  return [];
}

function ownershipFromRows(
  rows: VerificationLite[],
  input: { userId: string | null; stakeholder: string; horseId: string; stallionSlotId?: string | null },
): OwnershipStatus {
  if (!input.userId) return "unverified";
  const roles = rolesForStakeholder(input.stakeholder);
  if (!roles.length) return "unverified";
  const matches = rows
    .filter((row) => row.claimant_user_id === input.userId && roles.includes(row.role))
    .filter((row) => {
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

function connectFromRow(userId: string | null, row: ConnectRow | undefined) {
  if (!userId) {
    return { userId: null, connectStatus: "not_configured", w9Status: "not_started", stripeAccountId: null };
  }
  return {
    userId,
    connectStatus: row?.connect_status ?? "not_configured",
    w9Status: row?.w9_status ?? "not_started",
    stripeAccountId: row?.stripe_account_id ?? null,
  };
}

export async function loadPayoutLedger(userId: string, quarterId?: string, horseId?: string, breedQuery?: unknown) {
  const breedFilter = parseBreedFilter(breedQuery);
  if (!breedFilter) {
    throw Object.assign(new Error("breed must be QH, TB, or ALL."), { status: 400, code: "invalid_breed" });
  }
  const [config, owned, bred, ownedSlots] = await Promise.all([
    loadChallengeConfig(),
    supabase.from("owner_horses").select("id,name,owner_id").eq("owner_id", userId).limit(500),
    supabase.from("challenge_nominations").select("horse_id,sire_slot_id,breeder_user_id").eq("breeder_user_id", userId).limit(500),
    supabase.from("challenge_stallion_slots").select("id,owner_user_id,stallion_name").eq("owner_user_id", userId).limit(500),
  ]);
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  throwIfMissing(owned.error);
  throwIfMissing(bred.error);
  throwIfMissing(ownedSlots.error);

  const ownedSlotIds = new Set((ownedSlots.data ?? []).map((row) => row.id));
  const slotNominations = ownedSlotIds.size
    ? await supabase
        .from("challenge_nominations")
        .select("horse_id,sire_slot_id,breeder_user_id")
        .in("sire_slot_id", [...ownedSlotIds])
        .limit(500)
    : { data: [] as { horse_id: string; sire_slot_id: string; breeder_user_id: string | null }[], error: null };
  throwIfMissing(slotNominations.error);

  const involvedIds = [
    ...new Set(
      [
        ...(owned.data ?? []).map((row) => row.id),
        ...(bred.data ?? []).map((row) => row.horse_id),
        ...(slotNominations.data ?? []).map((row) => row.horse_id),
      ].filter((id) => !horseId || id === horseId),
    ),
  ];
  if (!involvedIds.length) return { quarter, breed: breedFilter, horses: [] };

  const payoutSelect =
    "id,quarter_id,division,horse_id,rank,purse_weight_pct,total_award,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status,breed";
  let payoutQuery = supabase
    .from("challenge_quarterly_payouts")
    .select(payoutSelect)
    .eq("quarter_id", quarter)
    .in("horse_id", involvedIds)
    .limit(200);
  if (breedFilter !== "ALL") payoutQuery = payoutQuery.eq("breed", breedFilter);
  const payoutsWithBreed = await payoutQuery;
  let payouts = payoutsWithBreed.data as Array<Record<string, unknown>> | null;
  if (payoutsWithBreed.error) {
    if (!breedColumnMissing(payoutsWithBreed.error)) throwIfMissing(payoutsWithBreed.error);
    if (breedFilter === "TB") payouts = [];
    else {
      const fallback = await supabase
        .from("challenge_quarterly_payouts")
        .select(
          "id,quarter_id,division,horse_id,rank,purse_weight_pct,total_award,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status",
        )
        .eq("quarter_id", quarter)
        .in("horse_id", involvedIds)
        .limit(200);
      throwIfMissing(fallback.error);
      payouts = (fallback.data ?? []).map((row) => ({ ...row, breed: "QH" }));
    }
  }

  const horseIds = [...new Set((payouts ?? []).map((row) => String(row.horse_id)))];
  const [{ data: horses, error: horseError }, nominationsResult] = await Promise.all([
    horseIds.length
      ? supabase.from("owner_horses").select("id,name,owner_id").in("id", horseIds).limit(200)
      : Promise.resolve({ data: [] as { id: string; name: string; owner_id: string }[], error: null }),
    horseIds.length
      ? supabase.from("challenge_nominations").select("horse_id,sire_slot_id,breeder_user_id,breed").in("horse_id", horseIds).limit(200)
      : Promise.resolve({ data: [] as { horse_id: string; sire_slot_id: string; breeder_user_id: string | null; breed?: string }[], error: null }),
  ]);
  throwIfMissing(horseError);
  let nominations = nominationsResult.data as Array<{ horse_id: string; sire_slot_id: string; breeder_user_id: string | null; breed?: string }> | null;
  if (nominationsResult.error) {
    if (!breedColumnMissing(nominationsResult.error)) throwIfMissing(nominationsResult.error);
    const fallback = horseIds.length
      ? await supabase.from("challenge_nominations").select("horse_id,sire_slot_id,breeder_user_id").in("horse_id", horseIds).limit(200)
      : { data: [] as { horse_id: string; sire_slot_id: string; breeder_user_id: string | null }[], error: null };
    throwIfMissing(fallback.error);
    nominations = (fallback.data ?? []).map((row) => ({ ...row, breed: "QH" }));
  }
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,owner_user_id,stallion_name").in("id", slotIds).limit(200)
    : { data: [], error: null };
  throwIfMissing(slotError);

  const horseById = new Map((horses ?? []).map((row) => [row.id, row]));
  const nomByHorse = new Map((nominations ?? []).map((row) => [row.horse_id, row]));
  const slotById = new Map((slots ?? []).map((row) => [row.id, row]));

  const involvedPayouts = (payouts ?? []).filter((payout) => {
    const horseId = String(payout.horse_id);
    const horse = horseById.get(horseId);
    const nomination = nomByHorse.get(horseId);
    const slot = nomination ? slotById.get(nomination.sire_slot_id) : null;
    const payoutBreed = normalizeStoredBreed(payout.breed ?? nomination?.breed);
    if (breedFilter !== "ALL" && payoutBreed !== breedFilter) return false;
    return [horse?.owner_id ?? null, nomination?.breeder_user_id ?? null, slot?.owner_user_id ?? null].includes(userId);
  });
  const stakeholderIds = [
    ...new Set(
      involvedPayouts.flatMap((payout) => {
        const horse = horseById.get(String(payout.horse_id));
        const nomination = nomByHorse.get(String(payout.horse_id));
        const slot = nomination ? slotById.get(nomination.sire_slot_id) : null;
        return [horse?.owner_id, nomination?.breeder_user_id, slot?.owner_user_id].filter((id): id is string => !!id);
      }),
    ),
  ];
  const involvedHorseIds = [...new Set(involvedPayouts.map((row) => String(row.horse_id)))];
  const involvedSlotIds = [
    ...new Set(involvedPayouts.map((row) => nomByHorse.get(String(row.horse_id))?.sire_slot_id).filter((id): id is string => !!id)),
  ];

  const [connectRows, w9Rows, verificationRows] = await Promise.all([
    stakeholderIds.length
      ? supabase.from("challenge_connect_accounts").select("user_id,stripe_account_id,connect_status,w9_status").in("user_id", stakeholderIds).limit(500)
      : Promise.resolve({ data: [] as ConnectRow[], error: null }),
    stakeholderIds.length
      ? supabase.from("challenge_w9_submissions").select("user_id,status").in("user_id", stakeholderIds).limit(500)
      : Promise.resolve({ data: [] as { user_id: string; status: string }[], error: null }),
    stakeholderIds.length
      ? supabase
          .from("challenge_ownership_verifications")
          .select("claimant_user_id,verification_status,role,horse_id,stallion_slot_id,created_at")
          .in("claimant_user_id", stakeholderIds)
          .order("created_at", { ascending: false })
          .limit(2000)
      : Promise.resolve({ data: [] as VerificationLite[], error: null }),
  ]);
  throwIfMissing(connectRows.error);
  throwIfMissing(w9Rows.error);
  throwIfMissing(verificationRows.error);

  const connectByUser = new Map((connectRows.data ?? []).map((row) => [row.user_id, row as ConnectRow]));
  const w9ByUser = new Map((w9Rows.data ?? []).map((row) => [row.user_id, row.status]));
  const verifications = ((verificationRows.data ?? []) as VerificationLite[]).filter(
    (row) =>
      (row.horse_id && involvedHorseIds.includes(row.horse_id)) ||
      (row.stallion_slot_id && involvedSlotIds.includes(row.stallion_slot_id)),
  );

  const w9StatusFor = (stakeholderUserId: string | null) => {
    if (!stakeholderUserId) return "not_started";
    const status = w9ByUser.get(stakeholderUserId);
    if (!status) return "not_started";
    return (W9_STATUSES as readonly string[]).includes(status) ? status : "not_started";
  };

  const rows = [];
  for (const payout of involvedPayouts) {
    const horse = horseById.get(String(payout.horse_id));
    const nomination = nomByHorse.get(String(payout.horse_id));
    const slot = nomination ? slotById.get(nomination.sire_slot_id) : null;
    const ownerId = horse?.owner_id ?? null;
    const breederId = nomination?.breeder_user_id ?? null;
    const stallionOwnerId = slot?.owner_user_id ?? null;
    const disbursed = payout.payout_status === "disbursed";
    const stallionSlotId = nomination?.sire_slot_id ?? null;
    const stakeholder = (role: string, amount: number, stakeholderUserId: string | null) => {
      const ownershipStatus = ownershipFromRows(verifications, {
        userId: stakeholderUserId,
        stakeholder: role,
        horseId: String(payout.horse_id),
        stallionSlotId,
      });
      const connect = connectFromRow(stakeholderUserId, stakeholderUserId ? connectByUser.get(stakeholderUserId) : undefined);
      const w9Status = w9StatusFor(stakeholderUserId);
      const payable = ownershipStatus === "verified" && w9Status === "verified" && connect.connectStatus === "ready";
      return {
        role,
        amount,
        projectedAmount: amount,
        disbursedAmount: disbursed && payable ? amount : 0,
        ownershipStatus,
        payoutHold:
          ownershipStatus === "verified"
            ? w9Status !== "verified"
              ? "pending_tax_form"
              : payable
                ? null
                : "awaiting_w9_or_connect"
            : stakeholderUserId
              ? "pending_verification"
              : "unassigned",
        ...connect,
        w9Status,
      };
    };
    rows.push({
      payoutId: payout.id,
      quarter: payout.quarter_id,
      breed: normalizeStoredBreed(payout.breed ?? nomination?.breed),
      division: payout.division,
      horseId: payout.horse_id,
      horseName: horse?.name ?? "",
      rank: payout.rank,
      totalAward: Number(payout.total_award),
      projectedAmount: Number(payout.total_award),
      disbursedAmount: disbursed ? Number(payout.total_award) : 0,
      payoutStatus: payout.payout_status,
      stakeholders: [
        stakeholder("owner", Number(payout.owner_share), ownerId),
        stakeholder("breeder", Number(payout.breeder_share), breederId),
        stakeholder("stallion", Number(payout.stallion_share), stallionOwnerId),
        stakeholder("trainer", Number(payout.trainer_share), null),
        stakeholder("jockey", Number(payout.jockey_share), null),
      ],
    });
  }
  return { quarter, breed: breedFilter, horses: rows };
}
