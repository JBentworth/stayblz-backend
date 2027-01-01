/**
 * First-dam sibling upside for Claim Game.
 * Matching reads stored pedigree, black type, earnings, and catalog rows only.
 * The hot path batches those reads and keeps an in-memory index. No live scrape.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { blackTypeKind, horseNameKey, horseNameVariants } from "./entriesEnrich";
import { usdCareerPrize } from "./horseProfileSources";
import { auctionNameKey } from "./auction/facts";

type Row = Record<string, unknown>;

export const HIGH_SIBLING_EARNINGS_USD = 100_000;
export const HIGH_SIBLING_SALE_USD = 75_000;

export type SiblingRelation = "full-sibling" | "half-sibling" | "sibling";

export type NotableSibling = {
  name: string;
  relation: SiblingRelation;
  stakesWinner: boolean;
  gradedStakes: boolean;
  stakesNote: string | null;
  earningsUsd: number | null;
  salePriceUsd: number | null;
  saleLabel: string | null;
  summary: string;
};

export type StakesSiblingFacts = {
  hasStakesSibling: boolean;
  notableSiblings: NotableSibling[];
  stakesSiblingSummary: string | null;
};

export type SiblingCandidate = {
  name: string;
  dam: string | null;
  sire: string | null;
  stakesWinner: boolean;
  gradedStakes: boolean;
  stakesNote: string | null;
  earningsUsd: number | null;
  salePriceUsd: number | null;
  saleLabel: string | null;
};

export type SiblingRunner = {
  horseName: string;
  dam?: string | null;
  sire?: string | null;
  familySiblings?: string[];
  familyText?: string | null;
  ownBlackType?: boolean | null;
  ownBlackTypeText?: string | null;
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
  value?: {
    earningsUsd?: number | null;
    ownBlackType?: { confirmed?: boolean | null; text?: string | null } | null;
    salesHistory?: { maxSalePriceUsd?: number | null; salesPq?: string | null; catalogSales?: string | null } | null;
  } | null;
};

export type SiblingIndex = {
  byDam: Map<string, SiblingCandidate[]>;
  byName: Map<string, SiblingCandidate>;
};

const INDEX_TTL_MS = 60_000;
const CHUNK = 100;
let indexCache: { at: number; key: string; value: SiblingIndex } | null = null;
let indexInflight: Promise<SiblingIndex> | null = null;

export function emptyStakesSiblingFacts(): StakesSiblingFacts {
  return { hasStakesSibling: false, notableSiblings: [], stakesSiblingSummary: null };
}

export function damLookupKey(dam: string | null | undefined) {
  const raw = typeof dam === "string" ? dam.trim() : "";
  if (!raw) return "";
  return horseNameKey(raw);
}

function text(value: unknown, max = 200) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const line = String(value).replace(/\s+/g, " ").trim();
  return line ? line.slice(0, max) : null;
}

function money(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  if (typeof value === "string") return usdCareerPrize(value);
  return null;
}

function shortMoney(amount: number) {
  if (amount >= 1_000_000) {
    const millions = amount / 1_000_000;
    const label = millions >= 10 ? String(Math.round(millions)) : millions.toFixed(1).replace(/\.0$/, "");
    return `$${label}M`;
  }
  if (amount >= 1000) return `$${Math.round(amount / 1000)}K`;
  return `$${Math.round(amount)}`;
}

function gradeTag(note: string | null, winner: boolean) {
  const line = note ?? "";
  const grade = line.match(/\b(?:G|Grade|Group)\s*([1-3])\b|\bG([1-3])\b|\[G([1-3])\]/i);
  const n = grade?.[1] ?? grade?.[2] ?? grade?.[3];
  if (n) return winner ? `G${n}W` : `G${n}P`;
  if (/\bListed\b|\[L/i.test(line)) return winner ? "LSW" : "LSP";
  return winner ? "SW" : "SP";
}

export function siblingRelation(runnerSire: string | null | undefined, siblingSire: string | null | undefined): SiblingRelation {
  const left = horseNameKey(runnerSire ?? "");
  const right = horseNameKey(siblingSire ?? "");
  if (left && right && left === right) return "full-sibling";
  if (left && right && left !== right) return "half-sibling";
  return "sibling";
}

export function isGradedStakesText(note: string | null | undefined) {
  return !!note && (/\b(?:G|Grade|Group)\s*[1-3]\b|\bG[1-3]\b|\[G[1-3]\]|\bListed\b|\[L/i.test(note));
}

export function siblingIsNotable(row: Pick<SiblingCandidate, "stakesWinner" | "gradedStakes" | "stakesNote" | "earningsUsd" | "salePriceUsd">) {
  if (row.stakesWinner || row.gradedStakes) return true;
  if (row.stakesNote && blackTypeKind(row.stakesNote)) return true;
  if (row.earningsUsd != null && row.earningsUsd >= HIGH_SIBLING_EARNINGS_USD) return true;
  if (row.salePriceUsd != null && row.salePriceUsd >= HIGH_SIBLING_SALE_USD) return true;
  return false;
}

function siblingRank(row: SiblingCandidate) {
  let score = 0;
  if (row.gradedStakes && row.stakesWinner) score += 400;
  else if (row.stakesWinner) score += 300;
  else if (row.gradedStakes) score += 220;
  else if (row.stakesNote) score += 160;
  score += Math.min(row.earningsUsd ?? 0, 5_000_000) / 10_000;
  score += Math.min(row.salePriceUsd ?? 0, 2_000_000) / 40_000;
  return score;
}

export function notableSiblingSummary(row: NotableSibling) {
  const relation = row.relation === "half-sibling" ? "Half-sibling" : row.relation === "full-sibling" ? "Full sibling" : "Sibling";
  const bits: string[] = [];
  if (row.stakesWinner || row.gradedStakes || row.stakesNote) bits.push(gradeTag(row.stakesNote, row.stakesWinner));
  if (row.earningsUsd != null && row.earningsUsd > 0) bits.push(shortMoney(row.earningsUsd));
  if (bits.length) return `${relation} to ${row.name} (${bits.join(", ")})`;
  if (row.salePriceUsd != null && row.salePriceUsd > 0) {
    const sale = row.saleLabel && /\$/.test(row.saleLabel) ? row.saleLabel : `${shortMoney(row.salePriceUsd)} seller`;
    return `${relation} to ${row.name} (${sale})`;
  }
  return `${relation} to ${row.name}`;
}

function mergeCandidate(current: SiblingCandidate | undefined, next: SiblingCandidate): SiblingCandidate {
  if (!current) return { ...next };
  return {
    name: current.name || next.name,
    dam: current.dam ?? next.dam,
    sire: current.sire ?? next.sire,
    stakesWinner: current.stakesWinner || next.stakesWinner,
    gradedStakes: current.gradedStakes || next.gradedStakes,
    stakesNote: current.stakesNote ?? next.stakesNote,
    earningsUsd: Math.max(current.earningsUsd ?? 0, next.earningsUsd ?? 0) || current.earningsUsd || next.earningsUsd,
    salePriceUsd: Math.max(current.salePriceUsd ?? 0, next.salePriceUsd ?? 0) || current.salePriceUsd || next.salePriceUsd,
    saleLabel: current.saleLabel ?? next.saleLabel,
  };
}

export function buildSiblingIndex(rows: SiblingCandidate[]): SiblingIndex {
  const byDam = new Map<string, Map<string, SiblingCandidate>>();
  const byName = new Map<string, SiblingCandidate>();
  for (const row of rows) {
    const name = text(row.name, 120);
    if (!name) continue;
    const nameKey = horseNameKey(name);
    if (!nameKey) continue;
    const merged = mergeCandidate(byName.get(nameKey), { ...row, name });
    byName.set(nameKey, merged);
    const damKey = damLookupKey(row.dam);
    if (!damKey) continue;
    const group = byDam.get(damKey) ?? new Map<string, SiblingCandidate>();
    group.set(nameKey, mergeCandidate(group.get(nameKey), merged));
    byDam.set(damKey, group);
  }
  return {
    byDam: new Map([...byDam.entries()].map(([key, group]) => [key, [...group.values()]])),
    byName,
  };
}

const NAMED_SIBLING = /\b(?:half[-\s]?)?(?:brother|sister|sibling)\s+to\s+([A-Z][A-Za-z0-9'’.\- ]{1,60}?)(?=\s*(?:\(|,|;|\.|$| and | who | that ))/gi;
const DAM_OF = /\bdam of\s+([A-Z][A-Za-z0-9'’.\- ]{1,60}?)(?=\s*(?:\(|,|;|\.|$| and ))/gi;

export function namesFromFamilyText(value: string | null | undefined) {
  const line = text(value, 2000);
  if (!line) return [] as string[];
  const names: string[] = [];
  for (const pattern of [NAMED_SIBLING, DAM_OF]) {
    pattern.lastIndex = 0;
    for (const match of line.matchAll(pattern)) {
      const name = text(match[1], 80);
      if (name && !/^(the|a|an|his|her|their)$/i.test(name)) names.push(name);
    }
  }
  return names;
}

function familyNames(runner: SiblingRunner) {
  const names = [...(runner.familySiblings ?? [])];
  for (const item of runner.familySiblings ?? []) {
    if (item.length > 40 || /\b(?:sibling|brother|sister|dam of)\b/i.test(item)) names.push(...namesFromFamilyText(item));
  }
  names.push(...namesFromFamilyText(runner.familyText));
  return [...new Set(names.map((name) => text(name, 80)).filter((name): name is string => !!name))];
}

function toNotable(runner: SiblingRunner, row: SiblingCandidate): NotableSibling {
  const notable: NotableSibling = {
    name: row.name,
    relation: siblingRelation(runner.sire, row.sire),
    stakesWinner: row.stakesWinner,
    gradedStakes: row.gradedStakes,
    stakesNote: row.stakesNote ? row.stakesNote.slice(0, 80) : null,
    earningsUsd: row.earningsUsd,
    salePriceUsd: row.salePriceUsd,
    saleLabel: row.saleLabel,
    summary: "",
  };
  notable.summary = notableSiblingSummary(notable);
  return notable;
}

export function matchSiblingsForRunner(runner: SiblingRunner, index: SiblingIndex): StakesSiblingFacts {
  const selfKey = horseNameKey(runner.horseName);
  const damKey = damLookupKey(runner.dam);
  const found = new Map<string, SiblingCandidate>();
  if (damKey) {
    for (const row of index.byDam.get(damKey) ?? []) {
      const key = horseNameKey(row.name);
      if (!key || key === selfKey) continue;
      found.set(key, mergeCandidate(found.get(key), row));
    }
  }
  for (const name of familyNames(runner)) {
    const key = horseNameKey(name);
    if (!key || key === selfKey) continue;
    const stored = index.byName.get(key);
    if (stored) found.set(key, mergeCandidate(found.get(key), stored));
  }
  const ranked = [...found.values()]
    .filter(siblingIsNotable)
    .sort((a, b) => siblingRank(b) - siblingRank(a) || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((row) => toNotable(runner, row));
  return {
    hasStakesSibling: ranked.length > 0,
    notableSiblings: ranked,
    stakesSiblingSummary: ranked[0]?.summary ?? null,
  };
}

export function stakesSiblingPoints(facts: Partial<Pick<StakesSiblingFacts, "hasStakesSibling" | "notableSiblings">> | null | undefined) {
  const top = facts?.notableSiblings?.[0];
  if (!facts?.hasStakesSibling || !top) return 0;
  if (top.gradedStakes && top.stakesWinner) return 8;
  if (top.stakesWinner || top.gradedStakes) return 6;
  return 4;
}

function saleFromHistory(value: unknown) {
  if (!value || typeof value !== "object") return { price: null as number | null, label: null as string | null };
  const row = value as Row;
  const price = money(row.max_sale_price_usd) ?? money(row.maxSalePriceUsd);
  const label = text(row.sales_pq, 80) ?? text(row.catalog_sales, 80) ?? text(row.salesPq, 80) ?? text(row.catalogSales, 80);
  return { price, label };
}

function stakesFromText(note: string | null, winnerFlag?: unknown, placedFlag?: unknown) {
  const kind = note ? blackTypeKind(note) : null;
  const stakesWinner = winnerFlag === true || kind?.winner === true;
  const graded = isGradedStakesText(note);
  const placed = placedFlag === true || kind?.placed === true;
  return {
    stakesWinner,
    gradedStakes: graded && (stakesWinner || placed || !!kind),
    stakesNote: kind?.text ?? (stakesWinner || placed ? note : null),
  };
}

function candidateFrom(partial: Partial<SiblingCandidate> & { name: string }): SiblingCandidate {
  return {
    name: partial.name,
    dam: partial.dam ?? null,
    sire: partial.sire ?? null,
    stakesWinner: partial.stakesWinner === true,
    gradedStakes: partial.gradedStakes === true,
    stakesNote: partial.stakesNote ?? null,
    earningsUsd: partial.earningsUsd ?? null,
    salePriceUsd: partial.salePriceUsd ?? null,
    saleLabel: partial.saleLabel ?? null,
  };
}

async function selectIn(table: string, column: string, values: string[], fields: string) {
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const rows: Row[] = [];
  if (!unique.length) return rows;
  try {
    for (let index = 0; index < unique.length; index += CHUNK) {
      const chunk = unique.slice(index, index + CHUNK);
      for (let from = 0; from < 8_000; from += 1000) {
        const result = await supabase.from(table).select(fields).in(column, chunk).range(from, from + 999);
        if (result.error) {
          if (schemaMissing(result.error)) return rows;
          throw result.error;
        }
        const page = (result.data ?? []) as unknown as Row[];
        rows.push(...page);
        if (page.length < 1000) break;
      }
    }
  } catch (error) {
    if (schemaMissing(error as { code?: string; message?: string })) return rows;
    throw error;
  }
  return rows;
}

function damQueryValues(dams: string[]) {
  const values = new Set<string>();
  for (const dam of dams) {
    for (const variant of horseNameVariants(dam)) values.add(variant);
    const key = horseNameKey(dam);
    if (key) values.add(key);
    const auction = auctionNameKey(dam);
    if (auction) values.add(auction);
  }
  return [...values];
}

function produceCandidates(hips: Row[]) {
  const rows: SiblingCandidate[] = [];
  for (const hip of hips) {
    const dam = text(hip.dam, 120);
    const produce = hip.dam_produce && typeof hip.dam_produce === "object" ? hip.dam_produce as Row : null;
    const progeny = Array.isArray(produce?.progeny) ? produce!.progeny as unknown[] : [];
    for (const item of progeny) {
      if (!item || typeof item !== "object") continue;
      const foal = item as Row;
      const name = text(foal.horse, 120) ?? text(foal.name, 120);
      if (!name) continue;
      const stakes = Array.isArray(foal.stakes)
        ? foal.stakes.map((stake) => text(stake, 200)).filter(Boolean).join(", ")
        : text(foal.stakes, 200);
      const flags = stakesFromText(stakes);
      rows.push(candidateFrom({
        name,
        dam,
        sire: text(foal.sire, 120),
        ...flags,
        earningsUsd: money(foal.earnings) ?? money(foal.earnings_usd),
      }));
    }
    const family = Array.isArray(hip.family_black_type) ? hip.family_black_type as unknown[] : [];
    for (const item of family) {
      if (!item || typeof item !== "object") continue;
      const relative = item as Row;
      const name = text(relative.horse, 120) ?? text(relative.name, 120);
      if (!name) continue;
      const stakes = Array.isArray(relative.stakes)
        ? relative.stakes.map((stake) => text(stake, 200)).filter(Boolean).join(", ")
        : text(relative.stakes, 200);
      rows.push(candidateFrom({ name, dam, ...stakesFromText(stakes) }));
    }
  }
  return rows;
}

function profileFamily(details: unknown) {
  if (!details || typeof details !== "object") return { siblings: [] as string[], summary: null as string | null };
  const family = (details as Row).family && typeof (details as Row).family === "object" ? (details as Row).family as Row : null;
  const siblings = Array.isArray(family?.siblings) ? family!.siblings.map((item) => text(item, 400)).filter((item): item is string => !!item) : [];
  return { siblings, summary: text(family?.summary, 400) };
}

function candidateFromRunner(runner: SiblingRunner): SiblingCandidate | null {
  const name = text(runner.horseName, 120);
  if (!name) return null;
  const sale = saleFromHistory(runner.value?.salesHistory);
  const flags = stakesFromText(
    text(runner.ownBlackTypeText, 400) ?? text(runner.value?.ownBlackType?.text, 400),
    runner.ownStakesWinner === true || runner.value?.ownBlackType?.confirmed === true,
    runner.ownStakesPlaced,
  );
  return candidateFrom({
    name,
    dam: text(runner.dam, 120),
    sire: text(runner.sire, 120),
    earningsUsd: money(runner.value?.earningsUsd),
    salePriceUsd: sale.price,
    saleLabel: sale.label,
    ...flags,
  });
}

async function loadStoredSiblingRows(runners: SiblingRunner[]) {
  const dams = [...new Set(runners.map((runner) => (runner.dam ?? "").trim()).filter(Boolean))];
  const damValues = damQueryValues(dams);
  const runnerNames = [...new Set(runners.flatMap((runner) => horseNameVariants(runner.horseName)))];
  const rows: SiblingCandidate[] = [];
  const familyByHorse = new Map<string, { siblings: string[]; summary: string | null }>();
  for (const runner of runners) {
    const seeded = candidateFromRunner(runner);
    if (seeded) rows.push(seeded);
  }

  const [horses, profiles, pedigree, stayblz, hipsByDam, hipsByKey, runnerProfiles] = await Promise.all([
    selectIn("racing_horses", "dam", damValues, "name,sire,dam"),
    selectIn("formfav_horse_profiles", "dam", damValues, "horse_name,sire,dam,career_prize,details"),
    selectIn("claim_game_pedigree_cache", "dam", damValues, "horse_name,sire,dam,own_black_type,own_black_type_text"),
    selectIn("stayblz_horses", "dam", damValues, "horse_name,sire,dam"),
    selectIn("auction_hips", "dam", damValues, "horse_name,sire,dam,dam_produce,family_black_type,dam_key"),
    selectIn("auction_hips", "dam_key", damQueryValues(dams).map((value) => auctionNameKey(value) || horseNameKey(value)).filter(Boolean), "horse_name,sire,dam,dam_produce,family_black_type,dam_key"),
    selectIn("formfav_horse_profiles", "horse_name", runnerNames, "horse_name,details"),
  ]);

  for (const row of horses) {
    const name = text(row.name, 120);
    if (!name) continue;
    rows.push(candidateFrom({ name, dam: text(row.dam, 120), sire: text(row.sire, 120) }));
  }
  for (const row of profiles) {
    const name = text(row.horse_name, 120);
    if (!name) continue;
    const family = profileFamily(row.details);
    familyByHorse.set(horseNameKey(name), family);
    rows.push(candidateFrom({
      name,
      dam: text(row.dam, 120),
      sire: text(row.sire, 120),
      earningsUsd: usdCareerPrize(row.career_prize),
    }));
  }
  for (const row of pedigree) {
    const name = text(row.horse_name, 120);
    if (!name) continue;
    rows.push(candidateFrom({
      name,
      dam: text(row.dam, 120),
      sire: text(row.sire, 120),
      ...stakesFromText(text(row.own_black_type_text, 400), row.own_black_type),
    }));
  }
  for (const row of stayblz) {
    const name = text(row.horse_name, 120);
    if (!name) continue;
    rows.push(candidateFrom({ name, dam: text(row.dam, 120), sire: text(row.sire, 120) }));
  }
  const hips = [...hipsByDam, ...hipsByKey];
  for (const row of hips) {
    const name = text(row.horse_name, 120);
    if (!name) continue;
    rows.push(candidateFrom({ name, dam: text(row.dam, 120), sire: text(row.sire, 120) }));
  }
  rows.push(...produceCandidates(hips));

  for (const row of runnerProfiles) {
    const name = text(row.horse_name, 120);
    if (!name) continue;
    familyByHorse.set(horseNameKey(name), profileFamily(row.details));
  }

  const siblingNames = [...new Set(rows.map((row) => row.name))];
  const blackKeys = [...new Set(siblingNames.flatMap((name) => [horseNameKey(name), name.toLowerCase()].filter((key) => key.length >= 2)))];
  const black = await selectIn("claim_game_horse_black_type", "horse_key", blackKeys, "horse_key,horse_name,own_stakes_winner,own_stakes_placed,own_black_type_text");
  const blackByName = new Map<string, Row>();
  for (const row of black) {
    const key = horseNameKey(text(row.horse_name, 120) ?? "") || text(row.horse_key, 180);
    if (key) blackByName.set(key, row);
  }
  for (const row of rows) {
    const stored = blackByName.get(horseNameKey(row.name));
    if (!stored) continue;
    const flags = stakesFromText(text(stored.own_black_type_text, 400) ?? row.stakesNote, stored.own_stakes_winner, stored.own_stakes_placed);
    row.stakesWinner = row.stakesWinner || flags.stakesWinner;
    row.gradedStakes = row.gradedStakes || flags.gradedStakes;
    row.stakesNote = row.stakesNote ?? flags.stakesNote;
  }

  return { rows, familyByHorse };
}

function cacheKey(runners: SiblingRunner[]) {
  return runners
    .map((runner) => `${horseNameKey(runner.horseName)}|${damLookupKey(runner.dam)}`)
    .sort()
    .join(";");
}

export async function loadSiblingIndex(runners: SiblingRunner[]) {
  const key = cacheKey(runners);
  if (indexCache && indexCache.key === key && Date.now() - indexCache.at <= INDEX_TTL_MS) return indexCache.value;
  if (indexInflight && indexCache?.key === key) return indexInflight;
  const job = loadStoredSiblingRows(runners).then(({ rows }) => {
    const value = buildSiblingIndex(rows);
    indexCache = { at: Date.now(), key, value };
    return value;
  }).finally(() => {
    if (indexInflight === job) indexInflight = null;
  });
  indexInflight = job;
  return job;
}

export function forgetStakesSiblingCache() {
  indexCache = null;
  indexInflight = null;
}

export async function attachStakesSiblings<T extends SiblingRunner & Partial<StakesSiblingFacts>>(entries: T[]) {
  if (!entries.length) return entries;
  try {
    const loaded = await loadStoredSiblingRows(entries);
    const index = buildSiblingIndex(loaded.rows);
    indexCache = { at: Date.now(), key: cacheKey(entries), value: index };
    for (const entry of entries) {
      const family = loaded.familyByHorse.get(horseNameKey(entry.horseName));
      const facts = matchSiblingsForRunner({
        horseName: entry.horseName,
        dam: entry.dam,
        sire: entry.sire,
        familySiblings: family?.siblings ?? entry.familySiblings,
        familyText: family?.summary ?? entry.familyText,
      }, index);
      entry.hasStakesSibling = facts.hasStakesSibling;
      entry.notableSiblings = facts.notableSiblings;
      entry.stakesSiblingSummary = facts.stakesSiblingSummary;
    }
  } catch {
    for (const entry of entries) {
      if (entry.hasStakesSibling == null) Object.assign(entry, emptyStakesSiblingFacts());
    }
  }
  return entries;
}
