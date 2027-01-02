/**
 * Trainers currently associated with a Claim Game track.
 * The set is the distinct trainer names on stored race-card entries for that
 * track (`formfav_cards` joined to `formfav_entries`) and on entries-ahead
 * cards for the same canonical track. Card track names and slugs are matched
 * on the Claim Game canonical track, so `Parx` and `Parx Racing`, and
 * `Sam Houston` and `Sam Houston Race Park`, share one list. Stored race
 * history is left out, because it includes trainers who only appear in older starts.
 * Claim Game value rows are left out, because those rows spell the same
 * trainers differently and would list one person twice.
 * Race-card spellings of the same trainer are merged before the list is stored:
 * initials with one matching full name, a missing middle name, Jr and (Jnr),
 * spaced surnames, and a reversed particle surname. Different full first names
 * and disagreeing middle initials stay separate.
 * Each track keeps one stored list per America/Denver calendar month. The first
 * request after the month rolls over serves the last stored list and rebuilds
 * that list in the background. A failed or empty rebuild keeps the last good
 * list. A missing snapshot table reads the cards live.
 * Trainer phone, email, and website are not on file, so those fields stay empty.
 * Track websites come from the nominations hub seed when that seed stores an
 * official URL, or from a verified official track site.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { hubTrackByName, trackDisplayName } from "./nominationHub";
import { mergeTrainerNames } from "./trainerNameMerge";
import { utahToday } from "./appTime";
import { canonicalTrack, trackLookupAliases } from "./trackNames";
import { listAheadCards } from "./entriesAhead";
import { yieldLoop } from "./yieldLoop";
import { runAsBackground } from "./dbGate";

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
  updatedAt: string;
  stale?: boolean;
  unavailable?: boolean;
};

const SNAPSHOTS = "claim_game_track_trainer_snapshots";
let clock: Date | null = null;

/** Test-only clock. Production uses the current time. */
export function setTrackTrainersClock(value: Date | null) {
  clock = value;
}

function now() {
  return clock ?? new Date();
}

function denverMonth(at = now()) {
  return utahToday(at).slice(0, 7);
}

const PAGE = 1000;

/**
 * Official sites verified 2026-12-21. Belmont Park is already on the hub seed.
 * hollywoodmahoningvalley.com redirects to the Penn property page for this track.
 */
const VERIFIED_TRACK_WEBSITES: { match: string; website: string }[] = [
  { match: "belmont park", website: "https://www.nyra.com/belmont/" },
  { match: "mahoning valley", website: "https://www.pennentertainment.com/hollywood-mahoning/" },
  { match: "turf paradise", website: "https://turfparadise.org/" },
];

const fold = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function tracksMatch(left: string, right: string) {
  const a = fold(left);
  const b = fold(right);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const leftKey = canonicalTrack(left)?.key;
  const rightKey = canonicalTrack(right)?.key;
  return !!leftKey && leftKey === rightKey;
}

function cardMatchesTrack(card: Row, wantedKey: string | null, requested: string, needles: string[]) {
  if (wantedKey) {
    if (canonicalTrack(card.track)?.key === wantedKey) return true;
    if (canonicalTrack(card.slug)?.key === wantedKey) return true;
  }
  const track = String(card.track ?? "");
  return tracksMatch(track, requested) || needles.some((needle) => tracksMatch(track, needle));
}

function officialWebsite(value: string | null | undefined) {
  const url = String(value ?? "").trim();
  if (!/^https:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "sedo.com" || host.endsWith(".sedo.com")) return null;
    if (host === "turfparadise.com" || host === "www.turfparadise.com") return "https://turfparadise.org/";
    return parsed.toString();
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

export { mergeTrainerNameGroups, mergeTrainerNames } from "./trainerNameMerge";

function likeNeedles(track: string, hubName: string | null, aliases: string[] = []) {
  const required = [track, hubName ?? ""].map((value) => value.replace(/\s+/g, " ").trim()).filter((value) => value.length >= 2);
  const extra = aliases.map((value) => value.replace(/\s+/g, " ").trim()).filter((value) => value.length >= 4);
  return [...new Set([...required, ...extra])];
}

function slugNeedles(slugs: string[]) {
  return [...new Set(slugs.map((slug) => slug.toLowerCase()).filter((slug) => /^[a-z0-9-]{2,80}$/.test(slug)))];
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
        return { rows: out, ok: false };
      }
      const rows = result.data ?? [];
      out.push(...rows);
      if (rows.length < PAGE) break;
      await yieldLoop();
    }
  } catch {
    return { rows: out, ok: false };
  }
  return { rows: out, ok: true };
}

function trackFilter(needles: string[]) {
  return needles.map((needle) => `track.ilike.%${needle.replace(/[%_,]/g, "")}%`).join(",");
}

function matchTrackColumn<T extends { or: (value: string) => T; ilike: (column: string, value: string) => T }>(
  query: T,
  needles: string[],
) {
  if (needles.length === 1) return query.ilike("track", `%${needles[0].replace(/[%_,]/g, "")}%`);
  return query.or(trackFilter(needles));
}

function cardRowKey(card: Row) {
  return `${card.code}|${card.race_date}|${card.slug}|${card.race_number}`;
}

async function cardsForTrack(needles: string[], slugs: string[]) {
  const rows: Row[] = [];
  const seen = new Set<string>();
  const take = (batch: Row[]) => {
    for (const card of batch) {
      const key = cardRowKey(card);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(card);
    }
  };
  if (needles.length) {
    const cards = await pageRows("claim-game-card-trainers", (from, to) =>
      matchTrackColumn(supabase.from("formfav_cards").select("code,race_date,slug,race_number,track"), needles).order("id").range(from, to),
    );
    if (!cards.ok) return { rows, ok: false };
    take(cards.rows);
  }
  if (slugs.length) {
    const cards = await pageRows("claim-game-card-trainers", (from, to) =>
      supabase.from("formfav_cards").select("code,race_date,slug,race_number,track").in("slug", slugs).order("id").range(from, to),
    );
    if (!cards.ok) return { rows, ok: false };
    take(cards.rows);
  }
  return { rows, ok: true };
}

function aheadCardMatches(card: { track?: unknown; slug?: unknown; track_name?: unknown; track_slug?: unknown }, wantedKey: string | null, requested: string, needles: string[]) {
  return cardMatchesTrack(
    { track: card.track ?? card.track_name, slug: card.slug ?? card.track_slug },
    wantedKey,
    requested,
    needles,
  );
}

function addAheadTrainers(card: { races?: unknown }, into: Map<string, string>) {
  const races = Array.isArray(card.races) ? card.races : [];
  for (const race of races) {
    if (!race || typeof race !== "object") continue;
    const runners = Array.isArray((race as Row).runners) ? ((race as Row).runners as unknown[]) : [];
    for (const runner of runners) {
      if (!runner || typeof runner !== "object") continue;
      addTrainer(into, (runner as Row).trainer);
    }
  }
}

/** Entries-ahead cards carry the trainers printed on Horse Racing Nation and harness programs. */
async function trainersFromAhead(needles: string[], slugs: string[], track: string, wantedKey: string | null, into: Map<string, string>) {
  const seen = new Set<string>();
  const take = (card: Row) => {
    const key = `${card.race_date ?? card.date}|${card.code}|${card.track_slug ?? card.slug}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!aheadCardMatches(card, wantedKey, track, needles) && !(slugs.length && slugs.includes(String(card.track_slug ?? card.slug ?? "").toLowerCase()))) return;
    addAheadTrainers(card, into);
  };
  for (const card of listAheadCards("2000-01-01", "2100-01-01")) take(card as unknown as Row);
  const stored = await pageRows("claim-game-ahead-trainers", (from, to) => {
    let query = supabase.from("entries_ahead_cards").select("race_date,code,track_slug,track_name,races").order("race_date");
    if (slugs.length) query = query.in("track_slug", slugs);
    else if (needles.length === 1) query = query.ilike("track_name", `%${needles[0].replace(/[%_,]/g, "")}%`);
    return query.range(from, to);
  });
  if (!stored.ok && stored.rows.length === 0) {
    // A missing entries-ahead table is not a failed FormFav read.
  } else {
    for (const card of stored.rows) take(card);
  }
  return stored.ok || stored.rows.length > 0 || into.size > 0;
}

async function trainersFromCards(needles: string[], slugs: string[], track: string, wantedKey: string | null, into: Map<string, string>) {
  const cards = await cardsForTrack(needles, slugs);
  if (!cards.ok) return false;
  const keys = new Set(
    cards.rows
      .filter((card) => cardMatchesTrack(card, wantedKey, track, needles))
      .map((card) => cardRowKey(card)),
  );
  const cardSlugs = [...new Set(cards.rows.map((card) => String(card.slug ?? "")).filter(Boolean))];
  if (!keys.size || !cardSlugs.length) return true;
  for (let i = 0; i < cardSlugs.length; i += 50) {
    const chunk = cardSlugs.slice(i, i + 50);
    const entries = await pageRows("claim-game-entry-trainers", (from, to) =>
      supabase.from("formfav_entries").select("code,race_date,slug,race_number,trainer_name").in("slug", chunk).order("id").range(from, to),
    );
    if (!entries.ok) return false;
    for (const row of entries.rows) {
      if (!keys.has(`${row.code}|${row.race_date}|${row.slug}|${row.race_number}`)) continue;
      addTrainer(into, row.trainer_name);
    }
  }
  return true;
}

function trainerRows(names: string[]): TrackTrainer[] {
  return mergeTrainerNames(names)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      phone: null,
      email: null,
      website: null,
      contactOnFile: false,
    }));
}

function trainersFromStored(value: unknown): TrackTrainer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const name = trainerName((row as Row).name);
    if (!name) return [];
    return [{ name, phone: null, email: null, website: null, contactOnFile: false }];
  });
}

type Snapshot = {
  track: string;
  matchedTrack: string | null;
  website: string | null;
  trainers: TrackTrainer[];
  month: string;
  updatedAt: string;
};

async function readSnapshot(trackKey: string): Promise<Snapshot | null | "missing"> {
  try {
    const result = await supabase.from(SNAPSHOTS).select("track,matched_track,website,trainers,snapshot_month,updated_at").eq("track_key", trackKey).maybeSingle();
    if (result.error) {
      if (schemaMissing(result.error)) return "missing";
      warnOnce("claim-game-trainer-snapshot-read", "[claim-game] trainer snapshot could not be read.");
      return null;
    }
    if (!result.data) return null;
    const trainers = trainersFromStored(result.data.trainers);
    const updatedAt = String(result.data.updated_at ?? "");
    const month = String(result.data.snapshot_month ?? "");
    if (!trainers.length || !updatedAt || !/^\d{4}-\d{2}$/.test(month)) return null;
    return {
      track: String(result.data.track ?? ""),
      matchedTrack: result.data.matched_track == null ? null : String(result.data.matched_track),
      website: officialWebsite(typeof result.data.website === "string" ? result.data.website : null),
      trainers,
      month,
      updatedAt,
    };
  } catch {
    return null;
  }
}

async function writeSnapshot(trackKey: string, payload: TrackTrainersPayload, month: string) {
  try {
    const result = await supabase.from(SNAPSHOTS).upsert(
      {
        track_key: trackKey,
        track: payload.track,
        matched_track: payload.matchedTrack,
        website: payload.website,
        trainers: payload.trainers,
        snapshot_month: month,
        updated_at: payload.updatedAt,
      },
      { onConflict: "track_key" },
    );
    if (result.error && !schemaMissing(result.error)) {
      warnOnce("claim-game-trainer-snapshot-write", "[claim-game] trainer snapshot could not be saved.");
    }
  } catch {
    warnOnce("claim-game-trainer-snapshot-write", "[claim-game] trainer snapshot could not be saved.");
  }
}

function payloadFrom(track: string, matchedTrack: string | null, website: string | null, trainers: TrackTrainer[], updatedAt: string): TrackTrainersPayload {
  return { track, matchedTrack, website, trainers, updatedAt };
}

async function buildLiveTrainers(needles: string[], slugs: string[], track: string, wantedKey: string | null) {
  const names = new Map<string, string>();
  const cardsOk = await trainersFromCards(needles, slugs, track, wantedKey, names);
  const aheadOk = await trainersFromAhead(needles, slugs, track, wantedKey, names);
  return { ok: cardsOk || aheadOk, trainers: trainerRows([...names.values()]) };
}

const trainerMemory = new Map<string, { at: number; payload: TrackTrainersPayload }>();
const trainerInflight = new Map<string, Promise<TrackTrainersPayload>>();
let trainerHold: Promise<void> | null = null;

/** Tests: hold a trainer rebuild so a read can prove it returns a non-503 fallback. */
export function holdTrackTrainers(hold: Promise<void> | null) {
  trainerHold = hold;
}
const TRAINER_TTL_MS = 60_000;
const TRAINER_STALE_MS = 10 * 60_000;

function trainerCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

export function clearTrackTrainerCache() {
  trainerMemory.clear();
  trainerInflight.clear();
}

const TRAINER_READ_MS = process.env.NODE_ENV === "test" ? 2_500 : 3_000;

function emptyTrainers(track: string, unavailable = true): TrackTrainersPayload {
  return {
    track,
    matchedTrack: null,
    website: null,
    trainers: [],
    updatedAt: now().toISOString(),
    stale: true,
    unavailable,
  };
}

async function settleTrainers(work: Promise<TrackTrainersPayload>, track: string, cacheKey: string): Promise<TrackTrainersPayload> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<TrackTrainersPayload>((resolve) => {
        timer = setTimeout(() => {
          const hit = trainerMemory.get(cacheKey);
          resolve(hit ? { ...hit.payload, track, stale: true } : emptyTrainers(track));
        }, TRAINER_READ_MS);
      }),
    ]);
  } catch {
    const hit = trainerMemory.get(cacheKey);
    return hit ? { ...hit.payload, track, stale: true } : emptyTrainers(track);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadTrackTrainers(track: string): Promise<TrackTrainersPayload> {
  const requested = track.replace(/\s+/g, " ").trim().slice(0, 120);
  const cacheKey = requested.toLowerCase();
  try {
    if (trainerCacheOn()) {
      const hit = trainerMemory.get(cacheKey);
      const age = hit ? Date.now() - hit.at : Infinity;
      if (hit && age < TRAINER_TTL_MS) return { ...hit.payload, track: requested };
      if (hit && age < TRAINER_STALE_MS) {
        void loadTrackTrainersUncached(requested).then((payload) => {
          trainerMemory.set(cacheKey, { at: Date.now(), payload });
        }).catch(() => undefined);
        return { ...hit.payload, track: requested, stale: true };
      }
      const running = trainerInflight.get(cacheKey);
      if (running) return settleTrainers(running, requested, cacheKey);
      const work = loadTrackTrainersUncached(requested).then((payload) => {
        trainerMemory.set(cacheKey, { at: Date.now(), payload });
        return payload;
      }).finally(() => {
        if (trainerInflight.get(cacheKey) === work) trainerInflight.delete(cacheKey);
      });
      trainerInflight.set(cacheKey, work);
      return settleTrainers(work, requested, cacheKey);
    }
    return settleTrainers(loadTrackTrainersUncached(requested), requested, cacheKey);
  } catch {
    const hit = trainerMemory.get(cacheKey);
    return hit ? { ...hit.payload, track: requested, stale: true } : emptyTrainers(requested);
  }
}

async function loadTrackTrainersUncached(track: string): Promise<TrackTrainersPayload> {
  const requested = track.replace(/\s+/g, " ").trim().slice(0, 120);
  const aliases = trackLookupAliases(requested);
  const hub = hubTrackByName(aliases?.names[0] ?? requested) ?? hubTrackByName(requested);
  const hubName = hub ? trackDisplayName(hub.name) : null;
  const needles = likeNeedles(requested, hub?.name ?? hubName, aliases?.names ?? []);
  const slugs = slugNeedles(aliases?.slugs ?? []);
  const website = officialWebsite(hub?.website ?? null) || verifiedWebsite(requested, hubName);
  const trackKey = (aliases?.key ?? fold(requested)).slice(0, 120);
  const month = denverMonth();
  const stored = trackKey.length >= 2 ? await readSnapshot(trackKey) : "missing";
  if (stored && stored !== "missing" && stored.month === month) {
    return payloadFrom(requested, stored.matchedTrack ?? hubName, stored.website ?? website, stored.trainers, stored.updatedAt);
  }
  // A month rollover used to rebuild every card on the request. Serve the last
  // stored list now and rebuild off the live PostgREST lane.
  if (stored && stored !== "missing") {
    const stale = payloadFrom(requested, stored.matchedTrack ?? hubName, stored.website ?? website, stored.trainers, stored.updatedAt);
    if (trackKey.length >= 2) {
      void runAsBackground(async () => {
        const live = await buildLiveTrainers(needles, slugs, requested, aliases?.key ?? null);
        if (!live.ok || !live.trainers.length) return;
        const payload = payloadFrom(requested, hubName, website, live.trainers, now().toISOString());
        await writeSnapshot(trackKey, payload, month);
        trainerMemory.set(requested.toLowerCase(), { at: Date.now(), payload });
      }).catch(() => undefined);
    }
    return { ...stale, stale: true };
  }
  if (trainerHold) await trainerHold;
  const live = await buildLiveTrainers(needles, slugs, requested, aliases?.key ?? null);
  const updatedAt = now().toISOString();
  if (live.ok && live.trainers.length) {
    const payload = payloadFrom(requested, hubName, website, live.trainers, updatedAt);
    if (stored !== "missing" && trackKey.length >= 2) await writeSnapshot(trackKey, payload, month);
    return payload;
  }
  return payloadFrom(requested, hubName, website, live.trainers, updatedAt);
}
