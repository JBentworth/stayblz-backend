import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { foldHorseName, type GroundRace, type GroundRunner } from "./stayblzAiGrounding";
import { StayblzAiUnavailable } from "./stayblzAiEngine";
import { horseNameKey } from "./claimValueProfile";

/**
 * Extra stored facts for a race briefing. A missing table is an empty list.
 * A percentage is counted only from stored final finishes. Nothing here invents a number.
 */

type Row = Record<string, any>;

export type HistoryFact = {
  label: string;
  value: string;
};

export type SaleFact = {
  saleName: string | null;
  saleDate: string | null;
  hip: string | null;
  status: string | null;
  price: number | null;
  buyer: string | null;
  horseName: string | null;
};

export type StartFact = {
  raceDate: string;
  trackName: string | null;
  raceNumber: number | null;
  finish: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
};

export type WorkoutFact = {
  workDate: string;
  trackName: string | null;
  distance: string | null;
  time: string | null;
  note: string | null;
};

export type Connections = {
  trainer: string | null;
  trainerWinPct: number | null;
  trainerItmPct: number | null;
  trainerSampleSize: number | null;
  trainerTrackWinPct: number | null;
  trainerTrackSampleSize: number | null;
  jockey: string | null;
  jockeyWinPct: number | null;
  jockeyItmPct: number | null;
  jockeySampleSize: number | null;
  jockeyTrackWinPct: number | null;
  jockeyTrackSampleSize: number | null;
  comboStarts: number | null;
  comboWins: number | null;
  comboNote: string | null;
  notes: string[];
};

export type RunnerHistory = {
  horseName: string;
  facts: HistoryFact[];
  sales: SaleFact[];
  starts: StartFact[];
  workouts: WorkoutFact[];
  sireStudFee: number | null;
  missing: string[];
};

export type SireProfile = {
  name: string;
  feeDollars: number | null;
  farm: string | null;
  location: string | null;
};

export type CatalogFamily = {
  horseName: string | null;
  sire: string | null;
  dam: string | null;
  damsire: string | null;
  damProduce: string | null;
  familyBlackType: string | null;
};

export type Bloodstock = {
  sireName: string | null;
  sireStudFee: string | null;
  damName: string | null;
  broodmareSire: string | null;
  salesData: string | null;
  blackTypeFamily: string | null;
  highEarningFamily: string | null;
  firstDamHistory: string | null;
  secondDamHistory: string | null;
};

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function foldTrack(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function rows(build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build();
  if (result.error) {
    if (schemaMissing(result.error)) return [] as Row[];
    throw new StayblzAiUnavailable();
  }
  return (result.data ?? []) as Row[];
}

function pct(part: number, whole: number) {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

function money(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function uniqueNames(names: string[], max: number) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed.length < 2 || trimmed.includes(",")) continue;
    const key = foldHorseName(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

function formfavHorseKeys(names: string[]) {
  const keys: string[] = [];
  for (const name of names) {
    const folded = name.trim().replace(/\s+/g, " ").toLowerCase();
    keys.push(`gallops|${folded}`, `harness|${folded}`);
  }
  return [...new Set(keys.filter((key) => key.length >= 3))];
}

function orIlike(column: string, names: string[]) {
  return names.map((name) => `${column}.ilike.${name}`).join(",");
}

async function rowsIn(table: string, column: string, values: string[], select: string, limit: number) {
  if (!values.length) return [] as Row[];
  return rows(() => supabase.from(table).select(select).in(column, values).limit(limit));
}

async function rowsOrIlike(table: string, column: string, names: string[], select: string, limit: number) {
  if (!names.length) return [] as Row[];
  if (names.length === 1) return rows(() => supabase.from(table).select(select).ilike(column, names[0]).limit(limit));
  return rows(() => supabase.from(table).select(select).or(orIlike(column, names)).limit(limit));
}

function objectText(value: unknown, keys: string[], max: number) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Row;
  for (const key of keys) {
    const found = text(row[key], max);
    if (found) return found;
  }
  return null;
}

const CLAIM_HISTORY_COLUMNS =
  "horse_name,track_name,race_date,race_number,claiming_price,sire,dam,dam_sire,age,sex,record_text,earnings_usd,own_black_type_text,first_dam,sales_history,why_value,layoff,risk_flags";

export async function loadClaimHistory(horseNames: string[]) {
  const names = uniqueNames(horseNames, 20);
  if (!names.length) return [] as Row[];
  const keys = [...new Set(names.map((name) => horseNameKey(name)).filter(Boolean))];
  const keyed = await supabase
    .from("claim_game_value_entries")
    .select(CLAIM_HISTORY_COLUMNS)
    .in("name_key", keys)
    .order("race_date", { ascending: false })
    .limit(120);
  if (!keyed.error) return (keyed.data ?? []) as Row[];
  if (!schemaMissing(keyed.error)) throw new StayblzAiUnavailable();
  return rows(() =>
    supabase.from("claim_game_value_entries").select(CLAIM_HISTORY_COLUMNS).or(orIlike("horse_name", names)).order("race_date", { ascending: false }).limit(120),
  );
}

export async function loadScoutBriefs(trackName: string, raceDate: string, raceNumber: number) {
  const found = await rows(() =>
    supabase
      .from("claim_game_scout_briefs")
      .select("horse_name,track_name,race_date,race_number,claiming_price,sire,dam,dam_sire,summary_notes,cross_notes,published")
      .eq("race_date", raceDate)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const want = foldTrack(trackName);
  return found.filter((row) => row.published !== false && (!row.track_name || foldTrack(String(row.track_name)) === want));
}

const HIP_SALE_COLUMNS = "id,sale_id,hip,horse_name,sire,dam,damsire,dam_produce,family_black_type,name_key,sire_key,dam_key";

export async function loadSalesForNames(horseNames: string[], parentNames: string[]) {
  const names = uniqueNames([...horseNames, ...parentNames], 30);
  if (!names.length) return [] as SaleFact[];
  const [asHorse, asSire, asDam] = await Promise.all([
    rowsOrIlike("auction_hips", "horse_name", names, HIP_SALE_COLUMNS, 160),
    rowsOrIlike("auction_hips", "sire", names, HIP_SALE_COLUMNS, 120),
    rowsOrIlike("auction_hips", "dam", names, HIP_SALE_COLUMNS, 120),
  ]);
  const hips = [...asHorse, ...asSire, ...asDam];
  const unique = new Map(hips.map((row) => [String(row.id), row]));
  const ids = [...unique.keys()];
  if (!ids.length) return [] as SaleFact[];
  const sales = await rows(() => supabase.from("sales_history").select("hip_id,sale_id,hip,status,price,buyer,sale_date").in("hip_id", ids).limit(80));
  const saleIds = [...new Set(sales.map((row) => String(row.sale_id)).filter(Boolean))];
  const saleRows = saleIds.length ? await rows(() => supabase.from("auction_sales").select("id,name").in("id", saleIds).limit(40)) : [];
  const saleName = new Map(saleRows.map((row) => [String(row.id), text(row.name, 120)]));
  return sales.map((row) => {
    const hip = unique.get(String(row.hip_id));
    return {
      saleName: saleName.get(String(row.sale_id)) ?? null,
      saleDate: text(row.sale_date, 10),
      hip: text(row.hip ?? hip?.hip, 12),
      status: text(row.status, 20),
      price: money(row.price),
      buyer: text(row.buyer, 80),
      horseName: text(hip?.horse_name, 80),
    };
  });
}

export async function loadSireProfiles(sireNames: string[]) {
  const names = [...new Set(sireNames.map((name) => name.trim()).filter(Boolean))];
  const profiles = new Map<string, SireProfile>();
  if (!names.length) return profiles;
  const found = await rows(() => supabase.from("stallions").select("name,fee_cents,farm,location,status").eq("status", "published").limit(200));
  for (const row of found) {
    const name = text(row.name, 80);
    if (!name || !names.some((want) => foldHorseName(want) === foldHorseName(name))) continue;
    const cents = Number(row.fee_cents);
    profiles.set(foldHorseName(name), {
      name,
      feeDollars: Number.isFinite(cents) && cents >= 0 ? cents / 100 : null,
      farm: text(row.farm, 80),
      location: text(row.location, 80),
    });
  }
  return profiles;
}

function jsonNote(value: unknown, max: number) {
  if (typeof value === "string") return text(value, max);
  if (Array.isArray(value)) {
    const parts = value.map((item) => (typeof item === "string" ? item : objectText(item, ["text", "note", "name", "summary"], 160))).filter(Boolean);
    return parts.length ? parts.join("; ").slice(0, max) : null;
  }
  if (value && typeof value === "object") return objectText(value, ["text", "note", "summary", "produce", "record"], max);
  return null;
}

export async function loadCatalogFamily(horseNames: string[]) {
  const names = uniqueNames(horseNames, 20);
  const hips = await rowsOrIlike("auction_hips", "horse_name", names, "horse_name,sire,dam,damsire,dam_produce,family_black_type", 80);
  const found: CatalogFamily[] = [];
  for (const hip of hips) {
    found.push({
      horseName: text(hip.horse_name, 80),
      sire: text(hip.sire, 80),
      dam: text(hip.dam, 80),
      damsire: text(hip.damsire, 80),
      damProduce: jsonNote(hip.dam_produce, 400),
      familyBlackType: jsonNote(hip.family_black_type, 400),
    });
  }
  return found;
}

export type FamilyHorse = { name: string; sire: string | null; dam: string | null; damSire: string | null };

export async function loadFamilyHorses(names: string[]) {
  const wanted = uniqueNames(names, 40);
  const found = await rowsOrIlike("racing_horses", "name", wanted, "id,name,sire,dam,dam_sire", 80);
  const map = new Map<string, FamilyHorse>();
  for (const row of found) {
    const name = text(row.name, 80);
    if (!name) continue;
    const key = foldHorseName(name);
    if (!wanted.some((want) => foldHorseName(want) === key) || map.has(key)) continue;
    map.set(key, { name, sire: text(row.sire, 80), dam: text(row.dam, 80), damSire: text(row.dam_sire, 80) });
  }
  return map;
}

function horseFromMap(map: Map<string, FamilyHorse>, name: string | null) {
  if (!name) return null;
  return map.get(foldHorseName(name)) ?? null;
}

function moneyLabel(value: number | null) {
  if (value == null) return null;
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: Number.isInteger(value) ? 0 : 2 });
}

function saleLine(sale: SaleFact) {
  const price = sale.status === "rna" ? "RNA" : sale.price != null ? moneyLabel(sale.price) : sale.status;
  return [sale.horseName, sale.saleName, sale.saleDate, sale.hip ? `hip ${sale.hip}` : "", price, sale.buyer].filter(Boolean).join(" · ");
}

const NOT_ON_FILE = "Not on file";

export function buildBloodstock(input: {
  runner: GroundRunner;
  claimRows: Row[];
  sales: SaleFact[];
  catalog: CatalogFamily[];
  sireProfiles: Map<string, SireProfile>;
  familyHorses: Map<string, FamilyHorse>;
  publicBloodstock?: Partial<Bloodstock> | null;
}): Bloodstock {
  const claim = input.claimRows.find((row) => foldHorseName(String(row.horse_name ?? "")) === foldHorseName(input.runner.horseName)) ?? null;
  const catalog = input.catalog.find((row) => row.horseName && foldHorseName(row.horseName) === foldHorseName(input.runner.horseName)) ?? null;
  const sireName = input.runner.sire ?? text(claim?.sire, 80) ?? catalog?.sire ?? null;
  const damName = input.runner.dam ?? text(claim?.dam, 80) ?? catalog?.dam ?? null;
  const damHorse = horseFromMap(input.familyHorses, damName);
  const broodmareSire = input.runner.damSire ?? text(claim?.dam_sire, 80) ?? catalog?.damsire ?? text(damHorse?.sire, 80) ?? null;
  const secondDamName = text(damHorse?.dam, 80);
  const sireProfile = sireName ? input.sireProfiles.get(foldHorseName(sireName)) ?? null : null;
  const feeBits = [
    sireProfile?.feeDollars != null ? moneyLabel(sireProfile.feeDollars) : sireProfile ? "Private stud fee on file" : "",
    sireProfile?.farm || sireProfile?.location || "",
  ].filter(Boolean);
  const horseSales = input.sales.filter((sale) => sale.horseName && foldHorseName(sale.horseName) === foldHorseName(input.runner.horseName));
  const claimSales = claim?.sales_history && typeof claim.sales_history === "object" ? (claim.sales_history as Row) : {};
  const claimSaleText = [
    text(claimSales.catalog_sales, 240),
    money(claimSales.max_sale_price_usd) != null ? `max sale ${moneyLabel(money(claimSales.max_sale_price_usd))}` : "",
    text(claimSales.sales_pq, 120),
  ].filter(Boolean);
  const firstDam = claim?.first_dam && typeof claim.first_dam === "object" ? (claim.first_dam as Row) : {};
  const blackBits = [
    text(claim?.own_black_type_text, 240),
    text(firstDam.dam_black_type_text, 240),
    catalog?.familyBlackType,
  ].filter(Boolean);
  const earningBits = [
    money(claim?.earnings_usd) != null ? `${input.runner.horseName} earnings ${moneyLabel(money(claim?.earnings_usd))}` : "",
    money(firstDam.dam_earnings_usd) != null ? `${damName ?? "Dam"} earnings ${moneyLabel(money(firstDam.dam_earnings_usd))}` : "",
  ].filter(Boolean);
  const firstDamBits = [
    text(firstDam.dam_record, 160),
    money(firstDam.dam_earnings_usd) != null ? moneyLabel(money(firstDam.dam_earnings_usd)) : "",
    text(firstDam.dam_produce_note, 240),
    text(firstDam.catalog_dam_notes, 240),
    catalog?.damProduce,
  ].filter(Boolean);
  const secondDamHorse = horseFromMap(input.familyHorses, secondDamName);
  const secondDamBits = [
    secondDamName,
    text(secondDamHorse?.sire, 80) ? `sire ${text(secondDamHorse?.sire, 80)}` : "",
  ].filter(Boolean);
  const stored: Bloodstock = {
    sireName,
    sireStudFee: feeBits.length ? feeBits.join(" · ") : null,
    damName,
    broodmareSire,
    salesData: horseSales.length ? horseSales.map(saleLine).join("; ") : claimSaleText.length ? claimSaleText.join(" · ") : null,
    blackTypeFamily: blackBits.length ? blackBits.join(" · ") : null,
    highEarningFamily: earningBits.length ? earningBits.join(" · ") : null,
    firstDamHistory: firstDamBits.length ? firstDamBits.join(" · ") : null,
    secondDamHistory: secondDamBits.length > 1 || (secondDamName && secondDamHorse) ? secondDamBits.join(" · ") : secondDamName,
  };
  const web = input.publicBloodstock ?? {};
  const pick = (storedValue: string | null, webValue: unknown, needsNumber = false) => {
    if (storedValue) return storedValue;
    const given = text(webValue, 240);
    if (!given) return NOT_ON_FILE;
    if (needsNumber && !/\d/.test(given)) return NOT_ON_FILE;
    return given;
  };
  return {
    sireName: stored.sireName,
    sireStudFee: pick(stored.sireStudFee, web.sireStudFee, true),
    damName: stored.damName,
    broodmareSire: stored.broodmareSire,
    salesData: pick(stored.salesData, web.salesData, true),
    blackTypeFamily: pick(stored.blackTypeFamily, web.blackTypeFamily),
    highEarningFamily: pick(stored.highEarningFamily, web.highEarningFamily, true),
    firstDamHistory: pick(stored.firstDamHistory, web.firstDamHistory),
    secondDamHistory: pick(stored.secondDamHistory, web.secondDamHistory),
  };
}

function startFromHistory(row: Row): StartFact | null {
  const raceDate = text(row.race_date, 10);
  if (!raceDate) return null;
  return {
    raceDate,
    trackName: text(row.track_name, 80),
    raceNumber: Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null,
    finish: Number.isInteger(Number(row.finish_position)) && Number(row.finish_position) >= 1 ? Number(row.finish_position) : null,
    fieldSize: Number.isInteger(Number(row.field_size)) ? Number(row.field_size) : null,
    distance: row.distance_value == null ? null : `${row.distance_value} ${text(row.distance_unit, 12) ?? ""}`.trim(),
    surface: text(row.surface, 20),
  };
}

async function loadStartsByHorse(runners: GroundRunner[], race: GroundRace | null) {
  const startsByHorse = new Map<string, StartFact[]>();
  for (const runner of runners) startsByHorse.set(foldHorseName(runner.horseName), []);
  const horseIds = [...new Set(runners.map((runner) => runner.horseId).filter((id): id is string => !!id))];
  const names = uniqueNames(runners.map((runner) => runner.horseName), 20);
  const keys = formfavHorseKeys(names);
  const [history, storedRunners, saved] = await Promise.all([
    horseIds.length
      ? rows(() =>
          supabase
            .from("racing_horse_history")
            .select("horse_id,race_date,track_name,race_number,finish_position,field_size,distance_value,distance_unit,surface")
            .in("horse_id", horseIds)
            .order("race_date", { ascending: false })
            .limit(160),
        )
      : Promise.resolve([] as Row[]),
    horseIds.length ? rows(() => supabase.from("racing_runners").select("horse_id,race_id,finish_position,scratched").in("horse_id", horseIds).limit(200)) : Promise.resolve([] as Row[]),
    keys.length
      ? rows(() =>
          supabase
            .from("formfav_entries")
            .select("horse_key,horse_name,race_date,slug,race_number,position,scratched")
            .in("horse_key", keys)
            .order("race_date", { ascending: false })
            .limit(160),
        )
      : Promise.resolve([] as Row[]),
  ]);
  const historyById = new Map<string, Row[]>();
  for (const row of history) {
    const id = String(row.horse_id ?? "");
    const list = historyById.get(id) ?? [];
    list.push(row);
    historyById.set(id, list);
  }
  const raceIds = [...new Set(storedRunners.map((row) => String(row.race_id)).filter(Boolean))];
  const races = raceIds.length ? await rows(() => supabase.from("racing_races").select("id,day_id,race_number,status,distance_value,distance_unit,surface").in("id", raceIds).limit(200)) : [];
  const official = races.filter((row) => row.status === "official");
  const dayIds = [...new Set(official.map((row) => String(row.day_id)).filter(Boolean))];
  const days = dayIds.length ? await rows(() => supabase.from("racing_days").select("id,track_id,race_date,status").in("id", dayIds).eq("status", "published").limit(200)) : [];
  const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(80)) : [];
  const dayById = new Map(days.map((row) => [String(row.id), row]));
  const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
  const raceById = new Map(official.map((row) => [String(row.id), row]));
  const runnersByHorseId = new Map<string, Row[]>();
  for (const row of storedRunners) {
    const id = String(row.horse_id ?? "");
    const list = runnersByHorseId.get(id) ?? [];
    list.push(row);
    runnersByHorseId.set(id, list);
  }
  const savedByKey = new Map<string, Row[]>();
  for (const row of saved) {
    const key = String(row.horse_key ?? "");
    const list = savedByKey.get(key) ?? [];
    list.push(row);
    savedByKey.set(key, list);
  }
  for (const runner of runners) {
    const starts = startsByHorse.get(foldHorseName(runner.horseName)) ?? [];
    if (runner.horseId) {
      for (const row of (historyById.get(runner.horseId) ?? []).slice(0, 8)) {
        const start = startFromHistory(row);
        if (!start?.finish) continue;
        if (race && start.raceDate === race.raceDate && start.raceNumber === race.raceNumber) continue;
        starts.push(start);
      }
      for (const row of runnersByHorseId.get(runner.horseId) ?? []) {
        if (row.scratched === true) continue;
        const storedRace = raceById.get(String(row.race_id));
        const day = storedRace ? dayById.get(String(storedRace.day_id)) : null;
        if (!storedRace || !day) continue;
        const raceDate = text(day.race_date, 10);
        if (!raceDate) continue;
        if (race && raceDate === race.raceDate && Number(storedRace.race_number) === race.raceNumber) continue;
        if (starts.some((start) => start.raceDate === raceDate && start.raceNumber === Number(storedRace.race_number))) continue;
        const finish = Number.isInteger(Number(row.finish_position)) && Number(row.finish_position) >= 1 ? Number(row.finish_position) : null;
        if (!finish) continue;
        starts.push({
          raceDate,
          trackName: trackById.get(String(day.track_id)) ?? null,
          raceNumber: Number.isInteger(Number(storedRace.race_number)) ? Number(storedRace.race_number) : null,
          finish,
          fieldSize: null,
          distance: storedRace.distance_value == null ? null : `${storedRace.distance_value} ${text(storedRace.distance_unit, 12) ?? ""}`.trim(),
          surface: text(storedRace.surface, 20),
        });
      }
    }
    for (const key of formfavHorseKeys([runner.horseName])) {
      for (const row of savedByKey.get(key) ?? []) {
        if (row.scratched === true) continue;
        const raceDate = text(row.race_date, 10);
        if (!raceDate) continue;
        const raceNumber = Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null;
        if (starts.some((start) => start.raceDate === raceDate && start.raceNumber === raceNumber)) continue;
        const finish = Number.isInteger(Number(row.position)) && Number(row.position) >= 1 ? Number(row.position) : null;
        if (!finish) continue;
        if (race?.raceDate === raceDate && race.raceNumber === raceNumber) continue;
        starts.push({
          raceDate,
          trackName: text(String(row.slug ?? "").replace(/-/g, " "), 80),
          raceNumber,
          finish,
          fieldSize: null,
          distance: null,
          surface: null,
        });
      }
    }
    startsByHorse.set(foldHorseName(runner.horseName), starts.sort((a, b) => b.raceDate.localeCompare(a.raceDate)).slice(0, 8));
  }
  return startsByHorse;
}

async function loadWorkoutsByHorse(runners: GroundRunner[]) {
  const worksByHorse = new Map<string, WorkoutFact[]>();
  for (const runner of runners) worksByHorse.set(foldHorseName(runner.horseName), []);
  const horseIds = [...new Set(runners.map((runner) => runner.horseId).filter((id): id is string => !!id))];
  const keys = formfavHorseKeys(uniqueNames(runners.map((runner) => runner.horseName), 20));
  const [stored, saved] = await Promise.all([
    horseIds.length
      ? rows(() =>
          supabase
            .from("racing_workouts")
            .select("horse_id,work_date,track_id,distance_value,distance_unit,time_seconds,note,status")
            .in("horse_id", horseIds)
            .eq("status", "published")
            .order("work_date", { ascending: false })
            .limit(120),
        )
      : Promise.resolve([] as Row[]),
    keys.length
      ? rows(() => supabase.from("formfav_workouts").select("horse_key,horse_name,work_date,track,detail").in("horse_key", keys).order("work_date", { ascending: false }).limit(120))
      : Promise.resolve([] as Row[]),
  ]);
  const trackIds = [...new Set(stored.map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(40)) : [];
  const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
  const storedById = new Map<string, Row[]>();
  for (const row of stored) {
    const id = String(row.horse_id ?? "");
    const list = storedById.get(id) ?? [];
    list.push(row);
    storedById.set(id, list);
  }
  const savedByKey = new Map<string, Row[]>();
  for (const row of saved) {
    const key = String(row.horse_key ?? "");
    const list = savedByKey.get(key) ?? [];
    list.push(row);
    savedByKey.set(key, list);
  }
  for (const runner of runners) {
    const works: WorkoutFact[] = [];
    if (runner.horseId) {
      for (const row of (storedById.get(runner.horseId) ?? []).slice(0, 6)) {
        const workDate = text(row.work_date, 10);
        if (!workDate) continue;
        works.push({
          workDate,
          trackName: trackById.get(String(row.track_id)) ?? null,
          distance: row.distance_value == null ? null : `${row.distance_value} ${text(row.distance_unit, 12) ?? ""}`.trim(),
          time: row.time_seconds == null ? null : String(row.time_seconds),
          note: text(row.note, 40),
        });
      }
    }
    for (const key of formfavHorseKeys([runner.horseName])) {
      for (const row of savedByKey.get(key) ?? []) {
        const workDate = text(row.work_date, 10);
        if (!workDate || works.some((work) => work.workDate === workDate)) continue;
        const detail = row.detail && typeof row.detail === "object" ? (row.detail as Row) : {};
        works.push({
          workDate,
          trackName: text(row.track, 80),
          distance: text(detail.distance, 20),
          time: text(detail.time ?? detail.timeSeconds, 20),
          note: text(detail.note, 40),
        });
      }
    }
    worksByHorse.set(foldHorseName(runner.horseName), works.slice(0, 6));
  }
  return worksByHorse;
}

function claimFacts(rowsForHorse: Row[]) {
  const facts: HistoryFact[] = [];
  const latest = rowsForHorse[0];
  if (!latest) return facts;
  const record = text(latest.record_text, 80);
  const earnings = money(latest.earnings_usd);
  const black = text(latest.own_black_type_text, 240);
  const damBlack = objectText(latest.first_dam, ["black_type_text", "blackType", "text", "record"], 240);
  const layoff = latest.layoff && typeof latest.layoff === "object" ? (latest.layoff as Row) : {};
  const saleText = objectText(latest.sales_history, ["summary", "text", "note"], 240) ?? (typeof latest.sales_history === "string" ? text(latest.sales_history, 240) : null);
  if (record) facts.push({ label: "Record on file", value: record });
  if (earnings != null) facts.push({ label: "Career earnings on file", value: earnings.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }) });
  if (black) facts.push({ label: "Black type on file", value: black });
  if (damBlack) facts.push({ label: "Dam record on file", value: damBlack });
  if (saleText) facts.push({ label: "Claim Game sales note", value: saleText });
  if (text(layoff.last_start_line, 200)) facts.push({ label: "Last start on file", value: String(layoff.last_start_line) });
  if (Number.isFinite(Number(layoff.days_since_last_start))) facts.push({ label: "Days since last start on file", value: String(layoff.days_since_last_start) });
  if (text(latest.why_value, 240)) facts.push({ label: "Claim Game note", value: String(latest.why_value).slice(0, 240) });
  return facts;
}

function recordFromStarts(starts: StartFact[]) {
  const finished = starts.filter((start) => start.finish != null && start.finish > 0);
  if (!finished.length) return null;
  const wins = finished.filter((start) => start.finish === 1).length;
  const seconds = finished.filter((start) => start.finish === 2).length;
  const thirds = finished.filter((start) => start.finish === 3).length;
  return `${finished.length} stored start${finished.length === 1 ? "" : "s"}, ${wins}-${seconds}-${thirds}`;
}

export async function loadRunnerHistories(race: GroundRace | null, claimRows: Row[], sales: SaleFact[], sireFees: Map<string, number>): Promise<RunnerHistory[]> {
  const runners = race?.runners ?? [];
  const [startsByHorse, workoutsByHorse] = await Promise.all([loadStartsByHorse(runners, race), loadWorkoutsByHorse(runners)]);
  const out: RunnerHistory[] = [];
  for (const runner of runners) {
    const claim = claimRows.filter((row) => foldHorseName(String(row.horse_name ?? "")) === foldHorseName(runner.horseName));
    const starts = startsByHorse.get(foldHorseName(runner.horseName)) ?? [];
    const workouts = workoutsByHorse.get(foldHorseName(runner.horseName)) ?? [];
    const horseSales = sales.filter((sale) => sale.horseName && foldHorseName(sale.horseName) === foldHorseName(runner.horseName));
    const facts = claimFacts(claim);
    const storedRecord = recordFromStarts(starts);
    if (storedRecord && !facts.some((fact) => fact.label === "Record on file")) facts.push({ label: "Record from stored finishes", value: storedRecord });
    if (runner.form) facts.push({ label: "Recent form string on file", value: runner.form });
    if (runner.last20) facts.push({ label: "Last 20 on file", value: runner.last20 });
    const missing = [
      facts.some((fact) => /earnings/i.test(fact.label)) ? "" : "career earnings not on file",
      facts.some((fact) => /record/i.test(fact.label)) ? "" : "career record not on file",
      facts.some((fact) => /black type/i.test(fact.label)) ? "" : "black type not on file",
      horseSales.length ? "" : "auction sales history not on file",
      starts.length ? "" : "prior race results not on file",
      workouts.length ? "" : "workouts not on file",
    ].filter(Boolean);
    out.push({
      horseName: runner.horseName,
      facts,
      sales: horseSales,
      starts,
      workouts,
      sireStudFee: runner.sire ? sireFees.get(foldHorseName(runner.sire)) ?? null : null,
      missing,
    });
  }
  return out;
}

function comboFromEntries(trainer: string | null, jockey: string | null, entries: Row[]) {
  if (!trainer || !jockey) return { starts: null as number | null, wins: null as number | null, note: "Trainer-jockey combo is not on file." };
  const finished = entries.filter(
    (row) =>
      row.scratched !== true &&
      Number.isInteger(Number(row.position)) &&
      Number(row.position) > 0 &&
      foldHorseName(String(row.trainer_name ?? "")) === foldHorseName(trainer) &&
      foldHorseName(String(row.jockey_name ?? "")) === foldHorseName(jockey),
  );
  if (!finished.length) return { starts: null, wins: null, note: "No stored finishes for this trainer-jockey combo." };
  const wins = finished.filter((row) => Number(row.position) === 1).length;
  return {
    starts: finished.length,
    wins,
    note: `${wins} win${wins === 1 ? "" : "s"} from ${finished.length} stored ${finished.length === 1 ? "finish" : "finishes"} with this trainer and jockey.`,
  };
}

type FinishRow = { name: string; track: string | null; position: number };

async function officialFinishMaps(raceIds: string[]) {
  const races = raceIds.length ? await rows(() => supabase.from("racing_races").select("id,day_id,status").in("id", raceIds).eq("status", "official").limit(400)) : [];
  const dayIds = [...new Set(races.map((row) => String(row.day_id)).filter(Boolean))];
  const days = dayIds.length ? await rows(() => supabase.from("racing_days").select("id,track_id,status").in("id", dayIds).eq("status", "published").limit(400)) : [];
  const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(80)) : [];
  return {
    raceById: new Map(races.map((row) => [String(row.id), row])),
    dayById: new Map(days.map((row) => [String(row.id), row])),
    trackById: new Map(tracks.map((row) => [String(row.id), text(row.name, 80)])),
  };
}

async function personFinishesByName(kind: "jockey" | "trainer", names: string[]): Promise<Map<string, FinishRow[]>> {
  const map = new Map<string, FinishRow[]>();
  const wanted = uniqueNames(names, 20);
  for (const name of wanted) map.set(foldHorseName(name), []);
  if (!wanted.length) return map;
  const column = kind === "jockey" ? "jockey_name" : "trainer_name";
  const [entries, people] = await Promise.all([
    rowsOrIlike("formfav_entries", column, wanted, "slug,position,scratched,jockey_name,trainer_name", 800),
    rowsOrIlike("racing_people", "name", wanted, "id,name,kind", 80),
  ]);
  for (const row of entries) {
    if (row.scratched === true) continue;
    const position = Number(row.position);
    if (!Number.isInteger(position) || position < 1) continue;
    const person = text(row[column], 80);
    if (!person) continue;
    const key = foldHorseName(person);
    const list = map.get(key);
    if (!list) continue;
    list.push({ name: person, track: text(String(row.slug ?? "").replace(/-/g, " "), 80), position });
  }
  const ids = people
    .filter((row) => row.kind === kind && wanted.some((name) => foldHorseName(String(row.name ?? "")) === foldHorseName(name)))
    .map((row) => String(row.id));
  const nameById = new Map(people.map((row) => [String(row.id), text(row.name, 80)]));
  if (ids.length) {
    const idColumn = kind === "jockey" ? "jockey_id" : "trainer_id";
    const runners = await rows(() => supabase.from("racing_runners").select(`race_id,finish_position,scratched,${idColumn}`).in(idColumn, ids).limit(800));
    const raceIds = [...new Set(runners.map((row) => String(row.race_id)).filter(Boolean))];
    const maps = await officialFinishMaps(raceIds);
    for (const row of runners) {
      if (row.scratched === true) continue;
      const position = Number(row.finish_position);
      if (!Number.isInteger(position) || position < 1) continue;
      const race = maps.raceById.get(String(row.race_id));
      const day = race ? maps.dayById.get(String(race.day_id)) : null;
      if (!race || !day) continue;
      const person = nameById.get(String(row[idColumn] ?? ""));
      if (!person) continue;
      const list = map.get(foldHorseName(person));
      if (!list) continue;
      list.push({ name: person, track: maps.trackById.get(String(day.track_id)) ?? null, position });
    }
  }
  return map;
}

function personRates(starts: FinishRow[], trackName: string | null) {
  if (!starts.length) return { winPct: null as number | null, itmPct: null as number | null, sample: null as number | null, trackWinPct: null as number | null, trackSample: null as number | null };
  const wins = starts.filter((row) => row.position === 1).length;
  const itm = starts.filter((row) => row.position <= 3).length;
  const trackStarts = trackName ? starts.filter((row) => row.track && foldTrack(row.track) === foldTrack(trackName)) : [];
  return {
    winPct: pct(wins, starts.length),
    itmPct: pct(itm, starts.length),
    sample: starts.length,
    trackWinPct: trackStarts.length ? pct(trackStarts.filter((row) => row.position === 1).length, trackStarts.length) : null,
    trackSample: trackStarts.length || null,
  };
}

export async function loadConnections(race: GroundRace | null): Promise<Map<string, Connections>> {
  const map = new Map<string, Connections>();
  const runners = race?.runners ?? [];
  const trainers = uniqueNames(runners.map((runner) => runner.trainer ?? "").filter(Boolean), 20);
  const jockeys = uniqueNames(runners.map((runner) => runner.jockey ?? "").filter(Boolean), 20);
  const [trainerCache, jockeyCache, comboEntries] = await Promise.all([
    personFinishesByName("trainer", trainers),
    personFinishesByName("jockey", jockeys),
    trainers.length
      ? rowsOrIlike("formfav_entries", "trainer_name", trainers, "position,scratched,jockey_name,trainer_name", 800)
      : Promise.resolve([] as Row[]),
  ]);
  for (const runner of runners) {
    const trainerStats = runner.trainer ? personRates(trainerCache.get(foldHorseName(runner.trainer)) ?? [], race?.trackName ?? null) : personRates([], null);
    const jockeyStats = runner.jockey ? personRates(jockeyCache.get(foldHorseName(runner.jockey)) ?? [], race?.trackName ?? null) : personRates([], null);
    const combo = comboFromEntries(runner.trainer, runner.jockey, comboEntries);
    const notes = [
      trainerStats.sample ? "" : "Trainer win and in-the-money percentages are not on file.",
      jockeyStats.sample ? "" : "Jockey win and in-the-money percentages are not on file.",
      trainerStats.trackSample ? "" : "Trainer stats at this track are not on file.",
      jockeyStats.trackSample ? "" : "Jockey stats at this track are not on file.",
    ].filter(Boolean);
    map.set(foldHorseName(runner.horseName), {
      trainer: runner.trainer,
      trainerWinPct: trainerStats.winPct,
      trainerItmPct: trainerStats.itmPct,
      trainerSampleSize: trainerStats.sample,
      trainerTrackWinPct: trainerStats.trackWinPct,
      trainerTrackSampleSize: trainerStats.trackSample,
      jockey: runner.jockey,
      jockeyWinPct: jockeyStats.winPct,
      jockeyItmPct: jockeyStats.itmPct,
      jockeySampleSize: jockeyStats.sample,
      jockeyTrackWinPct: jockeyStats.trackWinPct,
      jockeyTrackSampleSize: jockeyStats.trackSample,
      comboStarts: combo.starts,
      comboWins: combo.wins,
      comboNote: combo.note,
      notes,
    });
  }
  return map;
}

export async function loadOfficialFinish(trackName: string, raceDate: string, raceNumber: number) {
  const racingDays = await rows(() => supabase.from("racing_days").select("id,track_id,status").eq("race_date", raceDate).eq("status", "published").limit(80));
  if (racingDays.length) {
    const trackIds = [...new Set(racingDays.map((row) => String(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name,code").in("id", trackIds).limit(80)) : [];
    const want = foldTrack(trackName);
    const matched = tracks.filter((track) => foldTrack(String(track.name ?? "")) === want || foldTrack(String(track.code ?? "")) === want);
    if (matched.length === 1) {
      const day = racingDays.find((row) => String(row.track_id) === String(matched[0].id));
      if (day) {
        const races = await rows(() => supabase.from("racing_races").select("id,status,surface,conditions,distance_value,distance_unit").eq("day_id", day.id).eq("race_number", raceNumber).limit(2));
        if (races.length === 1 && races[0].status === "official") {
          const runners = await rows(() =>
            supabase.from("racing_runners").select("horse_id,program_number,finish_position,scratched").eq("race_id", races[0].id).limit(40),
          );
          const horseIds = [...new Set(runners.map((row) => String(row.horse_id)).filter(Boolean))];
          const horses = horseIds.length ? await rows(() => supabase.from("racing_horses").select("id,name").in("id", horseIds).limit(40)) : [];
          const horseById = new Map(horses.map((row) => [String(row.id), text(row.name, 80)]));
          const finish = runners
            .filter((row) => row.scratched !== true && Number.isInteger(Number(row.finish_position)))
            .map((row) => ({
              programNumber: text(row.program_number, 8),
              horseName: horseById.get(String(row.horse_id)) ?? null,
              finish: Number(row.finish_position),
            }))
            .filter((row) => row.horseName)
            .sort((a, b) => a.finish - b.finish);
          if (finish.length) {
            return {
              finish,
              surface: text(races[0].surface, 20),
              conditions: text(races[0].conditions, 300),
            };
          }
        }
      }
    }
  }
  const cards = await rows(() =>
    supabase.from("formfav_cards").select("code,slug,track,race_number,status,condition,conditions,distance").eq("race_date", raceDate).eq("race_number", raceNumber).limit(40),
  );
  const want = foldTrack(trackName);
  const matched = cards.filter((card) => foldTrack(String(card.track ?? "")) === want || foldTrack(String(card.slug ?? "")) === want);
  if (matched.length !== 1) return null;
  const entries = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("horse_name,program,position,scratched")
      .eq("code", matched[0].code)
      .eq("race_date", raceDate)
      .eq("slug", matched[0].slug)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const finish = entries
    .filter((row) => row.scratched !== true && Number.isInteger(Number(row.position)) && Number(row.position) > 0)
    .map((row) => ({
      programNumber: row.program == null ? null : String(row.program),
      horseName: text(row.horse_name, 80),
      finish: Number(row.position),
    }))
    .filter((row) => row.horseName)
    .sort((a, b) => a.finish - b.finish);
  if (!finish.some((row) => row.finish === 1)) return null;
  return { finish, surface: null, conditions: text(matched[0].conditions ?? matched[0].condition, 300) };
}
