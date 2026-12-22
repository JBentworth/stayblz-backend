// Stakes leads copied from nomination forms and calendars. None is verified, so only staff see them, as drafts,
// next to the database rows. A database row with the same track, name, and year keeps its own values; an empty
// field is filled from this file for staff. Members get only fillSeedBreed. Nothing here is written to the database.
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

/** Records which columns of a database row were filled in memory from the seed, for admin screens. */
function markFilled(row: Record<string, unknown>, fields: string[]) {
  if (!fields.length) return;
  const prior = Array.isArray(row.seed_filled) ? (row.seed_filled as string[]) : [];
  row.seed_filled = [...new Set([...prior, ...fields])];
}

const SEED_RACE_IDS = new Set(seed.races.map((race) => race.id));
const SEED_DEADLINE_IDS = new Set(seed.races.flatMap((race) => race.deadlines.map((deadline) => String(deadline.id))));

/** True when this id is a race or deadline from the seed file. Those are read-only: no database row has them. */
export function isSeedId(kind: "race" | "deadline", id: unknown) {
  return (kind === "race" ? SEED_RACE_IDS : SEED_DEADLINE_IDS).has(String(id ?? ""));
}

/** The seed race with this id: its name, and the published race staff made from it, when a member's catalog has one. */
export function seedRace(id: string, catalog: Catalog) {
  const row = seed.races.find((race) => race.id === id);
  if (!row) return null;
  const key = nominationRaceKey(row.track_slug, row.name, row.year);
  const published = catalog.races.find((race) => catalogKey(catalog, race) === key);
  return { name: row.name, publishedId: published ? String(published.id) : null };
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

/** Tests leave the seed off unless NOMINATION_STAKES_SEED=on. */
const seedOff = () => process.env.NODE_ENV === "test" && process.env.NOMINATION_STAKES_SEED !== "on";

function catalogKey(catalog: Catalog, race: Record<string, unknown>) {
  const track = race.track_id ? catalog.tracks.get(String(race.track_id)) : undefined;
  return nominationRaceKey(String(track?.slug ?? track?.name ?? ""), String(race.name ?? ""), race.year);
}

/**
 * For members. A published race with no breed stored takes it from the seed: the shop always filters by breed, so the
 * race would vanish otherwise. It still counts as not set until staff store it. No other lead value, and no seed race or deadline, is ever added to what members see.
 */
export function fillSeedBreed(catalog: Catalog) {
  if (seedOff()) return;
  const missing = catalog.races.filter((race) => empty(race.eligibility_breed));
  if (!missing.length) return;
  const breeds = new Map(seed.races.map((row) => [nominationRaceKey(row.track_slug, row.name, row.year), row.eligibility_breed]));
  for (const race of missing) {
    const breed = breeds.get(catalogKey(catalog, race));
    if (!breed) continue;
    race.eligibility_breed = breed;
    markFilled(race, ["eligibility_breed"]);
  }
}

/** For staff only: adds the seed to a catalog as drafts. Never call this for a member's catalog. */
export function applyNominationSeed(catalog: Catalog) {
  if (seedOff()) return catalog;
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
  for (const race of catalog.races) existing.set(catalogKey(catalog, race), race);
  for (const row of seed.races) {
    const key = nominationRaceKey(row.track_slug, row.name, row.year);
    const prior = existing.get(key);
    if (prior) {
      const filled: string[] = [];
      for (const field of FILL) {
        if (empty(prior[field]) && !empty(row[field])) {
          prior[field] = row[field];
          filled.push(field);
        }
      }
      if (empty(prior.payee_id) && row.payee_key) {
        const payee = seed.payees.find((item) => item.key === row.payee_key);
        if (payee) {
          prior.payee_id = payee.id;
          filled.push("payee_id");
        }
      }
      markFilled(prior, filled);
      const have = catalog.deadlinesByRace.get(String(prior.id)) ?? [];
      if (!have.length) {
        // Seed deadlines under a database race are still seed rows: no database row has these ids.
        for (const deadline of row.deadlines) catalog.deadlines.push({ ...deadline, race_id: prior.id, status: "draft", seed: true });
      } else {
        for (const deadline of have) {
          const match = row.deadlines.find((item) => String(item.due_on ?? "") === String(deadline.due_on ?? "") || String(item.label ?? "") === String(deadline.label ?? ""));
          if (!match) continue;
          const from: string[] = [];
          if (deadline.amount_cents == null && match.amount_cents != null) {
            deadline.amount_cents = match.amount_cents;
            from.push("amount_cents");
          }
          if ((!deadline.amount_note || deadline.amount_note === "") && match.amount_note) {
            deadline.amount_note = match.amount_note;
            from.push("amount_note");
          }
          if ((!deadline.deadline_basis || deadline.deadline_basis === "unknown") && match.deadline_basis && match.deadline_basis !== "unknown") {
            deadline.deadline_basis = match.deadline_basis;
            from.push("deadline_basis");
          }
          markFilled(deadline, from);
        }
      }
      continue;
    }
    const trackId = slugToId.get(row.track_slug) ?? null;
    const payee = row.payee_key ? seed.payees.find((item) => item.key === row.payee_key) : undefined;
    const { deadlines, region_slugs, track_slug: _slug, payee_key: _payee, ...race } = row;
    catalog.races.push({ ...race, status: "draft", track_id: trackId, payee_id: payee?.id ?? null });
    for (const slug of region_slugs) {
      const regionId = regionBySlug.get(slug);
      if (!regionId) continue;
      const list = catalog.regionIds.get(row.id) ?? [];
      list.push(regionId);
      catalog.regionIds.set(row.id, list);
    }
    for (const deadline of deadlines) catalog.deadlines.push({ ...deadline, status: "draft", seed: true });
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
