import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { lookupOwnershipStatus } from "./verification";
import { loadW9Status } from "./w9";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

async function connectStatus(userId: string | null) {
  if (!userId) {
    return { userId: null, connectStatus: "not_configured", w9Status: "not_started", stripeAccountId: null };
  }
  const { data, error } = await supabase
    .from("challenge_connect_accounts")
    .select("stripe_account_id,connect_status,w9_status")
    .eq("user_id", userId)
    .maybeSingle();
  throwIfMissing(error);
  return {
    userId,
    connectStatus: data?.connect_status ?? "not_configured",
    w9Status: data?.w9_status ?? "not_started",
    stripeAccountId: data?.stripe_account_id ?? null,
  };
}

export async function loadPayoutLedger(userId: string, quarterId?: string, horseId?: string) {
  const config = await loadChallengeConfig();
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  let query = supabase
    .from("challenge_quarterly_payouts")
    .select("id,quarter_id,division,horse_id,rank,purse_weight_pct,total_award,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status")
    .eq("quarter_id", quarter)
    .limit(200);
  if (horseId) query = query.eq("horse_id", horseId);
  const { data: payouts, error } = await query;
  throwIfMissing(error);

  const horseIds = [...new Set((payouts ?? []).map((row) => row.horse_id))];
  const { data: horses, error: horseError } = horseIds.length
    ? await supabase.from("owner_horses").select("id,name,owner_id").in("id", horseIds).limit(200)
    : { data: [], error: null };
  throwIfMissing(horseError);
  const { data: nominations, error: nomError } = horseIds.length
    ? await supabase.from("challenge_nominations").select("horse_id,sire_slot_id,breeder_user_id").in("horse_id", horseIds).limit(200)
    : { data: [], error: null };
  throwIfMissing(nomError);
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: slots, error: slotError } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,owner_user_id,stallion_name").in("id", slotIds).limit(200)
    : { data: [], error: null };
  throwIfMissing(slotError);

  const horseById = new Map((horses ?? []).map((row) => [row.id, row]));
  const nomByHorse = new Map((nominations ?? []).map((row) => [row.horse_id, row]));
  const slotById = new Map((slots ?? []).map((row) => [row.id, row]));

  const rows = [];
  for (const payout of payouts ?? []) {
    const horse = horseById.get(payout.horse_id);
    const nomination = nomByHorse.get(payout.horse_id);
    const slot = nomination ? slotById.get(nomination.sire_slot_id) : null;
    const ownerId = horse?.owner_id ?? null;
    const breederId = nomination?.breeder_user_id ?? null;
    const stallionOwnerId = slot?.owner_user_id ?? null;
    const involved = [ownerId, breederId, stallionOwnerId].includes(userId);
    if (!involved && horseId !== payout.horse_id) continue;
    if (!involved) continue;
    const disbursed = payout.payout_status === "disbursed";
    const stallionSlotId = nomination?.sire_slot_id ?? null;
    const stakeholder = async (role: string, amount: number, stakeholderUserId: string | null) => {
      const ownershipStatus = await lookupOwnershipStatus({
        userId: stakeholderUserId,
        stakeholder: role,
        horseId: payout.horse_id,
        stallionSlotId,
      });
      const connect = await connectStatus(stakeholderUserId);
      const w9Status = await loadW9Status(stakeholderUserId);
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
      division: payout.division,
      horseId: payout.horse_id,
      horseName: horse?.name ?? "",
      rank: payout.rank,
      totalAward: Number(payout.total_award),
      projectedAmount: Number(payout.total_award),
      disbursedAmount: disbursed ? Number(payout.total_award) : 0,
      payoutStatus: payout.payout_status,
      stakeholders: [
        await stakeholder("owner", Number(payout.owner_share), ownerId),
        await stakeholder("breeder", Number(payout.breeder_share), breederId),
        await stakeholder("stallion", Number(payout.stallion_share), stallionOwnerId),
        await stakeholder("trainer", Number(payout.trainer_share), null),
        await stakeholder("jockey", Number(payout.jockey_share), null),
      ],
    });
  }
  return { quarter, horses: rows };
}
