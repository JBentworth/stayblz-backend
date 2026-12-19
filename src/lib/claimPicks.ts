import { addDays, loadBoardPool, type BoardEntry } from "./claimGame";
import { cachedValueRow } from "./claimGameValue";

/**
 * Weekly Claim Game picks. The pool is the board already built for this member.
 * Full scout text comes from the value-report rows that board load already cached.
 */

type Row = Record<string, any>;

const CLAIM_BOX_NOTE = "Drop claim ~15 min before post";
const EMPTY_COMPILING = "This week's value picks are still being compiled.";
const EMPTY_NO_SIGNAL = "No upcoming claiming horse in this window has a stored value signal.";
const CLASS_DROP = /\b(allowance|stakes|starter|drop(?:ping)? in class|class drop)\b/i;

export type ClaimPick = {
  rank: number;
  pickScore: number;
  id: string;
  horseKey: string;
  horseName: string;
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
  scoutBrief: string | null;
  record: string | null;
  ownBlackTypeText: string | null;
  firstDamText: string | null;
  salesHistoryText: string | null;
  equibaseUrl: string | null;
  reEntered: boolean;
  reEnteredNote: string | null;
  notChecked: string[];
  risks: string[];
};

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function money(value: unknown) {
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

function briefFor(entry: BoardEntry, briefs: Row[]) {
  return briefs.find((row) => row.published !== false && row.review_status !== "dismissed" && (row.horse_key === entry.horseKey || String(row.id) === entry.scoutBriefId)) ?? null;
}

function storedFacts(entry: BoardEntry, briefs: Row[]) {
  const row = entry.valueEntryId ? cachedValueRow(entry.valueEntryId) : null;
  const brief = briefFor(entry, briefs);
  const dam = row?.first_dam && typeof row.first_dam === "object" ? row.first_dam as Row : null;
  const sales = row?.sales_history && typeof row.sales_history === "object" ? row.sales_history as Row : null;
  const ownBlackTypeText = text(row?.own_black_type_text) ?? text(entry.value?.ownBlackType?.text) ?? text(brief?.black_type_notes) ?? text(entry.blackTypeNotes);
  const firstDamText = text(dam?.dam_black_type_text) ?? text(entry.value?.firstDam?.damBlackTypeText);
  const salesHistoryText = [text(sales?.sales_pq), text(sales?.catalog_sales), text(entry.value?.salesHistory?.salesPq), text(entry.value?.salesHistory?.catalogSales)]
    .filter((line, index, all): line is string => !!line && all.indexOf(line) === index)
    .join(" · ") || null;
  const record = text(row?.record_text) ?? text(entry.value?.record);
  const whyValue = text(row?.why_value) ?? text(entry.value?.whyValue) ?? text(entry.summaryNotes);
  const riskFlags = Array.isArray(row?.risk_flags) ? row.risk_flags.map((item: unknown) => text(item)).filter((item: string | null): item is string => !!item) : (entry.value?.riskFlags ?? []);
  const briefNotes = [
    text(brief?.summary_notes),
    text(brief?.black_type_notes),
    text(brief?.cross_notes),
    text(brief?.re_entered_note),
    text(brief?.manager_notes),
  ].filter((line): line is string => !!line);
  const scoutParts = briefNotes.length
    ? briefNotes
    : [whyValue, ownBlackTypeText, firstDamText, salesHistoryText, text(row?.risk_flags)].filter((line): line is string => !!line);
  const equibaseUrl = httpsUrl(brief?.equibase_url) ?? httpsUrl(entry.equibaseUrl) ?? httpsUrl(row?.equibase_status);
  return {
    ownBlackTypeText,
    firstDamText,
    salesHistoryText,
    record,
    whyValue,
    riskFlags,
    scoutBrief: scoutParts.length ? scoutParts.join("\n\n") : null,
    equibaseUrl,
    ownConfirmed: row?.own_black_type_confirmed === true || entry.value?.ownBlackType?.confirmed === true || !!ownBlackTypeText,
    damConfirmed: dam?.dam_black_type_confirmed === true || entry.value?.firstDam?.damBlackTypeConfirmed === true || !!firstDamText,
    earningsToTag: ratio(row?.earnings_to_tag) ?? ratio(entry.value?.earningsToTag),
    saleToTag: ratio(row?.sale_to_tag) ?? ratio(entry.value?.saleToTag),
    salePrice: money(sales?.max_sale_price_usd) ?? money(entry.value?.salesHistory?.maxSalePriceUsd),
    earningsUsd: money(row?.earnings_usd) ?? money(entry.value?.earningsUsd),
  };
}

function breedingUpside(entry: BoardEntry) {
  if (entry.value?.isGelding === true || /^gelding$/i.test(entry.sex ?? "") || entry.value?.breedingFutureCategory === "gelding") return false;
  if (entry.value?.breedingFutureCategory === "breeding_future") return true;
  return /^(filly|mare|colt|horse|ridgling)$/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function classDrop(entry: BoardEntry) {
  const purse = entry.purse ?? entry.value?.race.purseAmount ?? null;
  if (purse != null && entry.claimingPrice > 0 && purse >= entry.claimingPrice * 2) return true;
  const conditions = `${entry.raceConditions ?? ""} ${entry.value?.race.conditions ?? ""} ${entry.value?.race.restrictions ?? ""}`;
  return CLASS_DROP.test(conditions);
}

function longLayoff(entry: BoardEntry) {
  return entry.value?.layoff?.isLongLayoff === true || entry.value?.layoff?.isLongLayoffForEntry === true;
}

export function scoreClaimPick(entry: BoardEntry, briefs: Row[] = []) {
  const facts = storedFacts(entry, briefs);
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

function raceKey(entry: BoardEntry) {
  return `${entry.trackName ?? ""}|${entry.raceDate}|${entry.raceNumber ?? ""}`;
}

function eligible(entry: BoardEntry, today: string, through: string) {
  if (!entry.raceDate || entry.raceDate < today || entry.raceDate > through) return false;
  if (entry.value?.race.scratched === true) return false;
  if (!(entry.claimingPrice > 0)) return false;
  return true;
}

function moneyLabel(amount: number) {
  if (amount >= 1000 && amount % 1000 === 0) return `$${amount / 1000}k`;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function pillsFor(entry: BoardEntry, scored: ReturnType<typeof scoreClaimPick>) {
  const pills: string[] = [];
  if (scored.facts.earningsToTag != null && scored.facts.earningsToTag > 1) pills.push(`Earned ${scored.facts.earningsToTag.toFixed(1).replace(/\.0$/, "")}× tag`);
  if (scored.facts.ownConfirmed) pills.push(/won|winner|stakes/i.test(scored.facts.ownBlackTypeText ?? "") ? "Black-type winner" : "Black-type placed");
  if (scored.facts.damConfirmed) pills.push("Black-type dam");
  if (scored.facts.saleToTag != null && scored.facts.saleToTag > 1 && scored.facts.salePrice != null) {
    pills.push(`Sold ${moneyLabel(scored.facts.salePrice)} (${scored.facts.saleToTag.toFixed(1).replace(/\.0$/, "")}× tag)`);
  } else if (scored.facts.saleToTag != null && scored.facts.saleToTag > 1) {
    pills.push(`Sold for ${scored.facts.saleToTag.toFixed(1).replace(/\.0$/, "")}× tag`);
  }
  if (scored.drop) pills.push("Class drop");
  if (breedingUpside(entry)) pills.push("Breeding upside");
  return pills.slice(0, 4);
}

function summaryFor(entry: BoardEntry, pills: string[]) {
  const track = entry.trackName ? ` at ${entry.trackName}` : "";
  const reasons = pills.slice(0, 3).join(", ");
  return `${entry.horseName} is worth a look in this week's ${entry.claimingLabel.replace(/^CLAIM FOR /i, "")} claim${track} because ${reasons || "the stored report marks a value signal"}.`;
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
  const risks = [
    ...scored.facts.riskFlags,
    ...(entry.riskNotes ? [entry.riskNotes] : []),
  ].filter((line, index, all) => !!line && all.indexOf(line) === index);
  return {
    rank,
    pickScore: scored.score,
    id: entry.valueEntryId || entry.id || entry.horseKey,
    horseKey: entry.horseKey,
    horseName: entry.horseName,
    pedigree: pedigreeLine(entry),
    sex: entry.sex || entry.value?.sex || null,
    age: entry.age ?? entry.value?.age ?? null,
    breeding: entry.value?.sexLine || entry.value?.breedingFutureCategory || entry.sex,
    claimingPrice: entry.claimingPrice,
    claimingLabel: entry.claimingLabel,
    trackName: entry.trackName,
    raceNumber: entry.raceNumber,
    programNumber: entry.value?.race.program ?? null,
    raceDate: entry.raceDate,
    postTime: entry.postTime || entry.value?.race.postTime || null,
    postTimeLocal: entry.postTimeLocal || entry.value?.race.postTimeLocal || null,
    claimBoxCutoffNote: CLAIM_BOX_NOTE,
    distanceSurface: entry.value?.race.distanceSurface ?? null,
    conditions: entry.raceConditions || entry.value?.race.conditions || null,
    purse: entry.purse ?? entry.value?.race.purseAmount ?? null,
    trainer: entry.trainer || entry.value?.race.trainer || null,
    jockey: entry.jockey || entry.value?.race.jockey || null,
    optionalClaiming: entry.isOptionalClaiming || entry.value?.race.optionalClaiming === true,
    whyPills: pills,
    whySummary: summaryFor(entry, pills),
    cautions: cautionsFor(entry),
    watchlistItem: entry.watchlistItem,
    stayblzProfileUrl: entry.stayblzProfileUrl || entry.value?.stayblzProfileUrl || null,
    formfavCode: entry.formfavCode || entry.value?.formfavCode || null,
    valueEntryId: entry.valueEntryId,
    scoutBrief: scored.facts.scoutBrief,
    record: scored.facts.record,
    ownBlackTypeText: scored.facts.ownBlackTypeText,
    firstDamText: scored.facts.firstDamText,
    salesHistoryText: scored.facts.salesHistoryText,
    equibaseUrl: scored.facts.equibaseUrl,
    reEntered: entry.reEntered === true,
    reEnteredNote: entry.reEnteredNote,
    notChecked: entry.notChecked ?? entry.value?.notChecked ?? [],
    risks,
  };
}

export function selectClaimPicks(entries: BoardEntry[], briefs: Row[], today: string, limit: number) {
  const weekEnd = addDays(today, 6);
  const fallbackEnd = addDays(today, 13);
  const scored = entries
    .filter((entry) => eligible(entry, today, fallbackEnd))
    .map((entry) => ({ entry, scored: scoreClaimPick(entry, briefs) }))
    .filter((row) => row.scored.signal && row.scored.score > 0);
  const week = scored.filter((row) => row.entry.raceDate <= weekEnd);
  const pool = week.length >= limit ? week : scored;
  const through = week.length >= limit ? weekEnd : fallbackEnd;
  pool.sort((a, b) => b.scored.score - a.scored.score
    || (b.scored.facts.earningsToTag ?? -1) - (a.scored.facts.earningsToTag ?? -1)
    || a.entry.raceDate.localeCompare(b.entry.raceDate)
    || a.entry.horseName.localeCompare(b.entry.horseName));
  const perRace = new Map<string, number>();
  const chosen: BoardEntry[] = [];
  for (const row of pool) {
    const key = raceKey(row.entry);
    const used = perRace.get(key) ?? 0;
    if (used >= 2) continue;
    perRace.set(key, used + 1);
    chosen.push(row.entry);
    if (chosen.length >= limit) break;
  }
  return {
    weekStart: today,
    weekEnd: through,
    totalEvaluated: entries.filter((entry) => eligible(entry, today, through)).length,
    picks: chosen.map((entry, index) => buildClaimPick(entry, briefs, index + 1)),
  };
}

export function picksLimit(raw: unknown) {
  if (raw == null || raw === "") return 20;
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isInteger(value) || value < 1) return null;
  return Math.min(value, 20);
}

export async function loadClaimPicks(userId: string, limit: number) {
  const pool = await loadBoardPool(userId);
  const selected = selectClaimPicks(pool.entries, pool.briefs, pool.today, limit);
  return {
    weekStart: selected.weekStart,
    weekEnd: selected.weekEnd,
    generatedAt: new Date().toISOString(),
    count: selected.picks.length,
    totalEvaluated: selected.totalEvaluated,
    emptyReason: selected.picks.length ? null : pool.entries.length ? EMPTY_NO_SIGNAL : EMPTY_COMPILING,
    picks: selected.picks,
  };
}
