/**
 * Trainers associated with a Claim Game track, from stored Stayblz rows only.
 * Trainer phone, email, and website are not on file in race or Claim Game data,
 * so those fields stay empty. Track websites come from the nominations hub seed
 * only when that seed already stores an official URL.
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

async function quietRows(label: string, run: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await run();
    if (result.error) {
      if (!schemaMissing(result.error)) warnOnce(label, `[claim-game] ${label} could not be read.`);
      return [];
    }
    return result.data ?? [];
  } catch {
    return [];
  }
}

async function trainersFromValueRows(track: string, into: Map<string, string>) {
  const rows = await quietRows("claim-game-value-trainers", () =>
    supabase.from("claim_game_value_entries").select("trainer,track_name").limit(2000),
  );
  for (const row of rows) {
    if (tracksMatch(String(row.track_name ?? ""), track)) addTrainer(into, row.trainer);
  }
}

async function trainersFromCards(track: string, into: Map<string, string>) {
  const cards = await quietRows("claim-game-card-trainers", () =>
    supabase.from("formfav_cards").select("code,race_date,slug,race_number,track").limit(2000),
  );
  const keys = new Set(
    cards
      .filter((card) => tracksMatch(String(card.track ?? ""), track))
      .map((card) => `${card.code}|${card.race_date}|${card.slug}|${card.race_number}`),
  );
  if (!keys.size) return;
  const entries = await quietRows("claim-game-entry-trainers", () =>
    supabase.from("formfav_entries").select("code,race_date,slug,race_number,trainer_name,scratched").limit(4000),
  );
  for (const row of entries) {
    if (row.scratched === true) continue;
    if (!keys.has(`${row.code}|${row.race_date}|${row.slug}|${row.race_number}`)) continue;
    addTrainer(into, row.trainer_name);
  }
}

async function trainersFromHistory(track: string, into: Map<string, string>) {
  const races = await quietRows("claim-game-history-races", () =>
    supabase.from("formfav_races").select("id,track").limit(2000),
  );
  const ids = races.filter((race) => tracksMatch(String(race.track ?? ""), track)).map((race) => race.id).filter((id) => id != null);
  if (!ids.length) return;
  const starts = await quietRows("claim-game-history-starts", () =>
    supabase.from("formfav_starts").select("race_id,trainer_id").in("race_id", ids.slice(0, 500)).limit(4000),
  );
  const trainerIds = [...new Set(starts.map((row) => row.trainer_id).filter((id) => id != null))];
  if (!trainerIds.length) return;
  const people = await quietRows("claim-game-history-people", () =>
    supabase.from("formfav_people").select("id,name,kind").in("id", trainerIds.slice(0, 500)).limit(500),
  );
  for (const person of people) {
    if (person.kind && person.kind !== "trainer") continue;
    addTrainer(into, person.name);
  }
}

export async function loadTrackTrainers(userId: string, track: string): Promise<TrackTrainersPayload> {
  const requested = track.replace(/\s+/g, " ").trim().slice(0, 120);
  const hub = hubTrackByName(requested);
  const names = new Map<string, string>();
  try {
    const pool = await loadBoardPool(userId);
    for (const entry of pool.entries) {
      if (tracksMatch(String(entry.trackName ?? ""), requested)) addTrainer(names, entry.trainer);
    }
  } catch {
    /* The stored card and history rows below can still answer. */
  }
  await Promise.all([
    trainersFromValueRows(requested, names),
    trainersFromCards(requested, names),
    trainersFromHistory(requested, names),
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
    matchedTrack: hub ? trackDisplayName(hub.name) : null,
    website: officialWebsite(hub?.website ?? null),
    trainers,
  };
}
