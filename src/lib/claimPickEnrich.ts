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
  emptyStudFee,
  formatStudFeeLabel,
  type ClaimPickCard,
  type ClaimPickScoreInput,
  type StudFeeFact,
} from "./claimPickScore";
import type { CareerStartFact } from "./claimPickStakes";
import { maxClaimSaleUsd, parseClaimMoney, saleInputFromHistory } from "./claimSaleComps";

type Row = Record<string, unknown>;

export type EnrichableEntry = {
  horseName: string;
  sire?: string | null;
  sex?: string | null;
  age?: number | null;
  claimingPrice?: number | null;
  isOptionalClaiming?: boolean;
  raceDate?: string | null;
  classDrop?: boolean;
  ownBlackType?: boolean;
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
    race?: { optionalClaiming?: boolean; claimingPrice?: number | null; date?: string | null } | null;
    sex?: string | null;
    age?: number | null;
    firstDam?: { damBlackTypeText?: string | null } | null;
    layoff?: {
      daysSinceLastStart?: number | null;
      daysSinceLastStartForEntry?: number | null;
      lastStartDate?: string | null;
    } | null;
  } | null;
  pickCard?: ClaimPickCard | null;
};

const START_COLUMNS = "horse_key,horse_name,race_date,track_name,race_type,finish_position,rating";
const START_COLUMNS_NAMED = `${START_COLUMNS},race_name`;
const START_COLUMNS_LEGACY = "horse_key,horse_name,race_date,track_name,race_type,finish_position";
const START_COLUMNS_NAMED_LEGACY = `${START_COLUMNS_LEGACY},race_name`;
const STALLION_COLUMNS = "name,breed,season_year,fee_cents,fee_currency,fee_terms,farm,status";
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

async function loadWorkouts(entries: EnrichableEntry[]) {
  const byName = new Map<string, Array<{ date: string | null }>>();
  const keys = entries.flatMap((entry) => careerKeys(entry.horseName, entry.formfavCode));
  try {
    const keyed = await readIn("formfav_workouts", "horse_key", keys, "horse_key,horse_name,work_date");
    if (keyed.error) {
      if (!schemaMissing(keyed.error)) warnOnce("claim-pick-workouts", "[claim-game] stored workouts could not be read.");
      return byName;
    }
    for (const row of keyed.rows) {
      const horseName = text(row.horse_name);
      if (!horseName) continue;
      const key = nameKey(horseName);
      const list = byName.get(key) ?? [];
      list.push({ date: text(row.work_date)?.slice(0, 10) ?? null });
      byName.set(key, list);
    }
    return byName;
  } catch {
    return byName;
  }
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

export function scoreInputFor(entry: EnrichableEntry, extras?: { starts?: CareerStartFact[] | null; studFee?: StudFeeFact | null; workouts?: Array<{ date: string | null }> | null }): ClaimPickScoreInput {
  const sale = maxClaimSaleUsd(entrySaleInput(entry));
  const sireSale = (entry.sireSaleComps ?? []).find((comp) => comp.priceUsd > 0)?.priceUsd ?? null;
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd)
    ?? (typeof (entry.value?.earningsUsd ?? entry.earningsUsd) === "number" ? (entry.value?.earningsUsd ?? entry.earningsUsd) as number : null);
  return {
    horseName: entry.horseName,
    sex: entry.sex ?? entry.value?.sex ?? null,
    age: entry.age ?? entry.value?.age ?? null,
    claimingPrice: entry.claimingPrice ?? entry.value?.race?.claimingPrice ?? null,
    optionalClaiming: entry.isOptionalClaiming === true || entry.value?.race?.optionalClaiming === true,
    record: entry.value?.record ?? null,
    earningsUsd: earnings,
    salePriceUsd: sale != null && sale > 0 ? sale : null,
    sireSalePriceUsd: sale != null && sale > 0 ? null : sireSale,
    ownBlackType: entry.ownBlackType === true,
    ownBlackTypeText: entry.ownBlackTypeText ?? null,
    ownStakesWinner: entry.ownStakesWinner ?? null,
    ownStakesPlaced: entry.ownStakesPlaced ?? null,
    damStakesWinner: entry.damStakesWinner ?? null,
    damStakesPlaced: entry.damStakesPlaced ?? null,
    damBlackTypeText: entry.damBlackTypeText ?? entry.firstDamText ?? entry.value?.firstDam?.damBlackTypeText ?? null,
    careerStarts: extras?.starts ?? null,
    studFee: extras?.studFee ?? entry.pickCard ?? emptyStudFee(),
    entryDate: entry.raceDate ?? entry.value?.race?.date ?? null,
    layoffDays: layoffDaysFor(entry),
    lastStartDate: entry.value?.layoff?.lastStartDate ?? null,
    classDrop: entry.classDrop === true ? true : entry.classDrop === false ? false : null,
    workouts: extras?.workouts ?? null,
    notableSiblingCount: null,
  };
}

function cardIsCurrent(card: ClaimPickCard | null | undefined) {
  return !!card && typeof card.stayblzScore === "number" && card.scoreBreakdown?.factorsTotalCount === 7;
}

function cardHasCareerGap(entry: EnrichableEntry, card: ClaimPickCard) {
  if (card.commercialResolved || card.commercialValueEstimate) return false;
  const sale = maxClaimSaleUsd(entrySaleInput(entry));
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd);
  if ((sale ?? 0) > 0) return true;
  if (earnings != null && ((entry.sireSaleComps ?? []).some((comp) => comp.priceUsd > 0) || (card.sireStudFeeCents ?? 0) > 0 || entry.ownBlackType === true)) {
    return true;
  }
  return false;
}

function cardHasUsableCommercial(entry: EnrichableEntry, card: ClaimPickCard) {
  if (card.commercialValueEstimate) return true;
  if (card.commercialResolved && !cardHasCareerGap(entry, card)) return true;
  const sale = maxClaimSaleUsd(entrySaleInput(entry));
  const sireSale = (entry.sireSaleComps ?? []).some((comp) => comp.priceUsd > 0);
  const earnings = parseClaimMoney(entry.value?.earningsUsd ?? entry.earningsUsd);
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

/** Bulk-load stud fees, career starts, and stored workouts, then cache a scored card on every entry. */
export async function enrichClaimPickCards(entries: EnrichableEntry[]) {
  if (!entries.length) return;
  const [fees, starts, workouts] = await Promise.all([loadStallionFees(), loadCareerStarts(entries), loadWorkouts(entries)]);
  const feeIndex = indexStudFees(fees);
  let scored = 0;
  for (const entry of entries) {
    await yieldEvery(++scored);
    const studFee = entry.sire ? pickStudFeeFromIndex(feeIndex, entry.sire, entry.formfavCode === "harness") : emptyStudFee();
    const career = starts.get(nameKey(entry.horseName)) ?? [];
    const works = workouts.get(nameKey(entry.horseName)) ?? [];
    applyCard(entry, buildClaimPickCard(scoreInputFor(entry, { starts: career, studFee, workouts: works.length ? works : null })));
  }
}

export function boardNeedsPickCards(entries: EnrichableEntry[]) {
  return entries.some((entry) => !cardIsCurrent(entry.pickCard) || !cardHasUsableCommercial(entry, entry.pickCard as ClaimPickCard));
}
