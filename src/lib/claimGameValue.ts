import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { ClaimGameUnavailable, addDays, claimHorseKey, dayOf, isHistoricalRace } from "./claimGame";
import { maxClaimSaleUsd, parseClaimMoney } from "./claimSaleComps";
import { cleanWatchOuts, formatCatalogSale, formatSalesHistory } from "./claimGameFormat";

/**
 * A value report is the claiming sheet an admin imports.
 * Ratios are copied from the report's own "why it may be value" line.
 * A missing check stays "Not checked". Nothing here fills a blank with a guess.
 */

const TIERS = ["$50k+", "$25k-$49k", "$10k-$24k", "Under $10k"] as const;
const CATEGORIES = ["breeding_future", "ridgling", "unverified", "gelding"] as const;
const REVIEW = ["new", "shortlisted", "watching", "claimed", "dismissed"] as const;
const ENTRY_LIMIT = 5000;
const ENTRY_BATCH = 25;
const KEY_PAGE = 1000;
const ENTRY_BATCH_TIMEOUT_MS = 60_000;
const ENTRY_BATCH_ATTEMPTS = 3;
const PAGE = 1000;
const IN_BATCH = 100;
const WINDOW_TTL_MS = 60_000;
const WINDOW_STALE_MS = 10 * 60_000;
const CAREER_LOOKBACK_DAYS = 90;
const BOARD_COLUMNS = [
  "id",
  "report_id",
  "entry_key",
  "horse_name",
  "name_key",
  "tier",
  "standout",
  "standout_rank",
  "sort_index",
  "breeding_future_category",
  "sex",
  "sex_line",
  "is_gelding",
  "age",
  "track_name",
  "track_slug",
  "race_date",
  "race_number",
  "program",
  "post_time",
  "post_time_local",
  "distance_surface",
  "race_conditions",
  "restrictions",
  "claiming_price",
  "purse_text",
  "purse_amount",
  "is_optional_claiming",
  "trainer",
  "jockey",
  "sire",
  "dam",
  "dam_sire",
  "pedigree_line",
  "pedigree_status",
  "pedigree_source",
  "own_black_type_confirmed",
  "own_black_type_text",
  "own_black_type_source",
  "first_dam",
  "record_text",
  "earnings_usd",
  "earnings_to_tag",
  "sales_history",
  "sale_to_tag",
  "why_value",
  "value_score",
  "risk_flags",
  "also_eligible",
  "scratched",
  "scratch_note",
  "is_mto",
  "re_entered",
  "re_entered_note",
  "layoff",
  "vets_list",
  "not_checked",
  "not_checked_notes",
  "stayblz_profile_url",
  "stayblz",
  "equibase_status",
  "hrn_url",
  "entries_source",
  "formfav_code",
].join(",");

type WindowSlot = { at: number; rows: Row[] };
const windowCache = new Map<string, WindowSlot>();
const careerCache = new Map<string, WindowSlot>();
const reportEntryCache = new Map<string, WindowSlot>();
const windowInflight = new Map<string, Promise<Row[]>>();
const careerInflight = new Map<string, Promise<Row[]>>();
const reportInflight = new Map<string, Promise<Row[]>>();
let cacheGeneration = 0;

export function clearValueBoardCache() {
  cacheGeneration += 1;
  windowCache.clear();
  careerCache.clear();
  reportEntryCache.clear();
  windowInflight.clear();
  careerInflight.clear();
  reportInflight.clear();
}

export function valueCacheGeneration() {
  return cacheGeneration;
}

/** A value-report row already held for the Claim Game board. This does not read the database. */
export function cachedValueRow(id: string) {
  if (!id) return null;
  for (const slot of windowCache.values()) {
    const row = slot.rows.find((item) => String(item.id) === id);
    if (row) return row;
  }
  for (const slot of reportEntryCache.values()) {
    const row = slot.rows.find((item) => String(item.id) === id);
    if (row) return row;
  }
  for (const slot of careerCache.values()) {
    const row = slot.rows.find((item) => String(item.id) === id);
    if (row) return row;
  }
  return null;
}

function cachedRows(cache: Map<string, WindowSlot>, key: string) {
  const hit = cache.get(key);
  if (!hit || Date.now() - hit.at > WINDOW_STALE_MS) return null;
  return hit.rows;
}

function windowFresh(cache: Map<string, WindowSlot>, key: string) {
  const hit = cache.get(key);
  return !!hit && Date.now() - hit.at <= WINDOW_TTL_MS;
}

function rememberRows(cache: Map<string, WindowSlot>, key: string, rows: Row[]) {
  cache.set(key, { at: Date.now(), rows });
}

type Row = Record<string, any>;

export interface ClaimValue {
  tier: string;
  standout: boolean;
  standoutRank: number | null;
  sortIndex: number;
  breedingFutureCategory: string | null;
  sex: string | null;
  sexLine: string | null;
  isGelding: boolean | null;
  age: number | null;
  race: {
    track: string | null;
    trackSlug: string | null;
    date: string | null;
    raceNumber: number | null;
    program: string | null;
    postTime: string | null;
    postTimeLocal: string | null;
    distanceSurface: string | null;
    conditions: string | null;
    restrictions: string | null;
    claimingPrice: number;
    purse: string | null;
    purseAmount: number | null;
    optionalClaiming: boolean;
    optionalClaimNote: string | null;
    alsoEligible: boolean;
    scratched: boolean;
    scratchNote: string | null;
    trainer: string | null;
    jockey: string | null;
    entriesSource: string | null;
  };
  pedigree: {
    sire: string | null;
    dam: string | null;
    damSire: string | null;
    line: string | null;
    status: string | null;
    source: string | null;
  };
  ownBlackType: { confirmed: boolean | null; text: string | null; source: string | null };
  firstDam: Row;
  record: string | null;
  earningsUsd: number | null;
  earningsToTag: number | null;
  salesHistory: Row;
  saleToTag: number | null;
  whyValue: string | null;
  valueScore: number | null;
  riskFlags: string[];
  reEntered: boolean;
  reEnteredNote: string | null;
  layoff: Row;
  vetsList: { checked: boolean | null; onList: boolean | null; statusNote: string | null; sources: string[] };
  notChecked: string[];
  notCheckedNotes: string[];
  sources: Row;
  stayblzProfileUrl: string | null;
  stayblz: Row;
  equibaseStatus: string | null;
  hrnUrl: string | null;
  formfavCode: "gallops" | "harness" | null;
  blackTypeNotes: string | null;
  riskNotes: string | null;
}

const OPTIONAL_FLAG = /optional claiming/i;

export function statedRatio(why: string | null, kind: "earnings" | "sale"): number | null {
  if (!why) return null;
  const phrase = kind === "earnings" ? "career earnings" : "auction sale";
  const at = why.toLowerCase().indexOf(phrase);
  if (at < 0) return null;
  const clause = why.slice(at).split(";")[0] ?? "";
  const match = clause.match(/\(([\d]+(?:\.[\d]+)?)x\b/);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) ? number : null;
}

export function valueTierFor(price: number) {
  if (price >= 50000) return "$50k+";
  if (price >= 25000) return "$25k-$49k";
  if (price >= 10000) return "$10k-$24k";
  return "Under $10k";
}

function text(value: unknown, max: number): string | null {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function whole(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function score(value: unknown) {
  const amount = whole(value);
  if (amount == null || amount < 0 || amount > 1_000_000) return null;
  return amount;
}

function money(value: unknown): number | null {
  return parseClaimMoney(value);
}

function https(value: unknown): string | null {
  const url = text(value, 500);
  return url && url.startsWith("https://") ? url : null;
}

function asObject(value: unknown): Row {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Row;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Row;
    } catch {
      return {};
    }
  }
  return {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

function strings(value: unknown, max: number) {
  return asArray(value)
    .map((item) => text(item, 500))
    .filter((item): item is string => !!item)
    .slice(0, max);
}

function ratioNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function purseAmount(value: unknown): number | null {
  const raw = text(value, 40);
  if (!raw) return null;
  const match = raw.match(/^\$?([\d,]+)(?:\.00)?$/);
  if (!match) return null;
  return money(match[1].replace(/,/g, ""));
}

function formfavCode(stayblz: Row): "gallops" | "harness" | null {
  const source = text(stayblz.source, 500);
  if (!source) return null;
  try {
    const code = new URL(source).searchParams.get("code");
    return code === "gallops" || code === "harness" ? code : null;
  } catch {
    return null;
  }
}

function day(value: unknown): string | null {
  return dayOf(value);
}

export function readValueReport(body: unknown):
  | { error: string; code: string }
  | {
      report: Row;
      entries: Row[];
      skipped: { horse: string | null; reason: string }[];
    } {
  const root = asObject(body);
  const meta = asObject(root.meta);
  const title = text(meta.title, 300);
  const generated = text(meta.generated, 80);
  if (!title || !generated) {
    return { error: "A value report needs its title and the time it was generated.", code: "value_report_invalid" };
  }
  const inventory = root.inventory;
  if (!inventory || typeof inventory !== "object" || Array.isArray(inventory)) {
    return { error: "A value report needs an inventory grouped by claiming tier.", code: "value_report_invalid" };
  }
  const standouts = asObject(root.standouts_by_tier);
  const skipped: { horse: string | null; reason: string }[] = [];
  const byKey = new Map<string, Row>();
  let sort = 0;
  const seenBase = new Set<string>();
  for (const group of Object.values(inventory as Row)) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      sort += 1;
      const parsed = readEntry(item, standouts, sort, seenBase);
      if ("error" in parsed) {
        skipped.push({ horse: text(asObject(item).horse, 200), reason: parsed.error });
        continue;
      }
      byKey.set(parsed.entry_key, parsed);
      if (byKey.size > ENTRY_LIMIT) {
        return { error: `A value report can hold up to ${ENTRY_LIMIT} horses.`, code: "value_report_invalid" };
      }
    }
  }
  const entries = [...byKey.values()];
  if (!entries.length) {
    return {
      error: "That report has no claiming horses with a price, a date, and a track.",
      code: "value_report_invalid",
      skipped: skipped.slice(0, 20),
    };
  }
  const dates = entries.map((entry) => String(entry.race_date)).sort();
  const counts = { ...asObject(root.counts), ...asObject(meta.counts) };
  const sourceKey = createHash("sha256").update(`${title}\n${generated}`).digest("hex");
  return {
    report: {
      source_key: sourceKey,
      title,
      generated_label: generated,
      window_start: dates[0] ?? null,
      window_end: dates[dates.length - 1] ?? null,
      tiers: TIERS.filter((tier) => entries.some((entry) => entry.tier === tier)),
      counts,
      meta: {
        title,
        generated,
        source_used: text(meta.source_used, 500),
        scope: text(meta.scope, 2000),
        pedigree_source: text(meta.pedigree_source, 500),
        timezone: text(meta.timezone, 200),
        layoff_threshold_days: whole(meta.layoff_threshold_days),
        vets_list_note: text(meta.vets_list_note, 2000),
        publish_status: text(meta.publish_status, 200),
        tiers: Array.isArray(meta.tiers) ? meta.tiers : TIERS,
      },
      standouts,
      summary: text(meta.scope, 4000),
    },
    entries,
    skipped,
  };
}

function readEntry(item: unknown, standouts: Row, sort: number, seenBase: Set<string>): Row | { error: string } {
  const row = asObject(item);
  const entry = asObject(row.entry);
  const sex = asObject(row.sex);
  const pedigree = asObject(row.pedigree);
  const evidence = asObject(row.value_evidence);
  const own = asObject(evidence.own_black_type);
  const dam = asObject(evidence.first_dam);
  const record = asObject(evidence.record_and_earnings);
  const sales = asObject(evidence.sales_history);
  const layoff = asObject(row.layoff);
  const vets = asObject(row.vets_list);
  const stay = asObject(row.stayblz);
  const horse = text(row.horse, 200);
  if (!horse) return { error: "The horse name is missing." };
  const raceDate = day(entry.date);
  if (!raceDate) return { error: "The race date is missing." };
  const track = text(entry.track, 120);
  if (!track) return { error: "The track is missing." };
  const price = money(entry.claiming_price);
  if (price == null || price <= 0) return { error: "The claiming price is missing." };
  const givenTier = text(entry.tier, 40);
  const tier = givenTier && (TIERS as readonly string[]).includes(givenTier) ? givenTier : givenTier ? null : valueTierFor(price);
  if (!tier) return { error: "That claiming tier is not one this report uses." };
  const categoryRaw = text(sex.breeding_future_category, 40);
  const category = categoryRaw && (CATEGORIES as readonly string[]).includes(categoryRaw) ? categoryRaw : null;
  const raceNumber = whole(entry.race);
  const race = raceNumber != null && raceNumber >= 1 && raceNumber <= 99 ? raceNumber : null;
  const base = claimHorseKey(horse, raceDate, track);
  const entryKey = seenBase.has(base) ? `${base}|${race ?? sort}`.slice(0, 200) : base;
  seenBase.add(base);
  const flags = strings(entry.flags, 12);
  const listings = strings(entry.other_listings_dec16_21, 8);
  const reFlag = flags.find((flag) => /re-entered/i.test(flag)) ?? null;
  const optionalFlag = flags.find((flag) => OPTIONAL_FLAG.test(flag)) ?? null;
  const why = text(row.why_value, 2000);
  const checks = unchecked(vets, layoff, text(row.equibase_status, 80), sales);
  const age = whole(row.age_2026);
  const standoutRank = rankOf(standouts, tier, horse, raceDate, race, track);
  return {
    entry_key: entryKey,
    horse_name: horse,
    tier,
    standout: standoutRank != null,
    standout_rank: standoutRank,
    sort_index: sort,
    breeding_future_category: category,
    sex: text(sex.value, 40),
    sex_line: text(sex.sex_line, 300)?.replace(/\*/g, "") ?? null,
    is_gelding: typeof sex.is_gelding === "boolean" ? sex.is_gelding : null,
    age: age != null && age >= 1 && age <= 30 ? age : null,
    track_name: track,
    track_slug: text(entry.track_slug, 120),
    race_date: raceDate,
    race_number: race,
    program: text(entry.program, 20),
    post_time: text(entry.post_mt, 80),
    post_time_local: text(entry.post_track_local, 80),
    distance_surface: text(entry.distance_surface, 160),
    race_conditions: text(entry.race_conditions, 500),
    restrictions: text(entry.restrictions, 300),
    claiming_price: price,
    purse_text: text(entry.purse, 40),
    purse_amount: purseAmount(entry.purse),
    is_optional_claiming: entry.optional_claiming === true,
    trainer: text(entry.trainer, 160),
    jockey: text(entry.jockey, 160),
    sire: text(pedigree.sire, 120),
    dam: text(pedigree.dam, 120),
    dam_sire: text(pedigree.dam_sire, 120),
    pedigree_line: text(pedigree.pedigree_line, 400),
    pedigree_status: text(pedigree.pedigree_status, 300),
    pedigree_source: text(pedigree.pedigree_source, 500),
    own_black_type_confirmed: typeof own.confirmed === "boolean" ? own.confirmed : null,
    own_black_type_text: text(own.text, 4000),
    own_black_type_source: text(own.source, 500),
    first_dam: {
      dam_name: text(dam.dam_name, 120),
      dam_pq_url: https(dam.dam_pq_url),
      dam_year: text(dam.dam_year, 20),
      dam_record: text(dam.dam_record, 200),
      dam_earnings_usd: money(dam.dam_earnings_usd),
      dam_black_type_confirmed: typeof dam.dam_black_type_confirmed === "boolean" ? dam.dam_black_type_confirmed : null,
      dam_black_type_text: text(dam.dam_black_type_text, 4000),
      dam_produce_note: text(dam.dam_produce_note, 2000),
      dam_sales_pq: text(dam.dam_sales_pq, 200),
      catalog_dam_notes: text(dam.catalog_dam_notes, 2000),
      checked: typeof dam.checked === "boolean" ? dam.checked : null,
      sources: strings(dam.sources, 8),
      last_checked_mt: text(dam.last_checked_mt, 80),
    },
    record_text: text(record.record, 200),
    earnings_usd: money(record.earnings_usd),
    earnings_to_tag: statedRatio(why, "earnings"),
    sales_history: {
      sales_pq: text(sales.sales_pq, 200),
      catalog_sales: text(sales.catalog_sales, 2000),
      max_sale_price_usd: maxClaimSaleUsd({
        maxSalePriceUsd: sales.max_sale_price_usd,
        salesPq: sales.sales_pq,
        catalogSales: sales.catalog_sales,
        whyValue: why,
      }),
      sources: strings(sales.sources, 8),
      last_checked_mt: text(sales.last_checked_mt, 80),
    },
    sale_to_tag: statedRatio(why, "sale"),
    why_value: why,
    value_score: score(row.value_score),
    risk_flags: flags,
    also_eligible: entry.also_eligible === true,
    scratched: entry.scratched_on_entries === true,
    scratch_note: text(entry.scratch_note, 200),
    is_mto: row.is_mto === true,
    re_entered: listings.length > 0 || reFlag != null,
    re_entered_note: text(reFlag ?? (listings.length ? listings.join("; ") : null), 500),
    layoff: {
      checked: typeof layoff.checked === "boolean" ? layoff.checked : null,
      method: text(layoff.method, 200),
      threshold_days: whole(layoff.threshold_days),
      last_start_date: day(layoff.last_start_date),
      days_since_last_start: whole(layoff.days_since_last_start),
      is_long_layoff: typeof layoff.is_long_layoff === "boolean" ? layoff.is_long_layoff : null,
      last_start_line: text(layoff.last_start_line, 500),
      stayblz_raced_within_30d: typeof layoff.stayblz_raced_within_30d === "boolean" ? layoff.stayblz_raced_within_30d : null,
      sources: strings(layoff.sources, 8),
      last_checked_mt: text(layoff.last_checked_mt, 80),
      days_since_last_start_for_entry: whole(layoff.days_since_last_start_for_entry),
      is_long_layoff_for_entry: typeof layoff.is_long_layoff_for_entry === "boolean" ? layoff.is_long_layoff_for_entry : null,
    },
    vets_list: {
      checked: typeof vets.checked === "boolean" ? vets.checked : null,
      on_list: typeof vets.on_list === "boolean" ? vets.on_list : null,
      status_note: text(vets.status_note, 2000),
      sources: strings(vets.sources, 8),
      last_checked_mt: text(vets.last_checked_mt, 80),
    },
    not_checked: checks.tokens,
    not_checked_notes: checks.notes,
    sources: {
      pedigree: text(pedigree.pedigree_source, 500),
      own_black_type: text(own.source, 500),
      entries: https(entry.entries_source),
      hrn: https(row.hrn_url),
      stayblz: https(stay.source) ?? https(stay.profile_url),
      equibase_status: text(row.equibase_status, 80),
    },
    stayblz_profile_url: https(stay.profile_url),
    stayblz: {
      profile_url: https(stay.profile_url),
      share_url: https(stay.share_url),
      profile_path: text(stay.profile_path, 500),
      stayblz_name: text(stay.stayblz_name, 200),
      stayblz_trainer: text(stay.stayblz_trainer, 160),
      matched_trainer: typeof stay.matched_trainer === "boolean" ? stay.matched_trainer : null,
      trainer_match_type: text(stay.trainer_match_type, 40),
      has_stayblz_race_data: typeof stay.has_stayblz_race_data === "boolean" ? stay.has_stayblz_race_data : null,
      stayblz_starts_window: text(stay.stayblz_starts_window, 40),
      stayblz_starts_in_window: whole(stay.stayblz_starts_in_window),
      profile_has_value_logic: typeof stay.profile_has_value_logic === "boolean" ? stay.profile_has_value_logic : null,
      profile_data_gap_note: text(stay.profile_data_gap_note, 500),
      source: https(stay.source),
      last_checked_mt: text(stay.last_checked_mt, 80),
    },
    equibase_status: text(row.equibase_status, 80),
    hrn_url: https(row.hrn_url),
    entries_source: https(entry.entries_source),
    formfav_code: formfavCode(stay),
    optional_claim_note: optionalFlag,
    raw: row,
  };
}

function unchecked(vets: Row, layoff: Row, equibase: string | null, sales: Row) {
  const tokens: string[] = [];
  const notes: string[] = [];
  if (vets.checked === false) {
    tokens.push("vet");
    const note = text(vets.status_note, 2000);
    notes.push(note ?? "Vet's list: Not checked");
  }
  if (layoff.checked === false || layoff.method === "not_checked") {
    tokens.push("layoff");
    notes.push(layoff.method === "not_checked" ? "Layoff: not_checked" : "Layoff: Not checked");
  }
  if (equibase && !/^verified$/i.test(equibase) && !equibase.startsWith("https://")) {
    tokens.push("equibase");
    notes.push(`Equibase: ${equibase}`);
  }
  const listed = text(sales.sales_pq, 20) || text(sales.catalog_sales, 20) || money(sales.max_sale_price_usd) != null;
  if (!listed) tokens.push("sales");
  return { tokens, notes };
}

function rankOf(standouts: Row, tier: string, horse: string, raceDate: string, race: number | null, track: string) {
  const list = Array.isArray(standouts[tier]) ? standouts[tier] : [];
  const fold = (value: unknown) => String(value ?? "").trim().toLowerCase();
  const index = list.findIndex((item: Row) => {
    return fold(item.horse) === fold(horse) && String(item.date ?? "") === raceDate && (race == null || Number(item.race) === race) && (!item.track || fold(item.track) === fold(track));
  });
  return index >= 0 ? index + 1 : null;
}

function saveHint(error: { code?: string; message?: string; hint?: string } | null | undefined) {
  const code = String(error?.code ?? "").trim() || "unknown";
  const raw = String(error?.message ?? error?.hint ?? "no detail");
  const hint = raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/sb_secret_[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/https:\/\/[^\s"'\\]+/gi, "https://[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return `${code} ${hint || "no detail"}`;
}

function failSave(step: string, error: { code?: string; message?: string; hint?: string } | null | undefined): never {
  if (schemaMissing(error)) throw new ClaimGameUnavailable();
  console.error(`[claim-game] value report save failed at ${step}: ${saveHint(error)}`);
  throw new ClaimGameUnavailable("The value report couldn't be saved. Try again.");
}

function transientSave(error: { name?: string; code?: string; message?: string } | null | undefined) {
  if (!error || schemaMissing(error)) return false;
  const name = String(error.name ?? "");
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (["57014", "08000", "08003", "08006", "57P01"].includes(code)) return true;
  return /timeout|aborted|fetch failed|network|econnreset|etimedout|socket hang up/i.test(`${name} ${message}`);
}

function retryDelay(attempt: number) {
  if (process.env.NODE_ENV === "test") return 0;
  return attempt === 1 ? 1_000 : 2_000;
}

function sleep(ms: number) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function upsertEntryBatch(batch: Row[], label: string) {
  let lastError: { name?: string; code?: string; message?: string; hint?: string } | null = null;
  for (let attempt = 1; attempt <= ENTRY_BATCH_ATTEMPTS; attempt += 1) {
    try {
      const saved = await supabase
        .from("claim_game_value_entries")
        .upsert(batch, { onConflict: "entry_key" })
        .abortSignal(AbortSignal.timeout(ENTRY_BATCH_TIMEOUT_MS));
      if (!saved.error) return;
      lastError = saved.error;
    } catch (error) {
      lastError = error as { name?: string; code?: string; message?: string; hint?: string };
    }
    if (!transientSave(lastError) || attempt === ENTRY_BATCH_ATTEMPTS) failSave(`entries ${label}`, lastError);
    console.error(`[claim-game] value report ${label} timed out, retrying ${attempt}/${ENTRY_BATCH_ATTEMPTS}: ${saveHint(lastError)}`);
    await sleep(retryDelay(attempt));
  }
  failSave(`entries ${label}`, lastError);
}

async function entryKeys(reportId?: string) {
  const keys: string[] = [];
  for (let from = 0; ; from += KEY_PAGE) {
    let query = supabase.from("claim_game_value_entries").select("entry_key").order("entry_key").range(from, from + KEY_PAGE - 1);
    if (reportId) query = query.eq("report_id", reportId);
    const page = await query;
    if (page.error) failSave("read entries", page.error);
    const rows = (page.data ?? []) as Row[];
    for (const row of rows) keys.push(String(row.entry_key));
    if (rows.length < KEY_PAGE) break;
  }
  return keys;
}

export async function importValueReport(userId: string, body: unknown) {
  const parsed = readValueReport(body);
  if ("error" in parsed) return parsed;
  const entries = parsed.entries.map(({ optional_claim_note: _note, ...entry }) => entry);
  const now = new Date().toISOString();
  const savedReport = await supabase
    .from("claim_game_value_reports")
    .upsert(
      {
        source_key: parsed.report.source_key,
        title: parsed.report.title,
        generated_label: parsed.report.generated_label,
        window_start: parsed.report.window_start,
        window_end: parsed.report.window_end,
        tiers: parsed.report.tiers,
        counts: parsed.report.counts,
        meta: parsed.report.meta,
        standouts: parsed.report.standouts,
        summary: parsed.report.summary,
        imported_by: userId,
        updated_at: now,
      },
      { onConflict: "source_key" },
    )
    .select("*")
    .single();
  if (savedReport.error || !savedReport.data) failSave("report", savedReport.error);
  const reportId = String((savedReport.data as Row).id ?? "");
  if (!reportId) failSave("report", { message: "The saved report had no id." });

  const incoming = new Set(entries.map((entry) => String(entry.entry_key)));
  const alreadyKeys = new Set(await entryKeys());
  let already = 0;
  for (const key of incoming) if (alreadyKeys.has(key)) already += 1;

  const totalBatches = Math.max(1, Math.ceil(entries.length / ENTRY_BATCH));
  for (let index = 0; index < entries.length; index += ENTRY_BATCH) {
    const batchNumber = Math.floor(index / ENTRY_BATCH) + 1;
    const label = `batch ${batchNumber}/${totalBatches}`;
    const batch = entries.slice(index, index + ENTRY_BATCH).map((entry) => ({ ...entry, report_id: reportId, updated_at: now }));
    await upsertEntryBatch(batch, label);
    if (batchNumber % 10 === 0 || batchNumber === totalBatches) {
      console.log(`[claim-game] value report saved ${label}`);
    }
  }

  const stored = await entryKeys(reportId);
  const stale = stored.filter((key) => !incoming.has(key));
  for (let index = 0; index < stale.length; index += ENTRY_BATCH) {
    const batch = stale.slice(index, index + ENTRY_BATCH);
    const removed = await supabase.from("claim_game_value_entries").delete().eq("report_id", reportId).in("entry_key", batch);
    if (removed.error) failSave("stale entries", removed.error);
  }

  const entryCount = (await entryKeys(reportId)).length;
  const updatedReport = await supabase
    .from("claim_game_value_reports")
    .update({ entry_count: entryCount, updated_at: now })
    .eq("id", reportId)
    .select("*")
    .single();
  if (updatedReport.error || !updatedReport.data) failSave("report count", updatedReport.error);

  clearValueBoardCache();
  const { refreshClaimBoardCache } = await import("./claimGame.js");
  refreshClaimBoardCache();
  const saved = entries.length;
  return {
    report: reportView(updatedReport.data as Row, emptyReview()),
    saved,
    inserted: Math.max(saved - already, 0),
    updated: Math.min(already, saved),
    removed: stale.length,
    skipped: parsed.skipped,
  };
}

function emptyReview() {
  return { new: 0, shortlisted: 0, watching: 0, claimed: 0, dismissed: 0 };
}

export function reportView(row: Row, review: Record<string, number>) {
  const summary = row.summary ?? null;
  return {
    id: row.id,
    sourceKey: row.source_key,
    reportDate: dayOf(row.window_start),
    date: dayOf(row.window_start),
    title: row.title,
    label: row.title,
    generated: row.generated_label ?? null,
    windowStart: dayOf(row.window_start),
    windowEnd: dayOf(row.window_end),
    scoutAgentName: null,
    totalRacesScanned: whole(asObject(row.counts).claiming_races),
    totalHorsesScanned: whole(asObject(row.counts).unique_horses_cached ?? asObject(row.counts).unique_horses),
    claimersFound: row.entry_count ?? null,
    racesScanned: whole(asObject(row.counts).claiming_races),
    horsesScanned: whole(asObject(row.counts).unique_horses_cached ?? asObject(row.counts).unique_horses),
    claimersScouted: row.entry_count ?? null,
    status: "published",
    summaryMd: summary,
    coverage: summary,
    publishedAt: row.updated_at ?? null,
    review,
    shortlisted: review.shortlisted,
    watching: review.watching,
    entryCount: row.entry_count ?? null,
    kind: "value_report",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readPages(build: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const first = await build(0, Math.min(PAGE, ENTRY_LIMIT) - 1);
  if (first.error) return { rows: [] as Row[], error: first.error };
  const collected = [...((first.data ?? []) as Row[])];
  if (collected.length < PAGE) return { rows: collected, error: null };
  const second = await build(PAGE, Math.min(PAGE * 2, ENTRY_LIMIT) - 1);
  if (second.error) return { rows: collected, error: second.error };
  const secondChunk = (second.data ?? []) as Row[];
  collected.push(...secondChunk);
  if (secondChunk.length < PAGE) return { rows: collected, error: null };
  // After the first two pages, read the rest together.
  for (let from = PAGE * 2; from < ENTRY_LIMIT; from += PAGE * 3) {
    const starts = [from, from + PAGE, from + PAGE * 2].filter((start) => start < ENTRY_LIMIT);
    const pages = await Promise.all(starts.map((start) => build(start, Math.min(start + PAGE, ENTRY_LIMIT) - 1)));
    for (const page of pages) {
      if (page.error) return { rows: collected, error: page.error };
      const chunk = (page.data ?? []) as Row[];
      collected.push(...chunk);
      if (chunk.length < PAGE) return { rows: collected, error: null };
    }
  }
  return { rows: collected, error: null };
}

async function cachedOrLoad(cache: Map<string, WindowSlot>, inflight: Map<string, Promise<Row[]>>, key: string, load: () => Promise<Row[]>) {
  const hit = cachedRows(cache, key);
  if (hit && windowFresh(cache, key)) return hit;
  const running = inflight.get(key);
  if (hit) {
    if (!running) {
      const generation = cacheGeneration;
      const job = load().then((rows) => {
        if (generation === cacheGeneration) rememberRows(cache, key, rows);
        return rows;
      }).finally(() => {
        if (inflight.get(key) === job) inflight.delete(key);
      });
      inflight.set(key, job);
      void job.catch(() => undefined);
    }
    return hit;
  }
  if (running) return running;
  const generation = cacheGeneration;
  const job = load().then((rows) => {
    if (generation === cacheGeneration) rememberRows(cache, key, rows);
    return rows;
  }).finally(() => {
    if (inflight.get(key) === job) inflight.delete(key);
  });
  inflight.set(key, job);
  return job;
}

async function userActions(userId: string, fields: string) {
  return readPages((from, to) =>
    supabase.from("claim_game_value_actions").select(fields).eq("user_id", userId).order("entry_id").range(from, to),
  );
}

export async function listValueReports(userId: string) {
  const reports = await supabase.from("claim_game_value_reports").select("*").order("updated_at", { ascending: false }).limit(50);
  if (reports.error) {
    if (schemaMissing(reports.error)) return [];
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  const rows = (reports.data ?? []) as Row[];
  if (!rows.length) return [];
  const ids = rows.map((row) => String(row.id));
  const cacheKey = ids.slice().sort().join(",");
  let entryRows: Row[];
  try {
    entryRows = await cachedOrLoad(reportEntryCache, reportInflight, cacheKey, async () => {
      const loaded: Row[] = [];
      for (let index = 0; index < ids.length; index += IN_BATCH) {
        const chunk = ids.slice(index, index + IN_BATCH);
        const entries = await readPages((from, to) =>
          supabase.from("claim_game_value_entries").select("id,report_id").in("report_id", chunk).order("id").range(from, to),
        );
        if (entries.error) {
          if (schemaMissing(entries.error)) throw new ClaimGameUnavailable("missing");
          throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
        }
        loaded.push(...entries.rows);
      }
      return loaded;
    });
  } catch (error) {
    if (error instanceof ClaimGameUnavailable && error.message === "missing") return rows.map((row) => reportView(row, emptyReview()));
    throw error;
  }
  const entryIds = new Set(entryRows.map((row) => String(row.id)));
  const actions = entryIds.size ? await userActions(userId, "entry_id,review_status") : { rows: [] as Row[], error: null };
  if (actions.error && !schemaMissing(actions.error)) throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  const statusByEntry = new Map(
    actions.rows.filter((row) => entryIds.has(String(row.entry_id))).map((row) => [String(row.entry_id), String(row.review_status)]),
  );
  const reportOfEntry = new Map(entryRows.map((row) => [String(row.id), String(row.report_id)]));
  return rows.map((row) => {
    const review = emptyReview();
    for (const [entryId, reportId] of reportOfEntry) {
      if (reportId !== String(row.id)) continue;
      const status = statusByEntry.get(entryId) ?? "new";
      if (status === "new" || status === "shortlisted" || status === "watching" || status === "claimed" || status === "dismissed") review[status] += 1;
    }
    return reportView(row, review);
  });
}

export function valueFromRow(row: Row): ClaimValue {
  const dam = asObject(row.first_dam);
  const sales = asObject(row.sales_history);
  const layoff = asObject(row.layoff);
  const vets = asObject(row.vets_list);
  const stay = asObject(row.stayblz);
  const flags = strings(row.risk_flags, 12);
  const ownText = text(row.own_black_type_text, 4000);
  const damText = text(dam.dam_black_type_text, 4000);
  const blackParts = [
    ownText,
    damText ? `${dam.dam_name ? `First dam (${dam.dam_name})` : "First dam"}: ${damText}` : null,
  ].filter((part): part is string => !!part);
  const riskParts = [
    ...flags,
    text(layoff.last_start_line, 500),
    layoff.method === "not_checked" ? "Layoff: not_checked" : null,
    vets.checked === false ? text(vets.status_note, 2000) : null,
  ].filter((part): part is string => !!part);
  const code = row.formfav_code === "gallops" || row.formfav_code === "harness" ? row.formfav_code : null;
  return {
    tier: String(row.tier),
    standout: row.standout === true,
    standoutRank: whole(row.standout_rank),
    sortIndex: whole(row.sort_index) ?? 0,
    breedingFutureCategory: text(row.breeding_future_category, 40),
    sex: text(row.sex, 40),
    sexLine: text(row.sex_line, 300),
    isGelding: typeof row.is_gelding === "boolean" ? row.is_gelding : null,
    age: whole(row.age),
    race: {
      track: text(row.track_name, 120),
      trackSlug: text(row.track_slug, 120),
      date: dayOf(row.race_date),
      raceNumber: whole(row.race_number),
      program: text(row.program, 20),
      postTime: text(row.post_time, 80),
      postTimeLocal: text(row.post_time_local, 80),
      distanceSurface: text(row.distance_surface, 160),
      conditions: text(row.race_conditions, 500),
      restrictions: text(row.restrictions, 300),
      claimingPrice: money(row.claiming_price) ?? 0,
      purse: text(row.purse_text, 40),
      purseAmount: money(row.purse_amount),
      optionalClaiming: row.is_optional_claiming === true,
      optionalClaimNote: flags.find((flag) => OPTIONAL_FLAG.test(flag)) ?? null,
      alsoEligible: row.also_eligible === true,
      scratched: row.scratched === true,
      scratchNote: text(row.scratch_note, 200),
      trainer: text(row.trainer, 160),
      jockey: text(row.jockey, 160),
      entriesSource: https(row.entries_source),
    },
    pedigree: {
      sire: text(row.sire, 120),
      dam: text(row.dam, 120),
      damSire: text(row.dam_sire, 120),
      line: text(row.pedigree_line, 400),
      status: text(row.pedigree_status, 300),
      source: text(row.pedigree_source, 500),
    },
    ownBlackType: {
      confirmed: typeof row.own_black_type_confirmed === "boolean" ? row.own_black_type_confirmed : null,
      text: ownText,
      source: text(row.own_black_type_source, 500),
    },
    firstDam: {
      damName: text(dam.dam_name, 120),
      damPqUrl: https(dam.dam_pq_url),
      damYear: text(dam.dam_year, 20),
      damRecord: text(dam.dam_record, 200),
      damEarningsUsd: money(dam.dam_earnings_usd),
      damBlackTypeConfirmed: typeof dam.dam_black_type_confirmed === "boolean" ? dam.dam_black_type_confirmed : null,
      damBlackTypeText: damText,
      damProduceNote: text(dam.dam_produce_note, 2000),
      damSalesPq: text(dam.dam_sales_pq, 200),
      catalogDamNotes: text(dam.catalog_dam_notes, 2000),
      checked: typeof dam.checked === "boolean" ? dam.checked : null,
      sources: strings(dam.sources, 8),
      lastCheckedMt: text(dam.last_checked_mt, 80),
    },
    record: text(row.record_text, 200),
    earningsUsd: money(row.earnings_usd),
    earningsToTag: ratioNumber(row.earnings_to_tag),
    salesHistory: {
      salesPq: text(sales.sales_pq ?? sales.salesPq, 200),
      catalogSales: formatCatalogSale(sales.catalog_sales ?? sales.catalogSales) ?? text(sales.catalog_sales ?? sales.catalogSales, 2000),
      catalogSale: formatSalesHistory(sales)?.catalogSale ?? null,
      maxSalePriceUsd: maxClaimSaleUsd({
        maxSalePriceUsd: sales.max_sale_price_usd ?? sales.maxSalePriceUsd,
        salesPq: sales.sales_pq ?? sales.salesPq,
        catalogSales: formatCatalogSale(sales.catalog_sales ?? sales.catalogSales) ?? sales.catalog_sales ?? sales.catalogSales,
        whyValue: row.why_value,
      }),
      sources: strings(sales.sources, 8),
      lastCheckedMt: text(sales.last_checked_mt, 80),
    },
    saleToTag: ratioNumber(row.sale_to_tag),
    whyValue: text(row.why_value, 2000),
    valueScore: whole(row.value_score),
    riskFlags: flags,
    reEntered: row.re_entered === true,
    reEnteredNote: text(row.re_entered_note, 500),
    layoff: {
      checked: typeof layoff.checked === "boolean" ? layoff.checked : null,
      method: text(layoff.method, 200),
      thresholdDays: whole(layoff.threshold_days),
      lastStartDate: day(layoff.last_start_date),
      daysSinceLastStart: whole(layoff.days_since_last_start),
      isLongLayoff: typeof layoff.is_long_layoff === "boolean" ? layoff.is_long_layoff : null,
      lastStartLine: text(layoff.last_start_line, 500),
      stayblzRacedWithin30d: typeof layoff.stayblz_raced_within_30d === "boolean" ? layoff.stayblz_raced_within_30d : null,
      sources: strings(layoff.sources, 8),
      lastCheckedMt: text(layoff.last_checked_mt, 80),
      daysSinceLastStartForEntry: whole(layoff.days_since_last_start_for_entry),
      isLongLayoffForEntry: typeof layoff.is_long_layoff_for_entry === "boolean" ? layoff.is_long_layoff_for_entry : null,
    },
    vetsList: {
      checked: typeof vets.checked === "boolean" ? vets.checked : null,
      onList: typeof vets.on_list === "boolean" ? vets.on_list : null,
      statusNote: text(vets.status_note, 2000),
      sources: strings(vets.sources, 8),
    },
    notChecked: strings(row.not_checked, 8),
    notCheckedNotes: strings(row.not_checked_notes, 8),
    sources: asObject(row.sources),
    stayblzProfileUrl: https(row.stayblz_profile_url),
    stayblz: {
      profileUrl: https(stay.profile_url),
      shareUrl: https(stay.share_url),
      profilePath: text(stay.profile_path, 500),
      name: text(stay.stayblz_name, 200),
      trainer: text(stay.stayblz_trainer, 160),
      matchedTrainer: typeof stay.matched_trainer === "boolean" ? stay.matched_trainer : null,
      trainerMatchType: text(stay.trainer_match_type, 40),
      hasRaceData: typeof stay.has_stayblz_race_data === "boolean" ? stay.has_stayblz_race_data : null,
      startsWindow: text(stay.stayblz_starts_window, 40),
      startsInWindow: whole(stay.stayblz_starts_in_window),
      profileHasValueLogic: typeof stay.profile_has_value_logic === "boolean" ? stay.profile_has_value_logic : null,
      profileDataGapNote: text(stay.profile_data_gap_note, 500),
      source: https(stay.source),
      lastCheckedMt: text(stay.last_checked_mt, 80),
    },
    equibaseStatus: text(row.equibase_status, 80),
    hrnUrl: https(row.hrn_url),
    formfavCode: code,
    blackTypeNotes: blackParts.length ? blackParts.join("\n") : null,
    riskNotes: cleanWatchOuts(riskParts.length ? riskParts.join("\n") : null, 400),
  };
}

function boardText(value: string | null, max: number) {
  if (!value) return null;
  return value.length <= max ? value : value.slice(0, max);
}

/** Board rows keep the fields the Claim Game page reads, without the stored import blob or unused source lists. */
export function boardValueFromRow(row: Row): ClaimValue {
  const value = valueFromRow(row);
  const dam = value.firstDam;
  return {
    ...value,
    sexLine: boardText(value.sexLine, 120),
    ownBlackType: { ...value.ownBlackType, text: boardText(value.ownBlackType.text, 180), source: null },
    firstDam: {
      damName: dam.damName ?? null,
      damBlackTypeConfirmed: dam.damBlackTypeConfirmed ?? null,
      damBlackTypeText: boardText(dam.damBlackTypeText ?? null, 180),
      damEarningsUsd: dam.damEarningsUsd ?? null,
      checked: dam.checked ?? null,
    },
    whyValue: boardText(value.whyValue, 180),
    blackTypeNotes: boardText(value.blackTypeNotes, 220),
    riskNotes: cleanWatchOuts(value.riskNotes, 160),
    notCheckedNotes: value.notCheckedNotes.slice(0, 4).map((note) => boardText(note, 160) ?? note),
    salesHistory: formatSalesHistory(value.salesHistory) ?? {
      salesPq: value.salesHistory.salesPq ?? null,
      catalogSales: value.salesHistory.catalogSales ?? null,
      maxSalePriceUsd: value.salesHistory.maxSalePriceUsd ?? null,
    },
    layoff: {
      checked: value.layoff.checked ?? null,
      method: value.layoff.method ?? null,
      thresholdDays: value.layoff.thresholdDays ?? null,
      daysSinceLastStart: value.layoff.daysSinceLastStart ?? null,
      isLongLayoff: value.layoff.isLongLayoff ?? null,
      daysSinceLastStartForEntry: value.layoff.daysSinceLastStartForEntry ?? null,
      isLongLayoffForEntry: value.layoff.isLongLayoffForEntry ?? null,
    },
    vetsList: {
      checked: value.vetsList.checked,
      onList: value.vetsList.onList,
      statusNote: boardText(value.vetsList.statusNote, 180),
      sources: [],
    },
    sources: {},
    stayblz: {
      profileUrl: value.stayblz.profileUrl ?? null,
      profilePath: value.stayblz.profilePath ?? null,
    },
  };
}

function careerNameKey(name: unknown) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function careerLookupKeys(name: unknown) {
  const raw = String(name ?? "");
  return [...new Set([
    careerNameKey(raw),
    careerNameKey(raw.replace(/['’.]/g, "")),
    careerNameKey(raw.replace(/\s*\([^)]*\)\s*/g, " ")),
  ].filter((key) => key.length >= 2))];
}

function salesFactsPresent(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const sales = value as Row;
  return !!(
    text(sales.sales_pq ?? sales.salesPq, 200)
    || text(sales.catalog_sales ?? sales.catalogSales, 2000)
    || money(sales.max_sale_price_usd ?? sales.maxSalePriceUsd) != null
  );
}

function hasCareerFacts(row: Row) {
  const dam = asObject(row.first_dam);
  return salesFactsPresent(row.sales_history)
    || money(row.earnings_usd) != null
    || !!text(row.why_value, 2000)
    || !!text(row.record_text, 200)
    || !!text(row.sire, 120)
    || !!text(row.dam, 120)
    || !!text(row.pedigree_line, 400)
    || !!text(row.own_black_type_text, 4000)
    || !!text(dam.dam_black_type_text, 4000);
}

/** Newest historical value-report row per horse name, looking back 90 days. */
export function indexCareerFacts(rows: Row[]) {
  const indexed = new Map<string, Row>();
  const ordered = [...rows].sort((left, right) => {
    const date = String(right.race_date ?? "").localeCompare(String(left.race_date ?? ""));
    return date || String(right.id ?? "").localeCompare(String(left.id ?? ""));
  });
  for (const row of ordered) {
    if (!hasCareerFacts(row)) continue;
    const keys = [...careerLookupKeys(row.name_key), ...careerLookupKeys(row.horse_name)];
    for (const key of keys) {
      if (!indexed.has(key)) indexed.set(key, row);
    }
  }
  return indexed;
}

export function careerFactFor(index: Map<string, Row>, horseName: string) {
  for (const key of careerLookupKeys(horseName)) {
    const row = index.get(key);
    if (row) return row;
  }
  return null;
}

async function loadCareerRows(today: string, reportOnly: boolean, reportId: string | null) {
  const since = addDays(today, -CAREER_LOOKBACK_DAYS);
  const cacheKey = `career|${today}|${reportOnly && reportId ? reportId : ""}`;
  try {
    return await cachedOrLoad(careerCache, careerInflight, cacheKey, async () => {
      let lastError: { code?: string; message?: string } | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const entries = await readPages((from, to) => {
          let query = supabase
            .from("claim_game_value_entries")
            .select(BOARD_COLUMNS)
            .gte("race_date", since)
            .lt("race_date", today)
            .order("race_date", { ascending: false })
            .order("id")
            .range(from, to);
          if (reportOnly && reportId) query = query.eq("report_id", reportId);
          return query;
        });
        if (!entries.error) return entries.rows;
        lastError = entries.error;
        if (schemaMissing(entries.error)) throw new ClaimGameUnavailable("missing");
      }
      if (lastError && schemaMissing(lastError)) throw new ClaimGameUnavailable("missing");
      throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
    });
  } catch (error) {
    if (error instanceof ClaimGameUnavailable && error.message === "missing") return [] as Row[];
    throw error;
  }
}

/** Historical value-report rows used to fill upcoming horses. A failed read returns [] so the board still builds. */
export async function loadRecentCareerRows(today: string) {
  try {
    return await loadCareerRows(today, false, null);
  } catch {
    return [] as Row[];
  }
}

export async function loadValueWindow(today: string, through: string, reportId: string | null, userId: string) {
  let reportOnly = false;
  if (reportId) {
    const report = await supabase.from("claim_game_value_reports").select("id").eq("id", reportId).maybeSingle();
    if (report.error) {
      if (!schemaMissing(report.error)) throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
      return { rows: [] as Row[], careerRows: [] as Row[], actions: new Map<string, Row>(), reportOnly: false, missing: true };
    }
    reportOnly = !!report.data;
  }
  const cacheKey = `${today}|${through}|${reportOnly && reportId ? reportId : ""}`;
  let rows: Row[];
  let careerRows: Row[] = [];
  try {
    const [current, career] = await Promise.all([
      cachedOrLoad(windowCache, windowInflight, cacheKey, async () => {
        const entries = await readPages((from, to) => {
          let query = supabase
            .from("claim_game_value_entries")
            .select(BOARD_COLUMNS)
            .gte("race_date", today)
            .lte("race_date", through)
            .order("sort_index")
            .order("id")
            .range(from, to);
          if (reportOnly && reportId) query = query.eq("report_id", reportId);
          return query;
        });
        if (entries.error) {
          if (schemaMissing(entries.error)) throw new ClaimGameUnavailable("missing");
          throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
        }
        return entries.rows;
      }),
      // Report-only boards list that report's upcoming rows, which already carry career facts.
      // A career-row miss must not fail the upcoming board; restore and the next rebuild retry.
      reportOnly ? Promise.resolve([] as Row[]) : loadRecentCareerRows(today),
    ]);
    rows = current;
    careerRows = career;
  } catch (error) {
    if (error instanceof ClaimGameUnavailable && error.message === "missing") {
      return { rows: [] as Row[], careerRows: [] as Row[], actions: new Map<string, Row>(), reportOnly: false, missing: true };
    }
    throw error;
  }
  const ids = new Set(rows.map((row) => String(row.id)));
  const actions = ids.size && userId ? await userActions(userId, "*") : { rows: [] as Row[], error: null };
  if (actions.error) {
    if (schemaMissing(actions.error)) return { rows, careerRows, actions: new Map<string, Row>(), reportOnly, missing: false };
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return {
    rows,
    careerRows,
    actions: new Map(actions.rows.filter((row) => ids.has(String(row.entry_id))).map((row) => [String(row.entry_id), row])),
    reportOnly,
    missing: false,
  };
}

export async function loadBoardActions(userId: string) {
  const actions = await userActions(userId, "entry_id,review_status,manager_notes");
  if (actions.error) {
    if (schemaMissing(actions.error)) return new Map<string, Row>();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return new Map(actions.rows.map((row) => [String(row.entry_id), row]));
}

export async function findValueEntry(id: string) {
  const key = String(id ?? "").trim();
  if (!key) return { missing: false as const, row: null };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    const existing = await supabase.from("claim_game_value_entries").select("id,race_date,entry_key,horse_name").eq("id", key).maybeSingle();
    if (existing.error) {
      if (schemaMissing(existing.error)) return { missing: true as const };
      throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
    }
    if (existing.data) return { missing: false as const, row: existing.data as Row };
  }
  const byKey = await supabase.from("claim_game_value_entries").select("id,race_date,entry_key,horse_name").eq("entry_key", key).maybeSingle();
  if (byKey.error) {
    if (schemaMissing(byKey.error)) return { missing: true as const };
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return { missing: false as const, row: (byKey.data as Row | null) ?? null };
}

export async function findValueEntryForMember(userId: string, id: string) {
  const found = await findValueEntry(id);
  if (found.missing || found.row) return found;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    const watch = await supabase.from("claim_game_watchlist").select("horse_key").eq("user_id", userId).eq("id", id).maybeSingle();
    if (watch.error) {
      if (schemaMissing(watch.error)) return { missing: true as const };
      throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
    }
    const horseKey = watch.data && typeof (watch.data as Row).horse_key === "string" ? String((watch.data as Row).horse_key) : "";
    if (horseKey) return findValueEntry(horseKey);
  }
  const byHorse = await supabase.from("claim_game_watchlist").select("horse_key").eq("user_id", userId).eq("horse_key", id).maybeSingle();
  if (byHorse.error) {
    if (schemaMissing(byHorse.error)) return { missing: true as const };
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  const watchedKey = byHorse.data && typeof (byHorse.data as Row).horse_key === "string" ? String((byHorse.data as Row).horse_key) : "";
  if (watchedKey) return findValueEntry(watchedKey);
  return found;
}

export async function entryKeyForWatch(entryId: string) {
  const found = await findValueEntry(entryId);
  if (found.missing || !found.row) return null;
  return String(found.row.entry_key);
}

export async function patchValueAction(userId: string, id: string, body: Row) {
  const found = await findValueEntryForMember(userId, id);
  if (found.missing || !found.row) return null;
  const entryId = String(found.row.id);
  const raceDate = dayOf(found.row.race_date);
  if (!raceDate || isHistoricalRace(raceDate)) {
    return { error: "Claim Game is for upcoming races. Historical races are not charged and cannot be saved.", code: "historical_race" as const };
  }
  const sent = body.status ?? body.reviewStatus ?? body.review_status;
  const notesSent = body.managerNotes !== undefined || body.manager_notes !== undefined || body.barnNotes !== undefined;
  if (sent == null && !notesSent) return { error: "Choose what to update.", code: "brief_update_empty" as const };
  const fields: Row = { user_id: userId, entry_id: entryId, updated_at: new Date().toISOString() };
  if (sent != null) {
    const { normalizeReviewStatus } = await import("./claimGame.js");
    const status = normalizeReviewStatus(sent);
    if (!status || !(REVIEW as readonly string[]).includes(status)) {
      return { error: "That review status isn't one Claim Game uses.", code: "review_status_invalid" as const };
    }
    fields.review_status = status;
  }
  if (notesSent) fields.manager_notes = text(body.managerNotes ?? body.manager_notes ?? body.barnNotes, 4000);
  const existing = await supabase.from("claim_game_value_actions").select("*").eq("user_id", userId).eq("entry_id", entryId).maybeSingle();
  if (existing.error) {
    if (schemaMissing(existing.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  if (!fields.review_status) fields.review_status = (existing.data as Row | null)?.review_status ?? "new";
  if (!notesSent && existing.data) fields.manager_notes = (existing.data as Row).manager_notes ?? null;
  const saved = await supabase.from("claim_game_value_actions").upsert(fields, { onConflict: "user_id,entry_id" }).select("*").single();
  if (saved.error || !saved.data) {
    if (schemaMissing(saved.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("That status couldn't be saved. Try again.");
  }
  const row = saved.data as Row;
  const { forgetClaimMemberOverlay } = await import("./claimGame.js");
  forgetClaimMemberOverlay(userId);
  return {
    brief: {
      id: entryId,
      reviewStatus: row.review_status,
      status: row.review_status,
      managerNotes: row.manager_notes ?? null,
      horseName: found.row.horse_name,
      raceDate,
    },
  };
}
