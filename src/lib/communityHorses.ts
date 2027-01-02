import { breedConfirmState, latestBreedEvidence } from "./breedConfirm";
import { isEarningsSummary, statsFromRaces } from "./earningsRecord";
import { featureOn } from "./features";
import { parentForDisplay } from "./parentage";
import { supabase } from "./supabase";
import { withBusyBackoff } from "./dbBusy";
import { allLimited } from "./limitConcurrency";
import { linkView } from "./formFavLink";
import { racingAge } from "./appTime";
import { publicNote } from "./publicNotes";
import { getHorse, horseKey } from "./formFavIndex";
import { horseCareerSummaryOn, horsePublicLookupV2On } from "./features";
import {
  applySummaryToStats,
  enqueueHorseLookup,
  horsePageExtras,
  loadCareerSummaries,
  mergeCareerStarts,
  needsPublicFill,
  summaryView,
} from "./horseCareerStore";
const POINTED_NOMINATIONS = new Set(["nominated", "considering", "late_nominated", "supplemented"]);

/**
 * Community horse shapes and visibility checks, shared by /api/community and Virtual Stayblz.
 * Who may see a horse: its owner always; otherwise the horse's own setting, or the owner's
 * inventory setting when the horse says 'inherit' (members, followers only, or private).
 */

const num = (v: unknown) => (typeof v === "number" ? v : Number(v ?? 0));

export const HORSE_COLUMNS =
  "id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,state_bred,in_foal_to,cover_date,status,trainer,location,description,visibility,cover_image_id,created_at,updated_at,formfav_name,formfav_code,formfav_key,formfav_runner_id,formfav_linked_at,formfav_synced_at,formfav_alerts,require_approval,owner_share_bps,ownership_status,ownership_breed,ownership_frozen,registry,registration_number,breed_source";

/** List cards don't render the long description, so the My horses query leaves it out. */
export const LIST_COLUMNS =
  "id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,state_bred,in_foal_to,cover_date,status,trainer,location,visibility,cover_image_id,created_at,updated_at,formfav_name,formfav_code,formfav_key,formfav_runner_id,formfav_linked_at,formfav_synced_at,formfav_alerts,require_approval,owner_share_bps,ownership_status,ownership_breed,ownership_frozen,registry,registration_number,breed_source";

export type Stats = { starts: number | null; wins: number | null; places: number | null; shows: number | null; earnings_cents: number | null; last_race: string | null };
const noStats: Stats = { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null };

export type HorseRole = "lead" | "coowner";

export type CareLevel = "owner" | "view" | "edit_records" | "edit_records_and_bill";

/** One access decision for papers, records and photos. Providers are never owners. */
export type HorseAccess = {
  role: HorseRole | "provider";
  level: CareLevel;
  providerId?: string;
  providerType?: "trainer" | "vet" | "farrier";
  paperIds?: string[];
  /** Care records named on the invite. Owners are not filtered by this list. */
  recordIds?: string[];
  /** Stored for a later billing phase. This phase never charges. */
  canBill: boolean;
};

const visitDays = () => {
  const n = Number(process.env.CARE_VISIT_DAYS ?? 30);
  return Number.isFinite(n) && n >= 1 && n <= 365 ? n : 30;
};

/** Vet and farrier visits end this many days after the last record (or after they accepted, if none yet). */
export function careVisitOpen(row: { provider_type: string; last_record_at?: string | null; accepted_at?: string | null; created_at?: string | null }) {
  if (row.provider_type === "trainer") return true;
  const start = row.last_record_at || row.accepted_at || row.created_at;
  if (!start) return false;
  return Date.now() <= Date.parse(start) + visitDays() * 864e5;
}

export function horseView(
  h: any,
  stats: Stats | undefined,
  opts: {
    mine: boolean;
    showEarnings: boolean;
    imageCount?: number;
    role?: HorseRole | null;
    careAccess?: "lead" | "coowner" | "provider" | null;
    coOwners?: number;
    /** A care grant from the owner. Not ownership, and not enough to see a private horse. */
    granted?: boolean;
    breedEvidence?: { needs_review?: boolean | null; matched_at?: string | null; owner_mismatch?: boolean | null } | null;
  },
) {
  const s = stats ?? noStats;
  return {
    id: h.id,
    ownerId: h.owner_id,
    name: h.name,
    breed: h.breed,
    sex: h.sex,
    foaledYear: h.foaled_year,
    age: racingAge(h.foaled_year),
    color: h.color,
    sire: parentForDisplay(h.name, h.sire),
    dam: parentForDisplay(h.name, h.dam),
    damSire: parentForDisplay(h.name, h.dam_sire) || null,
    stateBred: h.state_bred ?? null,
    inFoalTo: h.in_foal_to ?? null,
    coverDate: h.cover_date ? String(h.cover_date).slice(0, 10) : null,
    status: h.status,
    trainer: h.trainer,
    location: h.location,
    description: h.description,
    ...(featureOn("ownershipStates")
      ? {
          registryDocumented: h.ownership_status === "registry_documented",
          owned: h.ownership_status === "registry_documented",
          ownershipStatus: h.ownership_status ?? "unverified",
          registry: h.registry ?? "",
          registrationNumber: h.registration_number ?? "",
          ownershipFrozen: h.ownership_frozen === true,
          disclaimer: "Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses).",
          careAccess: opts.careAccess ?? (opts.mine ? (opts.role ?? "lead") : null),
        }
      : {}),
    ...(featureOn("breedConfirmation") ? breedConfirmState(h.breed, h.breed_source, opts.breedEvidence) : {}),
    // Only the owner needs to know the privacy setting.
    visibility: opts.mine ? h.visibility : undefined,
    coverImageId: h.cover_image_id,
    imageCount: opts.imageCount,
    stats: {
      starts: horseCareerSummaryOn() && s.starts == null ? null : num(s.starts),
      wins: horseCareerSummaryOn() && s.wins == null ? null : num(s.wins),
      places: horseCareerSummaryOn() && s.places == null ? null : num(s.places),
      shows: horseCareerSummaryOn() && s.shows == null ? null : num(s.shows),
      earningsCents: opts.showEarnings || opts.mine ? (horseCareerSummaryOn() && s.earnings_cents == null ? null : num(s.earnings_cents)) : null,
      lastRace: s.last_race,
    },
    mine: opts.mine,
    granted: !!opts.granted,
    // Co-ownership (owners only): the viewer's role, whether co-owner edits need approval, how many co-owners.
    role: opts.mine ? (opts.role ?? "lead") : null,
    requireApproval: opts.mine ? !!h.require_approval : undefined,
    coOwners: opts.mine ? (opts.coOwners ?? 0) : undefined,
    // Race data the owner linked (lib/formFavLink.ts); only the owner sees their alerts setting.
    raceData: linkView(h) && { ...linkView(h)!, alertsOn: opts.mine ? h.formfav_alerts !== false : undefined },
    createdAt: h.created_at,
    updatedAt: h.updated_at,
  };
}

export function recordView(r: any, showEarnings: boolean) {
  return {
    id: r.id,
    raceDate: r.race_date,
    track: r.track,
    raceName: r.race_name,
    distance: r.distance,
    surface: r.surface,
    finish: r.finish,
    fieldSize: r.field_size,
    earningsCents: showEarnings ? num(r.earnings_cents) : null,
    notes: publicNote(r.notes) || null,
    fromRaceData: !!r.formfav_ref,
    earningsSummary: isEarningsSummary(r.race_name),
  };
}

export const IMAGE_COLUMNS = "id,kind,width,height,caption,position,duration_seconds,poster_path";
export const imageView = (i: any) => ({
  id: i.id,
  kind: i.kind === "video" ? "video" : "photo",
  width: i.width,
  height: i.height,
  caption: i.caption ?? "",
  position: i.position,
  durationSeconds: i.kind === "video" ? (i.duration_seconds ?? null) : null,
  hasPoster: !!i.poster_path,
});

/* ============================== Visibility helpers ============================== */

export type OwnerContext = { level: "members" | "followers" | "private"; showEarnings: boolean; follows: boolean; headline: string };

/** Signed-in members can see this inventory. The stored value is `members`; `public` is accepted as the same setting. */
export const PUBLIC_INVENTORY_VISIBILITY = "members" as const;

export function inventoryLevel(value: unknown): OwnerContext["level"] {
  if (value === "public" || value === "members") return "members";
  if (value === "followers" || value === "private") return value;
  return PUBLIC_INVENTORY_VISIBILITY;
}

/** Whether this viewer may see the member's horse list at the inventory setting. */
export function canSeeMemberHorses(viewer: string, owner: string, ctx: OwnerContext) {
  if (viewer === owner) return true;
  return ctx.level === "members" || (ctx.level === "followers" && ctx.follows);
}

export async function ownerContext(viewer: string, owner: string): Promise<OwnerContext> {
  const contexts = await ownerContexts(viewer, [owner]);
  return contexts.get(owner) ?? { level: "members", showEarnings: true, follows: viewer === owner, headline: "" };
}

/** Visibility settings for several owners in two queries, instead of one pair per owner. */
export async function ownerContexts(viewer: string, owners: string[]): Promise<Map<string, OwnerContext>> {
  const map = new Map<string, OwnerContext>();
  const unique = [...new Set(owners.filter(Boolean))];
  if (!unique.length) return map;
  const others = unique.filter((owner) => owner !== viewer);
  const [profiles, follows] = await Promise.all([
    supabase.from("community_profiles").select("user_id,inventory_visibility,show_earnings,headline").in("user_id", unique),
    others.length
      ? supabase.from("community_follows").select("followee_id").eq("follower_id", viewer).in("followee_id", others)
      : Promise.resolve({ data: [] as { followee_id: string }[], error: null }),
  ]);
  if (profiles.error || follows.error) throw profiles.error ?? follows.error;
  const profileByOwner = new Map((profiles.data ?? []).map((row) => [row.user_id as string, row]));
  const following = new Set((follows.data ?? []).map((row) => row.followee_id as string));
  for (const owner of unique) {
    const profile = profileByOwner.get(owner);
    map.set(owner, {
      level: inventoryLevel(profile?.inventory_visibility),
      showEarnings: profile?.show_earnings ?? true,
      follows: following.has(owner),
      headline: profile?.headline ?? "",
    });
  }
  return map;
}

export function canSeeHorse(viewer: string, horse: { owner_id: string; visibility: string }, ctx: OwnerContext, coOwner = false) {
  if (viewer === horse.owner_id || coOwner) return true;
  const level = horse.visibility === "inherit" ? ctx.level : horse.visibility;
  return level === "members" || (level === "followers" && ctx.follows);
}

function bareRaceName(value: string) {
  const folded = value.trim().replace(/\s+/g, " ").toLowerCase();
  const open = folded.lastIndexOf(" (");
  if (open < 1 || !folded.endsWith(")")) return folded;
  const tag = folded.slice(open + 2, -1);
  if (tag.length < 2 || tag.length > 3) return folded;
  for (const ch of tag) if (ch < "a" || ch > "z") return folded;
  return folded.slice(0, open);
}

/**
 * A community horse this signed-in member may open for a race-data key.
 * Signed-out callers get null. Private and followers-only horses stay hidden from members who cannot see them.
 */
export async function visibleCommunityHorseId(
  viewer: string | null | undefined,
  code: string,
  name: string,
): Promise<string | null> {
  if (!viewer || (code !== "gallops" && code !== "harness") || !name.trim()) return null;
  const keys = [...new Set([horseKey(name, code), `${code}|${bareRaceName(name)}`])];
  const { data, error } = await supabase
    .from("owner_horses")
    .select("id,owner_id,visibility,formfav_key,formfav_name,formfav_code,name")
    .eq("formfav_code", code)
    .in("formfav_key", keys)
    .limit(20);
  if (error) throw error;
  let rows = data ?? [];
  if (!rows.length) {
    const named = await supabase
      .from("owner_horses")
      .select("id,owner_id,visibility,formfav_key,formfav_name,formfav_code,name")
      .eq("formfav_code", code)
      .ilike("formfav_name", name.trim())
      .limit(20);
    if (named.error) throw named.error;
    const wanted = bareRaceName(name);
    rows = (named.data ?? []).filter((row) => bareRaceName(String(row.formfav_name || row.name || "")) === wanted);
  }
  if (!rows.length) return null;
  const owned = await coOwnedIds(viewer);
  const coOwned = new Set(owned);
  const ranked = [...rows].sort((a, b) => Number(b.owner_id === viewer) - Number(a.owner_id === viewer));
  for (const horse of ranked) {
    if (!(await accountActive(String(horse.owner_id)))) continue;
    const ctx = await ownerContext(viewer, String(horse.owner_id));
    if (canSeeHorse(viewer, horse, ctx, coOwned.has(horse.id))) return String(horse.id);
  }
  return null;
}

export async function loadStats(ids: string[]) {
  const map = new Map<string, Stats>();
  if (!ids.length) return map;
  const unique = [...new Set(ids)];
  const { data, error } = await supabase
    .from("owner_horse_records")
    .select("horse_id,finish,earnings_cents,race_date")
    .in("horse_id", unique)
    .limit(5000);
  if (error) {
    const fallback = await supabase.from("owner_horse_stats").select("*").in("horse_id", unique);
    if (fallback.error) throw fallback.error;
    for (const row of fallback.data ?? []) map.set(row.horse_id, row as Stats);
    return map;
  }
  for (const id of unique) {
    map.set(id, { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null });
  }
  for (const row of data ?? []) {
    const current = map.get(row.horse_id as string);
    if (!current) continue;
    current.starts = Number(current.starts ?? 0) + 1;
    if (row.finish === 1) current.wins = Number(current.wins ?? 0) + 1;
    if (row.finish === 2) current.places = Number(current.places ?? 0) + 1;
    if (row.finish === 3) current.shows = Number(current.shows ?? 0) + 1;
    current.earnings_cents = Number(current.earnings_cents ?? 0) + Number(row.earnings_cents ?? 0);
    const day = row.race_date ? String(row.race_date).slice(0, 10) : null;
    if (day && (!current.last_race || day > String(current.last_race))) current.last_race = day;
  }
  if (horseCareerSummaryOn()) {
    const summaries = await loadCareerSummaries(unique);
    for (const id of unique) {
      const current = map.get(id)!;
      map.set(id, applySummaryToStats({
        starts: Number(current.starts ?? 0),
        wins: Number(current.wins ?? 0),
        places: Number(current.places ?? 0),
        shows: Number(current.shows ?? 0),
        earnings_cents: Number(current.earnings_cents ?? 0),
        last_race: current.last_race,
      }, summaryView(summaries.get(id))));
    }
  }
  return map;
}

export async function accountActive(id: string) {
  const { data, error } = await supabase.from("accounts").select("id,status").eq("id", id).maybeSingle();
  if (error) throw error;
  return !!data && data.status === "active";
}


/* ============================== Co-owners ============================== */

const fullName = (a: { first_name?: string | null; last_name?: string | null } | undefined) =>
  `${a?.first_name ?? ""} ${a?.last_name ?? ""}`.trim() || "Stayblz member";

/**
 * Who may open this horse's private records right now.
 * Lead and accepted co-owners have owner access. An active provider has only the access they were sent.
 * A vet or farrier whose visit has ended is closed out here, which cuts papers, records and photos together.
 */
export async function horseAccess(horse: { id: string; owner_id: string }, viewer: string): Promise<HorseAccess | null> {
  if (viewer === horse.owner_id) return { role: "lead", level: "owner", canBill: false };
  const [memberResult, grantResult] = await Promise.all([
    supabase
      .from("owner_horse_members")
      .select("status")
      .eq("horse_id", horse.id)
      .eq("account_id", viewer)
      .maybeSingle(),
    supabase
      .from("care_providers")
      .select("id,provider_type,access,paper_ids,record_ids,status,last_record_at,accepted_at,created_at")
      .eq("horse_id", horse.id)
      .eq("account_id", viewer)
      .eq("status", "active")
      .maybeSingle(),
  ]);
  if (memberResult.error) throw memberResult.error;
  if (memberResult.data?.status === "accepted") return { role: "coowner", level: "owner", canBill: false };
  const { data: grant, error: grantError } = grantResult;
  if (grantError) throw grantError;
  if (!grant) return null;
  if (!careVisitOpen(grant)) {
    await supabase
      .from("care_providers")
      .update({ status: "ended", ended_at: new Date().toISOString() })
      .eq("id", grant.id)
      .eq("status", "active");
    return null;
  }
  const paperIds = Array.isArray(grant.paper_ids) ? (grant.paper_ids as string[]) : [];
  const recordIds = Array.isArray(grant.record_ids) ? (grant.record_ids as string[]) : [];
  return {
    role: "provider",
    level: grant.access as CareLevel,
    providerId: grant.id as string,
    providerType: grant.provider_type as HorseAccess["providerType"],
    paperIds,
    recordIds,
    canBill: grant.access === "edit_records_and_bill",
  };
}

/** The viewer's ownership role: lead, accepted co-owner, or null. Providers are not owners. */
export async function horseRole(horse: { id: string; owner_id: string }, viewer: string): Promise<HorseRole | null> {
  const access = await horseAccess(horse, viewer);
  return access && access.role !== "provider" ? access.role : null;
}

/** Ids of the horses this member co-owns (accepted, not their own). */
export async function coOwnedIds(viewer: string): Promise<string[]> {
  const { data, error } = await supabase.from("owner_horse_members").select("horse_id").eq("account_id", viewer).eq("status", "accepted");
  if (error) throw error;
  return (data ?? []).map((r) => r.horse_id as string);
}

/** Every owner of a horse who should hear about it: the lead and the accepted co-owners. */
export async function ownerIds(horse: { id: string; owner_id: string }): Promise<string[]> {
  const { data, error } = await supabase.from("owner_horse_members").select("account_id").eq("horse_id", horse.id).eq("status", "accepted");
  if (error) throw error;
  return [horse.owner_id, ...(data ?? []).map((r) => r.account_id as string)];
}

/** How many accepted co-owners each horse has. */
export async function coOwnerCounts(ids: string[]) {
  const map = new Map<string, number>();
  if (!ids.length) return map;
  const { data, error } = await supabase.from("owner_horse_members").select("horse_id").in("horse_id", ids).eq("status", "accepted");
  if (error) throw error;
  for (const r of data ?? []) map.set(r.horse_id, (map.get(r.horse_id) ?? 0) + 1);
  return map;
}

export type OwnerEntry = { id: string; name: string; lead: boolean; status: "accepted" | "pending"; shareBps: number | null };

/** The lead owner first, then co-owners (pending invites too). Shares and pending invites are for owners only. */
export async function loadOwners(horse: { id: string; owner_id: string; owner_share_bps?: number | null }): Promise<OwnerEntry[]> {
  const { data: members, error } = await supabase
    .from("owner_horse_members")
    .select("account_id,status,share_bps,invited_at")
    .eq("horse_id", horse.id)
    .order("invited_at");
  if (error) throw error;
  const ids = [horse.owner_id, ...(members ?? []).map((m) => m.account_id as string)];
  const { data: accounts, error: accountsError } = await supabase.from("accounts").select("id,first_name,last_name").in("id", ids);
  if (accountsError) throw accountsError;
  const names = new Map((accounts ?? []).map((a) => [a.id as string, fullName(a)]));
  return [
    { id: horse.owner_id, name: names.get(horse.owner_id) ?? "Stayblz member", lead: true, status: "accepted", shareBps: horse.owner_share_bps ?? null },
    ...(members ?? []).map((m) => ({
      id: m.account_id as string,
      name: names.get(m.account_id) ?? "Stayblz member",
      lead: false,
      status: m.status as "accepted" | "pending",
      shareBps: m.share_bps ?? null,
    })),
  ];
}

const RECORD_FIELDS = "id,race_date,track,race_name,distance,surface,finish,field_size,earnings_cents,notes,formfav_ref";
const GRANT_FIELDS = "id,provider_type,access,paper_ids,record_ids,status,last_record_at,accepted_at,created_at";

/**
 * A community horse with photos, race records and owner, exactly as `viewer` may see it.
 * Returns null when it doesn't exist, the owner isn't active, or the viewer can't see it. Throws on database errors.
 * The horse row is one round trip. Everything else for that row goes out together.
 */
export async function loadCommunityHorse(viewer: string, id: string): Promise<any> {
  const { data: horse, error } = await supabase.from("owner_horses").select(HORSE_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!horse) return loadOwnedVirtualHorse(viewer, id);
  const ownerId = horse.owner_id as string;
  const [account, profile, follow, members, grant, raceRows, images, records, pending, breedMap, nominationRows] = await allLimited(3, [
    () => supabase.from("accounts").select("id,first_name,last_name,status").eq("id", ownerId).maybeSingle(),
    () => supabase.from("community_profiles").select("inventory_visibility,show_earnings,headline").eq("user_id", ownerId).maybeSingle(),
    () => viewer === ownerId
      ? Promise.resolve({ data: null, error: null })
      : supabase.from("community_follows").select("follower_id").eq("follower_id", viewer).eq("followee_id", ownerId).maybeSingle(),
    () => supabase
      .from("owner_horse_members")
      .select("account_id,status,share_bps,invited_at")
      .eq("horse_id", horse.id)
      .order("invited_at"),
    () => viewer === ownerId
      ? Promise.resolve({ data: null, error: null })
      : supabase
          .from("care_providers")
          .select(GRANT_FIELDS)
          .eq("horse_id", horse.id)
          .eq("account_id", viewer)
          .eq("status", "active")
          .maybeSingle(),
    () => supabase.from("owner_horse_records").select("race_name,finish,earnings_cents,race_date,track").eq("horse_id", horse.id).limit(5000),
    () => supabase.from("owner_horse_images").select(IMAGE_COLUMNS).eq("horse_id", horse.id).order("position").order("created_at"),
    () => supabase.from("owner_horse_records").select(RECORD_FIELDS).eq("horse_id", horse.id).order("race_date", { ascending: false }).limit(500),
    () => supabase.from("owner_horse_changes").select("id", { count: "exact", head: true }).eq("horse_id", horse.id).eq("status", "pending"),
    () => featureOn("breedConfirmation") ? latestBreedEvidence([horse.id]) : Promise.resolve(new Map()),
    () => supabase.from("horse_nominations").select("id,race_id,status").eq("horse_id", horse.id).limit(200),
  ]);
  const failed = account.error ?? profile.error ?? follow.error ?? members.error ?? grant.error ?? raceRows.error ?? images.error ?? records.error ?? pending.error ?? nominationRows.error;
  if (failed) throw failed;
  if (!account.data || account.data.status !== "active") return null;
  const ctx: OwnerContext = {
    level: inventoryLevel(profile.data?.inventory_visibility),
    showEarnings: profile.data?.show_earnings ?? true,
    follows: !!follow.data,
    headline: profile.data?.headline ?? "",
  };
  const memberRows = members.data ?? [];
  const mineMember = memberRows.find((row) => row.account_id === viewer);
  let access: HorseAccess | null = null;
  if (viewer === ownerId) access = { role: "lead", level: "owner", canBill: false };
  else if (mineMember?.status === "accepted") access = { role: "coowner", level: "owner", canBill: false };
  else if (grant.data && careVisitOpen(grant.data)) {
    const paperIds = Array.isArray(grant.data.paper_ids) ? (grant.data.paper_ids as string[]) : [];
    const recordIds = Array.isArray(grant.data.record_ids) ? (grant.data.record_ids as string[]) : [];
    access = {
      role: "provider",
      level: grant.data.access as CareLevel,
      providerId: grant.data.id as string,
      providerType: grant.data.provider_type as HorseAccess["providerType"],
      paperIds,
      recordIds,
      canBill: grant.data.access === "edit_records_and_bill",
    };
  } else if (grant.data) {
    const ended = await supabase
      .from("care_providers")
      .update({ status: "ended", ended_at: new Date().toISOString() })
      .eq("id", grant.data.id)
      .eq("status", "active");
    if (ended.error) throw ended.error;
  }
  const role = access && access.role !== "provider" ? access.role : null;
  if (!canSeeHorse(viewer, horse, ctx, role === "coowner")) return null;
  const mine = role !== null;
  const names = new Map<string, string>([[ownerId, fullName(account.data)]]);
  const otherIds = [...new Set(memberRows.map((row) => row.account_id as string))].filter((id) => id !== ownerId);
  if (otherIds.length) {
    const extra = await supabase.from("accounts").select("id,first_name,last_name").in("id", otherIds);
    if (extra.error) throw extra.error;
    for (const row of extra.data ?? []) names.set(row.id as string, fullName(row));
  }
  const everyOwner: OwnerEntry[] = [
    { id: ownerId, name: names.get(ownerId) ?? "Stayblz member", lead: true, status: "accepted", shareBps: horse.owner_share_bps ?? null },
    ...memberRows.map((row) => ({
      id: row.account_id as string,
      name: names.get(row.account_id) ?? "Stayblz member",
      lead: false,
      status: row.status as "accepted" | "pending",
      shareBps: row.share_bps ?? null,
    })),
  ];
  const accepted = everyOwner.filter((o) => o.status === "accepted");
  const rows = dedupeRaceLines(mergeLinkedRecords(horse, records.data ?? []));
  // Race purses only, including rows past the 500 shown on the page. An earnings note is not a start.
  // Stored rows are the earnings source. Extra racing-data rows count only when they are a different start.
  const pageStats = statsFromRaces(communityStatRows(raceRows.data ?? [], rows));
  const showEarnings = mine || ctx.showEarnings;
  let statsForView: Stats = pageStats;
  if (horseCareerSummaryOn()) {
    const summaries = await loadCareerSummaries([horse.id]);
    let summary = summaryView(summaries.get(horse.id));
    summary = await mergeCareerStarts(horse, summary);
    statsForView = applySummaryToStats(pageStats, summary);
  }
  const extras = await horsePageExtras(horse.id, horse);
  if (horsePublicLookupV2On()) {
    void enqueueHorseLookup(horse, "page_view");
  }
  if (horsePublicLookupV2On() && needsPublicFill(horse, extras.careerSummary ?? null, extras.identity ? { identity: extras.identity } : undefined)) {
    if (extras.careerSummary && extras.careerSummary.starts == null) extras.careerSummary = { ...extras.careerSummary, status: "pending" };
    extras.lookupStatus = "pending";
  }
  return {
    ...horseView(horse, statsForView, {
      mine,
      showEarnings,
      imageCount: images.data?.length ?? 0,
      role,
      careAccess: access?.role === "provider" ? "provider" : role,
      granted: access?.role === "provider",
      coOwners: accepted.length - 1,
      breedEvidence: breedMap.get(horse.id) ?? null,
    }),
    images: (images.data ?? []).map(imageView),
    records: rows.map((r) => recordView(r, showEarnings)),
    owner: {
      id: ownerId,
      name: fullName(account.data),
      headline: ctx.headline,
      isFollowing: ctx.follows,
      me: viewer === ownerId,
    },
    owners: mine
      ? everyOwner.map((o) => ({ ...o, me: o.id === viewer }))
      : accepted.map((o) => ({ id: o.id, name: o.name, lead: o.lead, me: false })),
    pendingChanges: mine ? (pending.count ?? 0) : undefined,
    nominationSummary: mine ? nominationSummaryFrom(nominationRows.data ?? []) : undefined,
    ...extras,
  };
}

const raceDay = (value: unknown) => (value ? String(value).slice(0, 10) : "");
const raceTrack = (value: unknown) => String(value ?? "").trim().toLowerCase();

function sameStoredStart(
  stored: { race_date?: string | null; track?: string | null; finish?: number | null },
  row: { race_date?: string | null; track?: string | null; finish?: number | null },
) {
  const day = raceDay(stored.race_date);
  if (!day || day !== raceDay(row.race_date)) return false;
  const storedTrack = raceTrack(stored.track);
  const rowTrack = raceTrack(row.track);
  if (storedTrack && rowTrack && storedTrack !== rowTrack) return false;
  if (stored.finish != null && row.finish != null && stored.finish !== row.finish) return false;
  return true;
}

/** Stored race rows plus racing-data rows that are not already stored. Null earnings stay null and are not dropped. */
export function communityStatRows<T extends { race_date?: string | null; track?: string | null; finish?: number | null; race_name?: string | null; earnings_cents?: number | null }>(
  stored: T[],
  merged: T[],
): T[] {
  const extra = merged.filter((row) => !stored.some((have) => sameStoredStart(have, row)));
  return [...stored, ...extra];
}

function mergeLinkedRecords(horse: { formfav_name?: string | null; formfav_code?: string | null; name?: string | null }, rows: any[]) {
  const code = horse.formfav_code === "harness" || horse.formfav_code === "gallops" ? horse.formfav_code : "";
  const name = (horse.formfav_name || horse.name || "").trim();
  if (!code || !name) return rows;
  const linked = getHorse(name, code);
  if (!linked?.history?.length) return rows;
  const seen = new Set(rows.map((row) => `${String(row.race_date ?? "").slice(0, 10)}|${String(row.track ?? "").trim().toLowerCase()}|${row.finish ?? ""}`));
  const extra = [];
  for (const start of linked.history) {
    if (start.scratched || start.position == null || !start.date) continue;
    const key = `${start.date}|${String(start.track ?? start.slug ?? "").trim().toLowerCase()}|${start.position}`;
    if (seen.has(key)) continue;
    seen.add(key);
    extra.push({
      id: `formfav:${start.date}:${start.raceNumber ?? ""}`,
      race_date: start.date,
      track: start.track ?? start.slug ?? "",
      race_name: start.raceName ?? "",
      race_number: start.raceNumber ?? null,
      distance: start.distance ?? "",
      surface: "",
      finish: start.position,
      field_size: start.fieldSize ?? null,
      earnings_cents: null,
      notes: "",
      formfav_ref: "index",
    });
  }
  return dedupeRaceLines([...extra, ...rows]).sort((a, b) => String(b.race_date ?? "").localeCompare(String(a.race_date ?? "")));
}

function raceNumberOf(row: { race_number?: unknown; raceNumber?: unknown; race_name?: unknown; title?: unknown }) {
  const direct = Number(row.race_number ?? row.raceNumber);
  if (Number.isInteger(direct) && direct > 0) return direct;
  const named = String(row.race_name ?? row.title ?? "").match(/\brace\s*(\d+)\b/i);
  return named ? Number(named[1]) : null;
}

/** One line per date + track + race number. A missing race number stays, so two unnamed races are not collapsed. */
export function dedupeRaceLines<T extends { race_date?: unknown; track?: unknown; race_number?: unknown; raceNumber?: unknown; race_name?: unknown; title?: unknown }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const number = raceNumberOf(row);
    if (number == null) {
      out.push(row);
      continue;
    }
    const key = `${String(row.race_date ?? "").slice(0, 10)}|${String(row.track ?? "").trim().toLowerCase()}|${number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function nominationSummaryFrom(rows: Array<{ status?: unknown; race_id?: unknown; id?: unknown }>) {
  const pointed = rows.filter((row) => POINTED_NOMINATIONS.has(String(row.status)));
  return { pointedCount: pointed.length, nominatedCount: pointed.length, nominations: pointed };
}

const VIRTUAL_OWNED_COLUMNS =
  "id,user_id,source,community_horse_id,racing_horse_id,name,breed,sex,foaled_year,color,sire,dam,trainer,location,created_at,updated_at,formfav_name,formfav_code,formfav_key,formfav_runner_id,formfav_linked_at,formfav_synced_at";

/**
 * My horses lists followed Virtual Stable rows with the virtual id, not a community profile id.
 * The follower can open that id. A linked community horse is returned when this viewer can see it.
 * Otherwise the followed horse is shown as a follow, not as an owned horse.
 * Other members cannot open someone else's virtual id.
 */
async function loadOwnedVirtualHorse(viewer: string, id: string): Promise<any> {
  const owned = await supabase.from("virtual_horses").select(VIRTUAL_OWNED_COLUMNS).eq("id", id).eq("user_id", viewer).maybeSingle();
  if (owned.error) throw owned.error;
  let row = owned.data;
  if (!row) {
    const tracked = await supabase
      .from("virtual_horses")
      .select(VIRTUAL_OWNED_COLUMNS)
      .eq("racing_horse_id", id)
      .eq("user_id", viewer)
      .limit(1)
      .maybeSingle();
    if (tracked.error) throw tracked.error;
    row = tracked.data;
  }
  if (!row) return null;
  if (typeof row.community_horse_id === "string" && row.community_horse_id !== id) {
    const linked = await loadCommunityHorse(viewer, row.community_horse_id);
    if (linked) return linked;
  }
  return virtualHorseProfile(viewer, row);
}

async function virtualHorseProfile(viewer: string, row: Record<string, any>) {
  const account = await supabase.from("accounts").select("id,first_name,last_name,status").eq("id", viewer).maybeSingle();
  if (account.error) throw account.error;
  if (!account.data || account.data.status !== "active") return null;
  const code = row.formfav_code === "harness" || row.formfav_code === "gallops" ? row.formfav_code : null;
  const raceName = String(row.formfav_name || row.name || "").trim();
  const live = code && raceName ? getHorse(raceName, code) : null;
  const entries = await supabase
    .from("virtual_horse_entries")
    .select("id,entry_date,title,track,distance,surface,finish,field_size,formfav_ref,notes")
    .eq("virtual_horse_id", row.id)
    .eq("kind", "race")
    .order("entry_date", { ascending: false })
    .limit(500);
  if (entries.error) throw entries.error;
  const records = (entries.data ?? []).map((entry) => ({
    id: entry.id,
    race_date: entry.entry_date,
    track: entry.track,
    race_name: entry.title,
    race_number: raceNumberOf({ race_name: entry.title }),
    distance: entry.distance,
    surface: entry.surface,
    finish: entry.finish,
    field_size: entry.field_size,
    earnings_cents: null,
    notes: entry.notes,
    formfav_ref: entry.formfav_ref,
  }));
  if (live?.history?.length) {
    for (const start of live.history) {
      if (start.scratched) continue;
      records.push({
        id: `ff-${start.date}-${start.raceNumber ?? 0}`,
        race_date: start.date,
        track: start.track,
        race_number: start.raceNumber ?? null,
        race_name: start.raceNumber ? `Race ${start.raceNumber}` : "Race",
        distance: null,
        surface: null,
        finish: start.position,
        field_size: start.fieldSize ?? null,
        earnings_cents: null,
        notes: "",
        formfav_ref: "index",
      });
    }
  }
  const horse = {
    id: row.id,
    owner_id: viewer,
    name: row.name,
    breed: row.breed ?? "",
    sex: row.sex ?? "",
    foaled_year: row.foaled_year ?? null,
    color: row.color ?? "",
    sire: row.sire ?? "",
    dam: row.dam ?? "",
    dam_sire: null,
    state_bred: null,
    in_foal_to: null,
    cover_date: null,
    status: live ? "racing" : "",
    trainer: row.trainer || live?.trainer || "",
    location: row.location ?? "",
    description: "",
    visibility: "private",
    cover_image_id: null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    formfav_name: row.formfav_name,
    formfav_code: row.formfav_code,
    formfav_key: row.formfav_key,
    formfav_runner_id: row.formfav_runner_id,
    formfav_linked_at: row.formfav_linked_at,
    formfav_synced_at: row.formfav_synced_at,
    formfav_alerts: false,
    require_approval: false,
    owner_share_bps: null,
    ownership_status: "unverified",
    ownership_breed: null,
    ownership_frozen: false,
    registry: "",
    registration_number: "",
    breed_source: null,
  };
  let summary = summaryView(undefined, "unknown");
  summary = await mergeCareerStarts(horse, summary);
  const stats = applySummaryToStats(
    {
      starts: live?.starts ?? records.filter((item) => item.finish).length,
      wins: live?.wins ?? records.filter((item) => item.finish === 1).length,
      places: records.filter((item) => item.finish === 2).length,
      shows: records.filter((item) => item.finish === 3).length,
      earnings_cents: 0,
      last_race: records[0]?.race_date ? String(records[0].race_date).slice(0, 10) : null,
    },
    summary,
  );
  return {
    ...horseView(horse, stats, { mine: false, showEarnings: true, imageCount: 0, role: null }),
    images: [],
    records: dedupeRaceLines(records).map((item) => recordView(item, true)),
    owner: {
      id: viewer,
      name: `${account.data.first_name ?? ""} ${account.data.last_name ?? ""}`.trim() || "Stayblz member",
      headline: "",
      isFollowing: false,
      me: false,
    },
    owners: [],
    mine: false,
    following: true,
    virtual: true,
    virtualHorseId: row.id,
    communityHorseId: row.community_horse_id ?? null,
    racingHorseId: row.racing_horse_id ?? null,
    profilePath: code && raceName ? `/h/${encodeURIComponent(`${code}|${raceName}`)}` : `/h/${row.id}`,
    careerSummary: horseCareerSummaryOn() ? summary : undefined,
  };
}

function careerLookupError(error: unknown) {
  if (error instanceof Error) return error;
  const message =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: string }).message ?? "career_lookup_failed")
      : String(error ?? "career_lookup_failed");
  return Object.assign(new Error(message), error && typeof error === "object" ? error : {});
}

type CareerHorseRow = {
  id: string;
  owner_id?: string;
  user_id?: string;
  community_horse_id?: string | null;
  racing_horse_id?: string | null;
  name?: string | null;
  sire?: string | null;
  formfav_name?: string | null;
  formfav_code?: string | null;
  formfav_key?: string | null;
};

async function careerLookup(work: () => PromiseLike<{ data: CareerHorseRow | null; error: { message?: string } | null }>) {
  return withBusyBackoff(async () => {
    const result = await work();
    if (result.error) throw careerLookupError(result.error);
    return result.data;
  });
}

/** Career summary lookup: an owned community horse, or this member's Virtual Stable horse. */
export async function resolveCareerHorse(viewer: string, id: string) {
  const owned = await careerLookup(() => supabase.from("owner_horses").select("id,owner_id,name,sire,formfav_name,formfav_code,formfav_key").eq("id", id).maybeSingle());
  if (owned) return owned;
  const virtual = await careerLookup(() =>
    supabase
      .from("virtual_horses")
      .select("id,user_id,community_horse_id,racing_horse_id,name,sire,formfav_name,formfav_code,formfav_key")
      .eq("id", id)
      .eq("user_id", viewer)
      .maybeSingle(),
  );
  if (virtual?.community_horse_id) {
    const linked = await careerLookup(() =>
      supabase
        .from("owner_horses")
        .select("id,owner_id,name,sire,formfav_name,formfav_code,formfav_key")
        .eq("id", virtual.community_horse_id)
        .maybeSingle(),
    );
    if (linked) return linked;
  }
  if (!virtual) {
    const tracked = await careerLookup(() =>
      supabase
        .from("virtual_horses")
        .select("id,user_id,community_horse_id,racing_horse_id,name,sire,formfav_name,formfav_code,formfav_key")
        .eq("racing_horse_id", id)
        .eq("user_id", viewer)
        .limit(1)
        .maybeSingle(),
    );
    if (!tracked) return null;
    return {
      id: tracked.community_horse_id || tracked.id,
      owner_id: viewer,
      name: tracked.name ?? "",
      sire: tracked.sire ?? "",
      formfav_name: tracked.formfav_name ?? null,
      formfav_code: tracked.formfav_code ?? null,
      formfav_key: tracked.formfav_key ?? null,
    };
  }
  return {
    id: virtual.id,
    owner_id: viewer,
    name: virtual.name ?? "",
    sire: virtual.sire ?? "",
    formfav_name: virtual.formfav_name ?? null,
    formfav_code: virtual.formfav_code ?? null,
    formfav_key: virtual.formfav_key ?? null,
  };
}
