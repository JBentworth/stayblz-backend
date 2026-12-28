import { supabase } from "./supabase";
import { warnOnce } from "./schemaGap";
import { publishedRacingIndex } from "./formFavSaved";
import { canonicalTrack } from "./trackNames";

/**
 * Extra race-card fields the website can show. FormFav's race form does not publish them.
 * A value is copied only from a field a source actually sent, or from one published racing
 * card that is the same date, race number, track, and horse. Nothing here is estimated.
 */

const SURFACES = new Set(["dirt", "turf", "synthetic", "all_weather"]);
const ODDS = /^\d{1,3}([/-])\d{1,2}$/;
const BRED = /^[A-Z]{2,3}$/;

type Runner = Record<string, unknown>;
type CardBody = {
  form: { track?: string | null; surface?: string | null; runners?: Runner[] };
};

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function foldTrack(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function foldHorse(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function odds(value: unknown): string | null {
  const raw = text(value, 12);
  return raw && ODDS.test(raw) ? raw : null;
}

function surface(value: unknown): string | null {
  const raw = text(value, 20)?.toLowerCase().replace(/[\s-]+/g, "_") ?? "";
  if (raw === "allweather" || raw === "tapeta" || raw === "polytrack") return raw === "allweather" ? "all_weather" : "synthetic";
  return SURFACES.has(raw) ? raw : null;
}

function bred(value: unknown): string | null {
  const raw = text(value, 3)?.toUpperCase() ?? "";
  return BRED.test(raw) ? raw : null;
}

/** Copy a field only when this FormFav body actually included it. */
export function applyFormFavCardFields(race: Record<string, unknown> | null | undefined, runners: Runner[], rawRunners: Record<string, unknown>[]) {
  const publishedSurface = surface(race?.surface);
  runners.forEach((runner, index) => {
    const raw = rawRunners[index] ?? {};
    const line = odds(raw.mlOdds ?? raw.ml_odds ?? raw.morningLine ?? raw.morning_line);
    const state = bred(raw.stateBred ?? raw.state_bred ?? raw.bred);
    const owner = text(raw.owner ?? raw.ownerName ?? raw.horseOwner, 80);
    const breederName = text(raw.breeder ?? raw.breederName, 80);
    const equipment = text(raw.equipment ?? raw.gear, 40);
    const changes = text(raw.changes ?? raw.gearChange ?? raw.equipmentChange, 80);
    const damSire = text(raw.damSire ?? raw.dam_sire ?? raw.damsire ?? raw.broodmareSire, 80);
    runner.mlOdds = line;
    runner.ml_odds = line;
    runner.stateBred = state;
    runner.bred = state;
    runner.owner = owner;
    runner.breeder = breederName;
    runner.equipment = equipment;
    runner.changes = changes;
    runner.damSire = damSire;
    runner.broodmareSire = damSire;
  });
  return publishedSurface;
}

function setOdds(runner: Runner, line: string | null) {
  if (runner.mlOdds || !line) return;
  runner.mlOdds = line;
  runner.ml_odds = line;
}

function setText(runner: Runner, key: "owner" | "breeder" | "damSire", value: string | null) {
  if (runner[key] || !value) return;
  runner[key] = value;
  if (key === "damSire") runner.broodmareSire = value;
}

/** Fill still-empty slots from one published racing card. A miss, or two matching tracks, stays empty. */
export async function attachStoredCardFields<T extends CardBody>(
  body: T,
  where: { date: string; track: string; race: number; country: string },
): Promise<T> {
  const runners = body.form?.runners;
  if (!Array.isArray(runners)) return body;
  if (!("surface" in body.form)) body.form.surface = null;
  if (where.country !== "us" && where.country !== "usa") return body;
  try {
    const index = await publishedRacingIndex(where.date);
    if (!index?.days.length) return body;
    const days = { data: index.days };
    const tracks = { data: index.tracks };
    const want = new Set([foldTrack(where.track), foldTrack(String(body.form.track ?? ""))].filter(Boolean));
    const wantKeys = new Set(
      [canonicalTrack(where.track)?.key, canonicalTrack(String(body.form.track ?? ""))?.key].filter((key): key is string => !!key),
    );
    const matchedTracks = tracks.data.filter((track) => {
      const country = String(track.country ?? "").toUpperCase();
      if (country && country !== where.country.toUpperCase()) return false;
      const name = foldTrack(String(track.name ?? ""));
      const code = foldTrack(String(track.code ?? ""));
      if (want.has(name) || (code.length >= 3 && want.has(code))) return true;
      const nameKey = canonicalTrack(String(track.name ?? ""))?.key ?? "";
      const codeKey = canonicalTrack(String(track.code ?? ""))?.key ?? "";
      return wantKeys.has(nameKey) || wantKeys.has(codeKey);
    });
    if (matchedTracks.length !== 1) return body;
    const day = days.data.find((row) => String(row.track_id) === String(matchedTracks[0].id));
    if (!day) return body;
    const races = await supabase.from("racing_races").select("id,surface").eq("day_id", String(day.id)).eq("race_number", where.race).limit(2);
    if (races.error || races.data?.length !== 1) return body;
    const race = races.data[0];
    const storedRunners = await supabase.from("racing_runners").select("horse_id,owner_id,morning_line").eq("race_id", race.id).limit(40);
    if (storedRunners.error || !storedRunners.data?.length) return body;
    const horseIds = [...new Set(storedRunners.data.map((row) => String(row.horse_id)))];
    const ownerIds = [...new Set(storedRunners.data.map((row) => row.owner_id).filter((id): id is string => typeof id === "string"))];
    const [horses, owners] = await Promise.all([
      supabase.from("racing_horses").select("id,name,dam_sire,breeder").in("id", horseIds).limit(40),
      ownerIds.length ? supabase.from("racing_people").select("id,name").in("id", ownerIds).limit(40) : Promise.resolve({ data: [], error: null }),
    ]);
    if (horses.error || owners.error || !horses.data) return body;
    const horseById = new Map(horses.data.map((row) => [String(row.id), row]));
    const ownerById = new Map((owners.data ?? []).map((row) => [String(row.id), text(row.name, 80)]));
    const byName = new Map<string, { line: string | null; owner: string | null; breeder: string | null; damSire: string | null }>();
    let anyLine = false;
    for (const row of storedRunners.data) {
      const horse = horseById.get(String(row.horse_id));
      const name = foldHorse(String(horse?.name ?? ""));
      if (!name) continue;
      const line = odds(row.morning_line);
      if (line) anyLine = true;
      const facts = {
        line,
        owner: row.owner_id ? ownerById.get(String(row.owner_id)) ?? null : null,
        breeder: text(horse?.breeder, 80),
        damSire: text(horse?.dam_sire, 80),
      };
      if (byName.has(name)) byName.set(name, { line: null, owner: null, breeder: null, damSire: null });
      else byName.set(name, facts);
    }
    if (anyLine && body.form.surface == null) body.form.surface = surface(race.surface);
    for (const runner of runners) {
      const found = byName.get(foldHorse(String(runner.name ?? "")));
      if (!found) continue;
      setOdds(runner, found.line);
      setText(runner, "owner", found.owner);
      setText(runner, "breeder", found.breeder);
      setText(runner, "damSire", found.damSire);
    }
  } catch {
    warnOnce("formfav-card-fields", "[formfav] stored card fields could not be read.");
  }
  return body;
}
