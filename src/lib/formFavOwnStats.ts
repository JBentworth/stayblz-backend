/**
 * Search and stats computed from races Stayblz already stored.
 * A number is counted only from a final finish position that was stored.
 * Missing fields stay null or empty. Nothing here calls FormFav.
 */
import { sourceLicensed } from "./racingFeed/licence";
import { schemaMissing, warnOnce } from "./schemaGap";
import { savedReadsEnabled } from "./formFavSaved";
import { canonicalTrackName, hrnSlug } from "./hrnRaceMoney";
import { personGroup } from "./personName";
import { supabase } from "./supabase";

const DAY_MS = 86_400_000;

export interface OwnMark {
  saved: true;
  stale: false;
  savedAt: string | null;
  source: "stayblz";
}

interface Start {
  key: string;
  date: string;
  code: string;
  slug: string;
  track: string | null;
  country: string | null;
  raceNumber: number | null;
  horse: string;
  jockey: string | null;
  trainer: string | null;
  position: number;
  barrier: number | null;
  condition: string | null;
  distance: string | null;
  distanceMeters: number | null;
  sire: string | null;
  savedAt: string | null;
}

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown) {
  const textValue = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(textValue) ? textValue : null;
}

function iso(value: unknown) {
  if (!value) return null;
  const at = Date.parse(String(value));
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function metres(distance: string | null) {
  if (!distance) return null;
  const metric = /^(\d+(?:\.\d+)?)\s*m$/i.exec(distance);
  if (metric) return Math.round(Number(metric[1]));
  const furlongs = /^(\d+(?:\.\d+)?)\s*f(?:urlongs?)?$/i.exec(distance);
  if (furlongs) return Math.round(Number(furlongs[1]) * 201.168);
  return null;
}

function cutoff(window?: number) {
  if (!window) return null;
  return new Date(Date.now() - window * DAY_MS).toISOString().slice(0, 10);
}

function inWindow(date: string, window?: number) {
  const from = cutoff(window);
  return !from || date >= from;
}

async function rows<T>(label: string, read: () => Promise<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  if (!savedReadsEnabled()) return null;
  try {
    const { data, error } = await read();
    if (error) {
      if (!schemaMissing(error)) warnOnce(`formfav-own-${label}`, "[formfav] stored racing stats could not be read.");
      return null;
    }
    return data;
  } catch {
    warnOnce(`formfav-own-${label}`, "[formfav] stored racing stats could not be read.");
    return null;
  }
}

function mark(times: Array<string | null>): OwnMark {
  const savedAt = times.filter((time): time is string => !!time).sort()[0] ?? null;
  return { saved: true, stale: false, savedAt, source: "stayblz" };
}

function rate(part: number, whole: number) {
  return whole > 0 ? part / whole : null;
}

function tally(starts: Start[]) {
  const wins = starts.filter((start) => start.position === 1).length;
  const places = starts.filter((start) => start.position >= 1 && start.position <= 3).length;
  return {
    totalStarts: starts.length,
    wins,
    seconds: starts.filter((start) => start.position === 2).length,
    thirds: starts.filter((start) => start.position === 3).length,
    winRate: rate(wins, starts.length),
    placeRate: rate(places, starts.length),
  };
}

/** One track, whether the stored row used a slug, a short name, or the published name. */
export function trackVenue(track: string | null | undefined, slug?: string | null) {
  const key = hrnSlug(track) ?? hrnSlug(slug) ?? (slug || track || "").trim().toLowerCase();
  if (!key) return null;
  const named = canonicalTrackName(key) ?? canonicalTrackName(track) ?? canonicalTrackName(slug);
  if (named) return { key, venue: named };
  const source = track && !/^[a-z0-9-]+$/.test(track) ? track : key;
  const venue = source
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
  return { key, venue: venue || key };
}

function group(starts: Start[], keyOf: (start: Start) => string | null, label: string) {
  const buckets = new Map<string, Start[]>();
  for (const start of starts) {
    const key = keyOf(start);
    if (!key) continue;
    const list = buckets.get(key) ?? [];
    list.push(start);
    buckets.set(key, list);
  }
  const rows = [...buckets.entries()].map(([key, list]) => ({ [label]: key, ...tally(list) })) as Array<
    ReturnType<typeof tally> & Record<string, string | number | null>
  >;
  return rows.sort((a, b) => Number(b.totalStarts) - Number(a.totalStarts) || String(a[label]).localeCompare(String(b[label])));
}

function groupTracks(starts: Start[]) {
  const buckets = new Map<string, { venue: string; starts: Start[] }>();
  for (const start of starts) {
    const named = trackVenue(start.track, start.slug);
    if (!named) continue;
    const held = buckets.get(named.key) ?? { venue: named.venue, starts: [] };
    held.starts.push(start);
    if (named.venue.length > held.venue.length) held.venue = named.venue;
    buckets.set(named.key, held);
  }
  return [...buckets.values()]
    .map((row) => ({ venue: row.venue, ...tally(row.starts) }))
    .sort((a, b) => b.totalStarts - a.totalStarts || a.venue.localeCompare(b.venue));
}

async function entryStarts(filter: { code?: string; slug?: string; horseKey?: string; name?: string; role?: "jockey" | "trainer" }): Promise<Start[]> {
  const entries = await rows<Record<string, unknown>[]>("entries", async () => {
    let query = supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_key,horse_name,jockey_name,trainer_name,barrier,scratched,position,sire,last_seen_at")
      .limit(4000);
    if (filter.code) query = query.eq("code", filter.code);
    if (filter.slug) query = query.eq("slug", filter.slug);
    if (filter.horseKey) query = query.eq("horse_key", filter.horseKey);
    if (filter.name && filter.role === "jockey") query = query.ilike("jockey_name", `%${filter.name.split(/\s+/).filter(Boolean).slice(-1)[0] ?? filter.name}%`);
    if (filter.name && filter.role === "trainer") query = query.ilike("trainer_name", `%${filter.name.split(/\s+/).filter(Boolean).slice(-1)[0] ?? filter.name}%`);
    return query;
  });
  if (!entries?.length) return [];
  const cards = await rows<Record<string, unknown>[]>("cards", async () =>
    supabase.from("formfav_cards").select("code,race_date,slug,race_number,track,country,condition,distance,last_seen_at").limit(4000),
  );
  const cardByRace = new Map((cards ?? []).map((card) => [`${card.code}|${String(card.race_date).slice(0, 10)}|${card.slug}|${card.race_number}`, card]));
  const out: Start[] = [];
  for (const entry of entries) {
    if (entry.scratched === true) continue;
    const position = Number(entry.position);
    const date = day(entry.race_date);
    const horse = text(entry.horse_name, 120);
    if (!Number.isInteger(position) || position < 1 || !date || !horse) continue;
    const card = cardByRace.get(`${entry.code}|${date}|${entry.slug}|${entry.race_number}`);
    const distance = text(card?.distance, 40);
    out.push({
      key: `${entry.code}|${date}|${entry.slug}|${entry.race_number}|${fold(horse)}`,
      date,
      code: String(entry.code ?? ""),
      slug: String(entry.slug ?? ""),
      track: text(card?.track, 120) ?? text(entry.slug, 100),
      country: text(card?.country, 8),
      raceNumber: Number.isInteger(Number(entry.race_number)) ? Number(entry.race_number) : null,
      horse,
      jockey: text(entry.jockey_name, 120),
      trainer: text(entry.trainer_name, 120),
      position,
      barrier: Number.isInteger(Number(entry.barrier)) ? Number(entry.barrier) : null,
      condition: text(card?.condition, 80),
      distance,
      distanceMeters: metres(distance),
      sire: text(entry.sire, 120),
      savedAt: iso(entry.last_seen_at) ?? iso(card?.last_seen_at),
    });
  }
  return out;
}

async function historyStarts(role: "jockey" | "trainer" | "horse", name: string, code?: string): Promise<Start[]> {
  const people = role === "horse"
    ? null
    : (await rows<Record<string, unknown>[]>("history-people", async () =>
        supabase.from("formfav_people").select("id,kind,name").eq("kind", role).ilike("name", `%${name.split(/\s+/).filter(Boolean).slice(-1)[0] ?? name}%`).limit(40),
      ))?.filter((row) => typeof row.name === "string" && personGroup(row.name) === personGroup(name)) ?? null;
  const horses = role === "horse"
    ? await rows<Record<string, unknown>[]>("history-horses", async () => {
        let query = supabase.from("formfav_horses").select("id,horse_name,code").ilike("horse_name", name).limit(5);
        if (code) query = query.eq("code", code);
        return query;
      })
    : null;
  const ids = (role === "horse" ? horses : people)?.map((row) => row.id).filter((id) => id != null) ?? [];
  if (!ids.length) return [];
  const starts = await rows<Record<string, unknown>[]>("history-starts", async () => {
    const column = role === "horse" ? "horse_id" : role === "jockey" ? "jockey_id" : "trainer_id";
    return supabase.from("formfav_starts").select("race_id,horse_id,position,jockey_id,trainer_id").in(column, ids).limit(4000);
  });
  if (!starts?.length) return [];
  const raceIds = [...new Set(starts.map((row) => row.race_id))];
  const horseIds = [...new Set(starts.map((row) => row.horse_id))];
  const races = await rows<Record<string, unknown>[]>("history-races", async () =>
    supabase.from("formfav_races").select("id,race_date,code,slug,track,country,race_number,distance").in("id", raceIds).limit(4000),
  );
  const horseRows = await rows<Record<string, unknown>[]>("history-horse-names", async () =>
    supabase.from("formfav_horses").select("id,horse_name").in("id", horseIds).limit(4000),
  );
  const raceById = new Map((races ?? []).map((race) => [race.id, race]));
  const horseById = new Map((horseRows ?? []).map((horse) => [horse.id, text(horse.horse_name, 120)]));
  const out: Start[] = [];
  for (const start of starts) {
    const race = raceById.get(start.race_id);
    const horse = horseById.get(start.horse_id);
    const position = Number(start.position);
    const date = day(race?.race_date);
    if (!race || !horse || !date || !Number.isInteger(position) || position < 1) continue;
    if (code && race.code !== code) continue;
    const distance = text(race.distance, 40);
    out.push({
      key: `${race.code}|${date}|${race.slug}|${race.race_number}|${fold(horse)}`,
      date,
      code: String(race.code ?? ""),
      slug: String(race.slug ?? ""),
      track: text(race.track, 120) ?? text(race.slug, 100),
      country: text(race.country, 8),
      raceNumber: Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null,
      horse,
      jockey: role === "jockey" ? name : null,
      trainer: role === "trainer" ? name : null,
      position,
      barrier: null,
      condition: null,
      distance,
      distanceMeters: metres(distance),
      sire: null,
      savedAt: null,
    });
  }
  return out;
}

async function racingStarts(role: "jockey" | "trainer" | "horse" | "track", name: string): Promise<Start[]> {
  const days = await rows<Record<string, unknown>[]>("racing-days", async () =>
    supabase.from("racing_days").select("id,track_id,race_date,status,source,published_at").eq("status", "published").limit(400),
  );
  const licensed = (days ?? []).filter((dayRow) => sourceLicensed(typeof dayRow.source === "string" ? dayRow.source : ""));
  if (!licensed.length) return [];
  const trackIds = [...new Set(licensed.map((dayRow) => String(dayRow.track_id)))];
  const tracks = await rows<Record<string, unknown>[]>("racing-tracks", async () =>
    supabase.from("racing_tracks").select("id,name,code,country,source").in("id", trackIds).limit(200),
  );
  const trackById = new Map((tracks ?? []).map((track) => [String(track.id), track]));
  const wantedDays = licensed.filter((dayRow) => {
    const track = trackById.get(String(dayRow.track_id));
    if (!track || !sourceLicensed(typeof track.source === "string" ? track.source : "")) return false;
    if (role !== "track") return true;
    const trackName = text(track.name, 80) ?? "";
    const code = text(track.code, 6) ?? "";
    const slug = trackName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return slug === name || code.toLowerCase() === name || fold(trackName) === fold(name);
  });
  if (!wantedDays.length) return [];
  const races = await rows<Record<string, unknown>[]>("racing-races", async () =>
    supabase.from("racing_races").select("id,day_id,race_number,breed,distance_value,distance_unit,track_condition,surface,status").in("day_id", wantedDays.map((dayRow) => String(dayRow.id))).limit(2000),
  );
  if (!races?.length) return [];
  const runners = await rows<Record<string, unknown>[]>("racing-runners", async () =>
    supabase.from("racing_runners").select("race_id,horse_id,jockey_id,trainer_id,post_position,scratched,finish_position,updated_at").in("race_id", races.map((race) => String(race.id))).limit(4000),
  );
  if (!runners?.length) return [];
  const horseIds = [...new Set(runners.map((runner) => String(runner.horse_id)))];
  const personIds = [...new Set(runners.flatMap((runner) => [runner.jockey_id, runner.trainer_id]).filter((id) => typeof id === "string"))];
  const horses = await rows<Record<string, unknown>[]>("racing-horses", async () =>
    supabase.from("racing_horses").select("id,name,sire").in("id", horseIds).limit(2000),
  );
  const people = personIds.length
    ? await rows<Record<string, unknown>[]>("racing-people", async () => supabase.from("racing_people").select("id,name").in("id", personIds).limit(2000))
    : [];
  const horseById = new Map((horses ?? []).map((horse) => [String(horse.id), horse]));
  const personById = new Map((people ?? []).map((person) => [String(person.id), text(person.name, 80)]));
  const dayById = new Map(wantedDays.map((dayRow) => [String(dayRow.id), dayRow]));
  const raceById = new Map(races.map((race) => [String(race.id), race]));
  const out: Start[] = [];
  for (const runner of runners) {
    if (runner.scratched === true) continue;
    const position = Number(runner.finish_position);
    if (!Number.isInteger(position) || position < 1) continue;
    const race = raceById.get(String(runner.race_id));
    const dayRow = race ? dayById.get(String(race.day_id)) : null;
    const track = dayRow ? trackById.get(String(dayRow.track_id)) : null;
    const horse = horseById.get(String(runner.horse_id));
    const horseName = text(horse?.name, 40);
    const date = day(dayRow?.race_date);
    if (!race || !track || !horseName || !date) continue;
    const jockey = typeof runner.jockey_id === "string" ? personById.get(runner.jockey_id) ?? null : null;
    const trainer = typeof runner.trainer_id === "string" ? personById.get(runner.trainer_id) ?? null : null;
    if (role === "horse" && fold(horseName) !== fold(name)) continue;
    if (role === "jockey" && (!jockey || personGroup(jockey) !== personGroup(name))) continue;
    if (role === "trainer" && (!trainer || personGroup(trainer) !== personGroup(name))) continue;
    const unit = text(race.distance_unit, 12);
    const value = race.distance_value == null ? null : Number(race.distance_value);
    const distance = value != null && unit ? `${value} ${unit}` : null;
    const distanceMeters = value != null && unit === "meters" ? Math.round(value) : value != null && unit === "furlongs" ? Math.round(value * 201.168) : null;
    const breed = String(race.breed ?? "");
    out.push({
      key: `racing|${date}|${track.code}|${race.race_number}|${fold(horseName)}`,
      date,
      code: breed === "harness" ? "harness" : "gallops",
      slug: String(track.code ?? "").toLowerCase(),
      track: text(track.name, 80),
      country: text(track.country, 8),
      raceNumber: Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null,
      horse: horseName,
      jockey,
      trainer,
      position,
      barrier: Number.isInteger(Number(runner.post_position)) ? Number(runner.post_position) : null,
      condition: text(race.track_condition, 40) ?? text(race.surface, 20),
      distance,
      distanceMeters,
      sire: text(horse?.sire, 40),
      savedAt: iso(runner.updated_at) ?? iso(dayRow?.published_at),
    });
  }
  return out;
}

/** Same start from two stored sources: date, canonical track, race number, and horse name. */
function startIdentity(start: Pick<Start, "date" | "track" | "slug" | "raceNumber" | "horse">) {
  const venue = trackVenue(start.track, start.slug);
  const track = venue?.key ?? fold(start.slug || start.track || "");
  return `${start.date}|${track}|${start.raceNumber ?? ""}|${fold(start.horse)}`;
}

function merge(groups: Start[][]) {
  const seen = new Set<string>();
  const out: Start[] = [];
  for (const group of groups) {
    for (const start of group) {
      const id = startIdentity(start);
      if (seen.has(id) || seen.has(start.key)) continue;
      seen.add(id);
      seen.add(start.key);
      out.push(start);
    }
  }
  return out;
}

function finishOf(value: unknown) {
  const position = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(position) && position >= 1 ? position : null;
}

function postOf(value: unknown) {
  const post = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(post) && post >= 1 ? post : null;
}

/**
 * Final starts from Stayblz's own results archive. A missing table is an empty
 * list. This never calls FormFav and never invents a finish, trial, or style.
 */
async function archiveStarts(filter: {
  code?: string;
  slug?: string;
  horse?: string;
  name?: string;
  window?: number;
}): Promise<Start[]> {
  const races = await rows<Record<string, unknown>[]>("archive-races", async () => {
    let query = supabase
      .from("results_archive_races")
      .select("race_date,track_slug,track_name,country,code,race_number,distance,track_condition,finishing_order,updated_at,search_text")
      .limit(4000);
    if (filter.code) query = query.eq("code", filter.code);
    if (filter.slug) query = query.eq("track_slug", filter.slug);
    const from = cutoff(filter.window);
    if (from) query = query.gte("race_date", from);
    const token = filter.name?.split(/\s+/).filter(Boolean).slice(-1)[0] ?? filter.name;
    const needle = (filter.horse ?? token)?.replace(/[%_]/g, "").trim();
    if (needle) query = query.ilike("search_text", `%${needle}%`);
    return query;
  });
  if (!races?.length) return [];
  const out: Start[] = [];
  for (const race of races) {
    const date = day(race.race_date);
    const slug = text(race.track_slug, 80);
    const raceNumber = Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null;
    if (!date || !slug || raceNumber == null) continue;
    if (filter.slug) {
      const wanted = trackVenue(filter.slug, filter.slug);
      const held = trackVenue(text(race.track_name, 120), slug);
      if (slug !== filter.slug && wanted?.key !== held?.key) continue;
    }
    const order = Array.isArray(race.finishing_order) ? race.finishing_order : [];
    const distance = text(race.distance, 40);
    for (const item of order) {
      const row = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
      if (!row) continue;
      const position = finishOf(row.finish);
      const horse = text(row.name, 120);
      if (position == null || !horse) continue;
      if (filter.horse && fold(horse) !== fold(filter.horse) && !fold(horse).includes(fold(filter.horse))) continue;
      const jockey = text(row.jockey, 120);
      const trainer = text(row.trainer, 120);
      if (filter.name && filter.horse == null) {
        const who = `${jockey ?? ""} ${trainer ?? ""} ${horse}`;
        if (!fold(who).includes(fold(filter.name)) && personGroup(jockey ?? "") !== personGroup(filter.name) && personGroup(trainer ?? "") !== personGroup(filter.name)) {
          continue;
        }
      }
      out.push({
        key: `${race.code}|${date}|${slug}|${raceNumber}|${fold(horse)}`,
        date,
        code: String(race.code ?? ""),
        slug,
        track: text(race.track_name, 120) ?? slug,
        country: text(race.country, 8),
        raceNumber,
        horse,
        jockey,
        trainer,
        position,
        barrier: postOf(row.post),
        condition: text(race.track_condition, 80),
        distance,
        distanceMeters: metres(distance),
        sire: text(row.sire, 120),
        savedAt: iso(race.updated_at),
      });
    }
  }
  return out;
}

function personStarts(starts: Start[], name: string, role: "jockey" | "trainer", code: string | undefined, window?: number) {
  return starts.filter((start) => {
    if (code && start.code !== code) return false;
    if (!inWindow(start.date, window)) return false;
    const who = role === "jockey" ? start.jockey : start.trainer;
    return !!who && personGroup(who) === personGroup(name);
  });
}

/** Career counts for a jockey or trainer, from stored final results only. Null when none are stored. */
export async function ownPerson(kind: "jockey" | "trainer", name: string, code?: string, window?: number) {
  if (!savedReadsEnabled()) return null;
  const starts = personStarts(
    merge([
      await entryStarts({ code, name, role: kind }),
      await historyStarts(kind, name, code),
      await racingStarts(kind, name),
      await archiveStarts({ code, name, window }),
    ]),
    name,
    kind,
    code,
    window,
  );
  if (!starts.length) return null;
  const conditions = group(starts, (start) => start.condition, "condition");
  const ranked = [...conditions].sort((a, b) => (b.winRate ?? -1) - (a.winRate ?? -1) || b.totalStarts - a.totalStarts);
  const totals = tally(starts);
  return {
    kind,
    name,
    raceCode: code ?? null,
    totalStarts: totals.totalStarts,
    totalWins: totals.wins,
    winRate: totals.winRate,
    placeRate: totals.placeRate,
    ambiguous: false,
    bestCondition: ranked.length ? String(ranked[0].condition) : null,
    worstCondition: ranked.length > 1 ? String(ranked[ranked.length - 1].condition) : ranked.length ? String(ranked[0].condition) : null,
    tracks: groupTracks(starts).slice(0, 40),
    conditions: conditions.length ? conditions.slice(0, 20) : [],
    recent: {
      totalStarts: starts.filter((start) => inWindow(start.date, 30)).length,
      wins: starts.filter((start) => inWindow(start.date, 30) && start.position === 1).length,
    },
    noStats: false,
    ...mark(starts.map((start) => start.savedAt)),
  };
}

function biasOf(starts: Start[]) {
  const withBarrier = starts.filter((start) => start.barrier != null);
  if (!withBarrier.length) return null;
  const races = new Map<string, Start[]>();
  for (const start of withBarrier) {
    const key = `${start.date}|${start.slug}|${start.raceNumber}`;
    const list = races.get(key) ?? [];
    list.push(start);
    races.set(key, list);
  }
  const complete = [...races.values()].filter((list) => list.some((start) => start.position === 1) && list.length > 0);
  if (!complete.length) return null;
  const field = complete.reduce((sum, list) => sum + list.length, 0) / complete.length;
  const expected = field > 0 ? 1 / field : null;
  const barriers = group(withBarrier, (start) => String(start.barrier), "barrierNumber").map((row) => ({
    ...row,
    barrierNumber: Number(row.barrierNumber),
    advantage: expected == null || row.winRate == null ? null : row.winRate - expected,
  }));
  const ranked = [...barriers].sort((a, b) => (b.winRate ?? -1) - (a.winRate ?? -1) || b.totalStarts - a.totalStarts);
  const spread = ranked.length && ranked[0].winRate != null && ranked[ranked.length - 1].winRate != null
    ? Number(ranked[0].winRate) - Number(ranked[ranked.length - 1].winRate)
    : null;
  return {
    totalRaces: complete.length,
    expectedWinRate: expected,
    strongestBarrier: ranked[0] ? Number(ranked[0].barrierNumber) : null,
    weakestBarrier: ranked.length ? Number(ranked[ranked.length - 1].barrierNumber) : null,
    biasStrength: spread == null ? null : spread < 0.05 ? "none" : "present",
    barriers,
  };
}

/** Post-position bias from stored final results that include a barrier. Null when none do. */
export async function ownTrackBias(track: string, o: { raceCode?: string; country?: string; window?: number; distance?: string }) {
  if (!savedReadsEnabled()) return null;
  const slug = track.trim().toLowerCase();
  const starts = merge([
    await entryStarts({ code: o.raceCode, slug }),
    await racingStarts("track", slug),
    await archiveStarts({ code: o.raceCode, slug, window: o.window }),
  ]).filter((start) => {
    if (o.raceCode && start.code !== o.raceCode) return false;
    if (o.country && start.country && start.country.toLowerCase() !== o.country && !(o.country === "us" && start.country.toUpperCase() === "US") && !(o.country === "ca" && start.country.toUpperCase() === "CA")) return false;
    if (!inWindow(start.date, o.window)) return false;
    if (o.distance && start.distance !== o.distance && String(start.distanceMeters ?? "") !== o.distance) return false;
    return start.barrier != null;
  });
  const bias = biasOf(starts);
  if (!bias) return null;
  const byDistance = new Map<number, Start[]>();
  for (const start of starts) {
    if (start.distanceMeters == null) continue;
    const list = byDistance.get(start.distanceMeters) ?? [];
    list.push(start);
    byDistance.set(start.distanceMeters, list);
  }
  return {
    venue: starts.find((start) => start.track)?.track ?? track,
    raceCode: o.raceCode ?? null,
    ...bias,
    distances: [...byDistance.entries()].slice(0, 10).map(([distanceMeters, list]) => {
      const part = biasOf(list);
      return {
        category: String(distanceMeters),
        minDistance: distanceMeters,
        maxDistance: distanceMeters,
        totalRaces: part?.totalRaces ?? null,
        strongestBarrier: part?.strongestBarrier ?? null,
        weakestBarrier: part?.weakestBarrier ?? null,
        biasStrength: part?.biasStrength ?? null,
      };
    }),
    ...mark(starts.map((start) => start.savedAt)),
  };
}

/** Career stats for a runner id Stayblz stored. Null when that runner has no stored final starts. */
export async function ownRunner(id: number, window?: number) {
  if (!savedReadsEnabled()) return null;
  const profiles = await rows<Record<string, unknown>[]>("runner-profile", async () =>
    supabase.from("formfav_horse_profiles").select("horse_key,code,horse_name,runner_id,sex,sire,dam,country,last_date,last_seen_at").eq("runner_id", id).limit(2),
  );
  const profile = profiles?.length === 1 ? profiles[0] : null;
  if (!profile) return null;
  const country = text(profile.country, 8);
  if (country && !["us", "ca", "usa", "can"].includes(country.toLowerCase())) return null;
  const name = text(profile.horse_name, 120);
  const horseKey = text(profile.horse_key, 160);
  if (!name || !horseKey) return null;
  const racing = await rows<Record<string, unknown>[]>("runner-racing-pedigree", async () =>
    supabase.from("racing_horses").select("dam_sire").ilike("name", name).limit(2),
  );
  const damSire = racing?.length === 1 ? text(racing[0]?.dam_sire, 40) : null;
  const starts = merge([
    await entryStarts({ horseKey, code: text(profile.code, 20) ?? undefined }),
    await historyStarts("horse", name, text(profile.code, 20) ?? undefined),
    await racingStarts("horse", name),
    await archiveStarts({ horse: name, code: text(profile.code, 20) ?? undefined, window }),
  ]).filter((start) => inWindow(start.date, window) && fold(start.horse) === fold(name));
  if (!starts.length) return null;
  const totals = tally(starts);
  const last = [...starts].sort((a, b) => b.date.localeCompare(a.date))[0];
  return {
    runner: {
      runnerId: id,
      name,
      country: country,
      sire: text(profile.sire, 120),
      dam: text(profile.dam, 120),
      damSire,
      sex: text(profile.sex, 40),
      lastRaceDate: last?.date ?? day(profile.last_date),
    },
    career: totals,
    distances: group(starts, (start) => (start.distanceMeters == null ? null : String(start.distanceMeters)), "distanceMeters").map((row) => ({
      ...row,
      distanceMeters: Number(row.distanceMeters),
    })),
    conditions: group(starts, (start) => start.condition, "condition"),
    venues: group(starts, (start) => start.track, "venue").slice(0, 30),
    spells: [],
    jockeys: group(starts, (start) => start.jockey, "jockeyName").slice(0, 20),
    classProfile: null,
    runningStyle: null,
    formTrend: null,
    trialForm: null,
    sire: text(profile.sire, 120) ? { sireName: text(profile.sire, 120), winRate: null } : null,
    recent: starts
      .slice()
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 5)
      .map((start) => ({ date: start.date, track: start.track, position: start.position })),
    ...mark([iso(profile.last_seen_at), ...starts.map((start) => start.savedAt)]),
  };
}

export interface StoredFormFigures {
  form: string;
  last20Starts: string;
  savedAt: string | null;
}

function formFigure(position: number) {
  return position >= 10 ? "0" : String(position);
}

/**
 * Recent-start figures from stored finals only. Oldest first, matching FormFav.
 * A finish of 10th or worse is `0`. A break is not stored, so `X` is never written.
 * Starts on or after `beforeDate` are left out, so today's race is not its own form.
 */
export async function storedRunnerForm(
  names: string[],
  code: string | undefined,
  beforeDate: string,
): Promise<Map<string, StoredFormFigures>> {
  const out = new Map<string, StoredFormFigures>();
  if (!savedReadsEnabled() || !/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) return out;
  const unique = new Map<string, string>();
  for (const name of names) {
    const key = fold(name);
    if (key && !unique.has(key)) unique.set(key, name.trim());
  }
  const originals = [...unique.values()];
  const wanted = originals.map((name) => fold(name));
  if (!wanted.length) return out;
  const wantedSet = new Set(wanted);
  const [entries, archive, history, racing] = await Promise.all([
    entryStarts({ code }),
    archiveStarts({ code }),
    Promise.all(originals.map((name) => historyStarts("horse", name, code))).then((groups) => groups.flat()),
    Promise.all(originals.map((name) => racingStarts("horse", name))).then((groups) => groups.flat()),
  ]);
  const starts = merge([
    entries.filter((start) => wantedSet.has(fold(start.horse))),
    history,
    racing.filter((start) => !code || start.code === code),
    archive.filter((start) => wantedSet.has(fold(start.horse))),
  ]).filter((start) => start.date < beforeDate && wantedSet.has(fold(start.horse)));
  const byHorse = new Map<string, Start[]>();
  for (const start of starts) {
    const key = fold(start.horse);
    const list = byHorse.get(key) ?? [];
    list.push(start);
    byHorse.set(key, list);
  }
  for (const [key, list] of byHorse) {
    const ordered = list.slice().sort((a, b) => a.date.localeCompare(b.date) || (a.raceNumber ?? 0) - (b.raceNumber ?? 0));
    const last20 = ordered.slice(-20);
    const recent = last20.slice(-5);
    if (!recent.length) continue;
    const savedAt = last20.map((start) => start.savedAt).filter((value): value is string => !!value).sort()[0] ?? null;
    out.set(key, {
      form: recent.map((start) => formFigure(start.position)).join(""),
      last20Starts: last20.map((start) => formFigure(start.position)).join(""),
      savedAt,
    });
  }
  return out;
}

export interface OwnHit {
  id: number | null;
  name: string;
  country: string | null;
  totalStarts: number | null;
  lastRaceDate: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  ambiguous: boolean;
}

/** Names already stored. Empty when Stayblz has no match. */
export async function ownSearch(kind: "jockey" | "trainer" | "runner", q: string, code?: string): Promise<OwnHit[]> {
  if (!savedReadsEnabled()) return [];
  const needle = `%${q.replace(/[%_]/g, "")}%`;
  if (kind === "runner") {
    const profiles = await rows<Record<string, unknown>[]>("search-horses", async () => {
      let query = supabase.from("formfav_horse_profiles").select("horse_name,runner_id,country,sire,dam,last_date,code").ilike("horse_name", needle).limit(50);
      if (code) query = query.eq("code", code);
      return query;
    });
    const horses = await rows<Record<string, unknown>[]>("search-racing-horses", async () =>
      supabase.from("racing_horses").select("name,country,sire,dam,dam_sire").ilike("name", needle).limit(50),
    );
    const hits = new Map<string, OwnHit>();
    for (const profile of profiles ?? []) {
      const name = text(profile.horse_name, 120);
      const country = text(profile.country, 8);
      if (!name || (country && !["us", "ca", "usa", "can"].includes(country.toLowerCase()))) continue;
      hits.set(fold(name), {
        id: Number.isInteger(Number(profile.runner_id)) ? Number(profile.runner_id) : null,
        name,
        country,
        totalStarts: null,
        lastRaceDate: day(profile.last_date),
        sire: text(profile.sire, 120),
        dam: text(profile.dam, 120),
        damSire: null,
        ambiguous: false,
      });
    }
    for (const horse of horses ?? []) {
      const name = text(horse.name, 40);
      if (!name) continue;
      const held = hits.get(fold(name));
      if (held) {
        if (!held.sire) held.sire = text(horse.sire, 40);
        if (!held.dam) held.dam = text(horse.dam, 40);
        if (!held.damSire) held.damSire = text(horse.dam_sire, 40);
        continue;
      }
      hits.set(fold(name), {
        id: null,
        name,
        country: text(horse.country, 8),
        totalStarts: null,
        lastRaceDate: null,
        sire: text(horse.sire, 40),
        dam: text(horse.dam, 40),
        damSire: text(horse.dam_sire, 40),
        ambiguous: false,
      });
    }
    const archived = await archiveStarts({ horse: q, code });
    for (const start of archived) {
      if (!fold(start.horse).includes(fold(q))) continue;
      const key = fold(start.horse);
      const held = hits.get(key);
      if (held) {
        if (!held.lastRaceDate || start.date > held.lastRaceDate) held.lastRaceDate = start.date;
        if (!held.country) held.country = start.country;
        if (!held.sire) held.sire = start.sire;
        continue;
      }
      hits.set(key, {
        id: null,
        name: start.horse,
        country: start.country,
        totalStarts: 1,
        lastRaceDate: start.date,
        sire: start.sire,
        dam: null,
        damSire: null,
        ambiguous: false,
      });
    }
    return [...hits.values()].slice(0, 50);
  }
  const column = kind === "jockey" ? "jockey_name" : "trainer_name";
  const entries = await rows<Record<string, unknown>[]>("search-people", async () => {
    let query = supabase.from("formfav_entries").select("jockey_name,trainer_name,horse_name,race_date,slug,race_number,code,position,scratched").ilike(column, needle).limit(200);
    if (code) query = query.eq("code", code);
    return query;
  });
  const counts = new Map<string, { name: string; starts: number }>();
  const seen = new Set<string>();
  for (const entry of entries ?? []) {
    const name = text(kind === "jockey" ? entry.jockey_name : entry.trainer_name, 120);
    if (!name || entry.scratched === true || entry.position == null) continue;
    const date = day(entry.race_date);
    const horse = text(entry.horse_name, 120);
    const slug = text(entry.slug, 80);
    const raceNumber = Number.isInteger(Number(entry.race_number)) ? Number(entry.race_number) : null;
    if (date && horse && slug) {
      const id = startIdentity({ date, slug, track: slug, raceNumber, horse });
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const key = fold(name);
    const current = counts.get(key) ?? { name, starts: 0 };
    current.starts += 1;
    counts.set(key, current);
  }
  const archived = await archiveStarts({ name: q, code });
  for (const start of archived) {
    const name = kind === "jockey" ? start.jockey : start.trainer;
    if (!name || !fold(name).includes(fold(q))) continue;
    const id = startIdentity(start);
    if (seen.has(id)) continue;
    seen.add(id);
    const key = fold(name);
    const current = counts.get(key) ?? { name, starts: 0 };
    current.starts += 1;
    counts.set(key, current);
  }
  return [...counts.values()].slice(0, 50).map((row) => ({
    id: null,
    name: row.name,
    country: null,
    totalStarts: row.starts,
    lastRaceDate: null,
    sire: null,
    dam: null,
    damSire: null,
    ambiguous: false,
  }));
}
