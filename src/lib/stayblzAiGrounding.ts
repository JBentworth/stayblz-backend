import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { utahToday } from "./appTime";
import { januarySession, KEENELAND_JANUARY } from "./auction/keenelandJanuary";
import { StayblzAiUnavailable } from "./stayblzAiEngine";
import { trackTimezone } from "./trackTimezone";

/**
 * Stored Stayblz rows for Stayblz AI. A missing table is an empty list.
 * Nothing here invents a horse, a price, a pedigree, or a race result.
 */

type Row = Record<string, any>;

export type GroundRunner = {
  horseName: string;
  postPosition: number | null;
  program: string | null;
  jockey: string | null;
  trainer: string | null;
  morningLine: string | null;
  scratched: boolean;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  finish: number | null;
  age: number | null;
  sex: string | null;
  form: string | null;
  last20: string | null;
  tags: string[];
  badgeDetails: { label: string; detail: string | null }[];
  claimingPrice: number | null;
  weight: number | null;
  weightUnit: "kg" | "lb" | null;
  runningStyle: string | null;
  cardFacts: CardFacts | null;
  horseId: string | null;
};

export type CardFacts = {
  trackStarts: number | null;
  trackWins: number | null;
  trackPlaces: number | null;
  distanceStarts: number | null;
  distanceWins: number | null;
  distancePlaces: number | null;
  courseDistanceStarts: number | null;
  courseDistanceWins: number | null;
  courseDistancePlaces: number | null;
  overallStarts: number | null;
  overallWins: number | null;
  overallPlaces: number | null;
  firstUpStarts: number | null;
  firstUpWins: number | null;
  earlySpeedIndex: number | null;
  settlingPosition: number | null;
  careerEarnings: string | null;
  classTrend: string | null;
  currentRating: number | null;
  raceClassFit: string | null;
  oddsNote: string | null;
};

export type GroundRace = {
  source: "racing" | "formfav";
  trackName: string;
  raceDate: string;
  raceNumber: number;
  raceName: string | null;
  surface: string | null;
  distance: string | null;
  purse: number | null;
  conditions: string | null;
  status: string | null;
  runners: GroundRunner[];
  morningLineOnFile: boolean;
  pastPerformancesOnFile: boolean;
  postTime: string | null;
  claimingPrice: number | null;
  raceType: string | null;
  trackCondition: string | null;
  timezone: string | null;
  trackBias: TrackBiasFacts | null;
  breed: string | null;
  country: string | null;
};

export type TrackBiasFacts = {
  biasStrength: string | null;
  strongestBarrier: number | null;
  weakestBarrier: number | null;
  sampleRaces: number | null;
  styleNotes: string[];
};

export type ClaimSignal = {
  horseName: string;
  claimingPrice: number | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  whyValue: string | null;
  record: string | null;
  earningsUsd: number | null;
};

export type BarnClient = { id: string; name: string };
export type BarnInvoice = {
  id: string;
  number: string | null;
  status: string;
  totalCents: number;
  amountPaidCents: number;
  clientId: string | null;
  clientName: string | null;
};
export type BarnEntry = {
  horseName: string;
  trackName: string | null;
  raceDate: string;
  raceNumber: number | null;
};

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function foldTrack(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

async function rows(build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build();
  if (result.error) {
    if (schemaMissing(result.error)) return [] as Row[];
    throw new StayblzAiUnavailable();
  }
  return (result.data ?? []) as Row[];
}

function distanceLabel(value: unknown, unit: unknown) {
  if (value == null || value === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return text(value, 40);
  const kind = String(unit ?? "");
  if (kind === "furlongs") return `${amount} f`;
  if (kind === "miles") return `${amount} mi`;
  if (kind === "yards") return `${amount} yd`;
  if (kind === "meters") return `${amount} m`;
  return String(amount);
}

function morningLine(value: unknown) {
  const raw = text(value, 12);
  return raw && /^\d{1,3}([/-])\d{1,2}$/.test(raw) ? raw.replace("/", "-") : null;
}

function detailLine(details: unknown) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const row = details as Row;
  return morningLine(row.mlOdds ?? row.ml_odds ?? row.morningLine ?? row.morning_line ?? row.ml);
}

function whole(value: unknown) {
  const amount = Number(value);
  return Number.isInteger(amount) ? amount : null;
}

function moneyAmount(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function ageFromFoaled(foaled: unknown, raceDate: string) {
  const year = whole(foaled);
  const raceYear = Number(raceDate.slice(0, 4));
  if (year == null || !Number.isInteger(raceYear) || year < 1980) return null;
  const age = raceYear - year;
  return age >= 1 && age <= 30 ? age : null;
}

function badgeDetailsFrom(details: unknown) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return [] as { label: string; detail: string | null }[];
  const row = details as Row;
  const raw = Array.isArray(row.decorators) ? row.decorators : Array.isArray(row.badges) ? row.badges : [];
  const badges: { label: string; detail: string | null }[] = [];
  for (const item of raw.slice(0, 12)) {
    const label = typeof item === "string" ? text(item, 40) : text((item as Row)?.label ?? (item as Row)?.name, 40);
    if (!label || badges.some((badge) => badge.label === label)) continue;
    badges.push({ label, detail: typeof item === "string" ? null : text((item as Row)?.detail ?? (item as Row)?.description, 160) });
  }
  return badges;
}

function tagsFrom(details: unknown) {
  return badgeDetailsFrom(details).map((badge) => badge.label);
}

function runningStyleFrom(details: unknown) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const row = details as Row;
  const speed = row.speedMap && typeof row.speedMap === "object" && !Array.isArray(row.speedMap) ? (row.speedMap as Row) : row;
  return text(speed.runningStyle ?? speed.running_style, 20);
}

function weightFrom(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function weightFact(value: unknown): { weight: number | null; weightUnit: "kg" | "lb" | null } {
  if (typeof value === "string") {
    const weight = weightFrom(value.replace(/[^\d.]/g, ""));
    if (weight == null) return { weight: null, weightUnit: null };
    if (/\bkg\b/i.test(value)) return { weight, weightUnit: "kg" };
    if (/\blbs?\b/i.test(value)) return { weight, weightUnit: "lb" };
    return { weight, weightUnit: null };
  }
  return { weight: weightFrom(value), weightUnit: null };
}

function horseKeyFor(name: string, code: string) {
  return `${code}|${name.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function fillBlank<T>(current: T, next: T) {
  if (current == null || current === "" || (Array.isArray(current) && !current.length)) return next;
  return current;
}

function numOrNull(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function statBlock(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function cardFactsFrom(details: unknown): CardFacts | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const row = details as Row;
  const stats = statBlock(row.stats);
  const speed = statBlock(row.speedMap);
  const klass = statBlock(row.classProfile);
  const prices = Array.isArray(row.prices) ? row.prices : [];
  const firstPrice = prices.find((item) => item && typeof item === "object") as Row | undefined;
  const oddsNote =
    firstPrice && (firstPrice.open != null || firstPrice.close != null)
      ? `opened ${firstPrice.open ?? "not on file"}, latest ${firstPrice.close ?? firstPrice.startingPrice ?? "not on file"}`
      : null;
  if (!stats && !speed && !klass && !row.careerPrizeMoney && !oddsNote && !row.raceClassFit) return null;
  const track = statBlock(stats?.track);
  const distance = statBlock(stats?.distance);
  const course = statBlock(stats?.trackDistance);
  const overall = statBlock(stats?.overall);
  const firstUp = statBlock(stats?.firstUp);
  return {
    trackStarts: numOrNull(track?.starts),
    trackWins: numOrNull(track?.wins),
    trackPlaces: numOrNull(track?.places),
    distanceStarts: numOrNull(distance?.starts),
    distanceWins: numOrNull(distance?.wins),
    distancePlaces: numOrNull(distance?.places),
    courseDistanceStarts: numOrNull(course?.starts),
    courseDistanceWins: numOrNull(course?.wins),
    courseDistancePlaces: numOrNull(course?.places),
    overallStarts: numOrNull(overall?.starts),
    overallWins: numOrNull(overall?.wins),
    overallPlaces: numOrNull(overall?.places),
    firstUpStarts: numOrNull(firstUp?.starts),
    firstUpWins: numOrNull(firstUp?.wins),
    earlySpeedIndex: numOrNull(speed?.earlySpeedIndex),
    settlingPosition: numOrNull(speed?.settlingPosition),
    careerEarnings: text(row.careerPrizeMoney, 40),
    classTrend: text(klass?.trend, 40),
    currentRating: numOrNull(klass?.currentRating),
    raceClassFit: text(row.raceClassFit, 80),
    oddsNote,
  };
}

async function loadTrackBias(slug: string): Promise<TrackBiasFacts | null> {
  const found = await rows(() => supabase.from("formfav_track_bias").select("track,report").limit(80));
  const want = foldTrack(slug);
  const match = found.find((row) => foldTrack(String(row.track ?? "")).includes(want) || want.includes(foldTrack(String(row.track ?? ""))));
  const report = match?.report && typeof match.report === "object" ? (match.report as Row) : null;
  if (!report) return null;
  const styles = Array.isArray(report.runningStyleStats) ? report.runningStyleStats : [];
  return {
    biasStrength: text(report.biasStrength, 40),
    strongestBarrier: numOrNull(report.strongestBarrier),
    weakestBarrier: numOrNull(report.weakestBarrier),
    sampleRaces: numOrNull(report.totalRaces),
    styleNotes: styles
      .map((item) => {
        const row = statBlock(item);
        if (!row) return "";
        const label = text(row.label ?? row.runningStyle, 40);
        const wins = numOrNull(row.wins);
        const starts = numOrNull(row.totalStarts);
        return label && starts ? `${label} won ${wins ?? 0} of ${starts}` : "";
      })
      .filter(Boolean)
      .slice(0, 4),
  };
}

async function selectRows(table: string, full: string, base: string, build: (columns: string) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const first = await build(full);
  if (!first.error) return (first.data ?? []) as Row[];
  if (schemaMissing(first.error) && full !== base) {
    const second = await build(base);
    if (second.error) {
      if (schemaMissing(second.error)) return [] as Row[];
      throw new StayblzAiUnavailable();
    }
    return (second.data ?? []) as Row[];
  }
  if (schemaMissing(first.error)) return [] as Row[];
  throw new StayblzAiUnavailable();
}

async function publishedRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  const days = await rows(() => supabase.from("racing_days").select("id,track_id").eq("race_date", raceDate).eq("status", "published").limit(200));
  if (!days.length) return null;
  const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = trackIds.length
    ? await rows(() => supabase.from("racing_tracks").select("id,name,code,breed,country").in("id", trackIds).limit(80))
    : [];
  const want = foldTrack(trackName);
  const matched = tracks.filter((track) => foldTrack(String(track.name ?? "")) === want || (String(track.code ?? "").length >= 2 && foldTrack(String(track.code ?? "")) === want));
  if (matched.length !== 1) return null;
  const day = days.find((row) => String(row.track_id) === String(matched[0].id));
  if (!day) return null;
  const races = await selectRows(
    "racing_races",
    "id,name,surface,distance_value,distance_unit,purse,conditions,status,post_time,race_type,track_condition,claiming_price",
    "id,name,surface,distance_value,distance_unit,purse,conditions,status,post_time,race_type,track_condition",
    (columns) => supabase.from("racing_races").select(columns).eq("day_id", day.id).eq("race_number", raceNumber).limit(2),
  );
  if (races.length !== 1) return null;
  const race = races[0];
  const runners = await selectRows(
    "racing_runners",
    "horse_id,jockey_id,trainer_id,program_number,post_position,morning_line,scratched,finish_position,claiming_price",
    "horse_id,jockey_id,trainer_id,program_number,post_position,morning_line,scratched,finish_position",
    (columns) => supabase.from("racing_runners").select(columns).eq("race_id", race.id).limit(40),
  );
  const horseIds = [...new Set(runners.map((row) => String(row.horse_id)).filter(Boolean))];
  const personIds = [...new Set(runners.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id): id is string => typeof id === "string"))];
  const horses = horseIds.length ? await rows(() => supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex").in("id", horseIds).limit(40)) : [];
  const people = personIds.length ? await rows(() => supabase.from("racing_people").select("id,name").in("id", personIds).limit(80)) : [];
  const horseById = new Map(horses.map((row) => [String(row.id), row]));
  const personById = new Map(people.map((row) => [String(row.id), text(row.name, 80)]));
  const card: GroundRunner[] = [];
  for (const row of runners) {
    const horse = horseById.get(String(row.horse_id));
    const horseName = text(horse?.name, 80);
    if (!horseName) continue;
    card.push({
      horseName,
      postPosition: Number.isInteger(Number(row.post_position)) ? Number(row.post_position) : null,
      program: text(row.program_number, 8),
      jockey: typeof row.jockey_id === "string" ? personById.get(row.jockey_id) ?? null : null,
      trainer: typeof row.trainer_id === "string" ? personById.get(row.trainer_id) ?? null : null,
      morningLine: morningLine(row.morning_line),
      scratched: row.scratched === true,
      sire: text(horse?.sire, 80),
      dam: text(horse?.dam, 80),
      damSire: text(horse?.dam_sire, 80),
      finish: Number.isInteger(Number(row.finish_position)) ? Number(row.finish_position) : null,
      age: ageFromFoaled(horse?.foaled_year, raceDate),
      sex: text(horse?.sex, 20),
      form: null,
      last20: null,
      tags: [],
      badgeDetails: [],
      claimingPrice: moneyAmount(row.claiming_price),
      weight: null,
      weightUnit: null,
      runningStyle: null,
      cardFacts: null,
      horseId: typeof row.horse_id === "string" ? row.horse_id : null,
    });
  }
  return {
    source: "racing",
    trackName: text(matched[0].name, 80) ?? trackName,
    raceDate,
    raceNumber,
    raceName: text(race.name, 120),
    surface: text(race.surface, 20),
    distance: distanceLabel(race.distance_value, race.distance_unit),
    purse: Number.isFinite(Number(race.purse)) ? Number(race.purse) : null,
    conditions: text(race.conditions, 300),
    status: text(race.status, 20),
    runners: card,
    morningLineOnFile: card.some((runner) => !!runner.morningLine),
    pastPerformancesOnFile: false,
    postTime: text(race.post_time, 20),
    claimingPrice: moneyAmount(race.claiming_price),
    raceType: text(race.race_type, 40),
    trackCondition: text(race.track_condition, 20),
    timezone: trackTimezone(text(matched[0].name, 80) ?? trackName, String(matched[0].country ?? "").toUpperCase() === "CA" ? "ca" : "us"),
    trackBias: null,
    breed: text(matched[0].breed, 40),
    country: text(matched[0].country, 8),
  };
}

async function formFavRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  const cards = await selectRows(
    "formfav_cards",
    "code,slug,track,country,race_name,race_class,distance,condition,conditions,prize_money,claiming,start_time,status,timezone",
    "code,slug,track,race_name,race_class,distance,condition,conditions,prize_money,claiming,start_time,status",
    (columns) => supabase.from("formfav_cards").select(columns).eq("race_date", raceDate).eq("race_number", raceNumber).limit(200),
  );
  const want = foldTrack(trackName);
  const matched = cards.filter((card) => foldTrack(String(card.track ?? "")) === want || foldTrack(String(card.slug ?? "")) === want);
  if (matched.length !== 1) return null;
  const card = matched[0];
  const entries = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("horse_key,horse_name,program,barrier,jockey_name,trainer_name,sire,dam,scratched,position,form,last20,age,sex,weight,claim,details")
      .eq("code", card.code)
      .eq("race_date", raceDate)
      .eq("slug", card.slug)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const [savedForm, trackBias] = await Promise.all([
    loadSavedFormCard(String(card.slug), raceDate, raceNumber, String(card.code)),
    loadTrackBias(String(card.slug)),
  ]);
  const profileKeys = entries.map((row) => text(row.horse_key, 160) ?? horseKeyFor(String(row.horse_name ?? ""), String(card.code))).filter((key) => key.length >= 3);
  const profiles = profileKeys.length
    ? await rows(() => supabase.from("formfav_horse_profiles").select("horse_key,sire,dam,sex").in("horse_key", profileKeys).limit(40))
    : [];
  const profileByKey = new Map(profiles.map((row) => [String(row.horse_key), row]));
  const savedByName = new Map((savedForm?.runners ?? []).map((runner) => [fold(runner.horseName), runner]));
  const runners: GroundRunner[] = [];
  for (const row of entries) {
    const horseName = text(row.horse_name, 80);
    if (!horseName) continue;
    const saved = savedByName.get(fold(horseName));
    const profile = profileByKey.get(text(row.horse_key, 160) ?? horseKeyFor(horseName, String(card.code)));
    const entryDetails = row.details && typeof row.details === "object" && !Array.isArray(row.details) && Object.keys(row.details as Row).length ? row.details : null;
    const details = entryDetails ?? savedForm?.detailsByName.get(fold(horseName)) ?? row.details;
    const badges = badgeDetailsFrom(details).length ? badgeDetailsFrom(details) : saved?.badgeDetails ?? [];
    runners.push({
      horseName,
      postPosition: Number.isInteger(Number(row.barrier)) ? Number(row.barrier) : saved?.postPosition ?? null,
      program: row.program == null ? saved?.program ?? null : String(row.program),
      jockey: text(row.jockey_name, 80) ?? saved?.jockey ?? null,
      trainer: text(row.trainer_name, 80) ?? saved?.trainer ?? null,
      morningLine: detailLine(details) ?? saved?.morningLine ?? null,
      scratched: row.scratched === true,
      sire: text(row.sire, 80) ?? saved?.sire ?? text(profile?.sire, 80),
      dam: text(row.dam, 80) ?? saved?.dam ?? text(profile?.dam, 80),
      damSire: saved?.damSire ?? null,
      finish: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
      age: whole(row.age) ?? saved?.age ?? null,
      sex: text(row.sex, 40) ?? saved?.sex ?? text(profile?.sex, 40),
      form: text(row.form, 40) ?? saved?.form ?? null,
      last20: text(row.last20, 80) ?? saved?.last20 ?? null,
      tags: badges.map((badge) => badge.label),
      badgeDetails: badges,
      claimingPrice: moneyAmount((details as Row | undefined)?.claimingPrice ?? (details as Row | undefined)?.claiming_price ?? row.claim ?? saved?.claimingPrice),
      weight: weightFrom(row.weight) ?? saved?.weight ?? null,
      weightUnit: weightFrom(row.weight) != null || saved?.weight != null ? "kg" : null,
      runningStyle: runningStyleFrom(details) ?? saved?.runningStyle ?? null,
      cardFacts: cardFactsFrom(details) ?? saved?.cardFacts ?? null,
      horseId: null,
    });
  }
  const purseText = text(card.prize_money, 40);
  const purseDigits = purseText ? Number(purseText.replace(/[^0-9.]/g, "")) : NaN;
  return {
    source: "formfav",
    trackName: text(card.track, 80) ?? trackName,
    raceDate,
    raceNumber,
    raceName: text(card.race_name, 120),
    surface: text(savedForm?.surface, 20),
    distance: text(card.distance, 40) ?? savedForm?.distance ?? null,
    purse: Number.isFinite(purseDigits) ? Math.round(purseDigits) : savedForm?.purse ?? null,
    conditions: text(card.conditions ?? card.race_class, 300) ?? savedForm?.conditions ?? null,
    status: text(card.status, 20),
    runners,
    morningLineOnFile: runners.some((runner) => !!runner.morningLine),
    pastPerformancesOnFile: runners.some((runner) => !!runner.form || !!runner.last20 || runner.tags.length > 0),
    postTime: text(card.start_time, 40),
    claimingPrice: moneyAmount(String(card.claiming ?? "").replace(/[^0-9.]/g, "")) ?? savedForm?.claimingPrice ?? null,
    raceType: text(card.race_class, 80) ?? savedForm?.raceType ?? null,
    trackCondition: text(card.condition, 80) ?? savedForm?.trackCondition ?? null,
    timezone: text(card.timezone, 64) ?? savedForm?.timezone ?? trackTimezone(text(card.track, 80) ?? trackName, String(card.country ?? "").toLowerCase() === "ca" ? "ca" : "us"),
    trackBias,
    breed: null,
    country: text(card.country, 8),
  };
}

type SavedFormCard = {
  surface: string | null;
  distance: string | null;
  purse: number | null;
  conditions: string | null;
  claimingPrice: number | null;
  raceType: string | null;
  trackCondition: string | null;
  timezone: string | null;
  detailsByName: Map<string, unknown>;
  runners: GroundRunner[];
};

async function loadSavedFormCard(slug: string, raceDate: string, raceNumber: number, code: string): Promise<SavedFormCard | null> {
  const archive = await rows(() =>
    supabase.from("formfav_archive").select("entity_key,response,fetched_at").eq("endpoint", "/form").eq("race_date", raceDate).order("fetched_at", { ascending: false }).limit(40),
  );
  const snapshots = archive.length
    ? []
    : await rows(() =>
        supabase.from("formfav_snapshots").select("entity_key,payload,last_seen_at").eq("source_endpoint", "/form").eq("race_date", raceDate).order("last_seen_at", { ascending: false }).limit(40),
      );
  const wantSlug = foldTrack(slug);
  const match = [...archive, ...snapshots].find((row) => {
    const key = String(row.entity_key ?? "");
    const parts = key.split("|");
    return parts[0] === raceDate && foldTrack(parts[1] ?? "") === wantSlug && Number(parts[2]) === raceNumber && (!parts[3] || parts[3] === code);
  });
  const body = (match?.response ?? match?.payload) as Row | undefined;
  if (!body || typeof body !== "object") return null;
  const rawRunners = Array.isArray(body.runners) ? body.runners : [];
  const runners: GroundRunner[] = [];
  const detailsByName = new Map<string, unknown>();
  for (const item of rawRunners) {
    const row = item && typeof item === "object" ? (item as Row) : null;
    const horseName = text(row?.name ?? row?.horse_name, 80);
    if (!row || !horseName) continue;
    detailsByName.set(fold(horseName), row);
    const badges = badgeDetailsFrom(row);
    runners.push({
      horseName,
      postPosition: whole(row.barrier),
      program: row.number == null && row.program == null ? null : String(row.number ?? row.program),
      jockey: text(row.jockey, 80),
      trainer: text(row.trainer, 80),
      morningLine: morningLine(row.mlOdds ?? row.ml_odds ?? row.morningLine ?? row.morning_line ?? row.ml),
      scratched: row.scratched === true,
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      damSire: text(row.damSire ?? row.dam_sire ?? row.damsire, 80),
      finish: null,
      age: whole(row.age),
      sex: text(row.sex, 40),
      form: text(row.form, 40),
      last20: text(row.last20Starts ?? row.last20, 80),
      tags: badges.map((badge) => badge.label),
      badgeDetails: badges,
      claimingPrice: moneyAmount(row.claimingPrice ?? row.claim),
      weight: weightFrom(row.weight),
      weightUnit: weightFrom(row.weight) != null ? "kg" : null,
      runningStyle: runningStyleFrom(row),
      cardFacts: cardFactsFrom(row),
      horseId: null,
    });
  }
  const purseText = text(body.prizeMoney ?? body.prize_money, 40);
  const purseDigits = purseText ? Number(purseText.replace(/[^0-9.]/g, "")) : NaN;
  return {
    surface: text(body.surface, 20),
    distance: text(body.distance, 40),
    purse: Number.isFinite(purseDigits) ? Math.round(purseDigits) : null,
    conditions: text(body.conditions ?? body.raceClass ?? body.race_class, 300),
    claimingPrice: moneyAmount(String(body.claiming ?? "").replace(/[^0-9.]/g, "")),
    raceType: text(body.raceClass ?? body.race_class, 80),
    trackCondition: text(body.condition, 80),
    timezone: text(body.timezone, 64),
    detailsByName,
    runners,
  };
}

function mergeRunnerFacts(base: GroundRunner, extra: GroundRunner | undefined): GroundRunner {
  if (!extra) return base;
  const badges = base.badgeDetails.length ? base.badgeDetails : extra.badgeDetails;
  return {
    ...base,
    postPosition: fillBlank(base.postPosition, extra.postPosition),
    program: fillBlank(base.program, extra.program),
    jockey: fillBlank(base.jockey, extra.jockey),
    trainer: fillBlank(base.trainer, extra.trainer),
    morningLine: fillBlank(base.morningLine, extra.morningLine),
    sire: fillBlank(base.sire, extra.sire),
    dam: fillBlank(base.dam, extra.dam),
    damSire: fillBlank(base.damSire, extra.damSire),
    age: fillBlank(base.age, extra.age),
    sex: fillBlank(base.sex, extra.sex),
    form: fillBlank(base.form, extra.form),
    last20: fillBlank(base.last20, extra.last20),
    tags: badges.map((badge) => badge.label),
    badgeDetails: badges,
    claimingPrice: fillBlank(base.claimingPrice, extra.claimingPrice),
    weight: fillBlank(base.weight, extra.weight),
    weightUnit: base.weight != null ? base.weightUnit : extra.weightUnit,
    runningStyle: fillBlank(base.runningStyle, extra.runningStyle),
    cardFacts: base.cardFacts ?? extra.cardFacts,
  };
}

async function settledRace(work: Promise<GroundRace | null>) {
  try {
    return await work;
  } catch {
    return null;
  }
}

export async function loadStoredRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  // Read the published racing card first. FormFav archive reads can be slow or fail, and used to
  // discard a racing card that had already loaded when Promise.all rejected or the 1.2s budget expired.
  const racing = await settledRace(publishedRace(trackName, raceDate, raceNumber));
  if (racing?.runners.length) {
    const saved = await Promise.race([
      settledRace(formFavRace(trackName, raceDate, raceNumber)),
      new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 400);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
    if (!saved?.runners.length) return racing;
    const extra = new Map(saved.runners.map((runner) => [fold(runner.horseName), runner]));
    const runners = racing.runners.map((runner) => mergeRunnerFacts(runner, extra.get(fold(runner.horseName))));
    return {
      ...racing,
      surface: racing.surface ?? saved.surface,
      distance: racing.distance ?? saved.distance,
      purse: racing.purse ?? saved.purse,
      conditions: racing.conditions ?? saved.conditions,
      claimingPrice: racing.claimingPrice ?? saved.claimingPrice,
      trackCondition: racing.trackCondition ?? saved.trackCondition,
      timezone: racing.timezone ?? saved.timezone,
      trackBias: racing.trackBias ?? saved.trackBias,
      breed: racing.breed ?? saved.breed,
      country: racing.country ?? saved.country,
      runners,
      morningLineOnFile: runners.some((runner) => !!runner.morningLine),
      pastPerformancesOnFile: runners.some((runner) => !!runner.form || !!runner.last20 || runner.tags.length > 0),
    };
  }
  const saved = await settledRace(formFavRace(trackName, raceDate, raceNumber));
  if (saved?.runners.length) return saved;
  const ahead = await settledRace(entriesAheadRace(trackName, raceDate, raceNumber));
  if (ahead?.runners.length) return ahead;
  return racing ?? saved;
}

async function entriesAheadRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  try {
    const found = await supabase
      .from("entries_ahead_cards")
      .select("track_slug,track_name,country,races")
      .eq("code", "gallops")
      .eq("race_date", raceDate)
      .limit(80);
    if (found.error || !found.data?.length) return null;
    const want = foldTrack(trackName);
    const matched = found.data.filter((card) => foldTrack(String(card.track_name ?? "")) === want || foldTrack(String(card.track_slug ?? "")) === want);
    if (matched.length !== 1) return null;
    const races = Array.isArray(matched[0].races) ? matched[0].races : [];
    const race = races.find((row) => row && typeof row === "object" && Number((row as { number?: unknown }).number) === raceNumber) as
      | {
          name?: string | null;
          distance?: string | null;
          surface?: string | null;
          raceClass?: string | null;
          conditions?: string | null;
          startTime?: string | null;
          timezone?: string | null;
          purse?: number | null;
          claimingPrice?: number | null;
          runners?: Array<Record<string, unknown>>;
        }
      | undefined;
    if (!race?.runners?.length) return null;
    const runners: GroundRunner[] = [];
    for (const row of race.runners) {
      const horseName = text(row.name, 80);
      if (!horseName) continue;
      const figures = Array.isArray(row.recentFigures) ? row.recentFigures.map((item) => Number(item)).filter((item) => Number.isFinite(item)) : [];
      runners.push({
        horseName,
        postPosition: Number.isInteger(Number(row.barrier)) ? Number(row.barrier) : null,
        program: row.number == null ? null : String(row.number),
        jockey: text(row.jockey, 80),
        trainer: text(row.trainer, 80),
        morningLine: text(row.morningLine, 20),
        scratched: row.scratched === true,
        sire: text(row.sire, 80),
        dam: text(row.dam, 80),
        damSire: text(row.damSire, 80),
        finish: null,
        age: null,
        sex: null,
        form: figures.length ? figures.join("-") : null,
        last20: null,
        tags: [],
        badgeDetails: [],
        claimingPrice: moneyAmount(row.claimingPrice),
        ...weightFact(row.weight),
        runningStyle: null,
        cardFacts: null,
        horseId: null,
      });
    }
    if (!runners.length) return null;
    return {
      source: "formfav",
      trackName: text(matched[0].track_name, 80) ?? trackName,
      raceDate,
      raceNumber,
      raceName: text(race.name, 120),
      surface: text(race.surface, 20),
      distance: text(race.distance, 40),
      purse: Number.isFinite(Number(race.purse)) ? Number(race.purse) : null,
      conditions: text(race.conditions ?? race.raceClass, 300),
      status: "upcoming",
      runners,
      morningLineOnFile: runners.some((runner) => !!runner.morningLine),
      pastPerformancesOnFile: runners.some((runner) => !!runner.form),
      postTime: text(race.startTime, 40),
      claimingPrice: moneyAmount(race.claimingPrice),
      raceType: text(race.raceClass, 80),
      trackCondition: null,
      timezone: text(race.timezone, 40) ?? trackTimezone(text(matched[0].track_name, 80) ?? trackName, String(matched[0].country ?? "").toLowerCase() === "ca" ? "ca" : "us"),
      trackBias: null,
      breed: "thoroughbred",
      country: text(matched[0].country, 8),
    };
  } catch {
    return null;
  }
}

export async function loadClaimSignals(trackName: string, raceDate: string, raceNumber: number): Promise<ClaimSignal[]> {
  const found = await rows(() =>
    supabase
      .from("claim_game_value_entries")
      .select("horse_name,track_name,claiming_price,sire,dam,dam_sire,why_value,record_text,earnings_usd")
      .eq("race_date", raceDate)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const want = foldTrack(trackName);
  return found
    .filter((row) => !row.track_name || foldTrack(String(row.track_name)) === want)
    .map((row) => ({
      horseName: text(row.horse_name, 80) ?? "",
      claimingPrice: Number.isFinite(Number(row.claiming_price)) ? Number(row.claiming_price) : null,
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      damSire: text(row.dam_sire, 80),
      whyValue: text(row.why_value, 400),
      record: text(row.record_text, 80),
      earningsUsd: Number.isFinite(Number(row.earnings_usd)) ? Number(row.earnings_usd) : null,
    }))
    .filter((row) => row.horseName);
}

export function hipSession(saleName: string | null, year: number | null, hip: string | null) {
  if (!hip) return null;
  const january = saleName === KEENELAND_JANUARY.name || (year === KEENELAND_JANUARY.year && /january/i.test(saleName ?? ""));
  if (!january) return null;
  return januarySession(hip) || null;
}

export async function loadBarnClients(stableIds: string[]): Promise<BarnClient[]> {
  if (!stableIds.length) return [];
  const found = await rows(() => supabase.from("billing_clients").select("id,name,archived").in("stable_id", stableIds).limit(80));
  return found.filter((row) => row.archived !== true && text(row.name, 120)).map((row) => ({ id: String(row.id), name: String(row.name).trim() }));
}

export async function loadOpenInvoices(stableIds: string[]): Promise<BarnInvoice[]> {
  if (!stableIds.length) return [];
  const found = await rows(() =>
    supabase
      .from("billing_invoices")
      .select("id,number,status,total_cents,amount_paid_cents,client_id,bill_to,issuer")
      .in("stable_id", stableIds)
      .in("status", ["draft", "open"])
      .limit(40),
  );
  return found
    .filter((row) => row.issuer === "stable" || row.issuer == null)
    .map((row) => {
      const billTo = row.bill_to && typeof row.bill_to === "object" ? row.bill_to : {};
      return {
        id: String(row.id),
        number: text(row.number, 40),
        status: String(row.status ?? ""),
        totalCents: Number(row.total_cents ?? 0),
        amountPaidCents: Number(row.amount_paid_cents ?? 0),
        clientId: typeof row.client_id === "string" ? row.client_id : null,
        clientName: text(billTo.name, 120),
      };
    });
}

export async function loadUpcomingEntries(horseNames: string[]): Promise<BarnEntry[]> {
  const names = [...new Set(horseNames.map((name) => fold(name)).filter(Boolean))];
  if (!names.length) return [];
  const today = utahToday();
  const throughDate = new Date(`${today}T12:00:00Z`);
  throughDate.setUTCDate(throughDate.getUTCDate() + 14);
  const through = throughDate.toISOString().slice(0, 10);
  const entries: BarnEntry[] = [];
  const days = await rows(() => supabase.from("racing_days").select("id,track_id,race_date").eq("status", "published").gte("race_date", today).lte("race_date", through).limit(80));
  if (days.length) {
    const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(80)) : [];
    const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
    const dayById = new Map(days.map((row) => [String(row.id), row]));
    const races = await rows(() => supabase.from("racing_races").select("id,day_id,race_number,status").in("day_id", [...dayById.keys()]).limit(400));
    const openRaces = races.filter((row) => row.status !== "cancelled" && row.status !== "official");
    const raceById = new Map(openRaces.map((row) => [String(row.id), row]));
    if (raceById.size) {
      const runners = await rows(() => supabase.from("racing_runners").select("race_id,horse_id,scratched").in("race_id", [...raceById.keys()]).limit(800));
      const horseIds = [...new Set(runners.map((row) => String(row.horse_id)).filter(Boolean))];
      const horses = horseIds.length ? await rows(() => supabase.from("racing_horses").select("id,name").in("id", horseIds).limit(400)) : [];
      const horseById = new Map(horses.map((row) => [String(row.id), text(row.name, 80)]));
      for (const runner of runners) {
        if (runner.scratched === true) continue;
        const horseName = horseById.get(String(runner.horse_id));
        if (!horseName || !names.includes(fold(horseName))) continue;
        const race = raceById.get(String(runner.race_id));
        const day = race ? dayById.get(String(race.day_id)) : null;
        if (!race || !day) continue;
        entries.push({
          horseName,
          trackName: trackById.get(String(day.track_id)) ?? null,
          raceDate: String(day.race_date).slice(0, 10),
          raceNumber: Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null,
        });
      }
    }
  }
  const saved = await rows(() =>
    supabase.from("formfav_entries").select("horse_name,race_date,race_number,slug,scratched").gte("race_date", today).lte("race_date", through).limit(800),
  );
  for (const row of saved) {
    const horseName = text(row.horse_name, 80);
    if (!horseName || row.scratched === true || !names.includes(fold(horseName))) continue;
    const raceDate = String(row.race_date ?? "").slice(0, 10);
    const raceNumber = Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null;
    if (entries.some((entry) => fold(entry.horseName) === fold(horseName) && entry.raceDate === raceDate && entry.raceNumber === raceNumber)) continue;
    entries.push({
      horseName,
      trackName: text(String(row.slug ?? "").replace(/-/g, " "), 80),
      raceDate,
      raceNumber,
    });
  }
  return entries.slice(0, 40);
}

export function matchNamed<T extends { name: string }>(items: T[], given: string | null, note: string | null) {
  const want = given ? fold(given) : "";
  if (want) {
    const exact = items.filter((item) => fold(item.name) === want);
    if (exact.length === 1) return exact[0];
  }
  const hay = fold(note ?? "");
  if (!hay) return null;
  const hits = items.filter((item) => {
    const name = fold(item.name);
    return name.length >= 3 && (hay === name || hay.includes(name));
  });
  return hits.length === 1 ? hits[0] : null;
}

export function namesOnCard(race: GroundRace | null) {
  return new Set((race?.runners ?? []).map((runner) => fold(runner.horseName)));
}

export { fold as foldHorseName };
