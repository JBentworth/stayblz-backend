import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { notify } from "../notify";
import { warnOnce } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig } from "./config";
import { parseBreedFilter, type ChallengeBreed, type ChallengeBreedFilter } from "./breed";
import { activityTableMissing, formatUsdFromCents, poolDeltaCents } from "./waves";
import { racingChallengeUserAllowed } from "../../middleware/racingChallengeAccess";

export const ACTIVITY_EVENT_TYPES = [
  "stallion_enrolled",
  "horse_nominated",
  "stallion_swapped",
  "slot_transferred",
  "milestone",
] as const;
export type ChallengeActivityType = (typeof ACTIVITY_EVENT_TYPES)[number];

export type ChallengeActivityEvent = {
  id: string;
  eventType: ChallengeActivityType;
  breed: ChallengeBreed;
  headline: string;
  poolDeltaCents: number;
  slotNumber: number | null;
  stallionName: string | null;
  horseName: string | null;
  actorDisplay: string | null;
  createdAt: string;
};

export type SireEnrolledAlert = {
  ownerUserId: string;
  horseId: string;
  horseName: string;
  stallionName: string;
};

const pendingSireAlerts: SireEnrolledAlert[] = [];

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error) && !activityTableMissing(error)) throw new ChallengeUnavailable();
  if (!activityTableMissing(error) && error) throw error;
}

export function pendingSireEnrolledAlerts(): SireEnrolledAlert[] {
  return [...pendingSireAlerts];
}

export function clearSireEnrolledAlerts(): void {
  pendingSireAlerts.length = 0;
}

export async function actorDisplayName(userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const { data, error } = await supabase.from("accounts").select("first_name,last_name").eq("id", userId).maybeSingle();
  if (error || !data) return null;
  const first = String(data.first_name ?? "").trim();
  const last = String(data.last_name ?? "").trim();
  if (first && last) return `${first} ${last.slice(0, 1)}.`;
  if (first) return first;
  return null;
}

export async function recordChallengeActivity(event: {
  eventType: ChallengeActivityType;
  breed: ChallengeBreed;
  headline: string;
  poolDeltaCents?: number;
  slotNumber?: number | null;
  stallionName?: string | null;
  horseName?: string | null;
  actorDisplay?: string | null;
}): Promise<void> {
  const { error } = await supabase.from("challenge_activity_events").insert({
    event_type: event.eventType,
    breed: event.breed,
    headline: event.headline.slice(0, 280),
    pool_delta_cents: event.poolDeltaCents ?? 0,
    slot_number: event.slotNumber ?? null,
    stallion_name: event.stallionName ?? null,
    horse_name: event.horseName ?? null,
    actor_display: event.actorDisplay ?? null,
  });
  if (!error) return;
  if (activityTableMissing(error) || schemaMissing(error)) {
    warnOnce("challenge-activity-missing", "[challenge] activity table is not applied yet; ticker writes are skipped.");
    return;
  }
  throw error;
}

export async function loadChallengeActivity(breedQuery: unknown): Promise<{
  breed: ChallengeBreedFilter;
  events: ChallengeActivityEvent[];
  migrationPending?: boolean;
}> {
  const breed = parseBreedFilter(typeof breedQuery === "string" ? breedQuery : breedQuery == null ? undefined : breedQuery);
  if (!breed) {
    throw Object.assign(new Error("breed must be QH, TB, or ALL."), { status: 400, code: "invalid_breed" });
  }
  let query = supabase
    .from("challenge_activity_events")
    .select("id,event_type,breed,headline,pool_delta_cents,slot_number,stallion_name,horse_name,actor_display,created_at")
    .order("created_at", { ascending: false })
    .limit(20);
  if (breed !== "ALL") query = query.eq("breed", breed);
  const { data, error } = await query;
  if (error) {
    if (activityTableMissing(error) || schemaMissing(error)) {
      return { breed, events: [], migrationPending: true };
    }
    throwIfMissing(error);
    throw error;
  }
  return {
    breed,
    events: (data ?? []).map((row) => ({
      id: row.id,
      eventType: row.event_type,
      breed: row.breed === "TB" ? "TB" : "QH",
      headline: row.headline,
      poolDeltaCents: Number(row.pool_delta_cents ?? 0),
      slotNumber: row.slot_number ?? null,
      stallionName: row.stallion_name ?? null,
      horseName: row.horse_name ?? null,
      actorDisplay: row.actor_display ?? null,
      createdAt: row.created_at,
    })),
  };
}

export function enrollmentHeadline(input: {
  slotNumber: number;
  isFoundingSlot: boolean;
  poolDeltaCents: number;
}): string {
  const pool = formatUsdFromCents(input.poolDeltaCents);
  if (input.isFoundingSlot) {
    return `Slot #${input.slotNumber} claimed — Founding Rate locked, Bonus Pool +${pool}!`;
  }
  return `Slot #${input.slotNumber} claimed — stallion program slot filled, Bonus Pool +${pool}!`;
}

export async function recordStallionEnrolled(input: {
  userId: string;
  breed: ChallengeBreed;
  slotNumber: number;
  stallionName: string;
  annualFee: number;
  isFoundingSlot: boolean;
}): Promise<void> {
  const config = await loadChallengeConfig();
  const delta = poolDeltaCents(input.annualFee, config.pursePoolSplit);
  await recordChallengeActivity({
    eventType: "stallion_enrolled",
    breed: input.breed,
    headline: enrollmentHeadline({ slotNumber: input.slotNumber, isFoundingSlot: input.isFoundingSlot, poolDeltaCents: delta }),
    poolDeltaCents: delta,
    slotNumber: input.slotNumber,
    stallionName: input.stallionName,
    actorDisplay: await actorDisplayName(input.userId),
  });
  notifyOffspringOwnersOfEnrolledSire({
    stallionName: input.stallionName,
    actorUserId: input.userId,
    breed: input.breed,
  });
}

export async function recordHorseNominated(input: {
  userId: string;
  breed: ChallengeBreed;
  horseName: string;
  stallionName: string | null;
  slotNumber: number | null;
  amount: number;
}): Promise<void> {
  const config = await loadChallengeConfig();
  const delta = poolDeltaCents(input.amount, config.pursePoolSplit);
  const pool = formatUsdFromCents(delta);
  await recordChallengeActivity({
    eventType: "horse_nominated",
    breed: input.breed,
    headline: `${input.horseName} nominated — Bonus Pool +${pool}!`,
    poolDeltaCents: delta,
    slotNumber: input.slotNumber,
    stallionName: input.stallionName,
    horseName: input.horseName,
    actorDisplay: await actorDisplayName(input.userId),
  });
}

/**
 * Non-blocking hook: if Stayblz already has horses whose sire matches a newly
 * enrolled stallion, record a stub alert and send a bell notice to those owners.
 */
export function notifyOffspringOwnersOfEnrolledSire(input: {
  stallionName: string;
  actorUserId: string;
  breed: ChallengeBreed;
}): void {
  void (async () => {
    try {
      const name = input.stallionName.trim();
      if (!name) return;
      const { data, error } = await supabase
        .from("owner_horses")
        .select("id,name,owner_id,sire")
        .ilike("sire", name)
        .limit(50);
      if (error || !data?.length) return;
      const recipients: string[] = [];
      for (const horse of data) {
        if (!horse.owner_id) continue;
        if (!racingChallengeUserAllowed(horse.owner_id)) continue;
        pendingSireAlerts.push({
          ownerUserId: horse.owner_id,
          horseId: horse.id,
          horseName: horse.name,
          stallionName: name,
        });
        recipients.push(horse.owner_id);
      }
      if (!recipients.length) return;
      notify({
        kind: "stallion",
        to: recipients,
        actor: input.actorUserId,
        title: `${name} joined the Challenge`,
        body: `${name} is now an enrolled Challenge sire. Nominate matching offspring to keep them eligible.`,
        link: "/challenge",
        ref: `challenge-sire-enrolled:${name.toLowerCase()}`,
      });
    } catch {
      /* Enrollment already succeeded. Alerts stay non-blocking. */
    }
  })();
}
