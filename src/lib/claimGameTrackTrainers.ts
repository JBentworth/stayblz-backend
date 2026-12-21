/**
 * Trainers associated with a Claim Game track, from stored Stayblz rows only.
 * Trainer phone, email, and website are not on file in race or Claim Game data,
 * so those fields stay empty. Track websites come from the nominations hub seed
 * when that seed stores an official URL, or from a verified official track site.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { loadBoardPool } from "./claimGame";
import { hubTrackByName, trackDisplayName } from "./nominationHub";

type Row = Record<string, unknown>;

export type TrackTrainer = {
  name: string;
  phone: string | null;
  email: string | null;
  website: string | null;
  contactOnFile: boolean;
};

export type TrackTrainersPayload = {
  track: string;
  matchedTrack: string | null;
  website: string | null;
  trainers: TrackTrainer[];
};

const PAGE = 1000;

/**
 * Official sites verified 2026-12-21. Belmont Park is already on the hub seed.
 * hollywoodmahoningvalley.com redirects to the Penn property page for this track.
 */
const VERIFIED_TRACK_WEBSITES: { match: string; website: string }[] = [
  { match: "belmont park", website: "https://www.nyra.com/belmont/" },
  { match: "mahoning valley", website: "https://www.pennentertainment.com/hollywood-mahoning/" },
];

const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function tracksMatch(left: string, right: string) {
  const a = fold(left);
  const b = fold(right);
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function officialWebsite(value: string | null | undefined) {
  const url = String(value ?? "").trim();
  if (!/^https:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function verifiedWebsite(track: string, hubName: string | null) {
  const names = [track, hubName ?? ""].map(fold).filter(Boolean);
  for (const row of VERIFIED_TRACK_WEBSITES) {
    if (names.some((name) => name === row.match || name.includes(row.match) || row.match.includes(name))) {
      return row.website;
    }
  }
  return null;
}

function trainerName(value: unknown) {
  const name = String(value ?? "").replace(/\s+/g, " ").trim();
  return name.length >= 2 && name.length <= 160 ? name : "";
}

function addTrainer(into: Map<string, string>, value: unknown) {
  const name = trainerName(value);
  if (!name) return;
  const key = fold(name);
  if (!into.has(key)) into.set(key, name);
}

function likeNeedles(track: string, hubName: string | null) {
  return [...new Set([track, hubName ?? ""].map((value) => value.replace(/\s+/g, " ").trim()).filter((value) => value.length >= 2))];
}

async function pageRows(
  label: string,
  run: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>,
) {
  const out: Row[] = [];
  try {
    for (let from = 0; from < 50_000; from += PAGE) {
      const result = await run(from, from + PAGE - 1);
      if (result.error) {
        if (!schemaMissing(result.error)) warnOnce(label, `[claim-game] ${label} could not be read.`);
        return out;
      }
      const rows = result.data ?? [];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
  } catch {
    return out;
  }
  return out;
}

function trackFilter(column: string, needles: string[]) {
  return needles.map((needle) => `${column}.ilike.%${needle.replace(/[%_,]/g, "")}%`).join(",");
}

function matchTrackColumn<T extends { or: (value: string) => T; ilike: (column: string, value: string) => T }>(
  query: T,
  column: string,
  needles: string[],
) {
  if (needles.length === 1) return query.ilike(column, `%${needles[0].replace(/[%_,]/g, "")}%`);
  return query.or(trackFilter(column, needles));
}

async function trainersFromValueRows(needles: string[], track: string, into: Map<string, string>) {
  const rows = await pageRows("claim-game-value-trainers", (from, to) =>
    matchTrackColumn(supabase.from("claim_game_value_entries").select("trainer,track_name"), "track_name", needles).order("id").range(from, to),
  );
  for (const row of rows) {
    if (tracksMatch(String(row.track_name ?? ""), track) || needles.some((needle) => tracksMatch(String(row.track_name ?? ""), needle))) {
      addTrainer(into, row.trainer);
    }
  }
}

async function trainersFromCards(needles: string[], track: string, into: Map<string, string>) {
  const cards = await pageRows("claim-game-card-trainers", (from, to) =>
    matchTrackColumn(supabase.from("formfav_cards").select("code,race_date,slug,race_number,track"), "track", needles).order("id").range(from, to),
  );
  const keys = new Set(
    cards
      .filter((card) => tracksMatch(String(card.track ?? ""), track) || needles.some((needle) => tracksMatch(String(card.track ?? ""), needle)))
      .map((card) => `${card.code}|${card.race_date}|${card.slug}|${card.race_number}`),
  );
  const slugs = [...new Set(cards.map((card) => String(card.slug ?? "")).filter(Boolean))];
  if (!keys.size || !slugs.length) return;
  for (let i = 0; i < slugs.length; i += 50) {
    const chunk = slugs.slice(i, i + 50);
    const entries = await pageRows("claim-game-entry-trainers", (from, to) =>
      supabase.from("formfav_entries").select("code,race_date,slug,race_number,trainer_name").in("slug", chunk).order("id").range(from, to),
    );
    for (const row of entries) {
      if (!keys.has(`${row.code}|${row.race_date}|${row.slug}|${row.race_number}`)) continue;
      addTrainer(into, row.trainer_name);
    }
  }
}

async function trainersFromHistory(needles: string[], track: string, into: Map<string, string>) {
  const races = await pageRows("claim-game-history-races", (from, to) =>
    matchTrackColumn(supabase.from("formfav_races").select("id,track"), "track", needles).order("id").range(from, to),
  );
  const ids = races
    .filter((race) => tracksMatch(String(race.track ?? ""), track) || needles.some((needle) => tracksMatch(String(race.track ?? ""), needle)))
    .map((race) => race.id)
    .filter((id) => id != null);
  if (!ids.length) return;
  const trainerIds = new Set<unknown>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const starts = await pageRows("claim-game-history-starts", (from, to) =>
      supabase.from("formfav_starts").select("race_id,horse_id,trainer_id").in("race_id", chunk).order("race_id").order("horse_id").range(from, to),
    );
    for (const row of starts) {
      if (row.trainer_id != null) trainerIds.add(row.trainer_id);
    }
  }
  const idsForPeople = [...trainerIds];
  for (let i = 0; i < idsForPeople.length; i += 100) {
    const chunk = idsForPeople.slice(i, i + 100);
    const people = await pageRows("claim-game-history-people", (from, to) =>
      supabase.from("formfav_people").select("id,name,kind").in("id", chunk).order("id").range(from, to),
    );
    for (const person of people) {
      if (person.kind && person.kind !== "trainer") continue;
      addTrainer(into, person.name);
    }
  }
}

export async function loadTrackTrainers(userId: string, track: string): Promise<TrackTrainersPayload> {
  const requested = track.replace(/\s+/g, " ").trim().slice(0, 120);
  const hub = hubTrackByName(requested);
  const hubName = hub ? trackDisplayName(hub.name) : null;
  const needles = likeNeedles(requested, hub?.name ?? hubName);
  const names = new Map<string, string>();
  try {
    const pool = await loadBoardPool(userId);
    for (const entry of pool.entries) {
      if (tracksMatch(String(entry.trackName ?? ""), requested) || (hubName && tracksMatch(String(entry.trackName ?? ""), hubName))) {
        addTrainer(names, entry.trainer);
      }
    }
  } catch {
    /* The stored card and history rows below can still answer. */
  }
  await Promise.all([
    trainersFromValueRows(needles, requested, names),
    trainersFromCards(needles, requested, names),
    trainersFromHistory(needles, requested, names),
  ]);
  const trainers = [...names.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      phone: null,
      email: null,
      website: null,
      contactOnFile: false,
    }));
  return {
    track: requested,
    matchedTrack: hubName,
    website: officialWebsite(hub?.website ?? null) || verifiedWebsite(requested, hubName),
    trainers,
  };
}
