/**
 * Owners and barn members hear when a horse in My horses or barn inventory is entered
 * or has a result, and when a foal of that horse races. Matching uses stored names.
 * Nothing is invented.
 */
import { supabase } from "./supabase";
import { notify, notifySettled } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { nameKey } from "./nominationEligibility";
import { foalRaceUpdatesOn } from "./features";
import { coOwnedIds } from "./communityHorses";
import { isUuid } from "../middleware/stable";

export type FoalRaceKind = "race_entry" | "race_scratch" | "race_result" | "race_change";

export type FoalRaceEvent = {
  key?: string;
  ref?: string;
  kind: FoalRaceKind | string;
  horse: string;
  title?: string;
  body?: string;
  at?: string;
  dam?: string | null;
  sire?: string | null;
};

export type ParentHorse = {
  name: string;
  key: string;
  source: "my_horses" | "barn";
  horseId: string;
};

export type FoalRaceRow = {
  horseName: string;
  horseKey: string;
  racingHorseId: string | null;
  parentName: string;
  parentRole: "self" | "dam" | "sire";
  relation: "self" | "foal";
  raceDate: string;
  track: string;
  raceNumber: number | null;
  status: "entered" | "scratched" | "result";
  position: number | null;
  following: boolean;
};

const DAY = 86_400_000;

export function horseNameKey(value: string) {
  return nameKey(value);
}

function clip(text: string, max = 280) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function dayShift(days: number, now = Date.now()) {
  return new Date(now + days * DAY).toISOString().slice(0, 10);
}

async function ownedParentHorses(userId: string): Promise<ParentHorse[]> {
  const parents: ParentHorse[] = [];
  const seen = new Set<string>();
  const add = (name: string, source: ParentHorse["source"], horseId: string) => {
    const key = horseNameKey(name);
    if (!key || seen.has(`${source}:${horseId}`)) return;
    seen.add(`${source}:${horseId}`);
    parents.push({ name: name.trim(), key, source, horseId });
  };

  const { data: mine } = await supabase.from("owner_horses").select("id,name").eq("owner_id", userId).limit(300);
  for (const row of mine ?? []) add(String(row.name ?? ""), "my_horses", String(row.id));

  try {
    const shared = await coOwnedIds(userId);
    if (shared.length) {
      const { data: co } = await supabase.from("owner_horses").select("id,name").in("id", shared.slice(0, 300));
      for (const row of co ?? []) add(String(row.name ?? ""), "my_horses", String(row.id));
    }
  } catch {
    /* Co-owner table may be missing on an older database. */
  }

  const { data: memberships } = await supabase.from("stable_memberships").select("stable_id").eq("user_id", userId).limit(40);
  const stableIds = (memberships ?? []).map((row) => String(row.stable_id)).filter((id) => isUuid(id));
  if (stableIds.length) {
    const { data: barn } = await supabase.from("member_horses").select("id,inventory").in("stable_id", stableIds).limit(500);
    for (const row of barn ?? []) {
      const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as { horseName?: unknown }) : {};
      add(String(inventory.horseName ?? ""), "barn", String(row.id));
    }
  }
  return parents;
}

async function racingIdByName(names: string[]) {
  const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))].slice(0, 80);
  const map = new Map<string, string>();
  if (!unique.length) return map;
  const { data } = await supabase.from("racing_horses").select("id,name").in("name", unique).limit(200);
  for (const row of data ?? []) {
    const key = horseNameKey(String(row.name ?? ""));
    if (key && !map.has(key)) map.set(key, String(row.id));
  }
  return map;
}

async function followingIds(userId: string, racingIds: string[]) {
  const set = new Set<string>();
  if (!racingIds.length) return set;
  const { data } = await supabase.from("racing_follows").select("horse_id").eq("user_id", userId).eq("kind", "horse").in("horse_id", racingIds);
  for (const row of data ?? []) if (row.horse_id) set.add(String(row.horse_id));
  return set;
}

export async function listFoalRaces(userId: string, now = Date.now()): Promise<{ parents: ParentHorse[]; races: FoalRaceRow[] }> {
  if (!foalRaceUpdatesOn()) return { parents: [], races: [] };
  const parents = await ownedParentHorses(userId);
  if (!parents.length) return { parents, races: [] };
  const parentKeys = new Map(parents.map((row) => [row.key, row]));
  const from = dayShift(-10, now);
  const through = dayShift(14, now);
  const { data, error } = await supabase
    .from("formfav_entries")
    .select("horse_key,horse_name,race_date,slug,race_number,sire,dam,scratched,position")
    .gte("race_date", from)
    .lte("race_date", through)
    .order("race_date", { ascending: true })
    .limit(2000);
  if (error) {
    if (schemaMissing(error)) warnOnce("foal-race-entries", "[foal-race] formfav_entries is not available yet.");
    return { parents, races: [] };
  }
  const races: FoalRaceRow[] = [];
  const seen = new Set<string>();
  for (const row of data ?? []) {
    const horseName = String(row.horse_name ?? "").trim();
    if (!horseName) continue;
    const self = parentKeys.get(horseNameKey(horseName)) ?? null;
    const damKey = horseNameKey(String(row.dam ?? ""));
    const sireKey = horseNameKey(String(row.sire ?? ""));
    const parent = self || (damKey && parentKeys.get(damKey)) || (sireKey && parentKeys.get(sireKey)) || null;
    if (!parent) continue;
    const stamp = `${row.horse_key}|${row.race_date}|${row.slug}|${row.race_number}`;
    if (seen.has(stamp)) continue;
    seen.add(stamp);
    const scratched = row.scratched === true;
    const position = typeof row.position === "number" ? row.position : null;
    const relation = self ? "self" : "foal";
    races.push({
      horseName,
      horseKey: String(row.horse_key ?? ""),
      racingHorseId: null,
      parentName: parent.name,
      parentRole: self ? "self" : damKey && parentKeys.has(damKey) ? "dam" : "sire",
      relation,
      raceDate: String(row.race_date ?? ""),
      track: String(row.slug ?? ""),
      raceNumber: typeof row.race_number === "number" ? row.race_number : null,
      status: scratched ? "scratched" : position ? "result" : "entered",
      position,
      following: false,
    });
  }
  const ids = await racingIdByName(races.map((row) => row.horseName));
  const following = await followingIds(userId, [...ids.values()]);
  for (const race of races) {
    const id = ids.get(horseNameKey(race.horseName)) ?? null;
    race.racingHorseId = id;
    race.following = !!(id && following.has(id));
  }
  return { parents, races };
}

async function peopleForParent(parentName: string) {
  const key = horseNameKey(parentName);
  if (!key) return [] as string[];
  const people = new Set<string>();
  const { data: owners } = await supabase.from("owner_horses").select("id,owner_id,name").ilike("name", parentName.trim()).limit(80);
  const matchedOwnerIds: string[] = [];
  for (const row of owners ?? []) {
    if (horseNameKey(String(row.name ?? "")) !== key) continue;
    if (row.owner_id) people.add(String(row.owner_id));
    matchedOwnerIds.push(String(row.id));
  }
  if (matchedOwnerIds.length) {
    const { data: members } = await supabase
      .from("owner_horse_members")
      .select("account_id")
      .in("horse_id", matchedOwnerIds)
      .eq("status", "accepted");
    for (const row of members ?? []) if (row.account_id) people.add(String(row.account_id));
  }
  const { data: barn } = await supabase.from("member_horses").select("id,stable_id,inventory,owner_horse_id").limit(3000);
  const stableIds = new Set<string>();
  for (const row of barn ?? []) {
    const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as { horseName?: unknown }) : {};
    if (horseNameKey(String(inventory.horseName ?? "")) !== key) continue;
    if (row.stable_id) stableIds.add(String(row.stable_id));
    if (row.owner_horse_id) {
      const { data: owner } = await supabase.from("owner_horses").select("owner_id").eq("id", row.owner_horse_id).maybeSingle();
      if (owner?.owner_id) people.add(String(owner.owner_id));
    }
  }
  if (stableIds.size) {
    const { data: memberships } = await supabase.from("stable_memberships").select("user_id").in("stable_id", [...stableIds]);
    for (const row of memberships ?? []) if (row.user_id) people.add(String(row.user_id));
  }
  return [...people];
}

async function pedigreeForEvent(event: FoalRaceEvent) {
  if (event.dam || event.sire) return { dam: String(event.dam ?? ""), sire: String(event.sire ?? "") };
  const name = event.horse.trim();
  if (!name) return { dam: "", sire: "" };
  const { data: racing } = await supabase.from("racing_horses").select("sire,dam").ilike("name", name).limit(1).maybeSingle();
  if (racing?.dam || racing?.sire) return { dam: String(racing.dam ?? ""), sire: String(racing.sire ?? "") };
  const { data: profile } = await supabase.from("formfav_horse_profiles").select("sire,dam").ilike("horse_name", name).limit(1).maybeSingle();
  if (profile?.dam || profile?.sire) return { dam: String(profile.dam ?? ""), sire: String(profile.sire ?? "") };
  const { data: entry } = await supabase
    .from("formfav_entries")
    .select("sire,dam")
    .ilike("horse_name", name)
    .order("race_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  return { dam: String(entry?.dam ?? ""), sire: String(entry?.sire ?? "") };
}

function alertCopy(event: FoalRaceEvent, parentName: string, role: "self" | "dam" | "sire") {
  const horse = event.horse.trim() || "A horse";
  const parent = parentName.trim();
  const relation = role === "self" ? "your horse" : role === "dam" ? `${parent}'s foal` : `a foal by ${parent}`;
  if (event.kind === "race_result") {
    return {
      title: `${horse} has a result`,
      body: clip(`${horse}, ${relation}, ${event.body || event.title || "has a race result"}.`),
    };
  }
  if (event.kind === "race_scratch") {
    return {
      title: `${horse} was scratched`,
      body: clip(`${horse}, ${relation}, was scratched. ${event.body ?? ""}`.trim()),
    };
  }
  return {
    title: `${horse} is entered`,
    body: clip(`${horse}, ${relation}, is entered to race. ${event.body ?? ""}`.trim()),
  };
}

function sendRaceAlert(to: string[], event: FoalRaceEvent, parentName: string, role: "self" | "dam" | "sire") {
  if (!to.length) return 0;
  const copy = alertCopy(event, parentName, role);
  const ref = `foal-race:${event.kind}:${event.ref || event.key || event.horse}:${horseNameKey(parentName)}:${role}`;
  notify({
    kind: "foal_race",
    to,
    actor: null,
    title: copy.title,
    body: copy.body,
    link: "/account/horses#foal-races",
    ref,
  });
  return to.length;
}

/** Notify people who keep the racing horse, or its dam or sire. Never throws. */
export async function notifyFoalRaceEvents(events: FoalRaceEvent[]) {
  if (!foalRaceUpdatesOn() || !events.length) return 0;
  let sent = 0;
  for (const event of events) {
    if (!["race_entry", "race_scratch", "race_result", "race_change"].includes(String(event.kind))) continue;
    try {
      const selfPeople = await peopleForParent(event.horse);
      sent += sendRaceAlert(selfPeople, event, event.horse, "self");
      const already = new Set(selfPeople);
      const pedigree = await pedigreeForEvent(event);
      const parents: { name: string; role: "dam" | "sire" }[] = [];
      if (pedigree.dam) parents.push({ name: pedigree.dam, role: "dam" });
      if (pedigree.sire) parents.push({ name: pedigree.sire, role: "sire" });
      for (const parent of parents) {
        const to = (await peopleForParent(parent.name)).filter((id) => !already.has(id));
        sent += sendRaceAlert(to, event, parent.name, parent.role);
      }
    } catch {
      /* A missing racing table skips this event. */
    }
  }
  await notifySettled();
  return sent;
}

export async function scanUpcomingFoalRaces(now = Date.now()) {
  if (!foalRaceUpdatesOn()) return 0;
  const today = new Date(now).toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("formfav_entries")
    .select("id,horse_key,horse_name,race_date,slug,race_number,sire,dam,scratched,position")
    .gte("race_date", today)
    .lte("race_date", dayShift(3, now))
    .limit(1500);
  if (error) {
    if (schemaMissing(error)) warnOnce("foal-race-scan", "[foal-race] upcoming entries are not available yet.");
    return 0;
  }
  const events: FoalRaceEvent[] = [];
  for (const row of data ?? []) {
    if (!row.horse_name) continue;
    events.push({
      key: String(row.horse_key ?? ""),
      ref: `entry:${row.id}`,
      kind: row.scratched ? "race_scratch" : row.position ? "race_result" : "race_entry",
      horse: String(row.horse_name),
      dam: row.dam,
      sire: row.sire,
      body: [row.slug, row.race_number ? `race ${row.race_number}` : null, row.race_date].filter(Boolean).join(" · "),
    });
  }
  return notifyFoalRaceEvents(events);
}

let timer: NodeJS.Timeout | null = null;
export function startFoalRaceUpdates(): boolean {
  if (timer || process.env.NODE_ENV === "test" || !foalRaceUpdatesOn()) return false;
  const tick = () => void scanUpcomingFoalRaces().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 30 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}
