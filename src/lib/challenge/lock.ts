import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig, roundMoney } from "./config";
import { persistProvisionalPayouts } from "./ranking";
import { quarterBounds } from "./quarters";
import { challengeStripe, challengeStripeLiveRefused, createChallengeTransfer } from "./stripe";
import { isOwnershipVerified } from "./verification";
import { isW9Verified } from "./w9";
import { breedColumnMissing, parseProgramBreed, type ChallengeBreed } from "./breed";

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export function provisionalUntil(startedAt: Date): Date {
  return new Date(startedAt.getTime() + WINDOW_MS);
}

export function buildDisbursementLines(payout: {
  id: string;
  horse_id: string;
  owner_share: number;
  breeder_share: number;
  stallion_share: number;
  trainer_share: number;
  jockey_share: number;
  ownerUserId: string | null;
  breederUserId: string | null;
  stallionUserId: string | null;
}) {
  return [
    { stakeholder: "owner" as const, amount: roundMoney(Number(payout.owner_share)), userId: payout.ownerUserId },
    { stakeholder: "breeder" as const, amount: roundMoney(Number(payout.breeder_share)), userId: payout.breederUserId },
    { stakeholder: "stallion" as const, amount: roundMoney(Number(payout.stallion_share)), userId: payout.stallionUserId },
    { stakeholder: "trainer" as const, amount: roundMoney(Number(payout.trainer_share)), userId: null },
    { stakeholder: "jockey" as const, amount: roundMoney(Number(payout.jockey_share)), userId: null },
  ].filter((line) => line.amount > 0);
}

async function loadLock(quarterId: string, breed: ChallengeBreed) {
  const withBreed = await supabase
    .from("challenge_quarter_locks")
    .select("*")
    .eq("quarter_id", quarterId)
    .eq("breed", breed)
    .maybeSingle();
  if (!withBreed.error) return withBreed.data;
  if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
  if (breed === "TB") return null;
  const fallback = await supabase.from("challenge_quarter_locks").select("*").eq("quarter_id", quarterId).maybeSingle();
  throwIfMissing(fallback.error);
  return fallback.data;
}

export async function lockAndDisburse(quarterId?: string, now = new Date(), breedInput?: unknown) {
  if (challengeStripeLiveRefused()) {
    return { error: "Supreme Q disbursement stays in Stripe test mode.", status: 503, code: "live_keys_refused" };
  }
  const breed = parseProgramBreed(breedInput);
  if (!breed) return { error: "breed must be QH or TB.", status: 400, code: "invalid_breed" };
  const config = await loadChallengeConfig();
  const quarter = quarterId && /^\d{4}-Q[1-4]$/.test(quarterId) ? quarterId : config.activeQuarter;
  const bounds = quarterBounds(quarter);
  let lock = await loadLock(quarter, breed);
  if (!lock || lock.status === "provisional") await persistProvisionalPayouts(quarter, breed);
  if (!lock) {
    const until = provisionalUntil(now);
    const row = {
      quarter_id: quarter,
      breed,
      status: "provisional",
      provisional_started_at: now.toISOString(),
      provisional_until: until.toISOString(),
    };
    const withBreed = await supabase.from("challenge_quarter_locks").insert(row);
    if (withBreed.error) {
      if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
      if (breed === "TB") {
        return { error: "Thoroughbred Challenge locks need the breed-program migration.", status: 503, code: "challenge_unavailable" };
      }
      const { breed: _breed, ...legacy } = row;
      const { error } = await supabase.from("challenge_quarter_locks").insert(legacy);
      throwIfMissing(error);
    }
    return {
      quarter,
      breed,
      phase: "provisional",
      provisionalUntil: until.toISOString(),
      quarterEndsOn: bounds?.end ?? null,
      transfers: [],
    };
  }

  if (lock.status === "disbursed") {
    let existingQuery = supabase
      .from("challenge_disbursements")
      .select("id,stakeholder,amount,status,stripe_transfer_id,user_id,horse_id")
      .eq("quarter_id", quarter)
      .limit(1000);
    const withBreed = await existingQuery.eq("breed", breed);
    let existing = withBreed.data;
    if (withBreed.error) {
      if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
      const fallback = await supabase
        .from("challenge_disbursements")
        .select("id,stakeholder,amount,status,stripe_transfer_id,user_id,horse_id")
        .eq("quarter_id", quarter)
        .limit(1000);
      throwIfMissing(fallback.error);
      existing = fallback.data;
    }
    return { quarter, breed, phase: "disbursed", transfers: existing ?? [], idempotent: true };
  }

  if (lock.status === "provisional" && now.getTime() < Date.parse(lock.provisional_until)) {
    return {
      quarter,
      breed,
      phase: "provisional",
      provisionalUntil: lock.provisional_until,
      transfers: [],
    };
  }

  if (lock.status === "provisional") {
    const lockedUpdate = await supabase
      .from("challenge_quarterly_payouts")
      .update({ payout_status: "locked" })
      .eq("quarter_id", quarter)
      .eq("payout_status", "provisional")
      .eq("breed", breed);
    if (lockedUpdate.error) {
      if (!breedColumnMissing(lockedUpdate.error)) throwIfMissing(lockedUpdate.error);
      const fallback = await supabase
        .from("challenge_quarterly_payouts")
        .update({ payout_status: "locked" })
        .eq("quarter_id", quarter)
        .eq("payout_status", "provisional");
      throwIfMissing(fallback.error);
    }
    const lockUpdate = await supabase
      .from("challenge_quarter_locks")
      .update({ status: "locked", locked_at: now.toISOString() })
      .eq("quarter_id", quarter)
      .eq("breed", breed);
    if (lockUpdate.error) {
      if (!breedColumnMissing(lockUpdate.error)) throwIfMissing(lockUpdate.error);
      const { error: lockError } = await supabase
        .from("challenge_quarter_locks")
        .update({ status: "locked", locked_at: now.toISOString() })
        .eq("quarter_id", quarter);
      throwIfMissing(lockError);
    }
    lock = { ...lock, status: "locked" };
  }

  let payoutQuery = supabase
    .from("challenge_quarterly_payouts")
    .select("id,horse_id,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status,breed")
    .eq("quarter_id", quarter)
    .in("payout_status", ["locked", "disbursed"])
    .limit(200);
  const payoutsWithBreed = await payoutQuery.eq("breed", breed);
  let payouts: Array<{
    id: string;
    horse_id: string;
    owner_share: number;
    breeder_share: number;
    stallion_share: number;
    trainer_share: number;
    jockey_share: number;
    payout_status: string;
    breed?: string;
  }> | null = payoutsWithBreed.data;
  if (payoutsWithBreed.error) {
    if (!breedColumnMissing(payoutsWithBreed.error)) throwIfMissing(payoutsWithBreed.error);
    if (breed === "TB") payouts = [];
    else {
      const fallback = await supabase
        .from("challenge_quarterly_payouts")
        .select("id,horse_id,owner_share,breeder_share,stallion_share,trainer_share,jockey_share,payout_status")
        .eq("quarter_id", quarter)
        .in("payout_status", ["locked", "disbursed"])
        .limit(200);
      throwIfMissing(fallback.error);
      payouts = fallback.data;
    }
  }

  const horseIds = [...new Set((payouts ?? []).map((row) => row.horse_id))];
  const { data: horses } = horseIds.length
    ? await supabase.from("owner_horses").select("id,owner_id").in("id", horseIds).limit(200)
    : { data: [] };
  const { data: nominations } = horseIds.length
    ? await supabase.from("challenge_nominations").select("horse_id,sire_slot_id,breeder_user_id").in("horse_id", horseIds).limit(200)
    : { data: [] };
  const slotIds = [...new Set((nominations ?? []).map((row) => row.sire_slot_id))];
  const { data: slots } = slotIds.length
    ? await supabase.from("challenge_stallion_slots").select("id,owner_user_id").in("id", slotIds).limit(200)
    : { data: [] };
  const horseById = new Map((horses ?? []).map((row) => [row.id, row]));
  const nomByHorse = new Map((nominations ?? []).map((row) => [row.horse_id, row]));
  const slotById = new Map((slots ?? []).map((row) => [row.id, row]));

  const transfers = [];
  const dryRun = !challengeStripe();
  let heldForVerification = 0;
  let heldForTaxForm = 0;
  for (const payout of payouts ?? []) {
    const nomination = nomByHorse.get(payout.horse_id);
    const stallionSlotId = nomination?.sire_slot_id ?? null;
    const lines = buildDisbursementLines({
      ...payout,
      ownerUserId: horseById.get(payout.horse_id)?.owner_id ?? null,
      breederUserId: nomination?.breeder_user_id ?? null,
      stallionUserId: nomination ? slotById.get(nomination.sire_slot_id)?.owner_user_id ?? null : null,
    });
    let payoutHeld = false;
    for (const line of lines) {
      const idempotencyKey = `supreme-q:${quarter}:${payout.id}:${line.stakeholder}`;
      const { data: already } = await supabase
        .from("challenge_disbursements")
        .select("id,status,stripe_transfer_id,amount,stakeholder,user_id,horse_id")
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (already && already.status !== "pending_verification" && already.status !== "pending_tax_form") {
        transfers.push(already);
        continue;
      }
      const verified = await isOwnershipVerified({
        userId: line.userId,
        stakeholder: line.stakeholder,
        horseId: payout.horse_id,
        stallionSlotId,
      });
      const unassignedRole = (line.stakeholder === "trainer" || line.stakeholder === "jockey") && !line.userId;
      const w9Verified = unassignedRole ? true : await isW9Verified(line.userId);
      let status: "dry_run" | "sent" | "skipped" | "pending_verification" | "pending_tax_form" = "pending_verification";
      let holdReason: string | null = "Related-party ownership is not verified.";
      if (verified || unassignedRole) {
        if (!w9Verified) {
          status = "pending_tax_form";
          holdReason = "A verified W-9 is required before this related-party payout can be disbursed.";
        } else {
          status = dryRun ? "dry_run" : "skipped";
          holdReason = null;
        }
      }
      let transferId: string | null = null;
      if (verified && w9Verified && !dryRun && line.userId) {
        const { data: account } = await supabase
          .from("challenge_connect_accounts")
          .select("stripe_account_id,connect_status,w9_status")
          .eq("user_id", line.userId)
          .maybeSingle();
        if (account?.stripe_account_id && account.connect_status === "ready" && account.w9_status === "verified") {
          transferId = await createChallengeTransfer({
            amount: line.amount,
            destination: account.stripe_account_id,
            idempotencyKey,
            quarterId: quarter,
            stakeholder: line.stakeholder,
          });
          status = "sent";
          holdReason = null;
        }
      }
      if (status === "pending_verification") {
        heldForVerification += 1;
        payoutHeld = true;
      }
      if (status === "pending_tax_form") {
        heldForTaxForm += 1;
        payoutHeld = true;
      }
      const row = {
        quarter_id: quarter,
        breed,
        payout_id: payout.id,
        horse_id: payout.horse_id,
        stakeholder: line.stakeholder,
        user_id: line.userId,
        amount: line.amount,
        status,
        hold_reason: holdReason,
        stripe_transfer_id: transferId,
        idempotency_key: idempotencyKey,
      };
      if (already?.status === "pending_verification" || already?.status === "pending_tax_form") {
        const { data: saved, error } = await supabase
          .from("challenge_disbursements")
          .update({
            status,
            hold_reason: holdReason,
            stripe_transfer_id: transferId,
            user_id: line.userId,
            amount: line.amount,
          })
          .eq("id", already.id)
          .select("*")
          .single();
        throwIfMissing(error);
        transfers.push(saved);
      } else {
        const inserted = await supabase.from("challenge_disbursements").insert(row).select("*").single();
        if (inserted.error && breedColumnMissing(inserted.error)) {
          const { breed: _breed, ...legacy } = row;
          const fallback = await supabase.from("challenge_disbursements").insert(legacy).select("*").single();
          throwIfMissing(fallback.error);
          transfers.push(fallback.data);
        } else {
          throwIfMissing(inserted.error);
          transfers.push(inserted.data);
        }
      }
    }
    if (!payoutHeld) {
      await supabase.from("challenge_quarterly_payouts").update({ payout_status: "disbursed" }).eq("id", payout.id);
    }
  }

  if (heldForVerification === 0 && heldForTaxForm === 0) {
    const disbursedUpdate = await supabase
      .from("challenge_quarter_locks")
      .update({ status: "disbursed", disbursed_at: now.toISOString() })
      .eq("quarter_id", quarter)
      .eq("breed", breed);
    if (disbursedUpdate.error) {
      if (!breedColumnMissing(disbursedUpdate.error)) throwIfMissing(disbursedUpdate.error);
      await supabase
        .from("challenge_quarter_locks")
        .update({ status: "disbursed", disbursed_at: now.toISOString() })
        .eq("quarter_id", quarter);
    }
    return { quarter, breed, phase: "disbursed", dryRun, transfers, heldForVerification, heldForTaxForm };
  }

  return { quarter, breed, phase: "locked", dryRun, transfers, heldForVerification, heldForTaxForm };
}
