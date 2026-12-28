/**
 * Personal horses a member owns or co-owns, and the barn inventory row created when they
 * link one into the active stable. Ownership matches GET /api/community/people/:id/horses
 * for the signed-in member: lead-owned horses plus accepted co-owned horses.
 */
import { coOwnedIds } from "./communityHorses";
import { parentForDisplay } from "./parentage";
import { supabase } from "./supabase";
import { utahToday } from "./appTime";
import { trackingInput } from "./workspace";

export const LINK_MY_HORSES_CAP = 200;

const PERSONAL_COLUMNS =
  "id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,created_at";

export type PersonalHorseRow = {
  id: string;
  owner_id: string;
  name: string;
  breed: string;
  sex: string;
  foaled_year: number | null;
  color: string;
  sire: string;
  dam: string;
  dam_sire: string | null;
  status: string;
  created_at: string;
};

export type LinkedInventoryRow = {
  id: string;
  owner_horse_id: string | null;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function personalHorseCard(horse: PersonalHorseRow, linkedMemberHorseId: string | null) {
  const name = text(horse.name);
  return {
    ownerHorseId: horse.id,
    name,
    sex: text(horse.sex),
    breed: text(horse.breed),
    color: text(horse.color),
    foalYear: typeof horse.foaled_year === "number" ? horse.foaled_year : null,
    status: text(horse.status) || "racing",
    sire: parentForDisplay(name, horse.sire),
    dam: parentForDisplay(name, horse.dam),
    damSire: parentForDisplay(name, horse.dam_sire),
    alreadyLinked: linkedMemberHorseId !== null,
    linkedMemberHorseId,
  };
}

/** Barn inventory JSON for a personal horse, matching POST /api/inventory and care-network accept. */
export function inventoryFromPersonalHorse(
  horse: PersonalHorseRow,
  ownership: "stable" | "client",
) {
  const name = text(horse.name);
  const foalYear = typeof horse.foaled_year === "number" ? horse.foaled_year : null;
  const age = foalYear ? Math.max(0, Math.min(50, new Date().getUTCFullYear() - foalYear)) : 0;
  const category = text(horse.status) || "racing";
  return {
    horseName: name,
    breed: text(horse.breed) || "Thoroughbred",
    age,
    sex: text(horse.sex) || "Not recorded",
    status: "Active",
    category,
    ownership,
    clientName: "",
    clientUserId: null,
    stable: "Stable",
    valueUsd: 0,
    acquiredAt: utahToday(),
    saddlecloth: 0,
    silksColor: "#365b43",
    coatColor: "#704a32",
    maneColor: "#2f261e",
    blaze: false,
    color: text(horse.color),
    foalYear,
    sire: parentForDisplay(name, horse.sire),
    dam: parentForDisplay(name, horse.dam),
    damSire: parentForDisplay(name, horse.dam_sire),
  };
}

export function trackingForLinkedHorse() {
  return trackingInput({});
}

/** Lead-owned and accepted co-owned horses, newest first, same set My horses shows. */
export async function loadPersonalHorses(viewer: string): Promise<PersonalHorseRow[]> {
  const [owned, sharedIds] = await Promise.all([
    supabase
      .from("owner_horses")
      .select(PERSONAL_COLUMNS)
      .eq("owner_id", viewer)
      .order("created_at", { ascending: false })
      .limit(500),
    coOwnedIds(viewer),
  ]);
  if (owned.error) throw owned.error;
  const horses = [...((owned.data ?? []) as PersonalHorseRow[])];
  const seen = new Set(horses.map((horse) => horse.id));
  const extraIds = sharedIds.filter((id) => !seen.has(id));
  if (extraIds.length) {
    const shared = await supabase
      .from("owner_horses")
      .select(PERSONAL_COLUMNS)
      .in("id", extraIds)
      .neq("owner_id", viewer);
    if (shared.error) throw shared.error;
    const ownerIds = [...new Set((shared.data ?? []).map((horse) => horse.owner_id as string))];
    const accounts = ownerIds.length
      ? await supabase.from("accounts").select("id,status").in("id", ownerIds)
      : { data: [] as { id: string; status: string }[], error: null };
    if (accounts.error) throw accounts.error;
    const activeOwners = new Set((accounts.data ?? []).filter((row) => row.status === "active").map((row) => row.id));
    for (const horse of (shared.data ?? []) as PersonalHorseRow[]) {
      if (!activeOwners.has(horse.owner_id) || seen.has(horse.id)) continue;
      seen.add(horse.id);
      horses.push(horse);
    }
    horses.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }
  return horses;
}

export async function linkedMemberHorses(stableId: string): Promise<Map<string, string>> {
  const { data, error } = await supabase
    .from("member_horses")
    .select("id,owner_horse_id")
    .eq("stable_id", stableId)
    .limit(1000);
  if (error) throw error;
  const linked = new Map<string, string>();
  for (const row of (data ?? []) as LinkedInventoryRow[]) {
    const ownerHorseId = typeof row.owner_horse_id === "string" ? row.owner_horse_id.toLowerCase() : "";
    if (ownerHorseId && !linked.has(ownerHorseId)) {
      linked.set(ownerHorseId, row.id);
    }
  }
  return linked;
}
