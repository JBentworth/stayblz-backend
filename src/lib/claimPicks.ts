import {
  ClaimGameUnavailable,
  addDays,
  claimTargetIsPast,
  claimingLabelFor,
  dedupeClaimEntries,
  listWatchlist,
  loadPicksBoard,
  onClaimPicksForget,
  overlayClaimEntries,
  peekClaimBoardEntries,
  restoreClaimBoardSnapshot,
  startStillUpcoming,
  type BoardEntry,
} from "./claimGame";
import { loadClaimPicksSnapshot, writeClaimPicksSnapshot } from "./claimGameSnapshot";
import { horseNameKey } from "./entriesEnrich";
import { sanitizeClaimText } from "./claimGamePolish";
import { careerStartsCount, claimGameValuationCacheTag, pickBestCareerRecord, reconcileTagMultiples } from "./claimPickScore";
import { aggregateStakesCredentials } from "./claimPickStakes";
import { boardValueFromRow, cachedValueRow, careerFactFor, indexCareerFacts, loadRecentCareerRows } from "./claimGameValue";
import { collectClaimSaleComps, collectSireSaleComps, maxClaimSaleUsd, parseClaimMoney, type ClaimSaleComp } from "./claimSaleComps";
import { blackTypeNotesWithoutDam, cleanWatchOuts, compsStatusFor, dedupeSaleComps, dedupeSaleLines, firstDamLine, formatSalesHistory, salesHistoryTextFor, stripDamLabel } from "./claimGameFormat";
import { utahToday } from "./appTime";
import {
  DEFAULT_SCOUT_RULES,
  TARGET_PICKS,
  cloneRules,
  evaluateScoutMatch,
  filterPoolByRules,
  loadScoutRules,
  type RulesSummary,
  type ScoutRules,
} from "./claimGameScoutRules";
import { enrichPicksTrainerMeta } from "./claimGameTrainerCard";
import {
  datesInRange,
  nextActiveRacingDate,
  parsePicksWindow,
  relativeValueForScore,
  windowBounds,
  type PicksWindow,
  type RelativeValue,
  type WindowSlice,
} from "./claimPicksWindow";
import { peekUser } from "./userCache";
import { cardFromEntry, cardIsCurrent, scoreInputFor } from "./claimPickEnrich";
import { buildClaimPickCard, type ClaimPickCard, type CommercialValueEstimate, type ScoreBreakdown } from "./claimPickScore";
import type { StakesCount, StakesGrade } from "./claimPickStakes";
import { attachStoredHorsePhotos, storedPhotoAccepted, type ClaimPickPhoto } from "./horseVerifiedPhoto";
import { queueClaimPickPhotoEnrichment } from "./claimPickPhotoEnrich";
import { yieldEvery, yieldLoop } from "./yieldLoop";

/**
 * Weekly Claim Game picks. The pool is the board already built for this member.
 * Full scout text comes from the value-report rows that board load already cached.
 */

type Row = Record<string, any>;

const CLAIM_BOX_NOTE = "Drop claim ~15 min before post";
const EMPTY_COMPILING = "This week's value picks are still being compiled.";
const EMPTY_NO_PICKS = "No upcoming claiming horses are in this window.";
const CLASS_DROP = /\b(allowance|stakes|starter|drop(?:ping)? in class|class drop)\b/i;

export type ClaimPick = {
  rank: number;
  pickScore: number;
  id: string;
  horseKey: string;
  horseName: string;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  pedigree: string | null;
  sex: string | null;
  age: number | null;
  breeding: string | null;
  claimingPrice: number;
  claimingLabel: string;
  trackName: string | null;
  raceNumber: number | null;
  programNumber: string | null;
  raceDate: string;
  postTime: string | null;
  postTimeLocal: string | null;
  claimBoxCutoffNote: string;
  distanceSurface: string | null;
  conditions: string | null;
  purse: number | null;
  trainer: string | null;
  jockey: string | null;
  optionalClaiming: boolean;
  whyPills: string[];
  whySummary: string;
  cautions: string[];
  watchlistItem: Record<string, unknown> | null;
  stayblzProfileUrl: string | null;
  formfavCode: "gallops" | "harness" | null;
  valueEntryId: string | null;
  scoutBriefId: string | null;
  status: string | null;
  reviewStatus: string | null;
  scoutBrief: string | null;
  record: string | null;
  careerStarts: number | null;
  ageAndRunway?: ClaimPickCard["ageAndRunway"];
  ownBlackType: boolean | null;
  ownBlackTypeText: string | null;
  ownStakesWinner: boolean | null;
  ownStakesPlaced: boolean | null;
  damStakesWinner: boolean | null;
  damStakesPlaced: boolean | null;
  damBlackTypeText: string | null;
  firstDamText: string | null;
  firstDamLine: string | null;
  salesHistoryText: string | null;
  salesHistory: { salesPq: string | null; catalogSales: string | null; catalogSale?: { sale: string | null; hip: string | null; date: string | null; price: string | null; source: string | null } | null; maxSalePriceUsd: number | null } | null;
  compsStatus: "ready" | "none" | "pending";
  earningsUsd: number | null;
  salePriceUsd: number | null;
  comps: ClaimSaleComp[];
  saleComps: ClaimSaleComp[];
  compCount: number;
  highestStakesGrade: StakesGrade | null;
  stakesWins: StakesCount;
  stakesPlaced: StakesCount;
  stakesGradeRespectLabel: string | null;
  sireStudFeeCents: number | null;
  sireStudFeeYear: number | null;
  sireStudFeeLabel: string | null;
  sireFarm: string | null;
  siblingsAvailable: false;
  siblingsNote: "Not on file";
  stayblzScore: number;
  overallScore: number;
  overallGrade: ClaimPickCard["overallGrade"];
  scoreTrack: ClaimPickCard["scoreTrack"];
  dataConfidence: ClaimPickCard["dataConfidence"];
  dataCoveragePct: number;
  scoreBreakdown: ScoreBreakdown;
  factorsAvailableCount: number;
  factorsTotalCount: 7;
  whatsGood: string[];
  whatsNotGood: string[];
  commercialValueEstimate: CommercialValueEstimate | null;
  valueTier: ClaimPickCard["valueTier"];
  valueTierLabel: ClaimPickCard["valueTierLabel"];
  valueTierPhrase: string;
  equibaseUrl: string | null;
  reEntered: boolean;
  reEnteredNote: string | null;
  notChecked: string[];
  risks: string[];
  photo: ClaimPickPhoto | null;
  matchType?: "exact" | "closest";
  missedRules?: string[];
  trainerTrackStats?: {
    starts: number;
    wins: number;
    places: number;
    winPct: number | null;
    itmPct: number | null;
    claimingStarts: number;
    claimingWins: number;
    classDropStarts: number;
  } | null;
  trainerStayblzMatched?: boolean;
  trainerStayblz?: {
    matched: boolean;
    userId: string | null;
    profileId: string | null;
    displayName: string | null;
    handle: null;
    profilePath: string | null;
    messagePath: string | null;
    chatStartPath: string | null;
    canMessage: boolean;
  } | null;
};

export type AnnotatedPick = ClaimPick & Omit<RelativeValue, "valueTier" | "valueTierLabel" | "valueTierPhrase"> & {
  matchType: "exact" | "closest";
  missedRules: string[];
};

function pickCardFor(entry: BoardEntry, facts: ReturnType<typeof storedFacts>): ClaimPickCard {
  const salePriceUsd = facts.salePrice != null && facts.salePrice > 0 ? facts.salePrice : null;
  const cached = cardIsCurrent(entry.pickCard) ? entry.pickCard ?? null : null;
  if (cached?.commercialValueEstimate) return cached;
  if (cached?.commercialResolved && !(salePriceUsd || facts.earningsUsd)) return cached;
  const card = buildClaimPickCard({
    ...scoreInputFor(entry),
    record: facts.record,
    earningsUsd: facts.earningsUsd,
    salePriceUsd,
    sireSalePriceUsd: salePriceUsd ? null : (scoreInputFor(entry).sireSalePriceUsd ?? null),
    ownBlackType: facts.ownConfirmed || entry.ownBlackType === true
      ? true
      : entry.ownBlackType === false
        ? false
        : null,
    ownBlackTypeText: facts.ownBlackTypeText,
    ownStakesWinner: entry.ownStakesWinner ?? null,
    ownStakesPlaced: entry.ownStakesPlaced ?? null,
    damStakesWinner: entry.damStakesWinner ?? null,
    damStakesPlaced: entry.damStakesPlaced ?? null,
    damBlackTypeText: stripDamLabel(facts.firstDamText),
    studFee: cached ?? scoreInputFor(entry).studFee,
  });
  const resolved = { ...card, commercialResolved: true };
  if (cached && !resolved.commercialValueEstimate) {
    entry.pickCard = { ...cached, commercialResolved: true };
    return entry.pickCard;
  }
  if (cached && resolved.commercialValueEstimate) {
    entry.pickCard = { ...cached, commercialValueEstimate: resolved.commercialValueEstimate, commercialResolved: true };
    return entry.pickCard;
  }
  entry.pickCard = resolved;
  return resolved;
}

export type { PicksWindow, RelativeValue, RulesSummary, ScoutRules, WindowSlice };
export { parsePicksWindow };

function text(value: unknown) {
  return sanitizeClaimText(value);
}

function money(value: unknown) {
  const parsed = parseClaimMoney(value);
  if (parsed != null) return parsed;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function ratio(value: unknown) {
  const number = money(value);
  return number != null && number > 0 ? number : null;
}

function httpsUrl(value: unknown) {
  const line = text(value);
  return line && /^https:\/\//i.test(line) ? line : null;
}

function briefIndex(briefs: Row[]) {
  const byKey = new Map<string, Row>();
  const byId = new Map<string, Row>();
  for (const row of briefs) {
    if (row.published === false || row.review_status === "dismissed") continue;
    const horseKey = String(row.horse_key ?? "");
    if (horseKey && !byKey.has(horseKey)) byKey.set(horseKey, row);
    const id = String(row.id ?? "");
    if (id && !byId.has(id)) byId.set(id, row);
  }
  return { byKey, byId };
}

function briefFor(entry: BoardEntry, briefs: Row[], indexes?: ReturnType<typeof briefIndex>) {
  const index = indexes ?? briefIndex(briefs);
  return index.byKey.get(entry.horseKey) ?? (entry.scoutBriefId ? index.byId.get(entry.scoutBriefId) ?? null : null);
}

const FILLY_MARE_STAKES = /\b(fillies|filly|mares?|f\s*&\s*m|f\/m|oaks|lassie|distaff)\b/i;
const STALE_UPDATED = /\bupdated\s+\d{1,2}[A-Za-z]{3}\d{2}\b/i;
const YEAR_TOKEN = /\b(?:\d{1,2}[A-Za-z]{3}(\d{2})|(?:19|20)\d{2})\b/g;

function horseAge(entry: BoardEntry) {
  const age = entry.age ?? entry.value?.age ?? null;
  return typeof age === "number" && age >= 1 && age <= 30 ? age : null;
}

function foalingYear(entry: BoardEntry) {
  const age = horseAge(entry);
  const year = Number(String(entry.raceDate ?? "").slice(0, 4));
  return age != null && Number.isInteger(year) && year >= 1990 ? year - age : null;
}

function isGelding(entry: BoardEntry) {
  return entry.value?.isGelding === true || /^gelding$/i.test(entry.sex ?? "") || entry.value?.breedingFutureCategory === "gelding" || /^gelding$/i.test(entry.value?.sex ?? "");
}

function isMaleRunner(entry: BoardEntry) {
  if (isGelding(entry)) return true;
  return /^(colt|horse|ridgling|gelding|c|h|g|r)$/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function stripStaleNotes(value: string) {
  return value
    .replace(/\(?\s*updated\s+\d{1,2}[A-Za-z]{3}\d{2}\s*\)?/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([,.;])/g, "$1")
    .trim();
}

function yearsIn(line: string) {
  const years: number[] = [];
  for (const match of line.matchAll(YEAR_TOKEN)) {
    if (match[1]) {
      const two = Number(match[1]);
      years.push(two >= 70 ? 1900 + two : 2000 + two);
    } else {
      years.push(Number(match[0]));
    }
  }
  return years.filter((year) => year >= 1970 && year <= 2100);
}

function impossibleOwnLine(line: string, entry: BoardEntry) {
  const age = horseAge(entry);
  const foaled = foalingYear(entry);
  if (STALE_UPDATED.test(line) && yearsIn(line).some((year) => year < 2020)) return true;
  if (/\bwon debut\b/i.test(line) && yearsIn(line).some((year) => year < 2020)) return true;
  if (age != null) {
    for (const match of line.matchAll(/\bAt\s+(\d{1,2})\b/gi)) {
      if (Number(match[1]) > age) return true;
    }
  }
  if (foaled != null && yearsIn(line).some((year) => year < foaled)) return true;
  if (isMaleRunner(entry) && FILLY_MARE_STAKES.test(line)) return true;
  return false;
}

export function sanitizeOwnBlackType(value: string | null, entry: BoardEntry) {
  const raw = text(value);
  if (!raw) return null;
  const kept = raw
    .split(/\n+/)
    .map((line) => stripStaleNotes(line))
    .filter((line) => line && !impossibleOwnLine(line, entry) && !/^first dam\b/i.test(line) && !/^dam'?s record\b/i.test(line));
  return kept.length ? kept.join("\n") : null;
}

export function labelDamBlackType(value: string | null, damName?: string | null) {
  void damName;
  const raw = text(value);
  if (!raw) return null;
  const cleaned = raw.split(/\n+/).map((line) => stripStaleNotes(line)).filter(Boolean).join("\n");
  if (!cleaned) return null;
  const stripped = cleaned.replace(/^(?:dam'?s record|first dam)(?:\s*\([^)]*\))?\s*:\s*/i, "").trim();
  return stripped || cleaned;
}

function claimingAmount(entry: BoardEntry) {
  const direct = money(entry.claimingPrice);
  if (direct != null && direct > 0) return direct;
  const race = money(entry.value?.race.claimingPrice);
  if (race != null && race > 0) return race;
  const fromText = `${entry.claimingLabel ?? ""} ${entry.raceConditions ?? ""} ${entry.value?.race.conditions ?? ""}`;
  const tagged = fromText.match(/\$\s*(\d{1,3}(?:,\d{3})+|\d{4,7})/);
  return tagged ? money(tagged[1].replace(/,/g, "")) : null;
}

function claimingLabelForPick(entry: BoardEntry, price: number | null) {
  const optional = entry.isOptionalClaiming || entry.value?.race.optionalClaiming === true;
  const maiden = /\bmaiden\b|\bmcl\b/i.test(`${entry.raceConditions ?? ""} ${entry.value?.race.conditions ?? ""} ${entry.claimingLabel ?? ""}`);
  if (price != null && price > 0) {
    const current = text(entry.claimingLabel);
    if (current && /\$\s*\d/.test(current) && !/^claiming$/i.test(current)) return current;
    return claimingLabelFor(price, optional, maiden && optional);
  }
  return text(entry.claimingLabel);
}

function storedFacts(entry: BoardEntry, briefs: Row[], indexes?: ReturnType<typeof briefIndex>) {
  const row = entry.valueEntryId ? cachedValueRow(entry.valueEntryId) : null;
  const brief = briefFor(entry, briefs, indexes);
  const dam = row?.first_dam && typeof row.first_dam === "object" ? row.first_dam as Row : null;
  const sales = row?.sales_history && typeof row.sales_history === "object" ? row.sales_history as Row : null;
  const carriedSales = entry.value?.salesHistory ?? entry.salesHistory ?? null;
  const saleInput = {
    maxSalePriceUsd: sales?.max_sale_price_usd ?? sales?.maxSalePriceUsd ?? carriedSales?.maxSalePriceUsd,
    salesPq: sales?.sales_pq ?? sales?.salesPq ?? carriedSales?.salesPq,
    catalogSales: sales?.catalog_sales ?? sales?.catalogSales ?? carriedSales?.catalogSales,
    whyValue: row?.why_value ?? entry.value?.whyValue,
  };
  const damName = text(dam?.dam_name) ?? text(entry.dam) ?? text(entry.value?.firstDam?.damName) ?? text(entry.value?.pedigree.dam);
  const rawOwn = text(row?.own_black_type_text) ?? text(entry.value?.ownBlackType?.text) ?? text(entry.ownBlackTypeText);
  const rawDam = text(dam?.dam_black_type_text) ?? text(entry.value?.firstDam?.damBlackTypeText) ?? text(entry.damBlackTypeText);
  const ownBlackTypeText = sanitizeOwnBlackType(rawOwn, entry);
  const damFromOwn = !rawDam && rawOwn && isMaleRunner(entry) && FILLY_MARE_STAKES.test(rawOwn) ? rawOwn : null;
  const damRecord = labelDamBlackType(rawDam ?? damFromOwn, damName);
  const labeledDam = firstDamLine(damRecord, damName);
  const firstDamText = labeledDam ?? damRecord;
  const formattedSales = formatSalesHistory({
    salesPq: saleInput.salesPq,
    catalogSales: saleInput.catalogSales,
    maxSalePriceUsd: saleInput.maxSalePriceUsd,
  });
  const salesHistoryText = dedupeSaleLines(salesHistoryTextFor(formattedSales ?? saleInput));
  const currentPrice = claimingAmount(entry);
  const record = pickBestCareerRecord(text(row?.record_text), text(entry.value?.record), text(entry.profileCareer?.record));
  const rawWhyValue = text(row?.why_value) ?? text(entry.value?.whyValue) ?? text(entry.summaryNotes);
  const whyValue = reconcileTagMultiples(rawWhyValue, currentPrice);
  const riskFlags = Array.isArray(row?.risk_flags) ? row.risk_flags.map((item: unknown) => text(item)).filter((item: string | null): item is string => !!item) : (entry.value?.riskFlags ?? []);
  const briefNotes = [
    reconcileTagMultiples(text(brief?.summary_notes), currentPrice),
    blackTypeNotesWithoutDam(sanitizeOwnBlackType(text(brief?.black_type_notes), entry), damRecord, damName),
    text(brief?.cross_notes),
    text(brief?.re_entered_note),
    text(brief?.manager_notes),
  ].filter((line): line is string => !!line);
  const scoutParts = briefNotes.length
    ? briefNotes
    : [whyValue, ownBlackTypeText, firstDamText, salesHistoryText, text(row?.risk_flags)].filter((line): line is string => !!line);
  const equibaseUrl = httpsUrl(brief?.equibase_url) ?? httpsUrl(entry.equibaseUrl) ?? httpsUrl(row?.equibase_status);
  const salePrice = maxClaimSaleUsd(saleInput) ?? (entry.profileCareer?.salePriceUsd != null && entry.profileCareer.salePriceUsd > 0 ? entry.profileCareer.salePriceUsd : null);
  const earningsUsd = money(row?.earnings_usd) ?? money(entry.value?.earningsUsd) ?? money(entry.earningsUsd) ?? money(entry.profileCareer?.earningsUsd);
  const storedTag = money(row?.claiming_price) ?? money(entry.value?.race?.claimingPrice);
  const tagChanged = currentPrice != null && currentPrice > 0 && storedTag != null && storedTag > 0
    && Math.round(storedTag) !== Math.round(currentPrice);
  const computedEarningsToTag = currentPrice != null && currentPrice > 0 && earningsUsd != null && earningsUsd > 0
    ? Math.round((earningsUsd / currentPrice) * 100) / 100
    : null;
  const computedSaleToTag = currentPrice != null && currentPrice > 0 && salePrice != null && salePrice > 0
    ? Math.round((salePrice / currentPrice) * 100) / 100
    : null;
  return {
    ownBlackTypeText,
    firstDamText,
    firstDamLine: labeledDam,
    salesHistoryText,
    record,
    whyValue,
    riskFlags,
    scoutBrief: scoutParts.length ? scoutParts.join("\n\n") : null,
    equibaseUrl,
    ownConfirmed: !!ownBlackTypeText && (row?.own_black_type_confirmed === true || entry.value?.ownBlackType?.confirmed === true || entry.ownBlackType === true || !!rawOwn),
    damConfirmed: !!firstDamText && (dam?.dam_black_type_confirmed === true || entry.value?.firstDam?.damBlackTypeConfirmed === true || entry.damBlackType === true || !!rawDam),
    earningsToTag: tagChanged
      ? (computedEarningsToTag ?? ratio(row?.earnings_to_tag) ?? ratio(entry.value?.earningsToTag))
      : (ratio(row?.earnings_to_tag) ?? ratio(entry.value?.earningsToTag) ?? computedEarningsToTag),
    saleToTag: tagChanged
      ? (computedSaleToTag ?? ratio(row?.sale_to_tag) ?? ratio(entry.value?.saleToTag))
      : (ratio(row?.sale_to_tag) ?? ratio(entry.value?.saleToTag) ?? computedSaleToTag),
    salePrice,
    saleComps: (() => {
      const own = collectClaimSaleComps(saleInput);
      if (own.length) return dedupeSaleComps(own);
      return entry.sireSaleComps?.length ? dedupeSaleComps(entry.sireSaleComps) : [];
    })(),
    salesHistory: formattedSales || carriedSales || saleInput.salesPq || saleInput.catalogSales || saleInput.maxSalePriceUsd != null
      ? {
        salesPq: formattedSales?.salesPq ?? text(saleInput.salesPq),
        catalogSales: formattedSales?.catalogSales ?? text(saleInput.catalogSales),
        catalogSale: formattedSales?.catalogSale ?? null,
        maxSalePriceUsd: maxClaimSaleUsd(saleInput),
      }
      : entry.profileCareer?.salePriceUsd
        ? { salesPq: null, catalogSales: null, maxSalePriceUsd: entry.profileCareer.salePriceUsd }
        : null,
    earningsUsd,
    damName,
  };
}

function breedingUpside(entry: BoardEntry) {
  if (entry.value?.isGelding === true || /^gelding$/i.test(entry.sex ?? "") || entry.value?.breedingFutureCategory === "gelding") return false;
  if (entry.value?.breedingFutureCategory === "breeding_future") return true;
  return /^(filly|mare|colt|horse|ridgling)$/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function classDrop(entry: BoardEntry) {
  const purse = entry.purse ?? entry.value?.race.purseAmount ?? null;
  const price = claimingAmount(entry) ?? entry.claimingPrice;
  if (purse != null && price != null && price > 0 && purse >= price * 2) return true;
  const conditions = `${entry.raceConditions ?? ""} ${entry.value?.race.conditions ?? ""} ${entry.value?.race.restrictions ?? ""}`;
  return CLASS_DROP.test(conditions);
}

function longLayoff(entry: BoardEntry) {
  return entry.value?.layoff?.isLongLayoff === true || entry.value?.layoff?.isLongLayoffForEntry === true;
}

export function scoreClaimPick(entry: BoardEntry, briefs: Row[] = [], indexes?: ReturnType<typeof briefIndex>) {
  const facts = storedFacts(entry, briefs, indexes);
  const earningsPoints = facts.earningsToTag == null ? 0 : Math.min(facts.earningsToTag, 6) / 6 * 30;
  const salePoints = facts.saleToTag == null ? 0 : Math.min(facts.saleToTag, 5) / 5 * 15;
  const drop = classDrop(entry);
  let score = earningsPoints + salePoints;
  if (facts.ownConfirmed) score += 25;
  if (facts.damConfirmed) score += 15;
  if (breedingUpside(entry)) score += 5;
  if (entry.value?.standout) score += 10;
  if (drop) score += 10;
  if (longLayoff(entry)) score -= 5;
  if (entry.value?.race.alsoEligible) score -= 3;
  if (entry.isOptionalClaiming || entry.value?.race.optionalClaiming) score -= 3;
  const signal = (facts.earningsToTag != null && facts.earningsToTag > 1)
    || facts.ownConfirmed
    || facts.damConfirmed
    || (facts.saleToTag != null && facts.saleToTag > 1)
    || entry.value?.standout === true
    || drop;
  return { score: Math.round(score * 10) / 10, signal, facts, drop };
}

function eligible(entry: BoardEntry, today: string, through: string) {
  if (!entry.raceDate || entry.raceDate < today || entry.raceDate > through) return false;
  if (entry.value?.race.scratched === true) return false;
  const price = claimingAmount(entry);
  if (!(price != null && price > 0)) return false;
  return true;
}

function entryStartKey(entry: Pick<BoardEntry, "horseKey" | "raceDate" | "raceNumber">) {
  return `${entry.horseKey}|${entry.raceDate}|${entry.raceNumber ?? ""}`;
}

function moneyLabel(amount: number) {
  if (amount >= 1000 && amount % 1000 === 0) return `$${amount / 1000}k`;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function pillsFor(entry: BoardEntry, scored: ReturnType<typeof scoreClaimPick>) {
  const pills: string[] = [];
  if (scored.facts.earningsToTag != null && scored.facts.earningsToTag > 1) pills.push(`Earned ${scored.facts.earningsToTag.toFixed(1).replace(/\.0$/, "")}× tag`);
  if (scored.facts.ownConfirmed) {
    const credentials = aggregateStakesCredentials({
      ownBlackTypeText: scored.facts.ownBlackTypeText,
    });
    const label = credentials.stakesGradeRespectLabel ?? "";
    pills.push(/winner/i.test(label) ? "Black-type winner" : "Black-type placed");
  }
  if (scored.facts.damConfirmed) pills.push("Black-type dam");
  if (scored.facts.salePrice != null && scored.facts.salePrice > 0 && scored.facts.saleToTag != null && scored.facts.saleToTag > 1) {
    pills.push(`Sold ${moneyLabel(scored.facts.salePrice)} (${scored.facts.saleToTag.toFixed(1).replace(/\.0$/, "")}× tag)`);
  }
  if (scored.drop) pills.push("Class drop");
  if (breedingUpside(entry)) pills.push("Breeding upside");
  return pills.slice(0, 4);
}

function moneyWords(amount: number) {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function sentenceCase(part: string) {
  const line = part.trim();
  if (!line) return "";
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function summaryFor(entry: BoardEntry, scored: ReturnType<typeof scoreClaimPick>, price: number | null) {
  const facts = scored.facts;
  const parts: string[] = [];
  if (facts.earningsUsd != null && price != null) {
    const multiple = facts.earningsToTag != null ? ` (${facts.earningsToTag.toFixed(1).replace(/\.0$/, "")}× the tag)` : "";
    parts.push(`${entry.horseName} has earned ${moneyWords(facts.earningsUsd)} against a ${moneyWords(price)} tag${multiple}`);
  } else if (price != null) {
    parts.push(`${entry.horseName} is entered for a ${moneyWords(price)} claiming tag`);
  } else {
    parts.push(`${entry.horseName} is on this week's claiming card`);
  }
  if (scored.drop) parts.push("this race is a class drop from the stored conditions or purse");
  if (facts.damConfirmed && facts.firstDamText) {
    parts.push(facts.damName ? `the dam ${facts.damName} has a black-type record` : "the dam has a black-type record");
  }
  if (facts.ownConfirmed && facts.ownBlackTypeText) parts.push("the horse's own record includes black type that matches this runner's age and sex");
  if (facts.salePrice != null && facts.salePrice > 0 && price != null) {
    const saleMultiple = facts.saleToTag != null ? ` (${facts.saleToTag.toFixed(1).replace(/\.0$/, "")}× the tag)` : "";
    parts.push(`a past auction sale was ${moneyWords(facts.salePrice)}${saleMultiple}`);
  } else if (facts.salePrice != null && facts.salePrice > 0) {
    parts.push(`a past auction sale was ${moneyWords(facts.salePrice)}`);
  }
  if (entry.trackName) parts.push(`the start is at ${entry.trackName}`);
  return `${parts.map(sentenceCase).filter(Boolean).join(". ")}.`;
}

function cautionsFor(entry: BoardEntry) {
  const cautions: string[] = [];
  if (longLayoff(entry)) cautions.push("Long layoff");
  if (entry.value?.race.alsoEligible) cautions.push("Also eligible");
  if (entry.isOptionalClaiming || entry.value?.race.optionalClaiming) cautions.push("Optional claiming");
  if (entry.reEntered) cautions.push(entry.reEnteredNote || "Re-entered");
  return cautions;
}

function pedigreeLine(entry: BoardEntry) {
  const sire = entry.sire || entry.value?.pedigree.sire;
  const dam = entry.dam || entry.value?.pedigree.dam;
  const damSire = entry.damSire || entry.value?.pedigree.damSire;
  if (sire && dam && damSire) return `${sire} × ${dam}, by ${damSire}`;
  if (sire && dam) return `${sire} × ${dam}`;
  return entry.pedigree || entry.value?.pedigree.line || null;
}

export function buildClaimPick(entry: BoardEntry, briefs: Row[], rank: number): ClaimPick {
  const scored = scoreClaimPick(entry, briefs);
  const pills = pillsFor(entry, scored);
  const price = claimingAmount(entry);
  const card = pickCardFor(entry, scored.facts);
  const risks = [
    ...scored.facts.riskFlags,
    ...(entry.riskNotes ? [entry.riskNotes] : []),
  ]
    .map((line) => cleanWatchOuts(line, 160) ?? "")
    .filter((line, index, all) => !!line && all.indexOf(line) === index);
  return {
    rank,
    pickScore: scored.score,
    id: entry.valueEntryId || entry.id || entry.horseKey,
    horseKey: entry.horseKey,
    horseName: entry.horseName,
    sire: entry.sire || entry.value?.pedigree.sire || null,
    dam: entry.dam || entry.value?.pedigree.dam || null,
    damSire: entry.damSire || entry.value?.pedigree.damSire || null,
    pedigree: pedigreeLine(entry),
    sex: entry.sex || entry.value?.sex || null,
    age: entry.age ?? entry.value?.age ?? null,
    breeding: entry.value?.sexLine || entry.value?.breedingFutureCategory || entry.sex,
    claimingPrice: price ?? (entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0),
    claimingLabel: claimingLabelForPick(entry, price) || entry.claimingLabel || "",
    trackName: entry.trackName,
    raceNumber: entry.raceNumber,
    programNumber: entry.programNumber || entry.value?.race.program || null,
    raceDate: entry.raceDate,
    postTime: entry.postTime || entry.value?.race.postTime || null,
    postTimeLocal: entry.postTimeLocal || entry.value?.race.postTimeLocal || null,
    claimBoxCutoffNote: CLAIM_BOX_NOTE,
    distanceSurface: entry.value?.race.distanceSurface ?? ([entry.distance, entry.surface].filter((part): part is string => !!part).join(" ") || null),
    conditions: entry.raceConditions || entry.value?.race.conditions || null,
    purse: entry.purse ?? entry.value?.race.purseAmount ?? null,
    trainer: entry.trainer || entry.value?.race.trainer || null,
    jockey: entry.jockey || entry.value?.race.jockey || null,
    optionalClaiming: entry.isOptionalClaiming || entry.value?.race.optionalClaiming === true,
    whyPills: pills,
    whySummary: summaryFor(entry, scored, price),
    cautions: cautionsFor(entry),
    watchlistItem: entry.watchlistItem,
    stayblzProfileUrl: entry.stayblzProfileUrl || entry.value?.stayblzProfileUrl || null,
    formfavCode: entry.formfavCode || entry.value?.formfavCode || null,
    valueEntryId: entry.valueEntryId,
    scoutBriefId: entry.scoutBriefId || entry.valueEntryId,
    status: entry.status ?? entry.reviewStatus ?? null,
    reviewStatus: entry.reviewStatus ?? entry.status ?? null,
    scoutBrief: scored.facts.scoutBrief,
    record: scored.facts.record,
    careerStarts: careerStartsCount(scored.facts.record),
    ageAndRunway: card.ageAndRunway ?? null,
    ownBlackType: entry.ownBlackType === true || card.ownStakesWinner === true || card.ownStakesPlaced === true || !!scored.facts.ownBlackTypeText
      ? true
      : entry.ownBlackType === false || (entry.ownStakesWinner === false && entry.ownStakesPlaced === false)
        ? false
        : null,
    ownBlackTypeText: scored.facts.ownBlackTypeText,
    ownStakesWinner: card.ownStakesWinner ?? entry.ownStakesWinner ?? null,
    ownStakesPlaced: card.ownStakesPlaced ?? entry.ownStakesPlaced ?? null,
    damStakesWinner: entry.damStakesWinner ?? null,
    damStakesPlaced: entry.damStakesPlaced ?? null,
    damBlackTypeText: stripDamLabel(scored.facts.firstDamText),
    firstDamText: scored.facts.firstDamText,
    firstDamLine: scored.facts.firstDamLine,
    salesHistoryText: scored.facts.salesHistoryText,
    salesHistory: scored.facts.salesHistory,
    earningsUsd: scored.facts.earningsUsd,
    salePriceUsd: scored.facts.salePrice,
    comps: scored.facts.saleComps,
    saleComps: scored.facts.saleComps,
    compCount: scored.facts.saleComps.length,
    compsStatus: compsStatusFor({
      compCount: scored.facts.saleComps.length,
      comps: scored.facts.saleComps,
      commercialValueEstimate: card.commercialValueEstimate,
      commercialResolved: card.commercialResolved === true || typeof card.stayblzScore === "number",
      stayblzScore: card.stayblzScore,
    }),
    highestStakesGrade: card.highestStakesGrade,
    stakesWins: card.stakesWins,
    stakesPlaced: card.stakesPlaced,
    stakesGradeRespectLabel: card.stakesGradeRespectLabel,
    sireStudFeeCents: card.sireStudFeeCents,
    sireStudFeeYear: card.sireStudFeeYear,
    sireStudFeeLabel: card.sireStudFeeLabel,
    sireFarm: card.sireFarm,
    siblingsAvailable: false,
    siblingsNote: "Not on file",
    stayblzScore: card.stayblzScore,
    overallScore: card.overallScore,
    overallGrade: card.overallGrade,
    scoreTrack: card.scoreTrack,
    dataConfidence: card.dataConfidence,
    dataCoveragePct: card.dataCoveragePct,
    scoreBreakdown: card.scoreBreakdown,
    factorsAvailableCount: card.scoreBreakdown.factorsAvailableCount,
    factorsTotalCount: 7,
    whatsGood: card.whatsGood,
    whatsNotGood: card.whatsNotGood,
    commercialValueEstimate: card.commercialValueEstimate,
    valueTier: card.valueTier,
    valueTierLabel: card.valueTierLabel,
    valueTierPhrase: card.valueTierPhrase,
    equibaseUrl: scored.facts.equibaseUrl,
    reEntered: entry.reEntered === true,
    reEnteredNote: entry.reEnteredNote,
    notChecked: entry.notChecked ?? entry.value?.notChecked ?? [],
    risks,
    photo: storedPhotoAccepted(entry.verifiedPhoto ?? null) ? entry.verifiedPhoto! : null,
  };
}

type ScoredRow = { entry: BoardEntry; scored: ReturnType<typeof scoreClaimPick> };

function scoredPoolForWeek(entries: BoardEntry[], briefs: Row[], today: string, limit: number, scoredRows?: ScoredRow[]) {
  const weekEnd = addDays(today, 6);
  const fallbackEnd = addDays(today, 13);
  const indexes = briefIndex(briefs);
  const scored = scoredRows ?? entries
    .filter((entry) => eligible(entry, today, fallbackEnd))
    .map((entry) => ({ entry, scored: scoreClaimPick(entry, briefs, indexes) }));
  const week = scored.filter((row) => row.entry.raceDate <= weekEnd);
  const pool = week.length >= Math.min(limit, TARGET_PICKS) ? week : scored;
  const through = week.length >= Math.min(limit, TARGET_PICKS) ? weekEnd : fallbackEnd;
  return { pool, scored, through, weekEnd, fallbackEnd };
}

async function scoreEligiblePool(entries: BoardEntry[], briefs: Row[], today: string) {
  const fallbackEnd = addDays(today, 13);
  const indexes = briefIndex(briefs);
  const scored: ScoredRow[] = [];
  let count = 0;
  for (const entry of entries) {
    await yieldEvery(++count);
    if (!eligible(entry, today, fallbackEnd)) continue;
    scored.push({ entry, scored: scoreClaimPick(entry, briefs, indexes) });
  }
  return scored;
}

function slicePool(pool: ScoredRow[], start: string, end: string) {
  return pool.filter((row) => row.entry.raceDate >= start && row.entry.raceDate <= end);
}

function matchFacts(row: ScoredRow) {
  return {
    ownConfirmed: row.scored.facts.ownConfirmed,
    damConfirmed: row.scored.facts.damConfirmed,
    record: row.scored.facts.record,
    earningsToTag: row.scored.facts.earningsToTag,
    score: row.scored.score,
    signal: row.scored.signal,
  };
}

async function matchPoolAsync(pool: ScoredRow[], rules: ScoutRules) {
  const matchPool = [];
  let matched = 0;
  for (const row of pool) {
    await yieldEvery(++matched);
    matchPool.push(evaluateScoutMatch(row.entry, matchFacts(row), rules));
  }
  return matchPool;
}

function selectFromPool(pool: ScoredRow[], briefs: Row[], rules: ScoutRules, limit: number, rankingScores: number[], windowDays: number, matchPool = pool.map((row) => evaluateScoutMatch(row.entry, matchFacts(row), rules))) {
  const filtered = filterPoolByRules(matchPool, rules, limit);
  const annotate = (row: (typeof filtered.exact)[number], index: number): AnnotatedPick => {
    const pick = buildClaimPick(row.entry, briefs, index + 1);
    const relative = relativeValueForScore(pick.pickScore, rankingScores, windowDays);
    return {
      ...pick,
      ...relative,
      valueTier: pick.valueTier,
      valueTierLabel: pick.valueTierLabel,
      valueTierPhrase: pick.valueTierPhrase,
      matchType: row.missedRules.length ? "closest" : "exact",
      missedRules: [...row.missedRules],
    };
  };
  return {
    picks: filtered.exact.map(annotate) as AnnotatedPick[],
    nearMisses: filtered.nearMisses.map(annotate) as AnnotatedPick[],
    exactMatchCount: filtered.exactMatchCount,
    rulesSummary: filtered.rulesSummary,
  };
}

function windowSlice(
  scored: ScoredRow[],
  briefs: Row[],
  rules: ScoutRules,
  limit: number,
  start: string,
  end: string,
  rankingScores: number[],
  windowDays: number,
  matchPool?: ReturnType<typeof evaluateScoutMatch>[],
): WindowSlice {
  const pool = slicePool(scored, start, end);
  const selected = selectFromPool(pool, briefs, rules, limit, rankingScores, windowDays, matchPool);
  return {
    start,
    end,
    pickCount: selected.picks.length,
    poolSize: pool.length,
    dates: datesInRange(pool.map((row) => row.entry.raceDate), start, end),
  };
}

function finishClaimPicks(
  unique: BoardEntry[],
  briefs: Row[],
  today: string,
  limit: number,
  rules: ScoutRules,
  window: PicksWindow,
  scoredRows?: ScoredRow[],
) {
  const { pool, scored, through, fallbackEnd } = scoredPoolForWeek(unique, briefs, today, limit, scoredRows);
  const rankingScores = pool.map((row) => row.scored.score);
  const windowDays = through === fallbackEnd ? 14 : 7;
  const bounds = windowBounds(today, window, through);
  const selectedPool = window === "week" ? pool : slicePool(scored, bounds.start, bounds.end);
  const selected = selectFromPool(selectedPool, briefs, rules, limit, rankingScores, windowDays);
  const todayBounds = windowBounds(today, "today", through);
  const tomorrowBounds = windowBounds(today, "tomorrow", through);
  const weekBounds = windowBounds(today, "week", through);
  const windows = {
    today: windowSlice(scored, briefs, rules, limit, todayBounds.start, todayBounds.end, rankingScores, windowDays),
    tomorrow: windowSlice(scored, briefs, rules, limit, tomorrowBounds.start, tomorrowBounds.end, rankingScores, windowDays),
    week: windowSlice(pool, briefs, rules, limit, weekBounds.start, weekBounds.end, rankingScores, windowDays),
  };
  const evaluatedDates = datesInRange(selectedPool.map((row) => row.entry.raceDate), bounds.start, bounds.end);
  const racingDates = scored.map((row) => row.entry.raceDate);
  const nextDate = nextActiveRacingDate(racingDates, today);
  return {
    window,
    windowStart: bounds.start,
    windowEnd: bounds.end,
    weekStart: today,
    weekEnd: through,
    windowDays,
    poolSize: pool.length,
    windowPoolSize: selectedPool.length,
    totalEvaluated: unique.filter((entry) => eligible(entry, today, through)).length,
    evaluatedDates,
    nextActiveRacingDate: windows.today.pickCount === 0 ? nextDate : null,
    windows,
    todayPickCount: windows.today.pickCount,
    tomorrowPickCount: windows.tomorrow.pickCount,
    weekPickCount: windows.week.pickCount,
    picks: selected.picks,
    nearMisses: selected.nearMisses,
    exactMatchCount: selected.exactMatchCount,
    rulesSummary: selected.rulesSummary,
  };
}

export function selectClaimPicks(
  entries: BoardEntry[],
  briefs: Row[],
  today: string,
  limit: number,
  rules: ScoutRules = DEFAULT_SCOUT_RULES,
  window: PicksWindow = "week",
) {
  return finishClaimPicks(dedupeClaimEntries(entries), briefs, today, limit, rules, window);
}

/** Same picks as `selectClaimPicks`, yielding so a 4,000-horse pool cannot freeze `/api/health`. */
export async function selectClaimPicksAsync(
  entries: BoardEntry[],
  briefs: Row[],
  today: string,
  limit: number,
  rules: ScoutRules = DEFAULT_SCOUT_RULES,
  window: PicksWindow = "week",
  scoredRows?: ScoredRow[],
  uniqueRows?: BoardEntry[],
) {
  await yieldLoop();
  const unique = uniqueRows ?? dedupeClaimEntries(entries);
  await yieldLoop();
  const scored = scoredRows ?? await scoreEligiblePool(unique, briefs, today);
  await yieldLoop();
  const { pool, scored: allScored, through, fallbackEnd } = scoredPoolForWeek(unique, briefs, today, limit, scored);
  const rankingScores = pool.map((row) => row.scored.score);
  const windowDays = through === fallbackEnd ? 14 : 7;
  const bounds = windowBounds(today, window, through);
  const selectedPool = window === "week" ? pool : slicePool(allScored, bounds.start, bounds.end);
  const selected = selectFromPool(selectedPool, briefs, rules, limit, rankingScores, windowDays, await matchPoolAsync(selectedPool, rules));
  await yieldLoop();
  const todayBounds = windowBounds(today, "today", through);
  const tomorrowBounds = windowBounds(today, "tomorrow", through);
  const weekBounds = windowBounds(today, "week", through);
  const windows = {
    today: windowSlice(allScored, briefs, rules, limit, todayBounds.start, todayBounds.end, rankingScores, windowDays, await matchPoolAsync(slicePool(allScored, todayBounds.start, todayBounds.end), rules)),
    tomorrow: windowSlice(allScored, briefs, rules, limit, tomorrowBounds.start, tomorrowBounds.end, rankingScores, windowDays, await matchPoolAsync(slicePool(allScored, tomorrowBounds.start, tomorrowBounds.end), rules)),
    week: windowSlice(pool, briefs, rules, limit, weekBounds.start, weekBounds.end, rankingScores, windowDays, await matchPoolAsync(slicePool(pool, weekBounds.start, weekBounds.end), rules)),
  };
  const evaluatedDates = datesInRange(selectedPool.map((row) => row.entry.raceDate), bounds.start, bounds.end);
  const racingDates = allScored.map((row) => row.entry.raceDate);
  const nextDate = nextActiveRacingDate(racingDates, today);
  return {
    window,
    windowStart: bounds.start,
    windowEnd: bounds.end,
    weekStart: today,
    weekEnd: through,
    windowDays,
    poolSize: pool.length,
    windowPoolSize: selectedPool.length,
    totalEvaluated: unique.filter((entry) => eligible(entry, today, through)).length,
    evaluatedDates,
    nextActiveRacingDate: windows.today.pickCount === 0 ? nextDate : null,
    windows,
    todayPickCount: windows.today.pickCount,
    tomorrowPickCount: windows.tomorrow.pickCount,
    weekPickCount: windows.week.pickCount,
    picks: selected.picks,
    nearMisses: selected.nearMisses,
    exactMatchCount: selected.exactMatchCount,
    rulesSummary: selected.rulesSummary,
  };
}

export function picksLimit(raw: unknown) {
  if (raw == null || raw === "") return 20;
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isInteger(value) || value < 1) return null;
  return Math.min(value, 20);
}

type PicksBody = {
  window: PicksWindow;
  windowStart: string;
  windowEnd: string;
  weekStart: string;
  weekEnd: string;
  windowDays: number;
  poolSize: number;
  windowPoolSize: number;
  generatedAt: string;
  updatedAt: string;
  count: number;
  exactMatchCount: number;
  totalEvaluated: number;
  evaluatedDates: string[];
  nextActiveRacingDate: string | null;
  windows: { today: WindowSlice; tomorrow: WindowSlice; week: WindowSlice };
  todayPickCount: number;
  tomorrowPickCount: number;
  weekPickCount: number;
  emptyReason: string | null;
  picks: AnnotatedPick[];
  nearMisses: AnnotatedPick[];
  rulesSummary: RulesSummary;
  stale?: boolean;
};

const picksMemo = new Map<string, { at: number; body: PicksBody }>();
const PICKS_MEMO_MS = 10 * 60_000;
const picksFast = new Map<string, { at: number; body: PicksBody }>();
const PICKS_FAST_MS = 60_000;
export const PICKS_STALE_MS = 10 * 60_000;
const PICKS_WAIT_MS = process.env.NODE_ENV === "test" ? 2_500 : 2_500;
let lastPicksOkAt = 0;
let lastPicksErrorAt = 0;
let lastSharedPicks: PicksBody | null = null;
const PICKS_FAST_MAX = 200;
const picksRefresh = new Map<string, Promise<PicksBody>>();
const picksCompute = new Map<string, Promise<PicksBody>>();
const picksEpoch = new Map<string, number>();
type SharedScoredPool = { key: string; unique: BoardEntry[]; scored: ScoredRow[] };
let sharedScoredPool: SharedScoredPool | null = null;
let sharedScoredInflight: { key: string; promise: Promise<SharedScoredPool> } | null = null;
let sharedScoredBuilds = 0;

function picksMemoKey(userId: string, limit: number, rules: ScoutRules, builtAt: number, overlayGeneration: number, window: PicksWindow) {
  return `${userId}|${claimGameValuationCacheTag()}|${limit}|${window}|${builtAt}|${overlayGeneration}|${JSON.stringify(rules)}`;
}

function picksFastKey(userId: string, limit: number, rules: ScoutRules, window: PicksWindow) {
  return `${userId}|${claimGameValuationCacheTag()}|${limit}|${window}|${JSON.stringify(rules)}`;
}

function rememberFastPicks(key: string, body: PicksBody) {
  picksFast.set(key, { at: Date.now(), body });
  while (picksFast.size > PICKS_FAST_MAX) picksFast.delete(picksFast.keys().next().value as string);
}

function picksFastOn() {
  return process.env.NODE_ENV !== "test" || process.env.USER_CACHE === "on";
}

function readFastPicks(key: string, maxAge: number) {
  const hit = picksFast.get(key);
  if (!hit || Date.now() - hit.at > maxAge) return null;
  return hit;
}

function claimPicksEpoch(userId: string) {
  return picksEpoch.get(userId) ?? 0;
}

/** Tests: age the short picks answers so expiry and stale-while-revalidate can be checked without waiting. */
export function ageClaimPicksForTest(ms: number) {
  if (!(ms > 0)) return;
  for (const slot of picksFast.values()) slot.at -= ms;
  for (const slot of picksMemo.values()) slot.at -= ms;
}

function briefsFingerprint(briefs: Row[]) {
  return briefs.map((row) => `${row.id ?? ""}|${row.published ?? ""}|${row.review_status ?? ""}|${String(row.summary_notes ?? "").length}`).join(";");
}

async function loadSharedScoredPool(entries: BoardEntry[], briefs: Row[], today: string, builtAt: number, generation: number) {
  const key = `${builtAt}|${generation}|${today}|${claimGameValuationCacheTag()}|${briefsFingerprint(briefs)}`;
  if (sharedScoredInflight && sharedScoredInflight.key === key) await sharedScoredInflight.promise;
  if (sharedScoredPool && sharedScoredPool.key === key) {
    await coverSharedScoredPool(sharedScoredPool, entries, briefs, today);
    return sharedScoredPool;
  }
  const promise = (async () => {
    await yieldLoop();
    const unique = dedupeClaimEntries(entries);
    const scored = await scoreEligiblePool(unique, briefs, today);
    sharedScoredBuilds += 1;
    const next = { key, unique, scored };
    sharedScoredPool = next;
    return next;
  })();
  sharedScoredInflight = { key, promise };
  try {
    return await promise;
  } finally {
    if (sharedScoredInflight?.promise === promise) sharedScoredInflight = null;
  }
}

/** Score only horses a later caller can see that the first pool missed. Do not rescore the rest. */
async function coverSharedScoredPool(pool: SharedScoredPool, entries: BoardEntry[], briefs: Row[], today: string) {
  const have = new Set(pool.scored.map((row) => entryStartKey(row.entry)));
  const missing = dedupeClaimEntries(entries).filter((entry) => !have.has(entryStartKey(entry)) && startStillUpcoming(entry));
  if (!missing.length) return;
  const extra = await scoreEligiblePool(missing, briefs, today);
  if (!extra.length) return;
  pool.unique = [...pool.unique, ...missing];
  pool.scored = [...pool.scored, ...extra];
}

function restrictScoredPool(pool: SharedScoredPool, current: BoardEntry[], today: string, through: string) {
  const allowed = new Set(
    current.filter((entry) => eligible(entry, today, through) && startStillUpcoming(entry)).map((entry) => entryStartKey(entry)),
  );
  return {
    unique: pool.unique.filter((entry) => allowed.has(entryStartKey(entry))),
    scored: pool.scored.filter((row) => allowed.has(entryStartKey(row.entry))),
  };
}

function pickStillUpcoming(pick: Pick<ClaimPick, "raceDate" | "postTime" | "trackName" | "raceNumber" | "formfavCode">) {
  return startStillUpcoming({
    raceDate: pick.raceDate,
    postTime: pick.postTime,
    trackName: pick.trackName,
    trackSlug: null,
    raceNumber: pick.raceNumber,
    formfavCode: pick.formfavCode,
    postTimeZone: null,
  } as BoardEntry);
}

function currentPicksBody(body: PicksBody): PicksBody {
  const picks = body.picks.filter(pickStillUpcoming).map((pick, index) => ({ ...pick, rank: index + 1 }));
  const nearMisses = body.nearMisses.filter(pickStillUpcoming).map((pick, index) => ({ ...pick, rank: index + 1 }));
  if (picks.length === body.picks.length && nearMisses.length === body.nearMisses.length) return body;
  return { ...body, picks, nearMisses, count: picks.length };
}

/** Tests: how many times the shared scored pool was built for the current process. */
export function claimPicksSharedScoredBuilds() {
  return sharedScoredBuilds;
}
export function resetClaimPicksSharedScoredPool() {
  sharedScoredPool = null;
  sharedScoredInflight = null;
  sharedScoredBuilds = 0;
}

/** Tests: drop in-memory picks so the next read has to use the persisted snapshot. */
export function clearClaimPicksMemory() {
  picksMemo.clear();
  picksFast.clear();
  picksRefresh.clear();
  picksCompute.clear();
  lastSharedPicks = null;
  lastPicksOkAt = 0;
  diskPicks = null;
  resetClaimPicksSharedScoredPool();
}

/** Drop this member's short picks answers after a watchlist, review, or scout-rule write. */
export function forgetClaimPicks(userId: string) {
  if (!userId) return;
  picksEpoch.set(userId, claimPicksEpoch(userId) + 1);
  const prefix = `${userId}|`;
  for (const key of [...picksFast.keys()]) if (key.startsWith(prefix)) picksFast.delete(key);
  for (const key of [...picksMemo.keys()]) if (key.startsWith(prefix)) picksMemo.delete(key);
  for (const key of [...picksRefresh.keys()]) if (key.startsWith(prefix)) picksRefresh.delete(key);
  for (const key of [...picksCompute.keys()]) if (key.startsWith(prefix)) picksCompute.delete(key);
}

onClaimPicksForget(forgetClaimPicks);

function presentSelectedPicks(
  selected: ReturnType<typeof selectClaimPicks>,
  entries: BoardEntry[],
  briefs: Row[],
  overlay: Awaited<ReturnType<typeof loadPicksBoard>>["overlay"],
) {
  const byStart = new Map<string, BoardEntry>();
  for (const entry of entries) {
    byStart.set(`${entry.horseKey}|${entry.raceDate}|${entry.raceNumber ?? ""}`, entry);
    if (!byStart.has(entry.horseKey)) byStart.set(entry.horseKey, entry);
  }
  const wanted = [...selected.picks, ...selected.nearMisses]
    .map((pick) => byStart.get(`${pick.horseKey}|${pick.raceDate}|${pick.raceNumber ?? ""}`) ?? byStart.get(pick.horseKey))
    .filter((entry): entry is BoardEntry => !!entry);
  const overlaid = overlayClaimEntries(wanted, overlay);
  const presented = new Map<string, BoardEntry>();
  for (const entry of overlaid) {
    presented.set(`${entry.horseKey}|${entry.raceDate}|${entry.raceNumber ?? ""}`, entry);
    if (!presented.has(entry.horseKey)) presented.set(entry.horseKey, entry);
  }
  const rebuild = (pick: AnnotatedPick, rank: number): AnnotatedPick | null => {
    const entry = presented.get(`${pick.horseKey}|${pick.raceDate}|${pick.raceNumber ?? ""}`) ?? presented.get(pick.horseKey);
    if (!entry || !startStillUpcoming(entry)) return null;
    const rebuilt = buildClaimPick(entry, briefs, rank);
    return {
      ...rebuilt,
      relativeValueScore: pick.relativeValueScore,
      percentile: pick.percentile,
      topPercent: pick.topPercent,
      matchType: pick.matchType,
      missedRules: [...pick.missedRules],
    };
  };
  const keep = (rows: AnnotatedPick[]) =>
    rows.map((pick, index) => rebuild(pick, index + 1)).filter((pick): pick is AnnotatedPick => !!pick)
      .map((pick, index) => ({ ...pick, rank: index + 1 }));
  return {
    picks: keep(selected.picks),
    nearMisses: keep(selected.nearMisses),
  };
}

function refreshClaimPicks(userId: string, limit: number, rulesOverride: ScoutRules | null | undefined, window: PicksWindow, fastKey: string) {
  const running = picksRefresh.get(fastKey);
  if (running) return running;
  const job = computeClaimPicks(userId, limit, rulesOverride, window, Date.now()).finally(() => {
    if (picksRefresh.get(fastKey) === job) picksRefresh.delete(fastKey);
  });
  picksRefresh.set(fastKey, job);
  void job.catch(() => undefined);
  return job;
}

async function computeClaimPicks(userId: string, limit: number, rulesOverride: ScoutRules | null | undefined, window: PicksWindow, started: number) {
  const epoch = claimPicksEpoch(userId);
  const [rules, board] = await Promise.all([
    rulesOverride ? Promise.resolve(cloneRules(rulesOverride)) : loadScoutRules(userId),
    loadPicksBoard(userId),
  ]);
  const fastKey = picksFastKey(userId, limit, rules, window);
  if (picksFastOn()) {
    const fast = readFastPicks(fastKey, PICKS_FAST_MS);
    if (fast) {
      const body = currentPicksBody(fast.body);
      console.log(`[claim-game] picks cache=hit ${Date.now() - started}ms count=${body.count}`);
      return body;
    }
  }
  const memoKey = picksMemoKey(userId, limit, rules, board.builtAt, board.overlayGeneration, window);
  const cached = picksMemo.get(memoKey);
  if (cached && Date.now() - cached.at <= PICKS_MEMO_MS) {
    const body = currentPicksBody(cached.body);
    if (picksFastOn() && claimPicksEpoch(userId) === epoch) rememberFastPicks(fastKey, body);
    console.log(`[claim-game] picks cache=hit ${Date.now() - started}ms count=${body.count}`);
    return body;
  }
  const running = picksCompute.get(memoKey);
  if (running) return running;
  const job = computeClaimPicksUncached(userId, limit, rules, window, started, epoch, board, fastKey, memoKey).finally(() => {
    if (picksCompute.get(memoKey) === job) picksCompute.delete(memoKey);
  });
  picksCompute.set(memoKey, job);
  return job;
}

async function computeClaimPicksUncached(
  userId: string,
  limit: number,
  rules: ScoutRules,
  window: PicksWindow,
  started: number,
  epoch: number,
  board: Awaited<ReturnType<typeof loadPicksBoard>>,
  fastKey: string,
  memoKey: string,
) {
  await yieldLoop();
  const shared = await loadSharedScoredPool(board.sharedEntries ?? board.entries, board.briefs, board.today, board.builtAt, board.generation);
  const current = restrictScoredPool(shared, board.entries, board.today, board.through);
  const selected = await selectClaimPicksAsync(current.unique, board.briefs, board.today, limit, rules, window, current.scored, current.unique);
  const wantedKeys = new Set([...selected.picks, ...selected.nearMisses].map((pick) => pick.horseKey));
  const photoEntries = board.entries.filter((entry) => wantedKeys.has(entry.horseKey));
  if (photoEntries.some((entry) => entry.verifiedPhoto === undefined)) {
    await attachStoredHorsePhotos(photoEntries);
  }
  const presented = presentSelectedPicks(selected, board.entries, board.briefs, board.overlay);
  queueClaimPickPhotoEnrichment(
    [...presented.picks, ...presented.nearMisses].map((pick) => {
      const entry = photoEntries.find((row) => row.horseKey === pick.horseKey);
      return {
        horseName: pick.horseName,
        sire: entry?.sire ?? null,
        dam: entry?.dam ?? null,
        formfavCode: pick.formfavCode,
        verifiedPhoto: pick.photo,
        ownStakesWinner: pick.ownStakesWinner,
        ownStakesPlaced: pick.ownStakesPlaced,
        highestStakesGrade: pick.highestStakesGrade,
        ownBlackType: pick.ownBlackType,
        rank: pick.rank,
      };
    }),
  );
  const enriched = await enrichPicksTrainerMeta(presented);
  const generatedAt = new Date().toISOString();
  const body: PicksBody = {
    window: selected.window,
    windowStart: selected.windowStart,
    windowEnd: selected.windowEnd,
    weekStart: selected.weekStart,
    weekEnd: selected.weekEnd,
    windowDays: selected.windowDays,
    poolSize: selected.poolSize,
    windowPoolSize: selected.windowPoolSize,
    generatedAt,
    updatedAt: generatedAt,
    count: enriched.picks.length,
    exactMatchCount: selected.exactMatchCount,
    totalEvaluated: selected.totalEvaluated,
    evaluatedDates: selected.evaluatedDates,
    nextActiveRacingDate: selected.nextActiveRacingDate,
    windows: selected.windows,
    todayPickCount: selected.todayPickCount,
    tomorrowPickCount: selected.tomorrowPickCount,
    weekPickCount: selected.weekPickCount,
    emptyReason: enriched.picks.length || enriched.nearMisses.length ? null : board.entries.length ? EMPTY_NO_PICKS : EMPTY_COMPILING,
    picks: enriched.picks,
    nearMisses: enriched.nearMisses,
    rulesSummary: selected.rulesSummary,
  };
  if (claimPicksEpoch(userId) === epoch) {
    picksMemo.set(memoKey, { at: Date.now(), body });
    if (picksMemo.size > 200) {
      const oldest = picksMemo.keys().next().value;
      if (oldest) picksMemo.delete(oldest);
    }
    if (picksFastOn()) rememberFastPicks(fastKey, body);
  }
  console.log(`[claim-game] picks cache=miss ${Date.now() - started}ms count=${body.count} pool=${board.entries.length}`);
  return body;
}

function notePicksOk(body: PicksBody) {
  lastPicksOkAt = Date.now();
  lastSharedPicks = body;
  void writeClaimPicksSnapshot(body).catch(() => undefined);
  return body;
}

let diskPicks: PicksBody | null = null;

async function loadDiskPicks() {
  if (diskPicks) return diskPicks;
  const saved = await loadClaimPicksSnapshot();
  if (!saved?.body || typeof saved.body !== "object") return null;
  diskPicks = saved.body as PicksBody;
  lastSharedPicks = lastSharedPicks ?? diskPicks;
  lastPicksOkAt = lastPicksOkAt || saved.savedAt || Date.now();
  return diskPicks;
}

function stalePicksFor(userId: string, limit: number, rules: ScoutRules | null | undefined, window: PicksWindow) {
  if (rules) {
    const stale = readFastPicks(picksFastKey(userId, limit, rules, window), PICKS_STALE_MS);
    if (stale) return currentPicksBody(stale.body);
  }
  if (lastSharedPicks) return { ...currentPicksBody(lastSharedPicks), stale: true };
  if (diskPicks) return { ...currentPicksBody(diskPicks), stale: true };
  return null;
}

function lastPicksEvenIfOld() {
  if (lastSharedPicks) return { ...currentPicksBody(lastSharedPicks), stale: true };
  if (diskPicks) return { ...currentPicksBody(diskPicks), stale: true };
  return null;
}

function emptyPicksBody(window: PicksWindow): PicksBody {
  const generatedAt = new Date().toISOString();
  const emptySlice = { start: "", end: "", pickCount: 0, poolSize: 0, dates: [] as string[] };
  return {
    window,
    windowStart: "",
    windowEnd: "",
    weekStart: "",
    weekEnd: "",
    windowDays: window === "week" ? 7 : 1,
    poolSize: 0,
    windowPoolSize: 0,
    generatedAt,
    updatedAt: generatedAt,
    count: 0,
    exactMatchCount: 0,
    totalEvaluated: 0,
    evaluatedDates: [],
    nextActiveRacingDate: null,
    windows: { today: emptySlice, tomorrow: emptySlice, week: emptySlice },
    todayPickCount: 0,
    tomorrowPickCount: 0,
    weekPickCount: 0,
    emptyReason: EMPTY_COMPILING,
    picks: [],
    nearMisses: [],
    rulesSummary: {
      activeRules: DEFAULT_SCOUT_RULES,
      hasActiveRules: false,
      exactMatchCount: 0,
      closestMatchCount: 0,
      totalPoolCount: 0,
      minPicks: 0,
      needsAdjustment: false,
      mostRestrictiveRule: null,
      ruleBreakdown: [],
    },
  };
}

async function withPicksDeadline<T>(work: Promise<T>, fallback: () => T | null): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          const kept = fallback();
          if (kept != null) resolve(kept as T);
          else reject(new ClaimGameUnavailable("Top 20 picks took too long. Try again."));
        }, PICKS_WAIT_MS);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function loadClaimPicks(userId: string, limit: number, rulesOverride?: ScoutRules | null, window: PicksWindow = "week") {
  const started = Date.now();
  await restoreClaimBoardSnapshot().catch(() => false);
  const disk = await loadDiskPicks();
  const peekedRules = rulesOverride ? cloneRules(rulesOverride) : peekUser<ScoutRules>(userId, "claim-scout-rules");
  if (peekedRules && picksFastOn()) {
    const fastKey = picksFastKey(userId, limit, peekedRules, window);
    const peekedFast = readFastPicks(fastKey, PICKS_FAST_MS);
    if (peekedFast) {
      const body = currentPicksBody(peekedFast.body);
      console.log(`[claim-game] picks cache=hit ${Date.now() - started}ms count=${body.count}`);
      return notePicksOk(body);
    }
    const stale = readFastPicks(fastKey, PICKS_STALE_MS);
    if (stale) {
      refreshClaimPicks(userId, limit, rulesOverride, window, fastKey);
      const body = currentPicksBody(stale.body);
      console.log(`[claim-game] picks cache=stale ${Date.now() - started}ms count=${body.count}`);
      return notePicksOk(body);
    }
  }
  try {
    const body = await withPicksDeadline(
      computeClaimPicks(userId, limit, rulesOverride, window, started),
      () => stalePicksFor(userId, limit, peekedRules, window) ?? lastPicksEvenIfOld(),
    );
    return notePicksOk(body);
  } catch (error) {
    lastPicksErrorAt = Date.now();
    const kept = stalePicksFor(userId, limit, peekedRules, window) ?? lastPicksEvenIfOld();
    if (kept) return kept;
    console.error("[claim-game] picks degraded", error instanceof Error ? error.message : error);
    return emptyPicksBody(window);
  }
}

/** Score the shared upcoming pool after a board warm-up so the first Top 20 read is cached. */
export async function warmClaimPicksPool() {
  if (process.env.NODE_ENV === "test") return false;
  try {
    const board = await loadPicksBoard("");
    await loadSharedScoredPool(board.sharedEntries ?? board.entries, board.briefs, board.today, board.builtAt, board.generation);
    return true;
  } catch (error) {
    console.error("[claim-game] picks warm-up failed", error instanceof Error ? error.message : error);
    return false;
  }
}

export function claimPicksHealth() {
  const recentError = lastPicksErrorAt > 0 && Date.now() - lastPicksErrorAt < 2 * 60_000 && lastPicksErrorAt >= lastPicksOkAt;
  return {
    state: recentError ? "failing" : lastPicksOkAt || sharedScoredPool ? "working" : "checking",
    scoredPoolReady: !!sharedScoredPool,
    lastOkAt: lastPicksOkAt ? new Date(lastPicksOkAt).toISOString() : null,
    lastErrorAt: lastPicksErrorAt ? new Date(lastPicksErrorAt).toISOString() : null,
  };
}

function matchTargetEntry(item: Record<string, unknown>, entries: BoardEntry[]) {
  const key = String(item.horseKey ?? "");
  const name = horseNameKey(String(item.horseName ?? ""));
  const date = String(item.raceDate ?? "");
  const race = item.raceNumber == null || item.raceNumber === "" ? null : Number(item.raceNumber);
  return (
    entries.find((entry) => key && entry.horseKey === key)
    ?? entries.find((entry) => horseNameKey(entry.horseName) === name && entry.raceDate === date && (race == null || !Number.isInteger(race) || entry.raceNumber === race))
    ?? entries.find((entry) => horseNameKey(entry.horseName) === name && entry.raceDate === date)
    ?? null
  );
}

function careerMatchForTarget(item: Record<string, unknown>, careerRows: Row[]): BoardEntry | null {
  if (!careerRows.length) return null;
  const index = indexCareerFacts(careerRows);
  const horseName = String(item.horseName ?? "");
  const row = careerFactFor(index, horseName) ?? careerFactFor(index, horseNameKey(horseName));
  if (!row) return null;
  const value = boardValueFromRow(row);
  const raceDate = String(item.raceDate ?? "");
  const claimingPrice = typeof item.claimingPrice === "number" ? item.claimingPrice : Number(item.claimingPrice);
  const entry = {
    horseKey: String(item.horseKey ?? horseNameKey(horseName)),
    horseName,
    sire: (typeof item.sire === "string" ? item.sire : null) ?? value.pedigree.sire,
    dam: (typeof item.dam === "string" ? item.dam : null) ?? value.pedigree.dam,
    damSire: (typeof item.damSire === "string" ? item.damSire : null) ?? value.pedigree.damSire,
    sex: value.sex,
    age: value.age,
    trackName: typeof item.trackName === "string" ? item.trackName : null,
    raceNumber: item.raceNumber == null || item.raceNumber === "" ? null : Number(item.raceNumber),
    raceDate,
    claimingPrice: Number.isFinite(claimingPrice) ? claimingPrice : value.race.claimingPrice,
    isClaiming: true,
    value,
    valueEntryId: null,
    salesHistory: value.salesHistory,
    earningsUsd: value.earningsUsd,
    sireSaleComps: collectSireSaleComps(value.pedigree.sire, horseName, careerRows),
    ownBlackType: !!(value.ownBlackType.confirmed || value.ownBlackType.text),
    ownBlackTypeText: value.ownBlackType.text,
    damBlackType: !!(value.firstDam.damBlackTypeConfirmed || value.firstDam.damBlackTypeText),
    damBlackTypeText: value.firstDam.damBlackTypeText,
  } as BoardEntry;
  return entry;
}

function enrichTarget(item: Record<string, unknown>, entries: BoardEntry[], briefs: Row[], careerRows: Row[] = []) {
  const match = matchTargetEntry(item, entries) ?? careerMatchForTarget(item, careerRows);
  if (!match) return item;
  if (careerRows.length && (!(match.salesHistory?.salesPq || match.value?.salesHistory?.salesPq) || (match.earningsUsd ?? match.value?.earningsUsd) == null)) {
    const filled = careerMatchForTarget(item, careerRows);
    if (filled) {
      if (!match.value) match.value = filled.value;
      else {
        if (!match.value.salesHistory?.salesPq && filled.value?.salesHistory) match.value.salesHistory = filled.value.salesHistory;
        if (match.value.earningsUsd == null && filled.value?.earningsUsd != null) match.value.earningsUsd = filled.value.earningsUsd;
      }
      if (!match.salesHistory && filled.salesHistory) match.salesHistory = filled.salesHistory;
      if (match.earningsUsd == null && filled.earningsUsd != null) match.earningsUsd = filled.earningsUsd;
      if (!match.sireSaleComps?.length && filled.sireSaleComps?.length) match.sireSaleComps = filled.sireSaleComps;
      if (!match.sire) match.sire = filled.sire;
      if (match.age == null) match.age = filled.age;
      if (!match.sex) match.sex = filled.sex;
    }
  }
  const pick = buildClaimPick(match, briefs, 0);
  const live = {
    ownBlackType: pick.ownBlackType,
    ownBlackTypeText: pick.ownBlackTypeText,
    ownStakesWinner: pick.ownStakesWinner,
    ownStakesPlaced: pick.ownStakesPlaced,
    damBlackType: !!(pick.damBlackTypeText || match.damBlackType),
    damBlackTypeText: pick.damBlackTypeText,
    damStakesWinner: pick.damStakesWinner,
    damStakesPlaced: pick.damStakesPlaced,
    firstDamText: pick.firstDamText,
    firstDamLine: pick.firstDamLine,
    compsStatus: pick.compsStatus,
    stakesWins: pick.stakesWins,
    stakesPlaced: pick.stakesPlaced,
    stakesWinsCount: pick.stakesWins.total,
    stakesPlacedCount: pick.stakesPlaced.total,
    highestStakesGrade: pick.highestStakesGrade,
    scoreBreakdown: pick.scoreBreakdown,
    commercialValueEstimate: pick.commercialValueEstimate,
    careerStarts: pick.careerStarts,
    ageAndRunway: pick.ageAndRunway ?? null,
    salePriceUsd: pick.salePriceUsd,
    comps: pick.comps,
    saleComps: pick.saleComps,
    compCount: pick.compCount,
    salesHistoryText: pick.salesHistoryText,
    salesHistory: pick.salesHistory,
    earningsUsd: pick.earningsUsd,
    stayblzScore: pick.stayblzScore,
    overallScore: pick.overallScore,
    valueTier: pick.valueTier,
    valueTierLabel: pick.valueTierLabel,
    sire: pick.sire ?? item.sire ?? null,
    dam: pick.dam ?? item.dam ?? null,
    damSire: pick.damSire ?? item.damSire ?? null,
    sex: pick.sex,
    age: pick.age,
    postTime: pick.postTime,
    postTimeLocal: pick.postTimeLocal,
    trainer: pick.trainer,
    jockey: pick.jockey,
    record: pick.record,
  };
  return {
    ...item,
    ...live,
    entry: { ...live, horseName: pick.horseName, horseKey: pick.horseKey, raceDate: pick.raceDate, trackName: pick.trackName, raceNumber: pick.raceNumber, claimingPrice: pick.claimingPrice },
  };
}

/** My Targets uses the same live black-type, stakes, and comps fields as Top 20 Picks. */
export async function listMyTargets(userId: string, includePast = false) {
  const rows = (await listWatchlist(userId)) as Array<Record<string, unknown>>;
  let entries: BoardEntry[] = [];
  let briefs: Row[] = [];
  try {
    entries = await peekClaimBoardEntries();
  } catch {
    entries = [];
  }
  if (!entries.length) {
    try {
      const board = await loadPicksBoard(userId);
      entries = overlayClaimEntries(board.entries, board.overlay);
      briefs = board.briefs;
    } catch {
      entries = [];
      briefs = [];
    }
  }
  let careerRows: Row[] = [];
  const needsCareer = rows.some((item) => {
    const match = matchTargetEntry(item, entries);
    return !match || (!(match.salesHistory?.salesPq || match.value?.salesHistory?.salesPq) && (match.earningsUsd ?? match.value?.earningsUsd) == null);
  });
  if (needsCareer) {
    try {
      careerRows = await loadRecentCareerRows(utahToday());
    } catch {
      careerRows = [];
    }
  }
  const enriched = rows.map((item) => enrichTarget(item, entries, briefs, careerRows));
  const pastTargets = enriched.filter((item) => claimTargetIsPast(String(item.raceDate ?? ""), typeof item.trackName === "string" ? item.trackName : null));
  const active = enriched.filter((item) => !claimTargetIsPast(String(item.raceDate ?? ""), typeof item.trackName === "string" ? item.trackName : null));
  return {
    items: includePast ? [...active, ...pastTargets] : active,
    pastTargets,
    archivedTargets: pastTargets,
  };
}
