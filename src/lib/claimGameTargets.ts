/**
 * My Targets horse snapshot. Watchlist rows stay the saved membership.
 * Reads fill the card from stored board, value, FormFav, and runner facts.
 * No live scrape, and no per-horse query loop.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import {
  claimHorseKey,
  claimingLabelFor,
  peekClaimBoardEntries,
  watchView,
  type BoardEntry,
} from "./claimGame";
import { boardValueFromRow } from "./claimGameValue";
import { buildClaimPick } from "./claimPicks";
import { applyStoredBlackType, readHorseBlackType } from "./claimGameBlackType";
import { foldHorse, horseNameKey, storedRunnerFacts, type StoredRunnerFacts } from "./entriesEnrich";
import { formfavShareId } from "./horseShare";
import { horseSexAgeLabel, horseSexLabel } from "./claimGamePolish";
import { firstDamLine, formatSalesHistory, salesHistoryTextFor, slimTargetItem } from "./claimGameFormat";
import { shownTrackName } from "./trackNames";

type Row = Record<string, any>;

const VALUE_COLUMNS = [
  "id",
  "entry_key",
  "horse_name",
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
  "claiming_price",
  "purse_amount",
  "is_optional_claiming",
  "trainer",
  "jockey",
  "sire",
  "dam",
  "dam_sire",
  "pedigree_line",
  "own_black_type_confirmed",
  "own_black_type_text",
  "first_dam",
  "record_text",
  "earnings_usd",
  "earnings_to_tag",
  "sales_history",
  "sale_to_tag",
  "why_value",
  "value_score",
  "risk_flags",
  "stayblz_profile_url",
  "stayblz",
  "equibase_status",
  "formfav_code",
].join(",");

const FORM_ENTRY_COLUMNS = "horse_key,horse_name,race_date,code,slug,race_number,scratched,details,sire,dam,sex,age,program,barrier,jockey_name,trainer_name";
const FORM_CARD_COLUMNS = "code,race_date,slug,race_number,track,start_time,timezone,claiming,race_class,conditions,prize_money,country";

function text(value: unknown, max = 500) {
  if (typeof value !== "string") return null;
  const line = value.trim();
  return line ? line.slice(0, max) : null;
}

function dayOf(value: unknown) {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function whole(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

function claimPrice(value: unknown) {
  const amount = whole(value);
  return amount != null && amount > 0 ? amount : null;
}

function httpsUrl(value: unknown) {
  const line = text(value, 500);
  return line && /^https:\/\//i.test(line) ? line : null;
}

function looksLikeUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function nameKey(name: string) {
  return horseNameKey(name) || foldHorse(name);
}

function trackKey(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function chunks<T>(items: T[], size: number) {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

async function readIn(table: string, columns: string, field: string, values: string[]) {
  const unique = [...new Set(values.filter(Boolean))];
  if (!unique.length) return [] as Row[];
  const rows: Row[] = [];
  for (const group of chunks(unique, 100)) {
    const { data, error } = await supabase.from(table).select(columns).in(field, group).limit(2000);
    if (error) {
      if (schemaMissing(error)) return rows;
      continue;
    }
    rows.push(...((data ?? []) as Row[]));
  }
  return rows;
}

/** Stayblz profile path from a stored URL or path. Other hosts are left off. */
export function stayblzProfilePath(value: unknown) {
  const raw = text(value, 800);
  if (!raw) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return raw.startsWith("/h/") || raw.startsWith("/p/") || raw.startsWith("/community/horses/") || raw.startsWith("/racing/horses/")
      ? raw.split("?")[0]
      : null;
  }
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\./, "");
    if (host !== "stayblz-app.com") return null;
    const path = url.pathname;
    return path.startsWith("/h/") || path.startsWith("/p/") || path.startsWith("/community/horses/") || path.startsWith("/racing/horses/")
      ? path
      : null;
  } catch {
    return null;
  }
}

export function computedStayblzProfilePath(input: {
  horseName: string;
  formfavCode?: "gallops" | "harness" | null;
  trainer?: string | null;
}) {
  const name = text(input.horseName, 80);
  if (!name) return null;
  const code = input.formfavCode === "harness" ? "harness" : "gallops";
  const id = formfavShareId({
    code,
    name,
    trainer: text(input.trainer, 80) ?? "",
  });
  return `/h/${encodeURIComponent(id)}`;
}

export function resolveStayblzProfileUrl(input: {
  stored?: unknown;
  stayblz?: Row | null;
  horseName: string;
  formfavCode?: "gallops" | "harness" | null;
  trainer?: string | null;
}) {
  const stay = input.stayblz && typeof input.stayblz === "object" ? input.stayblz : null;
  return (
    stayblzProfilePath(input.stored) ??
    stayblzProfilePath(stay?.profilePath ?? stay?.profile_path) ??
    stayblzProfilePath(stay?.profileUrl ?? stay?.profile_url) ??
    computedStayblzProfilePath({
      horseName: input.horseName,
      formfavCode: input.formfavCode,
      trainer: input.trainer,
    })
  );
}

function pedigreeLine(sire: string | null, dam: string | null, damSire: string | null, fallback?: string | null) {
  if (sire && dam && damSire) return `${sire} × ${dam}, by ${damSire}`;
  if (sire && dam) return `${sire} × ${dam}`;
  return fallback ?? null;
}

function salesText(sales: Row | null) {
  return salesHistoryTextFor(sales);
}

function salesObject(raw: unknown) {
  return formatSalesHistory(raw) ?? {
    salesPq: null,
    catalogSales: null,
    catalogSale: null,
    maxSalePriceUsd: null,
  };
}

function blankEntry(item: Row): BoardEntry {
  const price = claimPrice(item.claimingPrice);
  return {
    horseKey: String(item.horseKey ?? item.id ?? ""),
    horseName: String(item.horseName ?? ""),
    sire: text(item.sire, 120),
    dam: text(item.dam, 120),
    damSire: text(item.damSire, 120),
    sex: null,
    sexLabel: null,
    sexAgeLabel: null,
    age: null,
    trackName: text(item.trackName, 120),
    trackSlug: null,
    raceNumber: whole(item.raceNumber),
    raceDate: dayOf(item.raceDate) ?? "",
    postTime: null,
    claimingPrice: price,
    isClaiming: price != null,
    programNumber: null,
    postPosition: null,
    owner: null,
    morningLine: null,
    distance: null,
    surface: null,
    raceType: null,
    purse: null,
    raceConditions: null,
    isOptionalClaiming: false,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: ["sales", "vet"],
    watchlistItem: item,
    claimingLabel: price != null ? claimingLabelFor(price, false, false) : "",
    summaryNotes: null,
    crossNotes: text(item.crossNote, 2000),
    scoutAgentName: null,
    scoutBriefId: text(item.scoutBriefId, 80),
    reportId: null,
    reviewStatus: text(item.reviewStatus, 40),
    equibaseUrl: httpsUrl(item.equibaseUrl),
    source: "formfav",
    id: text(item.valueEntryId, 80) ?? text(item.entryId, 80),
    pedigree: null,
    postTimeLocal: null,
    postTimeZone: null,
    optionalClaimNote: null,
    salesChecked: item.salesChecked === true,
    vetChecked: item.vetChecked === true,
    status: text(item.status, 40),
    managerNotes: null,
    blackTypeNotes: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    firstDamText: null,
    classDrop: false,
    breedingUpside: false,
    hotScore: 0,
    matchReasons: [],
    broodmareSire: text(item.damSire, 120),
    sireBookNotes: null,
    riskNotes: null,
    trainer: null,
    jockey: null,
    stayblzProfileUrl: null,
    formfavCode: null,
    valueEntryId: text(item.valueEntryId, 80),
    publishedBriefId: null,
    value: null,
    scoutBrief: null,
  };
}

function applyFacts(entry: BoardEntry, facts: StoredRunnerFacts | undefined) {
  if (!facts) return;
  if (!entry.sex && facts.sex) entry.sex = facts.sex;
  if (entry.age == null && facts.age != null) entry.age = facts.age;
  if (!entry.sire && facts.sire) entry.sire = facts.sire;
  if (!entry.dam && facts.dam) entry.dam = facts.dam;
  if (!entry.damSire && facts.damSire) entry.damSire = facts.damSire;
  if (!entry.ownBlackType && facts.ownBlackType) entry.ownBlackType = true;
  if (!entry.ownBlackTypeText && facts.ownBlackTypeText) entry.ownBlackTypeText = facts.ownBlackTypeText;
  if (!entry.damBlackType && facts.damBlackType) entry.damBlackType = true;
  if (!entry.damBlackTypeText && facts.damBlackTypeText) entry.damBlackTypeText = facts.damBlackTypeText;
}

function applyValue(entry: BoardEntry, row: Row) {
  const value = boardValueFromRow(row);
  entry.value = value;
  entry.valueEntryId = String(row.id);
  entry.id = String(row.id);
  entry.scoutBriefId = String(row.id);
  if (!entry.sire) entry.sire = value.pedigree.sire;
  if (!entry.dam) entry.dam = value.pedigree.dam;
  if (!entry.damSire) entry.damSire = value.pedigree.damSire;
  if (!entry.pedigree) entry.pedigree = value.pedigree.line;
  if (!entry.sex) entry.sex = value.sex;
  if (entry.age == null) entry.age = value.age;
  if (!entry.trackName) entry.trackName = shownTrackName(value.race.track, value.race.trackSlug);
  if (!entry.trackSlug) entry.trackSlug = value.race.trackSlug;
  if (!entry.raceNumber && value.race.raceNumber != null) entry.raceNumber = value.race.raceNumber;
  if (!entry.postTime) entry.postTime = value.race.postTime;
  if (!entry.postTimeLocal) entry.postTimeLocal = value.race.postTimeLocal;
  if (entry.purse == null) entry.purse = value.race.purseAmount;
  if (!entry.raceConditions) entry.raceConditions = value.race.conditions;
  if (!entry.trainer) entry.trainer = value.race.trainer;
  if (!entry.jockey) entry.jockey = value.race.jockey;
  if (entry.claimingPrice == null) entry.claimingPrice = claimPrice(value.race.claimingPrice);
  if (!entry.stayblzProfileUrl) entry.stayblzProfileUrl = value.stayblzProfileUrl;
  if (!entry.formfavCode) entry.formfavCode = value.formfavCode;
  if (!entry.summaryNotes) entry.summaryNotes = value.whyValue;
  if (value.ownBlackType.confirmed || value.ownBlackType.text) {
    entry.ownBlackType = true;
    if (!entry.ownBlackTypeText) entry.ownBlackTypeText = value.ownBlackType.text;
  }
  if (value.firstDam.damBlackTypeConfirmed || value.firstDam.damBlackTypeText) {
    entry.damBlackType = true;
    if (!entry.damBlackTypeText) entry.damBlackTypeText = value.firstDam.damBlackTypeText;
  }
  entry.firstDamText = entry.damBlackTypeText ?? value.firstDam.damBlackTypeText;
  if (value.race.optionalClaiming) entry.isOptionalClaiming = true;
}

function applyForm(entry: BoardEntry, row: Row, card: Row | null) {
  if (!entry.sire) entry.sire = text(row.sire, 120);
  if (!entry.dam) entry.dam = text(row.dam, 120);
  const details = row.details && typeof row.details === "object" ? (row.details as Row) : {};
  if (!entry.damSire) entry.damSire = text(details.damSire ?? details.dam_sire ?? details.damsire, 120);
  if (!entry.sex) entry.sex = text(row.sex, 40);
  const age = whole(row.age);
  if (entry.age == null && age != null && age >= 1 && age <= 30) entry.age = age;
  if (!entry.trainer) entry.trainer = text(row.trainer_name ?? details.trainer ?? details.trainerName, 160);
  if (!entry.jockey) entry.jockey = text(row.jockey_name ?? details.jockey ?? details.jockeyName, 160);
  if (!entry.equibaseUrl) entry.equibaseUrl = httpsUrl(details.equibaseUrl ?? details.equibase_url ?? details.equibase);
  if (!entry.formfavCode) entry.formfavCode = row.code === "harness" ? "harness" : row.code === "gallops" ? "gallops" : null;
  if (!entry.trackSlug) entry.trackSlug = text(row.slug, 100);
  if (!entry.trackName) entry.trackName = shownTrackName(text(card?.track, 120), entry.trackSlug);
  if (!entry.raceNumber) entry.raceNumber = whole(row.race_number);
  if (!entry.postTime) entry.postTime = text(card?.start_time, 40);
  if (!entry.postTimeZone) entry.postTimeZone = text(card?.timezone, 64);
  if (!entry.raceConditions) entry.raceConditions = text(card?.conditions, 500) ?? text(card?.race_class, 300);
  if (entry.claimingPrice == null) entry.claimingPrice = claimPrice(card?.claiming);
}

function matchBoard(item: Row, board: BoardEntry[]) {
  const key = String(item.horseKey ?? "");
  const valueId = String(item.valueEntryId ?? "");
  const name = nameKey(String(item.horseName ?? ""));
  const date = dayOf(item.raceDate);
  const track = trackKey(item.trackName);
  return (
    board.find((entry) => key && (entry.horseKey === key || entry.valueEntryId === key || entry.id === key)) ??
    board.find((entry) => valueId && (entry.valueEntryId === valueId || entry.id === valueId)) ??
    board.find((entry) => nameKey(entry.horseName) === name && (!date || entry.raceDate === date) && (!track || trackKey(entry.trackName) === track || trackKey(entry.trackSlug) === track)) ??
    board.find((entry) => nameKey(entry.horseName) === name && (!date || entry.raceDate === date)) ??
    null
  );
}

function matchValue(item: Row, rows: Row[]) {
  const key = String(item.horseKey ?? "");
  const valueId = String(item.valueEntryId ?? item.entryId ?? "");
  const name = nameKey(String(item.horseName ?? ""));
  const date = dayOf(item.raceDate);
  const track = trackKey(item.trackName);
  return (
    rows.find((row) => key && (String(row.entry_key) === key || String(row.id) === key)) ??
    rows.find((row) => valueId && String(row.id) === valueId) ??
    rows.find((row) => nameKey(String(row.horse_name ?? "")) === name && dayOf(row.race_date) === date && (!track || trackKey(row.track_name) === track || trackKey(row.track_slug) === track)) ??
    rows.find((row) => nameKey(String(row.horse_name ?? "")) === name && dayOf(row.race_date) === date) ??
    null
  );
}

function matchForm(item: Row, rows: Row[]) {
  const name = nameKey(String(item.horseName ?? ""));
  const date = dayOf(item.raceDate);
  const race = whole(item.raceNumber);
  return (
    rows.find((row) => nameKey(String(row.horse_name ?? "")) === name && dayOf(row.race_date) === date && (race == null || whole(row.race_number) === race) && row.scratched !== true) ??
    rows.find((row) => nameKey(String(row.horse_name ?? "")) === name && dayOf(row.race_date) === date && row.scratched !== true) ??
    null
  );
}

function snapshotFromEntry(item: Row, entry: BoardEntry) {
  const pick = buildClaimPick(entry, [], 0);
  const sales = entry.value?.salesHistory ?? { salesPq: null, catalogSales: null, maxSalePriceUsd: null };
  const stayblzProfileUrl = resolveStayblzProfileUrl({
    stored: entry.stayblzProfileUrl ?? entry.value?.stayblzProfileUrl,
    stayblz: (entry.value?.stayblz ?? null) as Row | null,
    horseName: entry.horseName,
    formfavCode: entry.formfavCode ?? entry.value?.formfavCode ?? null,
    trainer: entry.trainer,
  });
  const sire = entry.sire ?? entry.value?.pedigree.sire ?? text(item.sire, 120);
  const dam = entry.dam ?? entry.value?.pedigree.dam ?? text(item.dam, 120);
  const damSire = entry.damSire ?? entry.value?.pedigree.damSire ?? text(item.damSire, 120);
  const claimingPrice = claimPrice(entry.claimingPrice) ?? claimPrice(item.claimingPrice);
  const sex = entry.sex ?? entry.value?.sex ?? null;
  const age = entry.age ?? entry.value?.age ?? null;
  return {
    stayblzProfileUrl,
    profilePath: stayblzProfileUrl,
    equibaseUrl: pick.equibaseUrl ?? httpsUrl(item.equibaseUrl),
    claimingPrice,
    claimingLabel: pick.claimingLabel || (claimingPrice != null ? claimingLabelFor(claimingPrice, entry.isOptionalClaiming, false) : null),
    sex,
    age,
    sexLabel: horseSexLabel(sex, age),
    sexAgeLabel: horseSexAgeLabel(sex, age),
    sire,
    dam,
    damSire,
    pedigree: pick.pedigree ?? pedigreeLine(sire, dam, damSire, entry.pedigree),
    record: pick.record,
    recordLine: pick.record,
    careerStarts: pick.careerStarts,
    ageAndRunway: pick.ageAndRunway ?? null,
    earningsUsd: entry.value?.earningsUsd ?? null,
    earningsToTag: entry.value?.earningsToTag ?? null,
    salesHistory: sales,
    salesHistoryText: pick.salesHistoryText ?? salesText(sales as Row),
    salePriceUsd: sales.maxSalePriceUsd ?? null,
    saleToTag: entry.value?.saleToTag ?? null,
    trainer: pick.trainer,
    jockey: pick.jockey,
    postTime: pick.postTime,
    postTimeLocal: pick.postTimeLocal,
    postTimeZone: entry.postTimeZone,
    pickScore: pick.pickScore,
    valueScore: entry.value?.valueScore ?? pick.pickScore,
    whyPills: pick.whyPills,
    whySummary: pick.whySummary,
    matchReasons: entry.matchReasons ?? [],
    ownBlackType: entry.ownBlackType === true || !!pick.ownBlackTypeText,
    damBlackType: entry.damBlackType === true || !!pick.firstDamText,
    ownBlackTypeText: pick.ownBlackTypeText,
    damBlackTypeText: pick.firstDamText,
    firstDamText: pick.firstDamText,
    firstDamLine: pick.firstDamLine ?? firstDamLine(pick.firstDamText, dam),
    compsStatus: pick.compsStatus,
    ownStakesWinner: entry.ownStakesWinner ?? null,
    ownStakesPlaced: entry.ownStakesPlaced ?? null,
    damStakesWinner: entry.damStakesWinner ?? null,
    damStakesPlaced: entry.damStakesPlaced ?? null,
    formfavCode: pick.formfavCode,
    valueEntryId: pick.valueEntryId ?? item.valueEntryId ?? null,
    scoutBriefId: pick.scoutBriefId ?? item.scoutBriefId ?? null,
  };
}

async function loadStoredSources(items: Row[]) {
  const keys = items.map((item) => String(item.horseKey ?? "")).filter(Boolean);
  const ids = [...keys.filter(looksLikeUuid), ...items.map((item) => String(item.valueEntryId ?? item.entryId ?? "")).filter(looksLikeUuid)];
  const names = [...new Set(items.map((item) => String(item.horseName ?? "")).filter(Boolean))];
  const dates = [...new Set(items.map((item) => dayOf(item.raceDate)).filter((day): day is string => !!day))];
  const [byKey, byId, byName, formEntries] = await Promise.all([
    readIn("claim_game_value_entries", VALUE_COLUMNS, "entry_key", keys),
    readIn("claim_game_value_entries", VALUE_COLUMNS, "id", ids),
    readIn("claim_game_value_entries", VALUE_COLUMNS, "horse_name", names),
    dates.length ? readIn("formfav_entries", FORM_ENTRY_COLUMNS, "race_date", dates) : Promise.resolve([] as Row[]),
  ]);
  const values = new Map<string, Row>();
  for (const row of [...byKey, ...byId, ...byName]) {
    if (row.id) values.set(String(row.id), row);
  }
  const valueRows = [...values.values()];
  const cards = dates.length ? await readIn("formfav_cards", FORM_CARD_COLUMNS, "race_date", dates) : [];
  const facts = names.length
    ? await storedRunnerFacts(items.map((item) => ({ name: String(item.horseName), sire: text(item.sire, 120), dam: text(item.dam, 120) })))
    : new Map<string, StoredRunnerFacts>();
  const black = names.length ? await readHorseBlackType(names) : new Map();
  return { board: await peekClaimBoardEntries(), valueRows, formEntries, cards, facts, black };
}

function cardFor(form: Row | null, cards: Row[]) {
  if (!form) return null;
  const date = dayOf(form.race_date);
  return cards.find((card) => card.code === form.code && dayOf(card.race_date) === date && card.slug === form.slug && whole(card.race_number) === whole(form.race_number)) ?? null;
}

function assembleEntry(item: Row, sources: Awaited<ReturnType<typeof loadStoredSources>>) {
  const boardHit = matchBoard(item, sources.board);
  const entry = boardHit ? { ...boardHit, watchlistItem: item } : blankEntry(item);
  const value = matchValue(item, sources.valueRows);
  if (value) applyValue(entry, value);
  const form = matchForm(item, sources.formEntries);
  if (form) applyForm(entry, form, cardFor(form, sources.cards));
  applyFacts(entry, sources.facts.get(foldHorse(entry.horseName)) ?? sources.facts.get(nameKey(entry.horseName)));
  if (sources.black !== "missing") {
    const stored = sources.black.get(nameKey(entry.horseName)) ?? sources.black.get(foldHorse(entry.horseName));
    if (stored) applyStoredBlackType(entry, stored);
  }
  if (!entry.sire) entry.sire = text(item.sire, 120);
  if (!entry.dam) entry.dam = text(item.dam, 120);
  if (!entry.damSire) entry.damSire = text(item.damSire, 120);
  if (entry.claimingPrice == null) entry.claimingPrice = claimPrice(item.claimingPrice);
  if (!entry.equibaseUrl) entry.equibaseUrl = httpsUrl(item.equibaseUrl);
  if (!entry.trackName) entry.trackName = text(item.trackName, 120);
  if (!entry.raceNumber) entry.raceNumber = whole(item.raceNumber);
  entry.sexLabel = horseSexLabel(entry.sex, entry.age);
  entry.sexAgeLabel = horseSexAgeLabel(entry.sex, entry.age);
  entry.pedigree = entry.pedigree ?? pedigreeLine(entry.sire, entry.dam, entry.damSire);
  entry.broodmareSire = entry.damSire;
  entry.firstDamText = entry.firstDamText ?? entry.damBlackTypeText ?? null;
  return entry;
}

export async function hydrateTargetItems(items: Row[]) {
  if (!items.length) return [];
  const sources = await loadStoredSources(items);
  return items.map((item) => {
    const entry = assembleEntry(item, sources);
    const snapshot = snapshotFromEntry(item, entry);
    return {
      ...item,
      ...snapshot,
      entryId: snapshot.valueEntryId ?? item.entryId,
      entry: {
        ...entry,
        ...snapshot,
        horseName: item.horseName,
        raceDate: item.raceDate,
        trackName: entry.trackName ?? item.trackName,
        raceNumber: entry.raceNumber ?? item.raceNumber,
      },
    };
  });
}

export async function hydrateTargetItem(item: Row) {
  const [hydrated] = await hydrateTargetItems([item]);
  return hydrated ?? item;
}

export async function persistTargetSnapshot(userId: string, item: Row) {
  const hydrated = await hydrateTargetItem(item);
  const fields: Row = {};
  if (!text(item.sire, 120) && text(hydrated.sire, 120)) fields.sire = text(hydrated.sire, 120);
  if (!text(item.dam, 120) && text(hydrated.dam, 120)) fields.dam = text(hydrated.dam, 120);
  if (!text(item.damSire, 120) && text(hydrated.damSire, 120)) fields.dam_sire = text(hydrated.damSire, 120);
  if (item.claimingPrice == null && claimPrice(hydrated.claimingPrice) != null) fields.claiming_price = claimPrice(hydrated.claimingPrice);
  if (!httpsUrl(item.equibaseUrl) && httpsUrl(hydrated.equibaseUrl)) fields.equibase_url = httpsUrl(hydrated.equibaseUrl);
  if (!Object.keys(fields).length) return hydrated;
  fields.updated_at = new Date().toISOString();
  const saved = await supabase.from("claim_game_watchlist").update(fields).eq("id", item.id).eq("user_id", userId).select("*").maybeSingle();
  if (saved.error || !saved.data) return hydrated;
  return hydrateTargetItem(watchView(saved.data as Row, {
    entryId: hydrated.entryId,
    valueEntryId: hydrated.valueEntryId,
    scoutBriefId: hydrated.scoutBriefId,
    status: item.status,
  }));
}

export async function listHydratedTargets(userId: string, listWatchlist: (userId: string) => Promise<Row[]>) {
  return hydrateTargetItems(await listWatchlist(userId));
}

function missingValue(value: unknown) {
  return value == null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** Keep every field the live My Targets enrichment already filled; add snapshot fields only where it left a gap. */
function fillGaps(live: Row, snapshot: Row): Row {
  const out: Row = { ...live };
  for (const [key, value] of Object.entries(snapshot)) {
    if (missingValue(out[key]) && !missingValue(value)) out[key] = value;
  }
  return out;
}

async function hydrateTargetRows(rows: unknown): Promise<Row[]> {
  const items = Array.isArray(rows) ? (rows as Row[]) : [];
  if (!items.length) return items;
  const hydrated = await hydrateTargetItems(items);
  return items.map((item, index) => {
    const snapshot = (hydrated[index] ?? item) as Row;
    const merged = fillGaps(item, snapshot);
    const liveEntry = item.entry && typeof item.entry === "object" ? (item.entry as Row) : {};
    const snapEntry = snapshot.entry && typeof snapshot.entry === "object" ? (snapshot.entry as Row) : {};
    merged.entry = fillGaps(liveEntry, snapEntry);
    return merged;
  });
}

/** Hydrate the My Targets page from main's listMyTargets without changing its active/past split. */
export async function hydrateTargetsPage<T extends { items?: unknown; pastTargets?: unknown; archivedTargets?: unknown }>(page: T): Promise<T> {
  try {
    const items = await hydrateTargetRows(page.items);
    const pastTargets = Array.isArray(page.pastTargets) ? await hydrateTargetRows(page.pastTargets) : page.pastTargets;
    const archivedTargets = Array.isArray(page.archivedTargets)
      ? (pastTargets === page.pastTargets ? await hydrateTargetRows(page.archivedTargets) : pastTargets)
      : page.archivedTargets;
    const slim = (rows: unknown) => (Array.isArray(rows) ? rows.map((row) => slimTargetItem(row as Row)) : rows);
    return {
      ...page,
      items: slim(items) as T["items"],
      pastTargets: slim(pastTargets) as T["pastTargets"],
      archivedTargets: slim(archivedTargets) as T["archivedTargets"],
    };
  } catch {
    return page;
  }
}

export async function loadTargetDetail(userId: string, id: string, listWatchlist: (userId: string) => Promise<Row[]>) {
  const items = await listWatchlist(userId);
  const item = items.find((row) => String(row.id) === id || String(row.horseKey) === id || String(row.entryId) === id);
  if (!item) return null;
  return hydrateTargetItem(item);
}
