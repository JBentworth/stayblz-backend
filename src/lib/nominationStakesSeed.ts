// Stakes copied from official nomination forms. The shop reads these with the database
// rows. A database row with the same track, name, and year keeps its own values; an empty
// field is filled from this file. Nothing here is written back to the database.
import seedFile from "../data/nominationStakesSeed.json";
import type { Catalog } from "./nominations";

type SeedTrack = { id: string; slug: string; name: string; city: string; state: string; official_url: string };
type SeedPayee = Record<string, unknown> & { id: string; key: string };
type SeedRace = Record<string, unknown> & {
  id: string;
  name: string;
  year: number;
  track_slug: string;
  payee_key: string | null;
  region_slugs: string[];
  deadlines: Record<string, unknown>[];
};

const seed = seedFile as { tracks: SeedTrack[]; payees: SeedPayee[]; races: SeedRace[] };

export function nominationRaceKey(track: string, name: string, year: unknown) {
  const norm = (value: string) =>
    value
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const title = norm(name).replace(/\b20\d{2}\b/g, " ").replace(/\s+/g, " ").trim();
  const trackKey = norm(track).replace(/\brace course\b/g, " ").replace(/\s+/g, " ").trim();
  return `${trackKey}|${title}|${year}`;
}

function empty(value: unknown) {
  return value == null || (typeof value === "string" && !value.trim());
}

const FILL = [
  "grade",
  "distance",
  "eligibility_note",
  "trials_text",
  "finals_text",
  "form_url",
  "source_url",
  "source_label",
  "state",
  "eligibility_breed",
  "purse_added_cents",
  "purse_estimated_cents",
  "foal_year_min",
  "foal_year_max",
] as const;

/** Adds the seed to a catalog. Tests leave it off unless NOMINATION_STAKES_SEED=on. */
export function applyNominationSeed(catalog: Catalog) {
  if (process.env.NODE_ENV === "test" && process.env.NOMINATION_STAKES_SEED !== "on") return catalog;
  const slugToId = new Map<string, string>();
  for (const track of catalog.tracks.values()) {
    const slug = String(track.slug ?? "").trim();
    if (slug) slugToId.set(slug, String(track.id));
  }
  for (const track of seed.tracks) {
    if (slugToId.has(track.slug)) continue;
    catalog.tracks.set(track.id, {
      id: track.id,
      slug: track.slug,
      name: track.name,
      short_name: "",
      city: track.city,
      state: track.state,
      official_url: track.official_url,
    });
    slugToId.set(track.slug, track.id);
  }
  for (const payee of seed.payees) {
    if (!catalog.payees.has(payee.id)) catalog.payees.set(payee.id, payee);
  }
  const regionBySlug = new Map([...catalog.regions.values()].map((region) => [region.slug, region.id]));
  const existing = new Map<string, Record<string, unknown>>();
  for (const race of catalog.races) {
    const track = race.track_id ? catalog.tracks.get(String(race.track_id)) : undefined;
    const slug = String(track?.slug ?? track?.name ?? "");
    existing.set(nominationRaceKey(slug, String(race.name ?? ""), race.year), race);
  }
  for (const row of seed.races) {
    const key = nominationRaceKey(row.track_slug, row.name, row.year);
    const prior = existing.get(key);
    if (prior) {
      for (const field of FILL) {
        if (empty(prior[field]) && !empty(row[field])) prior[field] = row[field];
      }
      if (empty(prior.payee_id) && row.payee_key) {
        const payee = seed.payees.find((item) => item.key === row.payee_key);
        if (payee) prior.payee_id = payee.id;
      }
      const have = catalog.deadlinesByRace.get(String(prior.id)) ?? [];
      if (!have.length) {
        for (const deadline of row.deadlines) catalog.deadlines.push({ ...deadline, race_id: prior.id });
      } else {
        for (const deadline of have) {
          const match = row.deadlines.find((item) => String(item.due_on ?? "") === String(deadline.due_on ?? "") || String(item.label ?? "") === String(deadline.label ?? ""));
          if (!match) continue;
          if (deadline.amount_cents == null && match.amount_cents != null) deadline.amount_cents = match.amount_cents;
          if ((!deadline.amount_note || deadline.amount_note === "") && match.amount_note) deadline.amount_note = match.amount_note;
          if ((!deadline.deadline_basis || deadline.deadline_basis === "unknown") && match.deadline_basis) deadline.deadline_basis = match.deadline_basis;
        }
      }
      continue;
    }
    const trackId = slugToId.get(row.track_slug) ?? null;
    const payee = row.payee_key ? seed.payees.find((item) => item.key === row.payee_key) : undefined;
    const { deadlines, region_slugs, track_slug: _slug, payee_key: _payee, ...race } = row;
    catalog.races.push({ ...race, track_id: trackId, payee_id: payee?.id ?? null });
    for (const slug of region_slugs) {
      const regionId = regionBySlug.get(slug);
      if (!regionId) continue;
      const list = catalog.regionIds.get(row.id) ?? [];
      list.push(regionId);
      catalog.regionIds.set(row.id, list);
    }
    for (const deadline of deadlines) catalog.deadlines.push(deadline);
    existing.set(key, race);
  }
  catalog.deadlinesByRace = byRace(catalog.deadlines);
  return catalog;
}

function byRace(rows: Record<string, unknown>[]) {
  const map = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const id = String(row.race_id);
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

export function stakesSeedCounts() {
  const keys = new Set<string>();
  const duplicates: string[] = [];
  for (const race of seed.races) {
    const key = nominationRaceKey(race.track_slug, race.name, race.year);
    if (keys.has(key)) duplicates.push(key);
    keys.add(key);
  }
  return {
    tracks: seed.tracks.length,
    payees: seed.payees.length,
    races: seed.races.length,
    deadlines: seed.races.reduce((sum, race) => sum + race.deadlines.length, 0),
    duplicates,
  };
}
