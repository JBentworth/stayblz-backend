/**
 * Bulk Claim Game card enrichment.
 * Stud fees and career starts are loaded once for the whole board during
 * background build / warm-up. The /picks request path only reads the cached card.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { horseNameKey } from "./entriesEnrich";
import { sireNameKey } from "./claimGamePolish";
import { yieldEvery } from "./yieldLoop";
import { bareHorseName, horseKey as formfavHorseKey } from "./formFavIndex";
import {
  buildClaimPickCard,
  claimPickCardVersion,
  emptyStudFee,
  formatStudFeeLabel,
  pickBestCareerRecord,
  type ClaimPickCard,
  type ClaimPickScoreInput,
  type StudFeeFact,
  type WorkoutFact,
} from "./claimPickScore";
import { aggregateStakesCredentials, type CareerStartFact } from "./claimPickStakes";
import { maxClaimSaleUsd, parseClaimMoney, parseClaimSaleUsd, saleInputFromHistory } from "./claimSaleComps";
import { usdCareerPrize } from "./horseProfileSources";

type Row = Record<string, unknown>;

export type ProfileCareerFact = {
  record: string | null;
  earningsUsd: number | null;
  salePriceUsd: number | null;
};

export type EnrichableEntry = {
  horseName: string;
  sire?: string | null;
  dam?: string | null;
  sex?: string | null;
  age?: number | null;
  claimingPrice?: number | null;
  isOptionalClaiming?: boolean;
  raceDate?: string | null;
  classDrop?: boolean;
  purse?: number | null;
  raceConditions?: string | null;
  raceType?: string | null;
  ownBlackType?: boolean | null;
  ownBlackTypeText?: string | null;
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
  damStakesWinner?: boolean | null;
  damStakesPlaced?: boolean | null;
  damBlackTypeText?: string | null;
  firstDamText?: string | null;
  formfavCode?: "gallops" | "harness" | null;
  salesHistory?: { maxSalePriceUsd?: number | string | null; salesPq?: string | null; catalogSales?: string | null } | null;
  earningsUsd?: number | null;
  sireSaleComps?: Array<{ priceUsd: number }> | null;
  value?: {
    record?: string | null;
    earningsUsd?: number | null;
    salesHistory?: { maxSalePriceUsd?: number | string | null; salesPq?: string | null; catalogSales?: string | null } | null;
    whyValue?: string | null;
    race?: { optionalClaiming?: boolean; claimingPrice?: number | null; date?: string | null; purseAmount?: number | null; conditions?: string | null } | null;
    sex?: string | null;
    age?: number | null;
    firstDam?: { damBlackTypeText?: string | null; damBlackTypeConfirmed?: boolean | null } | null;
    layoff?: {
      daysSinceLastStart?: number | null;
      daysSinceLastStartForEntry?: number | null;
      lastStartDate?: string | null;
    } | null;
  } | null;
  pickCard?: ClaimPickCard | null;
  profileCareer?: ProfileCareerFact | null;
};

const START_COLUMNS = "horse_key,horse_name,race_date,track_name,race_type,finish_position,rating";
const START_COLUMNS_NAMED = `${START_COLUMNS},race_name`;
const START_COLUMNS_LEGACY = "horse_key,horse_name,race_date,track_name,race_type,finish_position";
const START_COLUMNS_NAMED_LEGACY = `${START_COLUMNS_LEGACY},race_name`;
const STALLION_COLUMNS = "name,breed,season_year,fee_cents,fee_currency,fee_terms,farm,status";
const PROFILE_COLUMNS = "horse_key,horse_name,sex,sire,dam,career_prize,details";
const RACING_HORSE_COLUMNS = "id,name,sex,sire,dam";
const RACING_WORKOUT_COLUMNS = "horse_id,track_id,work_date,distance_value,distance_unit";
const FORMFAV_WORKOUT_COLUMNS = "horse_key,horse_name,work_date,track,detail";
const PAGE = 1000;
const IN_BATCH = 80;

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function nameKey(name: string) {
  return horseNameKey(name) || name.trim().toLowerCase();
}

function objectOf(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}

function sexGroup(value: unknown): "female" | "male" | null {
  const sex = text(value)?.toLowerCase() ?? "";
  if (!sex) return null;
  if (/\b(filly|mare)\b/.test(sex) || sex === "f" || sex === "m") return "female";
  if (/\b(colt|gelding|horse|ridgling|stallion|rig)\b/.test(sex) || sex === "c" || sex === "g" || sex === "h" || sex === "r") return "male";
  return null;
}

function namesConflict(left: unknown, right: unknown, keyOf: (name: string) => string) {
  const a = text(left);
  const b = text(right);
  if (!a || !b) return false;
  const leftKey = keyOf(a);
  const rightKey = keyOf(b);
  return !!leftKey && !!rightKey && leftKey !== rightKey;
}

/** Skip a same-name profile or racing horse when sex or sire/dam disagree. */
export function sameHorseCompatible(
  entry: { sex?: string | null; sire?: string | null; dam?: string | null },
  candidate: { sex?: unknown; sire?: unknown; dam?: unknown },
) {
  const entrySex = sexGroup(entry.sex);
  const candidateSex = sexGroup(candidate.sex);
  if (entrySex && candidateSex && entrySex !== candidateSex) return false;
  if (namesConflict(entry.sire, candidate.sire, sireNameKey)) return false;
  if (namesConflict(entry.dam, candidate.dam, (name) => horseNameKey(name) || name.trim().toLowerCase())) return false;
  return true;
}

function recordFromCareer(starts: number | null, wins: number | null, places: number | null, shows: number | null) {
  if (starts == null || starts <= 0 || wins == null || places == null) return null;
  return `${starts} sts: ${wins}-${places}-${shows ?? 0}`;
}

/** Career record, earnings, and sales already stored on a horse profile row. */
export function careerFactsFromProfile(row: Row | null | undefined): ProfileCareerFact {
  if (!row) return { record: null, earningsUsd: null, salePriceUsd: null };
  const details = objectOf(row.details);
  const profile = objectOf(details.stayblzProfile);
  const career = objectOf(profile.career);
  const formfavCareer = objectOf(details.formfavCareer);
  const profileRecord = recordFromCareer(num(career.starts), num(career.wins), num(career.places), num(career.shows));
  const formfavRecord = recordFromCareer(num(formfavCareer.starts), num(formfavCareer.wins), num(formfavCareer.places), num(formfavCareer.shows));
  const earnings = parseClaimMoney(career.earnings)
    ?? usdCareerPrize(career.earnings)
    ?? usdCareerPrize(row.career_prize)
    ?? parseClaimMoney(row.career_prize);
  const sale = parseClaimSaleUsd(profile.sales) ?? parseClaimMoney(profile.sales);
  return {
    record: pickBestCareerRecord(profileRecord, formfavRecord),
    earningsUsd: earnings != null && earnings >= 0 ? earnings : null,
    salePriceUsd: sale != null && sale > 0 ? sale : null,
  };
}

function mergeCareerFacts(primary: ProfileCareerFact | null | undefined, fallback: ProfileCareerFact | null | undefined): ProfileCareerFact {
  return {
    record: primary?.record ?? fallback?.record ?? null,
    earningsUsd: primary?.earningsUsd ?? fallback?.earningsUsd ?? null,
    salePriceUsd: primary?.salePriceUsd ?? fallback?.salePriceUsd ?? null,
  };
}

function workoutDistance(value: unknown, unit: unknown) {
  const amount = num(value);
  const label = text(unit);
  if (amount == null) return text(value);
  return label ? `${amount} ${label}` : String(amount);
}

function workoutKey(workout: WorkoutFact) {
  return `${workout.date ?? ""}|${(workout.track ?? "").trim().toLowerCase()}|${(workout.distance ?? "").trim().toLowerCase()}`;
}

export function dedupeWorkouts(workouts: WorkoutFact[]) {
  const seen = new Set<string>();
  const kept: WorkoutFact[] = [];
  for (const workout of workouts) {
    const key = workoutKey(workout);
    if (seen.has(key)) continue;
    const loose = kept.find((item) => item.date && item.date === workout.date
      && (!(item.track && workout.track) || item.track.trim().toLowerCase() === workout.track.trim().toLowerCase())
      && (!(item.distance && workout.distance) || item.distance.trim().toLowerCase() === workout.distance.trim().toLowerCase()));
    if (loose) continue;
    seen.add(key);
    kept.push(workout);
  }
  return kept;
}

async function readPages(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>) {
  const rows: Row[] = [];
  for (let from = 0; from < 40_000; from += PAGE) {
    const result = await build(from, from + PAGE - 1);
    if (result.error) return { rows, error: result.error };
    const page = Array.isArray(result.data) ? result.data as Row[] : [];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return { rows, error: null };
}

async function readIn(table: string, column: string, values: string[], fields: string) {
  const rows: Row[] = [];
  const unique = [...new Set(values.filter((value) => value.length >= 2))];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += IN_BATCH) chunks.push(unique.slice(index, index + IN_BATCH));
  for (let index = 0; index < chunks.length; index += 3) {
    const group = chunks.slice(index, index + 3);
    const pages = await Promise.all(group.map((chunk) =>
      readPages((from, to) =>
        supabase.from(table).select(fields).in(column, chunk).order(column).range(from, to),
      ),
    ));
    for (const page of pages) {
      if (page.error) return { rows, error: page.error };
      rows.push(...page.rows);
    }
  }
  return { rows, error: null };
}

export type StallionFeeRow = {
  name: string;
  breed: string | null;
  seasonYear: number;
  feeCents: number | null;
  feeCurrency: string | null;
  farm: string | null;
  status: string | null;
};

export function indexStudFees(rows: StallionFeeRow[]) {
  const byKey = new Map<string, StallionFeeRow[]>();
  for (const row of rows) {
    const key = sireNameKey(row.name);
    if (!key || (row.feeCents ?? 0) <= 0) continue;
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  return byKey;
}

export function pickStudFee(rows: StallionFeeRow[], sireName: string, preferQh = false): StudFeeFact {
  return pickStudFeeFromIndex(indexStudFees(rows), sireName, preferQh);
}

export function pickStudFeeFromIndex(byKey: Map<string, StallionFeeRow[]>, sireName: string, preferQh = false): StudFeeFact {
  const key = sireNameKey(sireName);
  if (!key) return emptyStudFee();
  const matched = byKey.get(key) ?? [];
  if (!matched.length) return emptyStudFee();
  const breedWanted = preferQh ? "quarter_horse" : "thoroughbred";
  const ranked = matched.slice().sort((left, right) => {
    const leftBreed = left.breed === breedWanted ? 0 : 1;
    const rightBreed = right.breed === breedWanted ? 0 : 1;
    if (leftBreed !== rightBreed) return leftBreed - rightBreed;
    const leftPub = left.status === "published" ? 0 : 1;
    const rightPub = right.status === "published" ? 0 : 1;
    if (leftPub !== rightPub) return leftPub - rightPub;
    return (right.feeCents ?? 0) - (left.feeCents ?? 0);
  });
  const year2027 = ranked.find((row) => row.seasonYear === 2027 && (row.feeCents ?? 0) > 0);
  const year2026 = ranked.find((row) => row.seasonYear === 2026 && (row.feeCents ?? 0) > 0);
  const chosen = year2027 ?? year2026 ?? null;
  if (!chosen || chosen.feeCents == null || chosen.feeCents <= 0) return emptyStudFee();
  return {
    sireStudFeeCents: chosen.feeCents,
    sireStudFeeYear: chosen.seasonYear,
    sireStudFeeLabel: formatStudFeeLabel(chosen.feeCents, chosen.feeCurrency ?? "USD"),
    sireFarm: chosen.farm && chosen.farm.trim() ? chosen.farm.trim() : null,
  };
}

async function loadStallionFees(): Promise<StallionFeeRow[]> {
  try {
    const page = await readPages((from, to) =>
      supabase
        .from("stallions")
        .select(STALLION_COLUMNS)
        .in("season_year", [2026, 2027])
        .in("breed", ["thoroughbred", "quarter_horse"])
        .order("name")
        .range(from, to),
    );
    if (page.error) {
      if (!schemaMissing(page.error)) warnOnce("claim-pick-stallions", "[claim-game] stallion fees could not be read.");
      return [];
    }
    return page.rows.flatMap((row) => {
      const name = text(row.name);
      const year = num(row.season_year);
      if (!name || year == null) return [];
      return [{
        name,
        breed: text(row.breed),
        seasonYear: year,
        feeCents: num(row.fee_cents),
        feeCurrency: text(row.fee_currency),
        farm: text(row.farm),
        status: text(row.status),
      }];
    });
  } catch {
    return [];
  }
}

function careerKeys(name: string, code?: "gallops" | "harness" | null) {
  const codes = code ? [code] : (["gallops", "harness"] as const);
  const keys = new Set<string>();
  for (const item of codes) {
    keys.add(formfavHorseKey(name, item));
    keys.add(`${item}|${bareHorseName(name)}`);
  }
  return [...keys];
}

function startFact(row: Row): CareerStartFact {
  return {
    raceType: text(row.race_type),
    raceName: text(row.race_name),
    finishPosition: num(row.finish_position),
    raceDate: text(row.race_date)?.slice(0, 10) ?? null,
    trackName: text(row.track_name),
    rating: num(row.rating),
  };
}

async function loadCareerStarts(entries: EnrichableEntry[]) {
  const byName = new Map<string, CareerStartFact[]>();
  const keys = entries.flatMap((entry) => careerKeys(entry.horseName, entry.formfavCode));
  const names = [...new Set(entries.map((entry) => entry.horseName.trim()).filter(Boolean))];
  const remember = (row: Row) => {
    const horseName = text(row.horse_name);
    if (!horseName) return;
    const key = nameKey(horseName);
    const list = byName.get(key) ?? [];
    list.push(startFact(row));
    byName.set(key, list);
  };
  try {
    let fields = START_COLUMNS_NAMED;
    let keyed = await readIn("horse_career_starts", "horse_key", keys, fields);
    if (keyed.error && schemaMissing(keyed.error)) {
      fields = START_COLUMNS;
      keyed = await readIn("horse_career_starts", "horse_key", keys, fields);
    }
    if (keyed.error && schemaMissing(keyed.error)) {
      fields = START_COLUMNS_NAMED_LEGACY;
      keyed = await readIn("horse_career_starts", "horse_key", keys, fields);
    }
    if (keyed.error && schemaMissing(keyed.error)) {
      fields = START_COLUMNS_LEGACY;
      keyed = await readIn("horse_career_starts", "horse_key", keys, fields);
    }
    if (keyed.error) {
      if (!schemaMissing(keyed.error)) warnOnce("claim-pick-career", "[claim-game] career starts could not be read.");
      return byName;
    }
    for (const row of keyed.rows) remember(row);
    const missingNames = names.filter((name) => !byName.has(nameKey(name)));
    if (missingNames.length) {
      const named = await readIn("horse_career_starts", "horse_name", missingNames, fields);
      if (!named.error) for (const row of named.rows) remember(row);
    }
    return byName;
  } catch {
    return byName;
  }
}

type ProfileRow = {
  horseKey: string;
  horseName: string;
  sex: string | null;
  sire: string | null;
  dam: string | null;
  career: ProfileCareerFact;
};

function profileFromRow(row: Row): ProfileRow | null {
  const horseName = text(row.horse_name);
  const horseKey = text(row.horse_key);
  if (!horseName || !horseKey) return null;
  return {
    horseKey,
    horseName,
    sex: text(row.sex),
    sire: text(row.sire),
    dam: text(row.dam),
    career: careerFactsFromProfile(row),
  };
}

async function loadHorseProfiles(entries: EnrichableEntry[]) {
  const byKey = new Map<string, ProfileRow>();
  const byName = new Map<string, ProfileRow[]>();
  const remember = (row: Row) => {
    const profile = profileFromRow(row);
    if (!profile) return;
    byKey.set(profile.horseKey, profile);
    const key = nameKey(profile.horseName);
    const list = byName.get(key) ?? [];
    if (!list.some((item) => item.horseKey === profile.horseKey)) list.push(profile);
    byName.set(key, list);
  };
  try {
    const keys = entries.flatMap((entry) => careerKeys(entry.horseName, entry.formfavCode));
    const keyed = await readIn("formfav_horse_profiles", "horse_key", keys, PROFILE_COLUMNS);
    if (keyed.error) {
      if (!schemaMissing(keyed.error)) warnOnce("claim-pick-profiles", "[claim-game] stored horse profiles could not be read.");
    } else {
      for (const row of keyed.rows) remember(row);
    }
    const missingNames = [...new Set(entries
      .filter((entry) => !profileForEntry(entry, byKey, byName))
      .map((entry) => entry.horseName.trim())
      .filter(Boolean))];
    if (missingNames.length) {
      const named = await readIn("formfav_horse_profiles", "horse_name", missingNames, PROFILE_COLUMNS);
      if (!named.error) for (const row of named.rows) remember(row);
    }
    return { byKey, byName };
  } catch {
    return { byKey, byName };
  }
}

function profileForEntry(
  entry: EnrichableEntry,
  byKey: Map<string, ProfileRow>,
  byName: Map<string, ProfileRow[]>,
) {
  for (const key of careerKeys(entry.horseName, entry.formfavCode)) {
    const profile = byKey.get(key);
    if (profile && sameHorseCompatible(entry, profile)) return profile;
  }
  const named = (byName.get(nameKey(entry.horseName)) ?? []).filter((profile) => sameHorseCompatible(entry, profile));
  if (named.length === 1) return named[0];
  return null;
}

function rememberWorkout(byName: Map<string, WorkoutFact[]>, horseName: string, workout: WorkoutFact) {
  const key = nameKey(horseName);
  const list = byName.get(key) ?? [];
  list.push(workout);
  byName.set(key, list);
}

async function loadFormfavWorkouts(entries: EnrichableEntry[], byName: Map<string, WorkoutFact[]>) {
  const keys = entries.flatMap((entry) => careerKeys(entry.horseName, entry.formfavCode));
  const keyed = await readIn("formfav_workouts", "horse_key", keys, FORMFAV_WORKOUT_COLUMNS);
  if (keyed.error) {
    if (!schemaMissing(keyed.error)) warnOnce("claim-pick-workouts", "[claim-game] stored workouts could not be read.");
    return;
  }
  for (const row of keyed.rows) {
    const horseName = text(row.horse_name);
    if (!horseName) continue;
    const detail = objectOf(row.detail);
    rememberWorkout(byName, horseName, {
      date: text(row.work_date)?.slice(0, 10) ?? null,
      track: text(row.track),
      distance: text(detail.distance) ?? text(detail.dist),
    });
  }
}

async function loadRacingWorkouts(entries: EnrichableEntry[], byName: Map<string, WorkoutFact[]>) {
  const names = [...new Set(entries.map((entry) => entry.horseName.trim()).filter(Boolean))];
  if (!names.length) return;
  const horses = await readIn("racing_horses", "name", names, RACING_HORSE_COLUMNS);
  if (horses.error) {
    if (!schemaMissing(horses.error)) warnOnce("claim-pick-racing-horses", "[claim-game] stored racing horses could not be read.");
    return;
  }
  const horsesByName = new Map<string, Row[]>();
  for (const row of horses.rows) {
    const horseName = text(row.name);
    if (!horseName) continue;
    const key = nameKey(horseName);
    const list = horsesByName.get(key) ?? [];
    list.push(row);
    horsesByName.set(key, list);
  }
  const horseIds: string[] = [];
  const horseById = new Map<string, { name: string; entry: EnrichableEntry }>();
  for (const entry of entries) {
    const candidates = (horsesByName.get(nameKey(entry.horseName)) ?? []).filter((row) => sameHorseCompatible(entry, row));
    if (candidates.length !== 1) continue;
    const id = text(candidates[0].id);
    if (!id) continue;
    horseIds.push(id);
    horseById.set(id, { name: entry.horseName, entry });
  }
  if (!horseIds.length) return;
  const workouts = await readIn("racing_workouts", "horse_id", horseIds, RACING_WORKOUT_COLUMNS);
  if (workouts.error) {
    if (!schemaMissing(workouts.error)) warnOnce("claim-pick-racing-workouts", "[claim-game] stored racing workouts could not be read.");
    return;
  }
  const trackIds = [...new Set(workouts.rows.map((row) => text(row.track_id)).filter((id): id is string => !!id))];
  const tracks = trackIds.length ? await readIn("racing_tracks", "id", trackIds, "id,name") : { rows: [] as Row[], error: null };
  const trackName = new Map<string, string>();
  if (!tracks.error) {
    for (const row of tracks.rows) {
      const id = text(row.id);
      const name = text(row.name);
      if (id && name) trackName.set(id, name);
    }
  }
  for (const row of workouts.rows) {
    const horseId = text(row.horse_id);
    const matched = horseId ? horseById.get(horseId) : null;
    if (!matched) continue;
    rememberWorkout(byName, matched.name, {
      date: text(row.work_date)?.slice(0, 10) ?? null,
      track: trackName.get(text(row.track_id) ?? "") ?? null,
      distance: workoutDistance(row.distance_value, row.distance_unit),
    });
  }
}

async function loadWorkouts(entries: EnrichableEntry[]) {
  const byName = new Map<string, WorkoutFact[]>();
  try {
    await loadFormfavWorkouts(entries, byName);
  } catch {
    // Stored FormFav workouts are optional.
  }
  try {
    await loadRacingWorkouts(entries, byName);
  } catch {
    // Stored racing workouts are optional.
  }
  for (const [key, list] of byName) byName.set(key, dedupeWorkouts(list));
  return byName;
}

export async function loadStudFeeForSire(sireName: string | null | undefined, preferQh = false): Promise<StudFeeFact> {
  const name = sireName?.trim() ?? "";
  if (!name) return emptyStudFee();
  try {
    const page = await supabase
      .from("stallions")
      .select(STALLION_COLUMNS)
      .in("season_year", [2026, 2027])
      .in("breed", ["thoroughbred", "quarter_horse"])
      .ilike("name", name)
      .limit(20);
    if (page.error) {
      if (!schemaMissing(page.error)) warnOnce("claim-pick-stallion-one", "[claim-game] one sire stud fee could not be read.");
      return emptyStudFee();
    }
    const rows = (Array.isArray(page.data) ? page.data as Row[] : []).flatMap((row) => {
      const stallion = text(row.name);
      const year = num(row.season_year);
      if (!stallion || year == null) return [];
      return [{
        name: stallion,
        breed: text(row.breed),
        seasonYear: year,
        feeCents: num(row.fee_cents),
        feeCurrency: text(row.fee_currency),
        farm: text(row.farm),
        status: text(row.status),
      }];
    });
    return pickStudFee(rows, name, preferQh);
  } catch {
    return emptyStudFee();
  }
}

function layoffDaysFor(entry: EnrichableEntry) {
  const layoff = entry.value?.layoff;
  const forEntry = layoff?.daysSinceLastStartForEntry;
  if (typeof forEntry === "number" && Number.isFinite(forEntry) && forEntry >= 0) return forEntry;
  const days = layoff?.daysSinceLastStart;
  if (typeof days === "number" && Number.isFinite(days) && days >= 0) return days;
  return null;
}

function entrySaleInput(entry: EnrichableEntry) {
  return saleInputFromHistory(entry.value?.salesHistory ?? entry.salesHistory, entry.value?.whyValue);
}

function damFamilyFor(entry: EnrichableEntry) {
  const damText = entry.damBlackTypeText ?? entry.firstDamText ?? entry.value?.firstDam?.damBlackTypeText ?? null;
  const confirmed = typeof entry.value?.firstDam?.damBlackTypeConfirmed === "boolean"
    ? entry.value.firstDam.damBlackTypeConfirmed
    : null;
  let winner = entry.damStakesWinner ?? null;
  let placed = entry.damStakesPlaced ?? null;
  if (winner == null && placed == null && confirmed === false) {
    winner = false;
    placed = false;
  } else if (winner == null && placed == null && confirmed === true) {
    placed = true;
    winner = damText && /\b(2nd|3rd|placed)\b/i.test(damText) ? false : true;
  }
  return { winner, placed, damText };
}

function classDropFor(entry: EnrichableEntry) {
  if (entry.classDrop === true) return true;
  const purse = entry.purse ?? entry.value?.race?.purseAmount ?? null;
  const price = entry.claimingPrice ?? entry.value?.race?.claimingPrice ?? null;
  if (purse != null && price != null && price > 0 && purse >= price * 2) return true;
  const conditions = `${entry.raceConditions ?? ""} ${entry.raceType ?? ""} ${entry.value?.race?.conditions ?? ""}`;
  if (/\b(allowance|stakes|starter|drop(?:ping)? in class|class drop)\b/i.test(conditions)) return true;
  return entry.classDrop === false ? false : null;
}

export function scoreInputFor(entry: EnrichableEntry, extras?: { starts?: CareerStartFact[] | null; studFee?: StudFeeFact | null; workouts?: WorkoutFact[] | null; profile?: ProfileCareerFact | null }): ClaimPickScoreInput {
  const sale = maxClaimSaleUsd(entrySaleInput(entry));
  const sireSale = (entry.sireSaleComps ?? []).find((comp) => comp.priceUsd > 0)?.priceUsd ?? null;
  const profile = mergeCareerFacts(extras?.profile ?? entry.profileCareer, null);
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd)
    ?? (typeof (entry.value?.earningsUsd ?? entry.earningsUsd) === "number" ? (entry.value?.earningsUsd ?? entry.earningsUsd) as number : null);
  const salePriceUsd = sale != null && sale > 0 ? sale : profile.salePriceUsd;
  const dam = damFamilyFor(entry);
  return {
    horseName: entry.horseName,
    sex: entry.sex ?? entry.value?.sex ?? null,
    age: entry.age ?? entry.value?.age ?? null,
    claimingPrice: entry.claimingPrice ?? entry.value?.race?.claimingPrice ?? null,
    optionalClaiming: entry.isOptionalClaiming === true || entry.value?.race?.optionalClaiming === true,
    record: pickBestCareerRecord(entry.value?.record, profile.record),
    earningsUsd: earnings ?? profile.earningsUsd,
    salePriceUsd,
    sireSalePriceUsd: salePriceUsd != null && salePriceUsd > 0 ? null : sireSale,
    ownBlackType: entry.ownBlackType === true ? true : entry.ownBlackType === false ? false : null,
    ownBlackTypeText: entry.ownBlackTypeText ?? null,
    ownStakesWinner: entry.ownStakesWinner ?? null,
    ownStakesPlaced: entry.ownStakesPlaced ?? null,
    damStakesWinner: dam.winner,
    damStakesPlaced: dam.placed,
    damBlackTypeText: dam.damText,
    careerStarts: extras?.starts ?? null,
    studFee: extras?.studFee ?? entry.pickCard ?? emptyStudFee(),
    entryDate: entry.raceDate ?? entry.value?.race?.date ?? null,
    layoffDays: layoffDaysFor(entry),
    lastStartDate: entry.value?.layoff?.lastStartDate ?? null,
    classDrop: classDropFor(entry),
    workouts: extras?.workouts ?? null,
    notableSiblingCount: null,
  };
}

export function cardIsCurrent(card: ClaimPickCard | null | undefined) {
  return !!card
    && typeof card.stayblzScore === "number"
    && card.scoreBreakdown?.factorsTotalCount === 7
    && card.cardVersion === claimPickCardVersion();
}

function cardHasCareerGap(entry: EnrichableEntry, card: ClaimPickCard) {
  if (card.commercialResolved || card.commercialValueEstimate) return false;
  const sale = maxClaimSaleUsd(entrySaleInput(entry)) ?? entry.profileCareer?.salePriceUsd ?? null;
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd) ?? entry.profileCareer?.earningsUsd ?? null;
  if ((sale ?? 0) > 0) return true;
  if (earnings != null && ((entry.sireSaleComps ?? []).some((comp) => comp.priceUsd > 0) || (card.sireStudFeeCents ?? 0) > 0 || entry.ownBlackType === true)) {
    return true;
  }
  return false;
}

function cardHasUsableCommercial(entry: EnrichableEntry, card: ClaimPickCard) {
  if (card.commercialValueEstimate) return true;
  if (card.commercialResolved && !cardHasCareerGap(entry, card)) return true;
  const sale = maxClaimSaleUsd(entrySaleInput(entry)) ?? entry.profileCareer?.salePriceUsd ?? null;
  const sireSale = (entry.sireSaleComps ?? []).some((comp) => comp.priceUsd > 0);
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd) ?? entry.profileCareer?.earningsUsd ?? null;
  const hasSignal = (sale ?? 0) > 0
    || sireSale
    || entry.ownBlackType === true
    || entry.ownStakesWinner === true
    || entry.ownStakesPlaced === true
    || (card.sireStudFeeCents ?? 0) > 0
    || ((earnings ?? 0) > 0 && (card.sireStudFeeCents ?? 0) > 0);
  const canEstimate = hasSignal && (entry.age ?? entry.value?.age) != null && !!(entry.sex || entry.value?.sex);
  return !canEstimate;
}

export function cardFromEntry(entry: EnrichableEntry): ClaimPickCard {
  if (cardIsCurrent(entry.pickCard) && cardHasUsableCommercial(entry, entry.pickCard as ClaimPickCard)) {
    return entry.pickCard as ClaimPickCard;
  }
  return buildClaimPickCard(scoreInputFor(entry));
}

function applyCard(entry: EnrichableEntry, card: ClaimPickCard) {
  entry.pickCard = { ...card, commercialResolved: true };
  if (card.ownStakesWinner === true) entry.ownStakesWinner = true;
  if (card.ownStakesPlaced === true) entry.ownStakesPlaced = true;
  if (card.ownStakesWinner === true || card.ownStakesPlaced === true) entry.ownBlackType = true;
}

/** Score from facts already on the entry. Used when a snapshot has no cached card yet. */
export async function attachLocalPickCards(entries: EnrichableEntry[]) {
  let scored = 0;
  for (const entry of entries) {
    await yieldEvery(++scored);
    if (cardIsCurrent(entry.pickCard) && cardHasUsableCommercial(entry, entry.pickCard as ClaimPickCard) && !cardHasCareerGap(entry, entry.pickCard as ClaimPickCard)) continue;
    applyCard(entry, buildClaimPickCard(scoreInputFor(entry)));
  }
}

export function confirmOwnBlackTypeFromStarts(entry: EnrichableEntry, starts: CareerStartFact[]) {
  if (entry.ownBlackType === true || entry.ownBlackTypeText) return;
  if (entry.ownStakesWinner === false && entry.ownStakesPlaced === false) {
    entry.ownBlackType = false;
    return;
  }
  if (!starts.length) return;
  const credentials = aggregateStakesCredentials({
    starts,
    ownBlackTypeText: entry.ownBlackTypeText,
    ownStakesWinner: entry.ownStakesWinner,
    ownStakesPlaced: entry.ownStakesPlaced,
  });
  if (credentials.highestStakesGrade || credentials.stakesWins.total || credentials.stakesPlaced.total) {
    entry.ownBlackType = true;
    return;
  }
  entry.ownBlackType = false;
  if (entry.ownStakesWinner == null) entry.ownStakesWinner = false;
  if (entry.ownStakesPlaced == null) entry.ownStakesPlaced = false;
}

/** Bulk-load stud fees, career starts, stored profiles, and stored workouts, then cache a scored card on every entry. */
export async function enrichClaimPickCards(entries: EnrichableEntry[]) {
  if (!entries.length) return;
  const [fees, starts, workouts, profiles] = await Promise.all([
    loadStallionFees(),
    loadCareerStarts(entries),
    loadWorkouts(entries),
    loadHorseProfiles(entries),
  ]);
  const feeIndex = indexStudFees(fees);
  let scored = 0;
  for (const entry of entries) {
    await yieldEvery(++scored);
    const studFee = entry.sire ? pickStudFeeFromIndex(feeIndex, entry.sire, entry.formfavCode === "harness") : emptyStudFee();
    const career = starts.get(nameKey(entry.horseName)) ?? [];
    const works = workouts.get(nameKey(entry.horseName)) ?? [];
    const profile = profileForEntry(entry, profiles.byKey, profiles.byName);
    entry.profileCareer = profile?.career ?? entry.profileCareer ?? null;
    confirmOwnBlackTypeFromStarts(entry, career);
    if (entry.damStakesWinner == null && entry.damStakesPlaced == null && entry.value?.firstDam?.damBlackTypeConfirmed === false) {
      entry.damStakesWinner = false;
      entry.damStakesPlaced = false;
    }
    applyCard(entry, buildClaimPickCard(scoreInputFor(entry, {
      starts: career,
      studFee,
      workouts: works.length ? works : null,
      profile: entry.profileCareer,
    })));
  }
}

export function boardNeedsPickCards(entries: EnrichableEntry[]) {
  return entries.some((entry) => !cardIsCurrent(entry.pickCard) || !cardHasUsableCommercial(entry, entry.pickCard as ClaimPickCard));
}

export type ClaimScorePrefetch = {
  starts: Promise<Map<string, CareerStartFact[]>>;
  workouts: Promise<Map<string, WorkoutFact[]>>;
  profiles: Promise<{ byKey: Map<string, ProfileRow>; byName: Map<string, ProfileRow[]> }>;
};

/** Start the stored Claim Game score reads for one horse. Safe to overlap with other history work. */
export function prefetchClaimScoreInputs(entry: EnrichableEntry): ClaimScorePrefetch {
  return {
    starts: loadCareerStarts([entry]),
    workouts: loadWorkouts([entry]),
    profiles: loadHorseProfiles([entry]),
  };
}

/**
 * Score one horse with the same stored inputs Claim Game uses for a pick card.
 * Loads career starts, workouts, and a stored profile for this horse only.
 * Does not rebuild the Claim Game board or load the full stallion-fee table.
 */
export async function scoreHorseLikeClaimGame(entry: EnrichableEntry, prefetch?: ClaimScorePrefetch): Promise<ClaimPickCard> {
  const pending = prefetch ?? prefetchClaimScoreInputs(entry);
  const [startsByName, workoutsByName, profiles] = await Promise.all([
    pending.starts,
    pending.workouts,
    pending.profiles,
  ]);
  const career = startsByName.get(nameKey(entry.horseName)) ?? [];
  const works = workoutsByName.get(nameKey(entry.horseName)) ?? [];
  const profile = profileForEntry(entry, profiles.byKey, profiles.byName);
  entry.profileCareer = profile?.career ?? entry.profileCareer ?? null;
  confirmOwnBlackTypeFromStarts(entry, career);
  const studFee = entry.sire
    ? await loadStudFeeForSire(entry.sire, entry.formfavCode === "harness")
    : emptyStudFee();
  const card = buildClaimPickCard(scoreInputFor(entry, {
    starts: career,
    studFee,
    workouts: works.length ? works : null,
    profile: entry.profileCareer,
  }));
  applyCard(entry, card);
  return card;
}
