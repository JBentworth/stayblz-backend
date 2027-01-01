/**
 * Deterministic Claim Game upside scores from stored racing and pedigree facts.
 * Race upside is keep-and-run value. Auction upside is flip / broodmare value.
 */
import { horseNameKey, horseNameVariants } from "./entriesEnrich";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { stakesSiblingPoints, type NotableSibling, type StakesSiblingFacts } from "./claimGameSiblings";

type Row = Record<string, unknown>;

export type UpsideStrategy = "race" | "auction" | "dual" | "watch";

export type UpsideFacts = {
  raceUpsideScore: number;
  auctionUpsideScore: number;
  upsideStrategy: UpsideStrategy;
  upsideStrategyLabel: string;
  upsideSummary: string;
};

export type UpsideRunner = Partial<StakesSiblingFacts> & {
  horseName: string;
  sex?: string | null;
  age?: number | null;
  sire?: string | null;
  dam?: string | null;
  damSire?: string | null;
  claimingPrice?: number | null;
  purse?: number | null;
  raceConditions?: string | null;
  classDrop?: boolean;
  ownBlackType?: boolean | null;
  ownBlackTypeText?: string | null;
  damBlackType?: boolean;
  damBlackTypeText?: string | null;
  firstDamText?: string | null;
  isClaiming?: boolean;
  value?: {
    sex?: string | null;
    isGelding?: boolean | null;
    breedingFutureCategory?: string | null;
    record?: string | null;
    earningsUsd?: number | null;
    earningsToTag?: number | null;
    saleToTag?: number | null;
    ownBlackType?: { confirmed?: boolean | null; text?: string | null } | null;
    firstDam?: { damBlackTypeConfirmed?: boolean | null; damBlackTypeText?: string | null } | null;
    salesHistory?: { maxSalePriceUsd?: number | null } | null;
    race?: { claimingPrice?: number | null; purseAmount?: number | null; conditions?: string | null } | null;
  } | null;
};

const STRATEGY_LABEL: Record<UpsideStrategy, string> = {
  race: "Race Upside",
  auction: "Auction Flip",
  dual: "Dual Upside (Race + Flip)",
  watch: "Value Watch",
};

const stallionCache = new Map<string, { at: number; score: number }>();
const STALLION_TTL_MS = 5 * 60_000;

function clamp(score: number) {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function money(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function claimingTag(entry: UpsideRunner) {
  return money(entry.claimingPrice) ?? money(entry.value?.race?.claimingPrice);
}

function earningsUsd(entry: UpsideRunner) {
  return money(entry.value?.earningsUsd);
}

function earningsToTag(entry: UpsideRunner) {
  const stored = money(entry.value?.earningsToTag);
  if (stored != null) return stored;
  const earned = earningsUsd(entry);
  const tag = claimingTag(entry);
  return earned != null && tag != null ? earned / tag : null;
}

function saleToTag(entry: UpsideRunner) {
  const stored = money(entry.value?.saleToTag);
  if (stored != null) return stored;
  const sale = money(entry.value?.salesHistory?.maxSalePriceUsd);
  const tag = claimingTag(entry);
  return sale != null && tag != null ? sale / tag : null;
}

export function parseRaceRecord(record: string | null | undefined) {
  const line = typeof record === "string" ? record : "";
  const match = line.match(/(\d+)\s*sts?:\s*(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/i) ?? line.match(/\b(\d+)\s*-\s*(\d+)\s*-\s*(\d+)\s*-\s*(\d+)\b/);
  if (!match) return null;
  const starts = Number(match[1]);
  const wins = Number(match[2]);
  const places = Number(match[3]);
  const shows = Number(match[4]);
  if (![starts, wins, places, shows].every((n) => Number.isInteger(n) && n >= 0) || starts <= 0) return null;
  return { starts, wins, places, shows, itm: wins + places + shows };
}

function isGelding(entry: UpsideRunner) {
  return entry.value?.isGelding === true || /^gelding$/i.test(entry.sex ?? "") || entry.value?.breedingFutureCategory === "gelding";
}

function isFemale(entry: UpsideRunner) {
  return /filly|mare/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function isBreedingMale(entry: UpsideRunner) {
  if (isGelding(entry)) return false;
  return /^(colt|horse|ridgling)$/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function ownBlack(entry: UpsideRunner) {
  return entry.ownBlackType === true || entry.value?.ownBlackType?.confirmed === true || !!entry.ownBlackTypeText || !!entry.value?.ownBlackType?.text;
}

function damBlack(entry: UpsideRunner) {
  return entry.damBlackType === true || entry.value?.firstDam?.damBlackTypeConfirmed === true || !!entry.damBlackTypeText || !!entry.firstDamText || !!entry.value?.firstDam?.damBlackTypeText;
}

function classDrop(entry: UpsideRunner) {
  if (entry.classDrop === true) return true;
  const purse = money(entry.purse) ?? money(entry.value?.race?.purseAmount);
  const tag = claimingTag(entry);
  if (purse != null && tag != null && purse >= tag * 2) return true;
  return /\b(allowance|stakes|starter|drop(?:ping)? in class|class drop)\b/i.test(`${entry.raceConditions ?? ""} ${entry.value?.race?.conditions ?? ""}`);
}

export function scoreRaceUpside(entry: UpsideRunner) {
  let score = 0;
  const multiple = earningsToTag(entry);
  if (multiple != null) score += Math.min(multiple, 4) / 4 * 32;
  const record = parseRaceRecord(entry.value?.record ?? null);
  if (record) {
    score += Math.min(record.wins / record.starts, 0.4) / 0.4 * 16;
    score += Math.min(record.itm / record.starts, 0.7) / 0.7 * 12;
  }
  if (classDrop(entry)) score += 16;
  if (ownBlack(entry)) score += 12;
  if ((entry.isClaiming || claimingTag(entry) != null) && (record || earningsUsd(entry) != null)) score += 8;
  return clamp(score);
}

export function stallionQualityPoints(score: number | null | undefined) {
  if (score == null || score <= 0) return 0;
  return Math.min(10, score);
}

export function scoreAuctionUpside(entry: UpsideRunner, pedigreePoints = 0) {
  let score = 0;
  if (isFemale(entry)) score += 22;
  else if (isBreedingMale(entry)) score += 8;
  if (ownBlack(entry)) score += 18;
  if (damBlack(entry)) score += 14;
  const siblingPoints = stakesSiblingPoints(entry);
  if (siblingPoints >= 8) score += 18;
  else if (siblingPoints >= 6) score += 15;
  else if (siblingPoints > 0) score += 10;
  const sale = saleToTag(entry);
  if (sale != null && sale > 1) score += Math.min(sale, 4) / 4 * 14;
  score += stallionQualityPoints(pedigreePoints);
  return clamp(score);
}

export function classifyUpsideStrategy(raceUpsideScore: number, auctionUpsideScore: number): UpsideStrategy {
  if (raceUpsideScore >= 55 && auctionUpsideScore >= 55) return "dual";
  if (raceUpsideScore >= 50 && raceUpsideScore >= auctionUpsideScore + 8) return "race";
  if (auctionUpsideScore >= 50 && auctionUpsideScore >= raceUpsideScore + 8) return "auction";
  return "watch";
}

function moneyWords(amount: number) {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

export function upsideSummaryFor(entry: UpsideRunner, strategy: UpsideStrategy, raceUpsideScore: number, auctionUpsideScore: number) {
  const tag = claimingTag(entry);
  const tagText = tag != null ? ` at a ${moneyWords(tag)} tag` : "";
  const sibling = entry.stakesSiblingSummary;
  const earned = earningsUsd(entry);
  const multiple = earningsToTag(entry);
  if (strategy === "auction") {
    const bits: string[] = [];
    if (sibling) bits.push(sibling.charAt(0).toLowerCase() + sibling.slice(1));
    if (damBlack(entry)) bits.push("1st-dam black type");
    if (ownBlack(entry)) bits.push("own black type");
    if (isFemale(entry)) bits.push("filly/mare breeding value");
    const sale = money(entry.value?.salesHistory?.maxSalePriceUsd);
    if (sale != null && saleToTag(entry) != null && (saleToTag(entry) ?? 0) > 1) bits.push(`a prior ${moneyWords(sale)} sale`);
    const detail = bits.length ? bits.join(" and ") : "stored pedigree and sales signals";
    return `Auction/broodmare flip angle: ${detail}${tagText}.`;
  }
  if (strategy === "race") {
    if (earned != null && multiple != null) {
      return `Race-keep angle: ${moneyWords(earned)} earned (${multiple.toFixed(1).replace(/\.0$/, "")}× the tag)${classDrop(entry) ? " and a class drop" : ""}${tagText}.`;
    }
    if (classDrop(entry)) return `Race-keep angle: class drop into this claiming spot${tagText}.`;
    return `Race-keep angle: stored form and claiming value${tagText}.`;
  }
  if (strategy === "dual") {
    const raceBit = earned != null ? `${moneyWords(earned)} earned` : "stored race form";
    const flipBit = sibling ?? (damBlack(entry) ? "1st-dam black type" : ownBlack(entry) ? "own black type" : "breeding residual");
    return `Dual upside: ${raceBit} for racing and ${flipBit} for a later sale${tagText}.`;
  }
  if (raceUpsideScore === 0 && auctionUpsideScore === 0) {
    return `Value watch: stored race and pedigree facts are still thin${tagText}.`;
  }
  return `Value watch: neither the race nor the auction angle is clearly ahead${tagText}.`;
}

export function computeUpsideFacts(entry: UpsideRunner, pedigreePoints = 0): UpsideFacts {
  const raceUpsideScore = scoreRaceUpside(entry);
  const auctionUpsideScore = scoreAuctionUpside(entry, pedigreePoints);
  const upsideStrategy = classifyUpsideStrategy(raceUpsideScore, auctionUpsideScore);
  return {
    raceUpsideScore,
    auctionUpsideScore,
    upsideStrategy,
    upsideStrategyLabel: STRATEGY_LABEL[upsideStrategy],
    upsideSummary: upsideSummaryFor(entry, upsideStrategy, raceUpsideScore, auctionUpsideScore).slice(0, 220),
  };
}

function stallionScore(row: Row) {
  let score = 0;
  const g1 = Number(row.progeny_g1_winners);
  const graded = Number(row.progeny_graded_winners);
  const stakes = Number(row.progeny_stakes_winners);
  const fee = Number(row.fee_cents);
  if (Number.isFinite(g1) && g1 >= 1) score += 6;
  else if (Number.isFinite(graded) && graded >= 1) score += 4;
  else if (Number.isFinite(stakes) && stakes >= 5) score += 3;
  if (Number.isFinite(fee) && fee >= 1_000_000) score += 4;
  else if (Number.isFinite(fee) && fee >= 500_000) score += 2;
  return Math.min(10, score);
}

export async function loadStallionQuality(names: Array<string | null | undefined>) {
  const wanted = [...new Set(names.flatMap((name) => horseNameVariants(name ?? "")).filter(Boolean))];
  const found = new Map<string, number>();
  if (!wanted.length) return found;
  const missing: string[] = [];
  for (const name of wanted) {
    const key = horseNameKey(name);
    const hit = key ? stallionCache.get(key) : undefined;
    if (hit && Date.now() - hit.at <= STALLION_TTL_MS) found.set(key, hit.score);
    else if (key) missing.push(name);
  }
  if (!missing.length) return found;
  try {
    for (let index = 0; index < missing.length; index += 100) {
      const chunk = missing.slice(index, index + 100);
      const result = await supabase
        .from("stallions")
        .select("name,status,fee_cents,progeny_stakes_winners,progeny_graded_winners,progeny_g1_winners")
        .eq("status", "published")
        .in("name", chunk)
        .limit(200);
      if (result.error) {
        if (schemaMissing(result.error)) return found;
        throw result.error;
      }
      for (const row of (result.data ?? []) as Row[]) {
        const key = horseNameKey(String(row.name ?? ""));
        if (!key) continue;
        const score = stallionScore(row);
        stallionCache.set(key, { at: Date.now(), score });
        found.set(key, score);
      }
    }
  } catch (error) {
    if (!schemaMissing(error as { code?: string; message?: string })) {
      // Pedigree quality is optional on the hot path.
    }
  }
  return found;
}

export function pedigreePointsFor(entry: UpsideRunner, quality: Map<string, number>) {
  const sire = quality.get(horseNameKey(entry.sire ?? "")) ?? 0;
  const damsire = quality.get(horseNameKey(entry.damSire ?? "")) ?? 0;
  return Math.min(10, Math.max(sire, Math.round((sire + damsire) / 2) || damsire));
}

export function applyUpsideFacts<T extends UpsideRunner & Partial<UpsideFacts>>(entry: T, pedigreePoints = 0) {
  const facts = computeUpsideFacts(entry, pedigreePoints);
  entry.raceUpsideScore = facts.raceUpsideScore;
  entry.auctionUpsideScore = facts.auctionUpsideScore;
  entry.upsideStrategy = facts.upsideStrategy;
  entry.upsideStrategyLabel = facts.upsideStrategyLabel;
  entry.upsideSummary = facts.upsideSummary;
  return entry;
}

export async function attachUpsideFacts<T extends UpsideRunner & Partial<UpsideFacts>>(entries: T[]) {
  const quality = await loadStallionQuality(entries.flatMap((entry) => [entry.sire, entry.damSire]));
  for (const entry of entries) applyUpsideFacts(entry, pedigreePointsFor(entry, quality));
  return entries;
}

export function forgetUpsideCache() {
  stallionCache.clear();
}

export type { NotableSibling };
