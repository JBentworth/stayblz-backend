/**
 * Member-profile horses: owned horses plus personal Virtual Stable rows, shown when the
 * member's inventory is visible. Virtual notes and other private fields stay off the card.
 */
import { horseNameKey } from "./claimValueProfile";
import {
  LIST_COLUMNS,
  canSeeHorse,
  canSeeMemberHorses,
  horseView,
  loadStats,
  ownerContexts,
  type OwnerContext,
} from "./communityHorses";
import { getHorse } from "./formFavIndex";
import { parentForDisplay } from "./parentage";
import { loadPublicHorseHistory } from "./publicHorseHistory";
import { supabase } from "./supabase";

export const VIRTUAL_PROFILE_COLUMNS =
  "id,user_id,source,community_horse_id,racing_horse_id,name,breed,sex,foaled_year,color,sire,dam,trainer,location,created_at,updated_at,formfav_name,formfav_code,formfav_key";

type OwnerHorseRow = {
  id: string;
  owner_id: string;
  name: string;
  visibility: string;
  created_at?: string;
  [key: string]: unknown;
};

type VirtualHorseRow = {
  id: string;
  user_id: string;
  source: string;
  community_horse_id: string | null;
  racing_horse_id: string | null;
  name: string;
  breed: string;
  sex: string;
  foaled_year: number | null;
  color: string;
  sire: string;
  dam: string;
  trainer: string;
  location: string;
  created_at: string;
  updated_at: string;
  formfav_name?: string | null;
  formfav_code?: string | null;
  formfav_key?: string | null;
};

const emptyStats = { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null };

export function normalizedHorseName(name: unknown) {
  return horseNameKey(String(name ?? ""));
}

function formfavRef(row: VirtualHorseRow) {
  const key = String(row.formfav_key ?? "").trim();
  const keyed = key.match(/^(gallops|harness)\|(.+)$/i);
  const code = keyed
    ? (keyed[1].toLowerCase() as "gallops" | "harness")
    : row.formfav_code === "harness" || row.formfav_code === "gallops"
      ? row.formfav_code
      : null;
  const name = String(keyed?.[2] || row.formfav_name || row.name || "").trim();
  return { code, name };
}

async function followedRaceStats(row: VirtualHorseRow) {
  const { code, name } = formfavRef(row);
  if (code && name) {
    const history = await loadPublicHorseHistory(code, name).catch(() => null);
    const career = history?.careerStats;
    if (career && career.starts != null) {
      const last = history?.races?.find((race) => race.finishPosition != null)?.date ?? null;
      return {
        starts: career.starts,
        wins: career.wins ?? 0,
        places: career.places ?? 0,
        shows: career.shows ?? 0,
        earningsCents: career.earnings == null ? 0 : Math.round(career.earnings * 100),
        lastRace: last,
      };
    }
  }
  const live = code && name ? getHorse(name, code) : null;
  if (!live) {
    return { starts: 0, wins: 0, places: 0, shows: 0, earningsCents: 0, lastRace: null as string | null };
  }
  const places = live.history.filter((start) => !start.scratched && start.position === 2).length;
  const shows = live.history.filter((start) => !start.scratched && start.position === 3).length;
  return {
    starts: live.starts,
    wins: live.wins,
    places,
    shows,
    earningsCents: 0,
    lastRace: live.lastStart?.date ?? null,
  };
}

function followedProfilePath(row: VirtualHorseRow) {
  const code = row.formfav_code === "harness" || row.formfav_code === "gallops" ? row.formfav_code : null;
  const name = String(row.formfav_name || row.name || "").trim();
  if (code && name) return `/h/${encodeURIComponent(`${code}|${name}`)}`;
  if (row.racing_horse_id) return `/racing/horses/${row.racing_horse_id}`;
  if (row.community_horse_id) return `/community/horses/${row.community_horse_id}`;
  return `/h/${row.id}`;
}

async function virtualCard(row: VirtualHorseRow, ownerId: string, mine: boolean, showEarnings: boolean) {
  const name = String(row.name ?? "");
  const stats = await followedRaceStats(row);
  const { code } = formfavRef(row);
  return {
    id: row.id,
    ownerId,
    name,
    breed: row.breed ?? "",
    sex: row.sex ?? "",
    foaledYear: row.foaled_year ?? null,
    foaled_year: row.foaled_year ?? null,
    color: row.color ?? "",
    sire: parentForDisplay(name, row.sire),
    dam: parentForDisplay(name, row.dam),
    damSire: null,
    status: "",
    trainer: row.trainer ?? "",
    location: row.location ?? "",
    description: "",
    coverImageId: null,
    imageCount: 0,
    stats: {
      ...stats,
      earningsCents: showEarnings || mine ? stats.earningsCents : null,
    },
    // A Virtual Stable row is a follow, not ownership. The list owner is the follower.
    mine: false,
    following: mine,
    granted: false,
    role: null,
    source: row.source || "virtual",
    virtual: true,
    virtualHorseId: row.id,
    communityHorseId: row.community_horse_id,
    racingHorseId: row.racing_horse_id,
    raceData: code && (row.formfav_name || name)
      ? { name: String(row.formfav_name || name), code, runnerId: null, linkedAt: row.created_at, syncedAt: null }
      : null,
    profilePath: followedProfilePath(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function ownedKeys(horses: { id: string; name: string }[]) {
  const ids = new Set(horses.map((horse) => horse.id));
  const names = new Set(horses.map((horse) => normalizedHorseName(horse.name)).filter(Boolean));
  return { ids, names };
}

function isDuplicate(row: VirtualHorseRow, keys: { ids: Set<string>; names: Set<string> }) {
  if (row.community_horse_id && keys.ids.has(row.community_horse_id)) return true;
  const name = normalizedHorseName(row.name);
  return !!name && keys.names.has(name);
}

async function loadVirtualRows(ownerIds: string[]) {
  if (!ownerIds.length) return [] as VirtualHorseRow[];
  const { data, error } = await supabase
    .from("virtual_horses")
    .select(VIRTUAL_PROFILE_COLUMNS)
    .in("user_id", ownerIds)
    .limit(Math.min(3000, 400 * ownerIds.length));
  if (error) throw error;
  return (data ?? []) as VirtualHorseRow[];
}

async function loadOwnerHorseKeys(ownerIds: string[]) {
  if (!ownerIds.length) return [] as { id: string; owner_id: string; name: string; visibility: string }[];
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,visibility")
    .in("owner_id", ownerIds)
    .limit(Math.min(5000, 500 * ownerIds.length));
  if (error) throw error;
  return (data ?? []) as { id: string; owner_id: string; name: string; visibility: string }[];
}

/**
 * Extra profile cards from this member's personal Virtual Stable list.
 * Dedupes against every owned horse (including private ones) so a hidden owned horse
 * is not leaked through a matching Virtual Stable row.
 */
export async function extraVirtualProfileHorses(
  viewer: string,
  owner: string,
  ctx: OwnerContext,
  ownedHorses: { id: string; name: string }[],
  visibleOwnedIds: Set<string>,
) {
  if (!canSeeMemberHorses(viewer, owner, ctx)) return [];
  const virtual = (await loadVirtualRows([owner])).filter((row) => row.user_id === owner);
  const keys = ownedKeys(ownedHorses);
  const extras: VirtualHorseRow[] = [];
  const seenNames = new Set(keys.names);
  const seenIds = new Set([...keys.ids, ...visibleOwnedIds]);
  for (const row of virtual) {
    if (isDuplicate(row, { ids: seenIds, names: seenNames })) continue;
    extras.push(row);
    seenIds.add(row.id);
    if (row.community_horse_id) seenIds.add(row.community_horse_id);
    const name = normalizedHorseName(row.name);
    if (name) seenNames.add(name);
  }
  if (!extras.length) return [];

  const linkedIds = [...new Set(extras.map((row) => row.community_horse_id).filter((id): id is string => !!id))];
  const linked = linkedIds.length
    ? await supabase.from("owner_horses").select(LIST_COLUMNS).in("id", linkedIds)
    : { data: [] as OwnerHorseRow[], error: null };
  if (linked.error) throw linked.error;
  const linkedById = new Map((linked.data ?? []).map((horse) => [horse.id as string, horse as OwnerHorseRow]));
  const linkedOwners = [...new Set([...linkedById.values()].map((horse) => horse.owner_id))];
  const [contexts, accounts, stats, images] = await Promise.all([
    ownerContexts(viewer, linkedOwners),
    linkedOwners.length
      ? supabase.from("accounts").select("id,status").in("id", linkedOwners)
      : Promise.resolve({ data: [] as { id: string; status: string }[], error: null }),
    loadStats(linkedIds),
    linkedIds.length
      ? supabase.from("owner_horse_images").select("horse_id").in("horse_id", linkedIds)
      : Promise.resolve({ data: [] as { horse_id: string }[], error: null }),
  ]);
  if (accounts.error || images.error) throw accounts.error ?? images.error;
  const activeOwners = new Set((accounts.data ?? []).filter((row) => row.status === "active").map((row) => row.id));
  const imageCounts = new Map<string, number>();
  for (const image of images.data ?? []) imageCounts.set(image.horse_id, (imageCounts.get(image.horse_id) ?? 0) + 1);

  const mine = viewer === owner;
  return Promise.all(extras.map(async (row) => {
    const linkedHorse = row.community_horse_id ? linkedById.get(row.community_horse_id) : undefined;
    if (linkedHorse && activeOwners.has(linkedHorse.owner_id)) {
      const linkedCtx = contexts.get(linkedHorse.owner_id) ?? ctx;
      if (canSeeHorse(viewer, linkedHorse, linkedCtx, linkedHorse.owner_id === viewer)) {
        return {
          ...horseView(linkedHorse, stats.get(linkedHorse.id) ?? emptyStats, {
            mine: linkedHorse.owner_id === viewer,
            showEarnings: linkedCtx.showEarnings,
            imageCount: imageCounts.get(linkedHorse.id) ?? 0,
          }),
          source: row.source || "virtual",
          virtual: true,
          virtualHorseId: row.id,
          communityHorseId: linkedHorse.id,
          racingHorseId: row.racing_horse_id,
        };
      }
    }
    return virtualCard(row, owner, mine, ctx.showEarnings);
  }));
}

/** Visible owned + Virtual Stable horses for profile headers and the Members directory. */
export async function visibleProfileHorseCounts(viewer: string, ownerIds: string[]) {
  const counts = new Map<string, number>();
  const unique = [...new Set(ownerIds.filter(Boolean))];
  for (const id of unique) counts.set(id, 0);
  if (!unique.length) return counts;

  const [contexts, owned, virtual] = await Promise.all([
    ownerContexts(viewer, unique),
    loadOwnerHorseKeys(unique),
    loadVirtualRows(unique),
  ]);
  const ownedByOwner = new Map<string, typeof owned>();
  for (const horse of owned) {
    const list = ownedByOwner.get(horse.owner_id) ?? [];
    list.push(horse);
    ownedByOwner.set(horse.owner_id, list);
  }
  const virtualByOwner = new Map<string, VirtualHorseRow[]>();
  for (const row of virtual) {
    if (!row.user_id) continue;
    const list = virtualByOwner.get(row.user_id) ?? [];
    list.push(row);
    virtualByOwner.set(row.user_id, list);
  }

  for (const owner of unique) {
    const ctx = contexts.get(owner) ?? { level: "members" as const, showEarnings: true, follows: viewer === owner, headline: "" };
    const horses = ownedByOwner.get(owner) ?? [];
    const visibleOwned = horses.filter((horse) => canSeeHorse(viewer, horse, ctx));
    let count = visibleOwned.length;
    if (canSeeMemberHorses(viewer, owner, ctx)) {
      const keys = ownedKeys(horses);
      const seenNames = new Set(keys.names);
      const seenIds = new Set(keys.ids);
      for (const row of virtualByOwner.get(owner) ?? []) {
        if (isDuplicate(row, { ids: seenIds, names: seenNames })) continue;
        count += 1;
        seenIds.add(row.id);
        if (row.community_horse_id) seenIds.add(row.community_horse_id);
        const name = normalizedHorseName(row.name);
        if (name) seenNames.add(name);
      }
    }
    counts.set(owner, count);
  }
  return counts;
}

async function visibleProfileFigures(viewer: string, ownerIds: string[]) {
  const figures = new Map<string, { starts: number; wins: number; earnings_cents: number }>();
  const unique = [...new Set(ownerIds.filter(Boolean))];
  for (const id of unique) figures.set(id, { starts: 0, wins: 0, earnings_cents: 0 });
  if (!unique.length) return figures;

  const [contexts, owned] = await Promise.all([ownerContexts(viewer, unique), loadOwnerHorseKeys(unique)]);
  const visibleIds: string[] = [];
  const ownerByHorse = new Map<string, string>();
  for (const horse of owned) {
    const ctx = contexts.get(horse.owner_id) ?? { level: "members" as const, showEarnings: true, follows: viewer === horse.owner_id, headline: "" };
    if (!canSeeHorse(viewer, horse, ctx)) continue;
    visibleIds.push(horse.id);
    ownerByHorse.set(horse.id, horse.owner_id);
  }
  const stats = await loadStats(visibleIds);
  for (const horseId of visibleIds) {
    const owner = ownerByHorse.get(horseId);
    if (!owner) continue;
    const current = figures.get(owner) ?? { starts: 0, wins: 0, earnings_cents: 0 };
    const row = stats.get(horseId);
    current.starts += Number(row?.starts ?? 0);
    current.wins += Number(row?.wins ?? 0);
    current.earnings_cents += Number(row?.earnings_cents ?? 0);
    figures.set(owner, current);
  }
  return figures;
}

export async function withProfileHorseCounts<T extends { id?: string; horses?: number; starts?: number; wins?: number; earnings_cents?: number | null }>(viewer: string, rows: T[]) {
  const ids = rows.map((row) => String(row.id ?? ""));
  const [counts, figures] = await Promise.all([visibleProfileHorseCounts(viewer, ids), visibleProfileFigures(viewer, ids)]);
  return rows.map((row) => {
    const id = String(row.id ?? "");
    const fig = figures.get(id);
    const hidden = row.earnings_cents == null;
    return {
      ...row,
      horses: counts.get(id) ?? row.horses ?? 0,
      starts: fig?.starts ?? row.starts ?? 0,
      wins: fig?.wins ?? row.wins ?? 0,
      earnings_cents: hidden ? null : (fig?.earnings_cents ?? 0),
    };
  });
}
