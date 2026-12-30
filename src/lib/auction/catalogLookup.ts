/**
 * Hip index, suggested matches, and a paid or free open of one catalog page.
 * A card is captured only after the accuracy gate accepts the page.
 */
import { supabase } from "../supabase";
import { auctionBreed, auctionNameKey, listedHorse } from "./facts";
import { catalogFetch } from "./http";
import { rankHipMatches, type HipIdentity } from "./hipMatch";
import { prepareCatalogPdf, previewOf } from "./catalogOpen";
import { BLACK_TYPE_NOTE, type IndexFacts } from "./catalogAccuracy";
import { randomUUID } from "node:crypto";
import { catalogChargeCents, catalogPriceCents, catalogPublishableKey, catalogStripe, takeCatalogSlot } from "./catalogPay";
import { CATALOG_PARSER_VERSION } from "./catalogAccuracy";
import { catalogPaywallOn } from "../features";
import { sourceLine, type CatalogSourceLine } from "./catalogMatch";
import { catalogDate, pedigreeFrom, sourceLabel, type BuiltCatalog } from "./catalogBuild";
import type { CatalogSource } from "./catalogPage";
import { breedForHouse, isQhHouse, qhHouseName, qhSlug, qhWebsite } from "./qhHouses";
import { builtQhForRow } from "./qhIndex";
import { dropAuctionSaleReads } from "./saleCache";
import { applyHorseName, loadOwnCatalogPage, serveStoredCatalog } from "./catalogBuilt";
import { horseRole } from "../communityHorses";
import { roleRank } from "../accounts";

export type IndexRow = {
  id: string;
  house: CatalogSource;
  sale_code: string;
  sale_name: string;
  sale_date: string | null;
  hip: string;
  sire: string;
  dam: string;
  sire_key: string;
  dam_key: string;
  foaling_year: number | null;
  sex: string;
  color: string;
  consignor: string;
  catalog_url: string;
  source_url: string;
  fetched_at?: string;
  registered_name?: string;
  name_key?: string;
  breed?: string | null;
};

const INDEX_COLS =
  "id,house,sale_code,sale_name,sale_date,hip,sire,dam,sire_key,dam_key,foaling_year,sex,color,consignor,catalog_url,source_url,fetched_at,breed";
const INDEX_COLS_NAMED = INDEX_COLS + ",registered_name,name_key";

function indexBreed(row: { breed?: string | null; house?: string }): "TB" | "QH" {
  if (row.breed === "QH" || isQhHouse(String(row.house ?? ""))) return "QH";
  return "TB";
}

export type CatalogMatchStatus = "suggested" | "confirmed" | "dismissed";

export type CatalogMatch = {
  hipIndexId: string;
  sale: string;
  saleDate: string | null;
  hip: string;
  sire: string;
  dam: string;
  foalingYear: number | null;
  sex: string;
  officialUrl: string;
  status: CatalogMatchStatus;
  yearMatch: boolean;
};

export type CatalogHorse = {
  kind: "racing" | "owner";
  id: string;
  name: string;
  sire: string;
  dam: string;
  year: number | null;
  breed: "TB" | "QH" | "";
  ownerId: string | null;
};

type SavedMatch = { hip_index_id: string; status: string };

function matchStatus(value: string | undefined): CatalogMatchStatus {
  if (value === "confirmed" || value === "dismissed") return value;
  return "suggested";
}

function matchFromHip(hip: HipIdentity & { yearMatch?: boolean }, status: CatalogMatchStatus): CatalogMatch {
  return {
    hipIndexId: hip.id,
    sale: hip.saleName,
    saleDate: hip.saleDate,
    hip: hip.hip,
    sire: hip.sire,
    dam: hip.dam,
    foalingYear: hip.foalingYear,
    sex: hip.sex,
    officialUrl: hip.catalogUrl,
    status,
    yearMatch: hip.yearMatch === true,
  };
}

async function savedMatches(horseId: string): Promise<SavedMatch[]> {
  const saved = await supabase.from("auction_hip_suggestions").select("hip_index_id,status").eq("horse_id", horseId).limit(50);
  if (saved.error || !saved.data) return [];
  return saved.data as SavedMatch[];
}

async function indexRowsById(ids: string[]): Promise<IndexRow[]> {
  if (!ids.length) return [];
  const named = await supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).in("id", ids).limit(50);
  if (!named.error && named.data) return named.data as unknown as IndexRow[];
  const plain = await supabase.from("auction_hip_index").select(INDEX_COLS).in("id", ids).limit(50);
  if (plain.error || !plain.data) return [];
  return plain.data as IndexRow[];
}

export async function catalogMatchesForHorse(
  horse: { id: string; sire: string; dam: string; year: number | null; breed?: string | null },
  options: { includeDismissed?: boolean } = {},
): Promise<{ suggestions: CatalogMatch[]; dismissed: CatalogMatch[] }> {
  const saved = await savedMatches(horse.id);
  const status = new Map(saved.map((row) => [row.hip_index_id, matchStatus(row.status)]));
  const sire = auctionNameKey(horse.sire);
  const dam = auctionNameKey(horse.dam);
  const want = horse.breed === "QH" || horse.breed === "TB" ? horse.breed : "";
  let rows: IndexRow[] = [];
  if (sire && dam) {
    let query = supabase.from("auction_hip_index").select(INDEX_COLS).eq("sire_key", sire).eq("dam_key", dam).limit(20);
    if (want) query = query.eq("breed", want);
    const found = await query;
    if (!found.error) rows = ((found.data ?? []) as IndexRow[]).filter((row) => !want || indexBreed(row) === want);
  }
  const ranked = rankHipMatches(
    horse,
    rows.map((row) => identity(row)),
  );
  const seen = new Set(ranked.map((hip) => hip.id));
  const extraIds = saved.map((row) => row.hip_index_id).filter((id) => !seen.has(id));
  const extra = (await indexRowsById(extraIds)).map((row) => identity(row));
  const suggestions: CatalogMatch[] = [];
  const dismissed: CatalogMatch[] = [];
  for (const hip of [...ranked, ...extra.map((row) => ({ ...row, yearMatch: horse.year != null && row.foalingYear === horse.year }))]) {
    const savedStatus = status.get(hip.id) ?? "suggested";
    const item = matchFromHip(hip, savedStatus);
    if (savedStatus === "dismissed") {
      dismissed.push(item);
      if (options.includeDismissed) suggestions.push(item);
      continue;
    }
    suggestions.push(item);
  }
  return { suggestions, dismissed };
}

export async function suggestionsForHorse(horse: { id: string; sire: string; dam: string; year: number | null; breed?: string | null }) {
  return (await catalogMatchesForHorse(horse)).suggestions;
}

function identity(row: IndexRow): HipIdentity {
  return {
    id: row.id,
    sire: row.sire,
    dam: row.dam,
    sireKey: row.sire_key,
    damKey: row.dam_key,
    foalingYear: row.foaling_year,
    sex: row.sex,
    hip: row.hip,
    saleName: row.sale_name,
    saleDate: row.sale_date,
    catalogUrl: row.catalog_url,
    house: row.house,
  };
}

const PARENT_STRONG = 0.85;
const PARENT_KEEP = 0.62;

export type HipSearchAsk = {
  q: string;
  name: string;
  sire: string;
  dam: string;
  hip: string;
  year: number | null;
  breed?: "TB" | "QH" | "";
};

function looksLikeHorseName(phrase: string): boolean {
  const words = auctionNameKey(phrase).split(" ").filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  return /^(?:jr|sr|ii|iii|iv|v|vi)$/.test(words[words.length - 1]!);
}

export type ScoredIndex = IndexRow & { score: number; matchReason: "sire_dam" | "name" | "hip" };

/** How well a typed name fits one parent. Case, apostrophes, periods, and missing spaces still match. */
export function catalogParentScore(query: string, field: string): number {
  const q = auctionNameKey(query);
  const f = auctionNameKey(field);
  if (!q || !f) return 0;
  if (q === f) return 1;
  const qc = q.replace(/ /g, "");
  const fc = f.replace(/ /g, "");
  if (qc.length >= 4 && qc === fc) return 0.98;
  const qWords = q.split(" ").filter(Boolean);
  const fWords = f.split(" ").filter(Boolean);
  if (qWords.length && qWords.every((word) => fWords.includes(word))) return qWords.length === fWords.length ? 1 : 0.9;
  if (qWords.length === 1) {
    const word = qWords[0]!;
    if (word.length >= 3 && fWords.some((item) => item.startsWith(word) && item !== word)) return 0.72;
  }
  if (qc.length >= 4 && (fc.includes(qc) || (qc.includes(fc) && fc.length >= 4))) {
    return fWords.some((item) => item.startsWith(qc) && item !== qc) ? 0.66 : 0.8;
  }
  const tri = nameTrigram(q, f);
  return tri >= 0.72 ? tri : 0;
}

function nameTrigram(left: string, right: string): number {
  const grams = (value: string) => {
    const padded = `  ${value}  `;
    const set = new Set<string>();
    for (let i = 0; i < padded.length - 2; i++) set.add(padded.slice(i, i + 3));
    return set;
  };
  const a = grams(left);
  const b = grams(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/** A stored key keeps spaces. A typed "gunrunner" still matches "gun runner". */
function likeFor(value: string): string {
  const key = auctionNameKey(value).replace(/[%_]/g, "");
  if (key.length < 3) return "";
  if (key.includes(" ")) return `%${key}%`;
  if (key.length >= 7) return `${key.slice(0, 3)}%${key.slice(-4)}`;
  return `%${key}%`;
}

function wordsOf(value: string): string[] {
  return auctionNameKey(value).split(" ").filter((word) => word.length >= 3);
}

/** Both parents' names appear in one typed line, even with the horse's own name mixed in. */
function parentsInside(query: string, row: IndexRow): number {
  const words = new Set(wordsOf(query));
  const sireWords = wordsOf(row.sire);
  const damWords = wordsOf(row.dam);
  if (!sireWords.length || !damWords.length) return 0;
  if (!sireWords.every((word) => words.has(word)) || !damWords.every((word) => words.has(word))) return 0;
  return 0.96;
}

function scoreIndex(listed: IndexRow, ask: HipSearchAsk): ScoredIndex | null {
  const row = listedHorse(listed);
  if (ask.breed && indexBreed(listed) !== ask.breed) return null;
  const sireScore = ask.sire ? catalogParentScore(ask.sire, row.sire) : 0;
  const damScore = ask.dam ? catalogParentScore(ask.dam, row.dam) : 0;
  const phrase = ask.name || ask.q;
  const horseNameAsk = !!phrase && !ask.sire && !ask.dam && !ask.hip && (!!ask.name || looksLikeHorseName(phrase));
  const phraseScore = phrase
    ? horseNameAsk
      ? catalogParentScore(phrase, row.registered_name || "")
      : Math.max(
          catalogParentScore(phrase, row.sire),
          catalogParentScore(phrase, row.dam),
          catalogParentScore(phrase, row.registered_name || ""),
          parentsInside(phrase, row),
        )
    : 0;
  let score = 0;
  let matchReason: ScoredIndex["matchReason"] = "name";
  if (ask.hip && row.hip.toLowerCase() === ask.hip.toLowerCase()) {
    score = 1;
    matchReason = "hip";
  }
  if (ask.sire && ask.dam) {
    const both = Math.min(sireScore, damScore);
    if (both > score) {
      score = both;
      matchReason = "sire_dam";
    }
  } else if (ask.sire && sireScore > score) {
    score = sireScore;
    matchReason = "sire_dam";
  } else if (ask.dam && damScore > score) {
    score = damScore;
    matchReason = "sire_dam";
  }
  if (phraseScore > score) {
    score = phraseScore;
    matchReason = parentsInside(phrase, row) >= PARENT_STRONG && parentsInside(phrase, row) >= phraseScore ? "sire_dam" : "name";
  }
  if (score < PARENT_KEEP) return null;
  if (ask.year != null && row.foaling_year === ask.year) score += 0.01;
  return { ...row, score, matchReason };
}

function trimIndex(rows: ScoredIndex[]): ScoredIndex[] {
  const sorted = [...rows].sort((a, b) => b.score - a.score || a.hip.localeCompare(b.hip));
  const best = sorted[0]?.score ?? 0;
  const kept = best >= 0.95 ? sorted.filter((row) => row.score >= PARENT_STRONG) : sorted;
  return kept.slice(0, 8);
}

async function indexRows(column: string, pattern: string, limit: number, breed?: "TB" | "QH" | ""): Promise<IndexRow[]> {
  let namedQuery = supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).ilike(column, pattern).limit(limit);
  if (breed) namedQuery = namedQuery.eq("breed", breed);
  const named = await namedQuery;
  if (!named.error && named.data) return named.data as unknown as IndexRow[];
  if (column === "name_key") return [];
  let plainQuery = supabase.from("auction_hip_index").select(INDEX_COLS).ilike(column, pattern).limit(limit);
  if (breed) plainQuery = plainQuery.eq("breed", breed);
  const plain = await plainQuery;
  if (plain.error || !plain.data) return [];
  return plain.data as IndexRow[];
}

async function byKey(column: "sire_key" | "dam_key", value: string, breed?: "TB" | "QH" | ""): Promise<IndexRow[]> {
  const pattern = likeFor(value);
  if (!pattern) return [];
  return indexRows(column, pattern, 40, breed);
}

async function byPair(sire: string, dam: string, breed?: "TB" | "QH" | ""): Promise<IndexRow[]> {
  const sirePattern = likeFor(sire);
  const damPattern = likeFor(dam);
  if (!sirePattern || !damPattern) return [];
  let namedQuery = supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).ilike("sire_key", sirePattern).ilike("dam_key", damPattern).limit(20);
  if (breed) namedQuery = namedQuery.eq("breed", breed);
  const named = await namedQuery;
  if (!named.error && named.data) return named.data as unknown as IndexRow[];
  let plainQuery = supabase.from("auction_hip_index").select(INDEX_COLS).ilike("sire_key", sirePattern).ilike("dam_key", damPattern).limit(20);
  if (breed) plainQuery = plainQuery.eq("breed", breed);
  const found = await plainQuery;
  if (found.error || !found.data) return [];
  return found.data as IndexRow[];
}

async function byHip(hip: string, breed?: "TB" | "QH" | ""): Promise<IndexRow[]> {
  let namedQuery = supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).ilike("hip", hip).limit(20);
  if (breed) namedQuery = namedQuery.eq("breed", breed);
  const named = await namedQuery;
  if (!named.error && named.data) return named.data as unknown as IndexRow[];
  let plainQuery = supabase.from("auction_hip_index").select(INDEX_COLS).ilike("hip", hip).limit(20);
  if (breed) plainQuery = plainQuery.eq("breed", breed);
  const found = await plainQuery;
  if (found.error || !found.data) return [];
  return found.data as IndexRow[];
}

function blankAsk(q: string): HipSearchAsk {
  return { q, name: "", sire: "", dam: "", hip: "", year: null, breed: "" };
}

/**
 * Hip-index search. A sire and dam together find that mating.
 * A name, or a line that also contains the horse's own name, does not hide the parents.
 * Matches stay suggestions: nothing here confirms the horse.
 */
/** A hip id, or the official catalog URL an older link still uses. */
/** The hip record the catalog page header reads, including the stored page when one has been generated. */
export async function catalogHipRecord(id: string, buyerId: string | null = null): Promise<Record<string, unknown> | null> {
  const found = await supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).eq("id", id).maybeSingle();
  if (found.error || !found.data) return null;
  const row = found.data as unknown as IndexRow;
  // With the paywall on, the page's words are opened (and paid for) at /:id/page. This record says only which hip it is.
  // A Quarter Horse page is already on file. Its link is the whole sale book, which is never read for one horse.
  const built = catalogPaywallOn() ? null : await (isQhHouse(row.house) ? builtQhForRow(row) : serveStoredCatalog(row)).catch(() => null);
  const horse = listedHorse(row);
  const page = generatedPage(built, horse);
  const paywall = catalogPaywallOn();
  const purchased = buyerId ? !!(await capturedPurchase(buyerId, row.id)) : false;
  const price = paywall ? await catalogChargeCents() : null;
  return {
    id: row.id,
    hip: row.hip,
    sire: horse.sire,
    dam: horse.dam || (built?.bracket.find((entry) => entry.role === "dam")?.name ?? ""),
    saleName: row.sale_name,
    saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : null,
    year: horse.foaling_year,
    officialCatalogUrl: page.officialCatalogUrl,
    source: page.provenance,
    header: page.header ?? { name: page.title, source: page.provenance },
    sales: page.sales ?? [],
    sireParagraph: page.sireParagraph,
    dams: page.dams,
    title: page.title,
    note: page.note ?? "",
    purchased,
    ...(price ? { priceCents: price.amountCents, cardFeeCents: price.feeCents, feeCents: price.feeCents, totalCents: price.totalCents, currency: "USD" } : {}),
  };
}

export async function findIndexedHipId(raw: string): Promise<string | null> {
  let id = raw;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(id);
      if (next === id) break;
      id = next;
    } catch {
      break;
    }
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  if (!id.startsWith("https://") || id.length > 500) return null;
  const found = await supabase.from("auction_hip_index").select("id").eq("catalog_url", id).limit(1);
  if (found.error || !found.data?.[0]) return null;
  return found.data[0].id as string;
}

export async function searchHipIndex(raw: string | HipSearchAsk): Promise<ScoredIndex[]> {
  const ask = typeof raw === "string" ? blankAsk(raw.trim().slice(0, 80)) : raw;
  const found = new Map<string, IndexRow>();
  const take = (rows: IndexRow[]) => {
    for (const row of rows) found.set(row.id, row);
  };
  /** Asked together (the database is a long trip away), kept in the order they are listed. */
  const takeAll = async (lookups: Promise<IndexRow[]>[]) => {
    for (const rows of await Promise.all(lookups)) take(rows);
  };
  const ranked = () => [...found.values()].map((row) => scoreIndex(row, ask)).filter((row): row is ScoredIndex => !!row);

  const breed = ask.breed === "QH" || ask.breed === "TB" ? ask.breed : "";
  if (ask.hip) take(await byHip(ask.hip, breed));
  if (ask.sire && ask.dam) {
    take(await byPair(ask.sire, ask.dam, breed));
    const strong = ranked().filter((row) => catalogParentScore(ask.sire, row.sire) >= PARENT_STRONG && catalogParentScore(ask.dam, row.dam) >= PARENT_STRONG);
    if (strong.length) return trimIndex(strong);
  }

  const phrase = (ask.name || ask.q).trim();
  const horseNameAsk = !!phrase && !ask.sire && !ask.dam && !ask.hip && (!!ask.name || looksLikeHorseName(phrase));
  if (phrase && !ask.sire && !ask.dam && !ask.hip) {
    const key = auctionNameKey(phrase);
    const named = likeFor(phrase);
    // Exact name and the like scans used to wait on each other. They are independent reads.
    const exact = key.length >= 3
      ? (async () => {
          let namedQuery = supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).eq("name_key", key).limit(8);
          if (breed) namedQuery = namedQuery.eq("breed", breed);
          const found = await namedQuery;
          return !found.error && found.data ? (found.data as unknown as IndexRow[]) : [];
        })()
      : Promise.resolve([] as IndexRow[]);
    const [, exactRows] = await Promise.all([
      takeAll([
        ...(horseNameAsk ? [] : [byKey("sire_key", phrase, breed), byKey("dam_key", phrase, breed)]),
        ...(named ? [indexRows("name_key", named, 20, breed)] : []),
      ]),
      exact,
    ]);
    take(exactRows);
  } else if (phrase) {
    const named = likeFor(phrase);
    await takeAll([
      ...(horseNameAsk ? [] : [byKey("sire_key", phrase, breed), byKey("dam_key", phrase, breed)]),
      ...(named ? [indexRows("name_key", named, 20, breed)] : []),
    ]);
  }
  if (ranked().some((row) => row.score >= 0.9)) return trimIndex(ranked());
  if (horseNameAsk) return trimIndex(ranked());

  const key = auctionNameKey(phrase);
  // A name of one word was already looked up above.
  const tokens = key.split(" ").filter((word) => word.length >= 4).sort((a, b) => b.length - a.length).slice(0, 4).filter((word) => word !== key);
  await takeAll([
    ...(ask.sire ? [byKey("sire_key", ask.sire, breed)] : []),
    // A swapped row keeps its sire in the dam column. scoreIndex puts it right and drops the others.
    ...(ask.sire && !ask.dam ? [byKey("dam_key", ask.sire, breed)] : []),
    ...(ask.dam ? [byKey("dam_key", ask.dam, breed)] : []),
    ...tokens.flatMap((token) => [byKey("sire_key", token, breed), byKey("dam_key", token, breed)]),
  ]);
  return trimIndex(ranked());
}

export async function loadCatalogHorse(horseId: string): Promise<CatalogHorse | null | { error: true }> {
  const owner = await supabase.from("owner_horses").select("id,owner_id,name,sire,dam,foaled_year,breed").eq("id", horseId).maybeSingle();
  if (owner.error) return { error: true };
  if (owner.data) {
    return {
      kind: "owner",
      id: owner.data.id,
      name: owner.data.name ?? "",
      sire: owner.data.sire ?? "",
      dam: owner.data.dam ?? "",
      year: owner.data.foaled_year ?? null,
      breed: auctionBreed(owner.data.breed) ?? "",
      ownerId: owner.data.owner_id ?? null,
    };
  }
  const racing = await supabase.from("racing_horses").select("id,name,sire,dam,foaled_year,breed").eq("id", horseId).maybeSingle();
  if (racing.error) return { error: true };
  if (!racing.data) return null;
  return {
    kind: "racing",
    id: racing.data.id,
    name: racing.data.name ?? "",
    sire: racing.data.sire ?? "",
    dam: racing.data.dam ?? "",
    year: racing.data.foaled_year ?? null,
    breed: auctionBreed(racing.data.breed) ?? "",
    ownerId: null,
  };
}

function staffRole(role: string | undefined): boolean {
  return roleRank(role) >= roleRank("admin");
}

/** The caller owns this horse id, co-owns it, or is staff. A community horse is checked by that id, not by sire and dam. */
export async function canManageCatalogHorse(userId: string, role: string | undefined, horse: CatalogHorse): Promise<boolean> {
  if (staffRole(role)) return true;
  if (horse.kind === "owner" && horse.ownerId) {
    const owned = await horseRole({ id: horse.id, owner_id: horse.ownerId }, userId);
    return owned === "lead" || owned === "coowner";
  }
  if (horse.kind !== "racing") return false;
  const owned = await supabase.from("owner_horses").select("id,owner_id,name,sire,dam,foaled_year").eq("owner_id", userId).limit(200);
  if (owned.error) return false;
  const mine = (owned.data ?? []) as { id: string; owner_id: string; name: string; sire: string; dam: string; foaled_year: number | null }[];
  const coOwned = await supabase.from("owner_horse_members").select("horse_id").eq("account_id", userId).eq("status", "accepted").limit(200);
  const extraIds = (coOwned.data ?? []).map((row: { horse_id: string }) => row.horse_id).filter((id) => !mine.some((row) => row.id === id));
  if (extraIds.length) {
    const extra = await supabase.from("owner_horses").select("id,owner_id,name,sire,dam,foaled_year").in("id", extraIds).limit(200);
    for (const row of (extra.data ?? []) as typeof mine) mine.push(row);
  }
  const name = auctionNameKey(horse.name);
  const sire = auctionNameKey(horse.sire);
  const dam = auctionNameKey(horse.dam);
  return mine.some((row) => {
    if (name && auctionNameKey(row.name) !== name) return false;
    if (sire && auctionNameKey(row.sire) !== sire) return false;
    if (dam && auctionNameKey(row.dam) !== dam) return false;
    if (horse.year != null && row.foaled_year != null && horse.year !== row.foaled_year) return false;
    return !!(name || (sire && dam));
  });
}

type HipWrite = { ok: true; status: CatalogMatchStatus } | { ok: false; status: number; error: string };

async function requireManagedHorse(userId: string, role: string | undefined, horseId: string): Promise<{ horse: CatalogHorse } | HipWrite> {
  const horse = await loadCatalogHorse(horseId);
  if (horse && "error" in horse) return { ok: false, status: 503, error: "The catalog could not be saved." };
  if (!horse) return { ok: false, status: 404, error: "That horse is not on file." };
  if (!(await canManageCatalogHorse(userId, role, horse))) return { ok: false, status: 403, error: "Only the horse's owner can change a catalog match." };
  return { horse };
}

async function hipParentsMatch(horse: CatalogHorse, hipIndexId: string): Promise<HipWrite | { index: { id: string; sire_key: string; dam_key: string; sire: string; dam: string; registered_name?: string | null; foaling_year?: number | null } }> {
  const named = await supabase.from("auction_hip_index").select("id,sire,dam,sire_key,dam_key,registered_name,foaling_year").eq("id", hipIndexId).maybeSingle();
  const index = named.error
    ? await supabase.from("auction_hip_index").select("id,sire,dam,sire_key,dam_key,foaling_year").eq("id", hipIndexId).maybeSingle()
    : named;
  if (index.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  if (!index.data) return { ok: false, status: 404, error: "That catalog hip is not on file." };
  const listed = listedHorse(index.data as { sire: string; dam: string; registered_name?: string | null; foaling_year?: number | null; sire_key: string; dam_key: string });
  const sireKey = auctionNameKey(listed.sire) || index.data.sire_key;
  const damKey = auctionNameKey(listed.dam) || index.data.dam_key;
  if (auctionNameKey(horse.sire) !== sireKey || auctionNameKey(horse.dam) !== damKey)
    return { ok: false, status: 409, error: "That hip is not a sire and dam match for this horse." };
  const hipYear = listed.foaling_year ?? index.data.foaling_year ?? null;
  if (horse.year != null && hipYear != null && horse.year !== hipYear)
    return { ok: false, status: 409, error: "That hip is not a sire and dam match for this horse." };
  return { index: index.data };
}

async function writeHipStatus(
  userId: string,
  hipIndexId: string,
  horseId: string,
  status: CatalogMatchStatus,
): Promise<HipWrite> {
  const existing = await supabase.from("auction_hip_suggestions").select("id").eq("hip_index_id", hipIndexId).eq("horse_id", horseId).maybeSingle();
  if (existing.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  const fields =
    status === "confirmed"
      ? { status, confirmed_by: userId, confirmed_at: new Date().toISOString() }
      : { status, confirmed_by: null, confirmed_at: null };
  const saved = existing.data
    ? await supabase.from("auction_hip_suggestions").update(fields).eq("id", existing.data.id)
    : await supabase.from("auction_hip_suggestions").insert({ hip_index_id: hipIndexId, horse_id: horseId, ...fields });
  if (saved.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  return { ok: true, status };
}

export async function confirmHip(
  userId: string,
  hipIndexId: string,
  horseId: string,
  role?: string,
): Promise<HipWrite> {
  const managed = await requireManagedHorse(userId, role, horseId);
  if (!("horse" in managed)) return managed;
  const matched = await hipParentsMatch(managed.horse, hipIndexId);
  if ("ok" in matched) return matched;
  return writeHipStatus(userId, hipIndexId, horseId, "confirmed");
}

export async function dismissHip(
  userId: string,
  hipIndexId: string,
  horseId: string,
  role?: string,
): Promise<HipWrite> {
  const managed = await requireManagedHorse(userId, role, horseId);
  if (!("horse" in managed)) return managed;
  const index = await supabase.from("auction_hip_index").select("id").eq("id", hipIndexId).maybeSingle();
  if (index.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  if (!index.data) return { ok: false, status: 404, error: "That catalog hip is not on file." };
  return writeHipStatus(userId, hipIndexId, horseId, "dismissed");
}

export async function unlinkHip(
  userId: string,
  hipIndexId: string,
  horseId: string,
  role?: string,
): Promise<HipWrite> {
  const managed = await requireManagedHorse(userId, role, horseId);
  if (!("horse" in managed)) return managed;
  const existing = await supabase.from("auction_hip_suggestions").select("id,status").eq("hip_index_id", hipIndexId).eq("horse_id", horseId).maybeSingle();
  if (existing.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  if (!existing.data) return { ok: true, status: "suggested" };
  const saved = await supabase.from("auction_hip_suggestions").update({ status: "suggested", confirmed_by: null, confirmed_at: null }).eq("id", existing.data.id);
  if (saved.error) return { ok: false, status: 503, error: "The catalog could not be saved." };
  return { ok: true, status: "suggested" };
}

export type ConfirmedCatalogLink = {
  hipIndexId: string;
  catalogUrl: string;
  hip: string;
  saleName: string;
  saleDate: string | null;
  sire: string;
  dam: string;
  foalingYear: number | null;
  consignor: string;
  house: string;
  fetchedAt: string;
};

export type ConfirmedCatalogPage = {
  id: string;
  horseId: string;
  hipId: string;
  hipIndexId: string;
  hip: string;
  sire: string;
  dam: string;
  foalingYear: number | null;
  year: number | null;
  saleName: string;
  saleDate: string | null;
  consignor?: string;
  officialUrl: string | null;
  officialCatalogUrl: string | null;
  sale: { name: string; startDate: string | null; year: number | null } | null;
  result: { status: string; price: number | null; currency: string; buyer: string; consignor: string } | null;
  saleCompany: string;
  sourceDate: string;
  source: CatalogSourceLine;
  status: "confirmed";
  confirmationStatus: "confirmed";
};

export async function confirmedCatalogLinks(horseId: string): Promise<ConfirmedCatalogLink[]> {
  const saved = await savedMatches(horseId);
  const ids = saved.filter((row) => row.status === "confirmed").map((row) => row.hip_index_id);
  const rows = await indexRowsById(ids);
  return rows.map((row) => {
    const horse = listedHorse(row);
    return {
      hipIndexId: row.id,
      catalogUrl: row.catalog_url,
      hip: row.hip,
      saleName: row.sale_name,
      saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : null,
      sire: horse.sire,
      dam: horse.dam,
      foalingYear: horse.foaling_year,
      consignor: row.consignor ?? "",
      house: row.house,
      fetchedAt: row.fetched_at ?? "",
    };
  });
}

function moneyValue(value: unknown): number | null {
  if (value == null || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

/** Catalog cards for confirmed hips that do not already have a stored catalog page. Missing facts stay missing. */
export async function confirmedCatalogPages(horseId: string, already: { urls: Set<string>; hips: Set<string> }): Promise<ConfirmedCatalogPage[]> {
  const links = await confirmedCatalogLinks(horseId);
  if (!links.length) return [];
  const urls = links.map((link) => link.catalogUrl).filter((url) => url.startsWith("https://"));
  const hips = urls.length
    ? await supabase.from("auction_hips").select("id,hip,source_pdf_url,sale_id").in("source_pdf_url", urls).limit(50)
    : { data: [], error: null };
  const hipByUrl = new Map(((hips.data ?? []) as { id: string; hip: string; source_pdf_url: string; sale_id: string }[]).map((row) => [row.source_pdf_url, row]));
  const hipIds = [...hipByUrl.values()].map((row) => row.id);
  const history = hipIds.length
    ? await supabase.from("sales_history").select("hip_id,status,price,currency,buyer,consignor").in("hip_id", hipIds).limit(50)
    : { data: [], error: null };
  const resultByHip = new Map(((history.data ?? []) as { hip_id: string; status: string; price?: unknown; currency?: string; buyer?: string; consignor?: string }[]).map((row) => [row.hip_id, row]));
  const pages: ConfirmedCatalogPage[] = [];
  for (const link of links) {
    const url = link.catalogUrl.startsWith("https://") ? link.catalogUrl : "";
    if ((url && already.urls.has(url)) || already.hips.has(link.hipIndexId)) continue;
    const stored = url ? hipByUrl.get(url) : undefined;
    if (stored && already.hips.has(stored.id)) continue;
    const saleYear = link.saleDate ? Number(link.saleDate.slice(0, 4)) : null;
    const provenance = sourceLine({
      url,
      house: link.house,
      sale: link.saleName,
      hip: link.hip,
      saleDate: link.saleDate,
      fetchedAt: link.fetchedAt,
    });
    const resultRow = stored ? resultByHip.get(stored.id) : undefined;
    const page: ConfirmedCatalogPage = {
      id: stored?.id ?? link.hipIndexId,
      horseId,
      hipId: stored?.id ?? link.hipIndexId,
      hipIndexId: link.hipIndexId,
      hip: link.hip,
      sire: link.sire,
      dam: link.dam,
      foalingYear: link.foalingYear,
      year: link.foalingYear,
      saleName: link.saleName,
      saleDate: link.saleDate,
      officialUrl: url || null,
      officialCatalogUrl: url || null,
      sale: { name: link.saleName, startDate: link.saleDate, year: Number.isInteger(saleYear) ? saleYear : null },
      result: resultRow
        ? {
            status: resultRow.status,
            price: moneyValue(resultRow.price),
            currency: resultRow.currency || "USD",
            buyer: resultRow.buyer ?? "",
            consignor: resultRow.consignor ?? "",
          }
        : null,
      saleCompany: provenance.company,
      sourceDate: provenance.sourceDate,
      source: provenance,
      status: "confirmed",
      confirmationStatus: "confirmed",
    };
    if (link.consignor) page.consignor = link.consignor;
    pages.push(page);
  }
  return pages;
}

export async function confirmedArchiveHipIds(horseId: string): Promise<string[]> {
  const links = await confirmedCatalogLinks(horseId);
  const urls = links.map((link) => link.catalogUrl).filter((url) => url.startsWith("https://"));
  if (!urls.length) return [];
  const hips = await supabase.from("auction_hips").select("id,source_pdf_url").in("source_pdf_url", urls).limit(50);
  if (hips.error || !hips.data) return [];
  return (hips.data as { id: string }[]).map((row) => row.id);
}

export type OpenResult =
  | { state: "page"; page: Record<string, unknown>; charged: boolean; blackTypeNote?: string }
  | { state: "preview"; preview: true; sale: string; hip: string; sire: string; dam: string; foalingYear: number | null; officialUrl: string; priceCents?: number; feeCents?: number; cardFeeCents?: number; totalCents?: number; currency?: string }
  | { state: "quote"; clientSecret: string; publishableKey: string; priceCents: number; cardFeeCents: number; feeCents: number; totalCents: number; currency: string }
  | { state: "unavailable"; charged: false; sale: string; hip: string; sire: string; dam: string; foalingYear: number | null; officialUrl: string; warnings: string[] };

function unlockKey(raw: string | null): string {
  const key = (raw ?? "").trim();
  if (key.length >= 8 && key.length <= 80) return key;
  return randomUUID();
}

function isFasigDigitalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "digital.fasigtipton.com";
  } catch {
    return false;
  }
}

async function previewWithPrice(preview: ReturnType<typeof previewFor>): Promise<Extract<OpenResult, { state: "preview" }>> {
  const price = await catalogChargeCents();
  return { state: "preview", ...preview, priceCents: price.amountCents, feeCents: price.feeCents, cardFeeCents: price.feeCents, totalCents: price.totalCents, currency: "USD" };
}

async function quoteFor(intent: { id: string; clientSecret: string }, price: { amountCents: number; feeCents: number; totalCents: number }): Promise<Extract<OpenResult, { state: "quote" }>> {
  return {
    state: "quote",
    clientSecret: intent.clientSecret,
    publishableKey: catalogPublishableKey(),
    priceCents: price.amountCents,
    cardFeeCents: price.feeCents,
    feeCents: price.feeCents,
    totalCents: price.totalCents,
    currency: "USD",
  };
}

export async function openIndexedHip(input: { hipIndexId: string; buyerId: string | null; idempotencyKey: string | null; unlock: boolean }): Promise<OpenResult | { error: string; status: number }> {
  const index = await supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).eq("id", input.hipIndexId).maybeSingle();
  if (index.error) return { error: "The catalog could not be opened.", status: 503 };
  const row = index.data as IndexRow | null;
  if (!row) return { error: "That catalog hip is not on file.", status: 404 };
  const preview = previewFor(row);
  if (isQhHouse(row.house)) {
    const built = await builtQhForRow(row, { stored: true }).catch(() => null);
    if (!built) return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["That Quarter Horse catalog page is not on file."] };
    return { state: "page", page: withSource(built as unknown as Record<string, unknown>, row), charged: false };
  }
  const paywall = catalogPaywallOn();
  const owned = input.buyerId ? await capturedPurchase(input.buyerId, row.id) : null;
  // The page we show is the one we generated and stored. The sale company's file is not opened again to draw it.
  const builtPage = await serveStoredCatalog(row).catch(() => null);
  const shown = generatedPage(builtPage, listedHorse(row));
  const unverified = shown.status === "emphasis-unknown" || shown.status === "blocked" || (builtPage != null && shown.chargeable === false);
  if (!paywall || unverified) {
    const note = shown.status === "emphasis-unknown" ? BLACK_TYPE_NOTE : undefined;
    return { state: "page", page: shown, charged: false, ...(note ? { blackTypeNote: note } : {}) };
  }
  if (isFasigDigitalUrl(row.catalog_url)) {
    const own = await loadOwnCatalogPage(row).catch(() => null);
    if (!own) return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The official catalog did not return a page."] };
    const built = own.built && typeof own.built === "object" ? own.built as { status?: string; chargeable?: boolean } : null;
    const chargeable = built?.chargeable === true && built?.status === "ok";
    if (!paywall || owned || !chargeable) return { state: "page", page: withSource(own, row), charged: false };
    if (!input.unlock) return previewWithPrice(preview);
    if (!input.buyerId) return { error: "Sign in to continue.", status: 401 };
    return startCatalogQuote(row, input.buyerId, unlockKey(input.idempotencyKey), preview);
  }
  if (paywall && input.unlock && !input.buyerId) return { error: "Sign in to continue.", status: 401 };
  const idempotencyKey = input.unlock ? unlockKey(input.idempotencyKey) : input.idempotencyKey;
  if (paywall && input.unlock && idempotencyKey) {
    const prior = await supabase.from("catalog_page_purchases").select("id,status,stripe_payment_intent_id").eq("idempotency_key", idempotencyKey).maybeSingle();
    if (prior.data?.status === "captured") return finishOwned(row, prior.data.stripe_payment_intent_id);
  }

  const prepared = await fetchAndGate(row);
  if (!prepared.ok) {
    const own = await loadOwnCatalogPage(row).catch(() => null);
    if (own && (!paywall || owned)) return { state: "page", page: withSource(own, row), charged: false };
    return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: prepared.warnings };
  }
  const stored = await storePage(row, prepared);
  if (!stored) return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The catalog page could not be saved."] };
  const note = prepared.emphasisKnown ? undefined : BLACK_TYPE_NOTE;
  if (!prepared.emphasisKnown || !paywall || owned) return { state: "page", page: withSource(stored.page, row), charged: false, ...(note ? { blackTypeNote: note } : {}) };
  if (!input.unlock) return previewWithPrice(preview);
  return startCatalogQuote(row, input.buyerId!, idempotencyKey!, preview);
}

async function startCatalogQuote(
  row: IndexRow,
  buyerId: string,
  idempotencyKey: string,
  preview: ReturnType<typeof previewFor>,
): Promise<OpenResult> {
  const price = await catalogChargeCents(catalogPriceCents());
  const open = await authorizedPurchase(buyerId, row.id);
  if (open?.stripe_payment_intent_id) {
    try {
      const existing = await catalogStripe().retrieve(open.stripe_payment_intent_id);
      if (existing.clientSecret) return quoteFor(existing, price);
    } catch {
      /* A missing PaymentIntent starts a new checkout below. */
    }
  }
  try {
    const intent = await catalogStripe().authorize({ totalCents: price.totalCents, idempotencyKey, hipIndexId: row.id });
    if (!intent.clientSecret) {
      await catalogStripe().cancel(intent.id).catch(() => undefined);
      return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["Stayblz could not start checkout for this page. Nothing was charged."] };
    }
    const inserted = await supabase.from("catalog_page_purchases").insert({
      buyer_id: buyerId,
      hip_index_id: row.id,
      amount_cents: price.amountCents,
      fee_cents: price.feeCents,
      total_cents: price.totalCents,
      status: "authorized",
      stripe_payment_intent_id: intent.id,
      idempotency_key: idempotencyKey,
    }).select("id").single();
    if (inserted.error || !inserted.data) {
      const again = await authorizedPurchase(buyerId, row.id);
      if (again?.stripe_payment_intent_id) {
        const existing = await catalogStripe().retrieve(again.stripe_payment_intent_id).catch(() => null);
        if (existing?.clientSecret) return quoteFor(existing, price);
      }
      await catalogStripe().cancel(intent.id).catch(() => undefined);
      return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The payment could not be recorded. Nothing was charged."] };
    }
    return quoteFor(intent, price);
  } catch {
    return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["Stayblz could not start checkout for this page. Nothing was charged."] };
  }
}

/** Capture a catalog PaymentIntent only after the buyer has confirmed it and the page is still on file. */
export async function settleIndexedHip(input: { hipIndexId: string; buyerId: string }): Promise<OpenResult | { error: string; status: number }> {
  const index = await supabase.from("auction_hip_index").select(INDEX_COLS_NAMED).eq("id", input.hipIndexId).maybeSingle();
  if (index.error) return { error: "The catalog could not be opened.", status: 503 };
  const row = index.data as IndexRow | null;
  if (!row) return { error: "That catalog hip is not on file.", status: 404 };
  const preview = previewFor(row);
  const owned = await capturedPurchase(input.buyerId, row.id);
  if (owned) return openIndexedHip({ hipIndexId: row.id, buyerId: input.buyerId, idempotencyKey: null, unlock: false });
  const open = await authorizedPurchase(input.buyerId, row.id);
  if (!open?.stripe_payment_intent_id) return { error: "Start the unlock before paying.", status: 409 };
  let intent;
  try {
    intent = await catalogStripe().retrieve(open.stripe_payment_intent_id);
  } catch {
    return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The card was not authorized. Nothing was charged."] };
  }
  if (intent.status !== "requires_capture" && intent.status !== "succeeded") {
    return { error: "Confirm the card payment to finish this unlock.", status: 402 };
  }
  let page: Record<string, unknown> | null = null;
  let pageId: string | null = null;
  let emphasisKnown = true;
  if (isFasigDigitalUrl(row.catalog_url)) {
    const own = await loadOwnCatalogPage(row).catch(() => null);
    if (!own) {
      if (intent.status === "requires_capture") await catalogStripe().cancel(intent.id).catch(() => undefined);
      await supabase.from("catalog_page_purchases").update({ status: "cancelled" }).eq("id", open.id);
      return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The official catalog did not return a page. Nothing was charged."] };
    }
    const built = own.built && typeof own.built === "object" ? own.built as { status?: string; chargeable?: boolean } : null;
    emphasisKnown = built?.chargeable === true && built?.status === "ok";
    page = withSource(own, row);
  } else {
    const prepared = await fetchAndGate(row);
    if (!prepared.ok) {
      if (intent.status === "requires_capture") await catalogStripe().cancel(intent.id).catch(() => undefined);
      await supabase.from("catalog_page_purchases").update({ status: "cancelled" }).eq("id", open.id);
      return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: prepared.warnings };
    }
    const stored = await storePage(row, prepared);
    if (!stored) {
      if (intent.status === "requires_capture") await catalogStripe().cancel(intent.id).catch(() => undefined);
      await supabase.from("catalog_page_purchases").update({ status: "cancelled" }).eq("id", open.id);
      return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The catalog page could not be saved. Nothing was charged."] };
    }
    emphasisKnown = prepared.emphasisKnown;
    page = withSource(stored.page, row);
    pageId = stored.pageId;
  }
  if (!emphasisKnown) {
    if (intent.status === "requires_capture") await catalogStripe().cancel(intent.id).catch(() => undefined);
    await supabase.from("catalog_page_purchases").update({ status: "cancelled" }).eq("id", open.id);
    return { state: "page", page: page!, charged: false, blackTypeNote: BLACK_TYPE_NOTE };
  }
  try {
    if (intent.status !== "succeeded") await catalogStripe().capture(intent.id);
    await supabase.from("catalog_page_purchases").update({ status: "captured", captured_at: new Date().toISOString(), catalog_page_id: pageId }).eq("id", open.id);
  } catch {
    await catalogStripe().cancel(intent.id).catch(() => undefined);
    await supabase.from("catalog_page_purchases").update({ status: "cancelled" }).eq("id", open.id);
    return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The card was not captured. Nothing was charged."] };
  }
  return { state: "page", page: page!, charged: true };
}

function previewFor(row: IndexRow) {
  const horse = listedHorse(row);
  return previewOf({ saleName: row.sale_name, hip: row.hip, sire: horse.sire, dam: horse.dam, foalingYear: horse.foaling_year, catalogUrl: row.catalog_url });
}

async function finishOwned(row: IndexRow, _intent: string): Promise<OpenResult> {
  const prepared = await fetchAndGate(row);
  const preview = previewFor(row);
  if (!prepared.ok) return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: prepared.warnings };
  const stored = await storePage(row, prepared);
  if (!stored) return { state: "unavailable", charged: false, ...stripPreview(preview), warnings: ["The catalog page could not be saved."] };
  return { state: "page", page: withSource(stored.page, row), charged: false, ...(prepared.emphasisKnown ? {} : { blackTypeNote: BLACK_TYPE_NOTE }) };
}

async function capturedPurchase(buyerId: string, hipIndexId: string) {
  const found = await supabase.from("catalog_page_purchases").select("id").eq("buyer_id", buyerId).eq("hip_index_id", hipIndexId).eq("status", "captured").maybeSingle();
  return found.data ?? null;
}

async function authorizedPurchase(buyerId: string, hipIndexId: string) {
  const found = await supabase.from("catalog_page_purchases").select("id,stripe_payment_intent_id").eq("buyer_id", buyerId).eq("hip_index_id", hipIndexId).eq("status", "authorized").maybeSingle();
  return found.data ?? null;
}

async function fetchAndGate(row: IndexRow) {
  if (!row.catalog_url.startsWith("https://")) return { ok: false as const, warnings: ["This hip has no official catalog link."] };
  let host = "";
  try {
    host = new URL(row.catalog_url).hostname;
  } catch {
    return { ok: false as const, warnings: ["This hip has no official catalog link."] };
  }
  if (!takeCatalogSlot(host)) return { ok: false as const, warnings: ["That catalog house is busy. Try again in a moment."] };
  let body: Buffer;
  try {
    const file = await catalogFetch(row.catalog_url);
    if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") return { ok: false as const, warnings: ["The official catalog did not return a page."] };
    body = file.body;
  } catch {
    return { ok: false as const, warnings: ["The official catalog did not respond."] };
  }
  const facts: IndexFacts = { hip: row.hip, sire: row.sire, dam: row.dam, sex: row.sex, foalingYear: row.foaling_year };
  const prepared = await prepareCatalogPdf(body, facts, row.house, row.catalog_url);
  if (!prepared.ok) return prepared;
  const cached = await supabase.from("auction_catalog_pages").select("source_sha256,parser_version").eq("source_sha256", prepared.sha256).eq("parser_version", CATALOG_PARSER_VERSION).limit(1);
  if (cached.error) return { ok: false as const, warnings: ["The saved catalog page could not be checked."] };
  // A matching checksum and parser version means these bytes were already gated. A different PDF
  // (a catalog update) falls through and is stored only after the gate above accepts it.
  return prepared;
}

/** The stored Stayblz page. The official catalog URL is the source link, not a file this response has to open. */
function publicCatalog(built: BuiltCatalog): BuiltCatalog {
  const sections = built.sections.map((section) => ({
    ...section,
    source: {
      ...section.source,
      from: sourceLabel(section.source.from),
      citation: sourceLabel(section.source.citation),
    },
  }));
  return {
    ...built,
    note: built.note,
    header: {
      ...built.header,
      source: {
        ...built.header.source,
        from: sourceLabel(built.header.source.from),
        citation: sourceLabel(built.header.source.citation),
      },
    },
    sections,
    sectionSources: sections.map((section) => ({
      section: section.label,
      relative: section.source.from,
      sourceUrl: section.source.sourceUrl,
    })),
  };
}

function generatedPage(built: BuiltCatalog | null, row: IndexRow): Record<string, unknown> {
  const page = built ? publicCatalog(applyHorseName(built, row)) : null;
  const fetchedAt = page?.header.source.fetchedAt || row.fetched_at || "";
  const line = sourceLine({
    url: row.catalog_url,
    house: row.house,
    sale: row.sale_name,
    hip: row.hip,
    saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : catalogDate(row),
    fetchedAt,
  });
  const pedigree = page ? pedigreeFrom(page) : { sireParagraph: "", dams: [] };
  return {
    ...(page ?? {}),
    id: row.id,
    title: page?.title || row.registered_name || `Hip ${row.hip}`,
    hip: row.hip,
    status: page?.status ?? "ok",
    emphasisKnown: page?.emphasisKnown !== false && page?.status !== "emphasis-unknown" && page?.status !== "blocked",
    chargeable: page?.chargeable === true && page?.status === "ok",
    identity: page?.identity ?? "exact",
    ...pedigree,
    saleCompany: line.company,
    sourceDate: line.sourceDate,
    officialCatalogUrl: line.officialCatalogUrl,
    provenance: line,
  };
}

function withSource(page: Record<string, unknown>, row: IndexRow): Record<string, unknown> {
  const saleDate = row.sale_date ? String(row.sale_date).slice(0, 10) : "";
  const line = sourceLine({
    url: row.catalog_url,
    house: row.house,
    sale: row.sale_name,
    hip: row.hip,
    saleDate: saleDate || null,
    fetchedAt: new Date().toISOString(),
  });
  const url = line.officialCatalogUrl || (typeof page.officialUrl === "string" ? page.officialUrl : "");
  return {
    ...page,
    hip: page.hip || row.hip,
    saleName: page.saleName || row.sale_name,
    saleCompany: line.company,
    sourceDate: line.sourceDate,
    officialCatalogUrl: url,
    officialUrl: page.officialUrl || url,
    sale: page.sale ?? { name: row.sale_name, company: line.company, startDate: saleDate || null },
    provenance: line,
  };
}

async function storePage(row: IndexRow, prepared: Extract<Awaited<ReturnType<typeof prepareCatalogPdf>>, { ok: true }>) {
  const sale = await ensureSale(row);
  if (!sale) return null;
  const hip = await ensureHip(row, sale);
  if (!hip) return null;
  const fields = {
    source: row.house,
    document: prepared.page,
    source_sha256: prepared.sha256,
    parser_version: prepared.parserVersion,
    updated_at: new Date().toISOString(),
  };
  const existing = await supabase.from("auction_catalog_pages").select("id,hip_id").eq("hip_id", hip).maybeSingle();
  if (existing.data) {
    const updated = await supabase.from("auction_catalog_pages").update(fields).eq("hip_id", hip).select("id").single();
    if (updated.error || !updated.data) return null;
    return { pageId: updated.data.id as string, page: { ...prepared.page, id: updated.data.id, officialUrl: row.catalog_url } };
  }
  const inserted = await supabase.from("auction_catalog_pages").insert({ hip_id: hip, ...fields }).select("id").single();
  if (inserted.error || !inserted.data) return null;
  return { pageId: inserted.data.id as string, page: { ...prepared.page, id: inserted.data.id, officialUrl: row.catalog_url } };
}

async function ensureSale(row: IndexRow): Promise<string | null> {
  const house = await supabase.from("auction_houses").select("id").eq("slug", slugFor(row.house)).maybeSingle();
  let houseId = house.data?.id as string | undefined;
  if (!houseId) {
    const inserted = await supabase.from("auction_houses").insert({
      name: houseName(row.house),
      slug: slugFor(row.house),
      breed: breedForHouse(row.house),
      website: websiteFor(row.house),
    }).select("id").single();
    if (inserted.error || !inserted.data) return null;
    houseId = inserted.data.id;
  }
  const year = row.sale_date ? Number(row.sale_date.slice(0, 4)) : new Date().getUTCFullYear();
  const code = row.sale_code.slice(0, 32);
  const existing = await supabase.from("auction_sales").select("id").eq("house_id", houseId).eq("year", year).eq("sale_code", code).maybeSingle();
  if (existing.data) return existing.data.id as string;
  const inserted = await supabase.from("auction_sales").insert({
    house_id: houseId,
    breed: breedForHouse(row.house),
    sale_code: code,
    name: row.sale_name,
    year,
    start_date: row.sale_date,
    catalog_url: row.source_url || row.catalog_url,
    source: row.house,
  }).select("id").single();
  return (inserted.data?.id as string) ?? null;
}

async function ensureHip(row: IndexRow, saleId: string): Promise<string | null> {
  const existing = await supabase.from("auction_hips").select("id").eq("sale_id", saleId).eq("hip", row.hip).maybeSingle();
  if (existing.data) return existing.data.id as string;
  const inserted = await supabase.from("auction_hips").insert({
    sale_id: saleId,
    breed: breedForHouse(row.house),
    hip: row.hip,
    hip_num: Number(row.hip.replace(/\D/g, "")) || null,
    sex: row.sex,
    color: row.color,
    foaling_year: row.foaling_year,
    sire: row.sire,
    dam: row.dam,
    sire_key: row.sire_key,
    dam_key: row.dam_key,
    consignor: row.consignor,
    source_pdf_url: row.catalog_url,
  }).select("id").single();
  if (inserted.data?.id) dropAuctionSaleReads(saleId);
  return (inserted.data?.id as string) ?? null;
}

function slugFor(house: string): string {
  return qhSlug(house) ?? (house === "fasig" ? "fasig-tipton" : house === "keeneland" ? "keeneland" : "obs");
}

function houseName(house: string): string {
  return qhHouseName(house) ?? (house === "fasig" ? "Fasig-Tipton" : house === "keeneland" ? "Keeneland" : "Ocala Breeders' Sales");
}

function websiteFor(house: string): string {
  return qhWebsite(house) ?? (house === "fasig" ? "https://www.fasigtipton.com" : house === "keeneland" ? "https://www.keeneland.com" : "https://obssales.com");
}

function stripPreview(preview: ReturnType<typeof previewOf>) {
  return { sale: preview.sale, hip: preview.hip, sire: preview.sire, dam: preview.dam, foalingYear: preview.foalingYear, officialUrl: preview.officialUrl };
}

export async function refundPurchase(purchaseId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const row = await supabase.from("catalog_page_purchases").select("id,status,stripe_payment_intent_id").eq("id", purchaseId).maybeSingle();
  if (!row.data) return { ok: false, error: "That purchase is not on file." };
  if (row.data.status !== "captured") return { ok: false, error: "Only a captured purchase can be refunded." };
  await catalogStripe().refund(row.data.stripe_payment_intent_id);
  const updated = await supabase.from("catalog_page_purchases").update({ status: "refunded", refunded_at: new Date().toISOString() }).eq("id", purchaseId);
  if (updated.error) return { ok: false, error: "The refund could not be recorded." };
  return { ok: true };
}
