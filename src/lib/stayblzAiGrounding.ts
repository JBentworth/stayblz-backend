import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { utahToday } from "./appTime";
import { januarySession, KEENELAND_JANUARY } from "./auction/keenelandJanuary";
import { StayblzAiUnavailable } from "./stayblzAiEngine";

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
  claimingPrice: number | null;
  horseId: string | null;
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

function tagsFrom(details: unknown) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return [] as string[];
  const row = details as Row;
  const raw = Array.isArray(row.decorators) ? row.decorators : Array.isArray(row.badges) ? row.badges : [];
  const tags: string[] = [];
  for (const item of raw.slice(0, 12)) {
    const label = typeof item === "string" ? text(item, 40) : text((item as Row)?.label ?? (item as Row)?.name, 40);
    if (label && !tags.includes(label)) tags.push(label);
  }
  return tags;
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
  const days = await rows(() => supabase.from("racing_days").select("id,track_id").eq("race_date", raceDate).eq("status", "published").limit(80));
  if (!days.length) return null;
  const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = trackIds.length
    ? await rows(() => supabase.from("racing_tracks").select("id,name,code").in("id", trackIds).limit(80))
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
      claimingPrice: moneyAmount(row.claiming_price),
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
  };
}

async function formFavRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  const cards = await rows(() =>
    supabase.from("formfav_cards").select("code,slug,track,race_name,race_class,distance,condition,conditions,prize_money,claiming,start_time,status").eq("race_date", raceDate).eq("race_number", raceNumber).limit(40),
  );
  const want = foldTrack(trackName);
  const matched = cards.filter((card) => foldTrack(String(card.track ?? "")) === want || foldTrack(String(card.slug ?? "")) === want);
  if (matched.length !== 1) return null;
  const card = matched[0];
  const entries = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("horse_name,program,barrier,jockey_name,trainer_name,sire,dam,scratched,position,form,last20,age,sex,details")
      .eq("code", card.code)
      .eq("race_date", raceDate)
      .eq("slug", card.slug)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const runners: GroundRunner[] = [];
  for (const row of entries) {
    const horseName = text(row.horse_name, 80);
    if (!horseName) continue;
    runners.push({
      horseName,
      postPosition: Number.isInteger(Number(row.barrier)) ? Number(row.barrier) : null,
      program: row.program == null ? null : String(row.program),
      jockey: text(row.jockey_name, 80),
      trainer: text(row.trainer_name, 80),
      morningLine: detailLine(row.details),
      scratched: row.scratched === true,
      sire: text(row.sire, 80),
      dam: text(row.dam, 80),
      damSire: null,
      finish: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
      age: whole(row.age),
      sex: text(row.sex, 40),
      form: text(row.form, 40),
      last20: text(row.last20, 80),
      tags: tagsFrom(row.details),
      claimingPrice: moneyAmount((row.details as Row | undefined)?.claimingPrice ?? (row.details as Row | undefined)?.claiming_price),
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
    surface: null,
    distance: text(card.distance, 40),
    purse: Number.isFinite(purseDigits) ? Math.round(purseDigits) : null,
    conditions: text(card.conditions ?? card.race_class, 300),
    status: text(card.status, 20),
    runners,
    morningLineOnFile: runners.some((runner) => !!runner.morningLine),
    pastPerformancesOnFile: entries.some((row) => !!text(row.form, 40) || !!text(row.last20, 80)),
    postTime: text(card.start_time, 40),
    claimingPrice: moneyAmount(String(card.claiming ?? "").replace(/[^0-9.]/g, "")),
    raceType: text(card.race_class, 80),
    trackCondition: text(card.condition, 80),
  };
}

export async function loadStoredRace(trackName: string, raceDate: string, raceNumber: number): Promise<GroundRace | null> {
  const racing = await publishedRace(trackName, raceDate, raceNumber);
  if (racing?.runners.length) return racing;
  const saved = await formFavRace(trackName, raceDate, raceNumber);
  if (saved?.runners.length) return saved;
  return racing ?? saved;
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
