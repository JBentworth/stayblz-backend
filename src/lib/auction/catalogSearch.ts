/**
 * Catalog search sits behind the horse search. Names are matched without accents, then by trigram.
 * A black-type relative is a family hit, not the horse. Race stats are never read from a catalog.
 */
import { supabase } from "../supabase";
import { sendNotice } from "../notify";
import { auctionBreed, auctionNameKey, listedTitle } from "./facts";
import { matchHip } from "./match";
import type { CatalogPage } from "./catalogPage";
import { catalogFamilyNames } from "./pdfEmphasis";
import { featureOn } from "../features";
import { searchHipIndex, type ScoredIndex } from "./catalogLookup";
import { ensureStoredCatalogById } from "./catalogBuilt";
import { onlineResolveOn, peekResolve, rememberExact, resolveOnRequest, resolveOnline, scheduleResolve } from "./catalogResolve";
import { ownRank, pageKind, saleYearOf, sourceLine, type CatalogSourceLine, type PageKind } from "./catalogMatch";
import { isQhHouse } from "./qhHouses";
import { qhFoalsOf, scheduleQhBooks, searchQhCatalog, type QhSearchHit } from "./qhIndex";
import type { QhConflict } from "./qhPage";
import type { BuiltCatalog } from "./catalogBuild";

export type CatalogHit = {
  catalogPageId: string;
  horseId: string | null;
  displayName: string;
  hip: string;
  sale: string;
  saleDate: string | null;
  sire: string;
  dam: string;
  damSire: string;
  matchReason: "name" | "sire_dam" | "hip" | "family" | "title" | "consignor" | "sale";
  source: "page" | "index";
  hipIndexId?: string | null;
  foalingYear?: number | null;
  officialCatalogUrl?: string;
  identity?: "exact" | "suggested";
  lines?: { label: string; value: string; sourceUrl: string; fetchedAt: string }[];
  note?: string;
  breed?: "TB" | "QH";
  built?: BuiltCatalog;
  /** Sale company, sale, hip, official URL, and the date that line was taken from. */
  provenance?: CatalogSourceLine;
};

export type ResolveStatus = "off" | "pending" | "ready" | "miss";

export type CatalogSearch = { q: string; results: CatalogHit[]; suggestions: string[]; resolveStatus: ResolveStatus; conflict?: QhConflict };

type Row = {
  hip_id: string;
  registered_name: string;
  title: string;
  sire: string;
  dam: string;
  damsire: string;
  sex: string;
  foaling_year: number | null;
  sale_name: string;
  sale_date: string | null;
  hip: string;
  consignor: string;
  source: string;
  family_names: string;
  identity_text: string;
  family_text: string;
  horse_id: string | null;
};

const HOUSES: Record<string, string> = {
  fasig: "fasig",
  tipton: "fasig",
  keeneland: "keeneland",
  obs: "obs",
  ocala: "obs",
  heritage: "heritage",
  losalamitos: "losalamitos",
};

const RESULT_SCORE = 0.55;

export function unaccent(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "");
}

/** Lower case, accents dropped, punctuation turned into spaces. */
export function normalizeQuery(value: string): string {
  return unaccent(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

export function trigramScore(left: string, right: string): number {
  const a = trigrams(normalizeQuery(left));
  const b = trigrams(normalizeQuery(right));
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

function trigrams(value: string): Set<string> {
  const padded = `  ${value}  `;
  const grams = new Set<string>();
  for (let i = 0; i < padded.length - 2; i++) grams.add(padded.slice(i, i + 3));
  return grams;
}

function fieldScore(query: string, field: string): number {
  const q = normalizeQuery(query);
  const f = normalizeQuery(field);
  if (!q || !f) return 0;
  if (f === q) return 1;
  if (f.includes(q) || q.includes(f)) return 0.92;
  return trigramScore(q, f);
}

function parseAsk(raw: string): { text: string; hip: string; source: string; sire: string; dam: string } {
  const text = normalizeQuery(raw);
  const hip = text.match(/\bhip\s*#?\s*(\d{1,5}[a-z]?)\b/)?.[1] ?? "";
  let source = "";
  const compact = text.replace(/\s+/g, "");
  for (const [word, code] of Object.entries(HOUSES)) {
    if (text.includes(word) || compact.includes(word.replace(/\s+/g, ""))) source = code;
  }
  const cross = text.match(/^(.+?)\s+x\s+(.+)$/);
  return { text, hip, source, sire: cross?.[1]?.trim() ?? "", dam: cross?.[2]?.trim() ?? "" };
}

function sireDamSplit(text: string): { sire: string; dam: string } | null {
  const words = text.split(" ").filter(Boolean);
  if (words.length < 2) return null;
  let best: { sire: string; dam: string; score: number } | null = null;
  for (let i = 1; i < words.length; i++) {
    const sire = words.slice(0, i).join(" ");
    const dam = words.slice(i).join(" ");
    if (sire.length < 3 || dam.length < 3) continue;
    const score = sire.length + dam.length;
    if (!best || score > best.score) best = { sire, dam, score };
  }
  return best ? { sire: best.sire, dam: best.dam } : null;
}

function displayName(row: Row): string {
  if (row.registered_name.trim()) return row.registered_name.trim();
  const sex = row.sex ? ` ${row.sex}` : "";
  const year = row.foaling_year ? `, ${row.foaling_year}` : "";
  const parents = [row.sire, row.dam].filter(Boolean).join(" – ");
  return `${parents}${sex}${year}`.trim() || row.title || `Hip ${row.hip}`;
}

function day(value: string | null): string | null {
  return value ? String(value).slice(0, 10) : null;
}

function hit(row: Row, reason: CatalogHit["matchReason"]): CatalogHit {
  return {
    catalogPageId: "",
    horseId: row.horse_id,
    displayName: displayName(row),
    hip: row.hip,
    sale: row.sale_name,
    saleDate: day(row.sale_date),
    sire: row.sire,
    dam: row.dam,
    damSire: row.damsire ?? "",
    matchReason: reason,
    source: "page",
  };
}

type Scored = { row: Row; score: number; reason: CatalogHit["matchReason"] };

function scoreRow(row: Row, ask: ReturnType<typeof parseAsk>): Scored | null {
  if (ask.hip && row.hip.toLowerCase() === ask.hip && (!ask.source || row.source === ask.source)) {
    return { row, score: 1, reason: "hip" };
  }
  if (ask.hip && row.hip.toLowerCase() !== ask.hip) return null;
  const name = fieldScore(ask.text, row.registered_name);
  const title = fieldScore(ask.text, row.title);
  const sireQ = ask.sire || sireDamSplit(ask.text)?.sire || "";
  const damQ = ask.dam || sireDamSplit(ask.text)?.dam || "";
  const sire = fieldScore(sireQ, row.sire);
  const dam = fieldScore(damQ, row.dam);
  const parents = sireQ && damQ ? Math.min(sire, dam) : 0;
  const consignor = fieldScore(ask.text, row.consignor);
  const sale = fieldScore(ask.text, row.sale_name);
  const family = Math.max(
    ...row.family_names.split("\n").map((name) => fieldScore(ask.text, name)),
    0,
  );
  const horseScore = Math.max(name, title, parents, consignor, sale);
  if (family >= RESULT_SCORE && family > horseScore) return { row, score: family, reason: "family" };
  if (ask.hip) return null;
  if (parents >= 0.5 && parents >= name && parents >= title) return { row, score: parents, reason: "sire_dam" };
  if (name >= RESULT_SCORE) return { row, score: name, reason: "name" };
  if (title >= RESULT_SCORE) return { row, score: title, reason: "title" };
  if (consignor >= 0.7) return { row, score: consignor, reason: "consignor" };
  if (sale >= 0.7) return { row, score: sale, reason: "sale" };
  return null;
}

const SEARCH_COLS =
  "hip_id,registered_name,title,sire,dam,damsire,sex,foaling_year,sale_name,sale_date,hip,consignor,source,family_names,identity_text,family_text,horse_id";

const CATALOG_MEMO_MS = 5 * 60_000;
const CATALOG_EMPTY_MS = 30_000;
const catalogMemo = new Map<string, { at: number; value: CatalogSearch }>();
let catalogSearchEmpty: { at: number; empty: boolean } | null = null;
const suggestBuckets = new Map<string, { at: number; names: string[] }>();

function catalogMemoOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

function catalogMemoKey(fields: { q: string; name: string; sire: string; dam: string; year: number | null; breed: string }) {
  return JSON.stringify(fields);
}

/** Production catalog search rows are empty. Skip the ilike scans until a row appears. */
async function catalogSearchReady(): Promise<boolean> {
  const now = Date.now();
  if (catalogSearchEmpty && now - catalogSearchEmpty.at < CATALOG_EMPTY_MS) return !catalogSearchEmpty.empty;
  const probe = await supabase.from("auction_catalog_search").select("hip_id").limit(1);
  if (probe.error) return true;
  const empty = !probe.data?.length;
  catalogSearchEmpty = { at: now, empty };
  return !empty;
}

async function candidates(ask: ReturnType<typeof parseAsk>, extra: string[] = []): Promise<Row[]> {
  if (!(await catalogSearchReady())) return [];
  const found = new Map<string, Row>();
  const take = (data: Row[] | null) => {
    for (const row of data ?? []) found.set(row.hip_id, row);
  };
  if (ask.hip) {
    const exact = await supabase.from("auction_catalog_search").select(SEARCH_COLS).eq("hip", ask.hip.toUpperCase()).limit(20);
    if (!exact.error) take(exact.data as Row[]);
  }
  const pages = (column: "identity_text" | "family_text", like: string, limit: number) =>
    supabase.from("auction_catalog_search").select(SEARCH_COLS).ilike(column, like).limit(limit);
  const tokens = [...new Set([...ask.text.split(" "), ...extra].filter((token) => token.length >= 3).slice(0, 6))];
  const letter = ask.text[0] ?? "";
  // Asked together, kept in this order.
  const answers = await Promise.all([
    ...tokens.flatMap((token) => [pages("identity_text", `%${token}%`, 40), pages("family_text", `%${token}%`, 40)]),
    ...(/[a-z]/.test(letter) ? [pages("identity_text", `${letter}%`, 80)] : []),
  ]);
  for (const answer of answers) if (!answer.error) take(answer.data as Row[]);
  return [...found.values()];
}

async function pageIds(hipIds: string[]): Promise<Map<string, string>> {
  if (!hipIds.length) return new Map();
  const { data, error } = await supabase.from("auction_catalog_pages").select("id,hip_id").in("hip_id", hipIds).limit(50);
  if (error || !data) return new Map();
  return new Map(data.map((row: { id: string; hip_id: string }) => [row.hip_id, row.id]));
}

export type CatalogFields = { q?: string; name?: string; sire?: string; dam?: string; year?: number | null; breed?: string };

function clip(value: string | undefined): string {
  return (value ?? "").trim().slice(0, 80);
}

/** A string is the old single box. Name, sire, and dam are separate when the sheet sends them. */
export async function searchCatalog(raw: string | CatalogFields): Promise<CatalogSearch> {
  const fields: Required<Omit<CatalogFields, "year">> & { year: number | null } = typeof raw === "string"
    ? { q: clip(raw), name: "", sire: "", dam: "", year: null, breed: "" }
    : { q: clip(raw.q), name: clip(raw.name), sire: clip(raw.sire), dam: clip(raw.dam), year: raw.year ?? null, breed: auctionBreed(raw.breed) ?? "" };
  const key = catalogMemoKey(fields);
  if (catalogMemoOn()) {
    const hit = catalogMemo.get(key);
    if (hit && Date.now() - hit.at < CATALOG_MEMO_MS) return hit.value;
  }
  const value = await searchCatalogNow(fields);
  if (catalogMemoOn()) {
    catalogMemo.set(key, { at: Date.now(), value });
    if (catalogMemo.size > 400) {
      const oldest = catalogMemo.keys().next().value;
      if (oldest !== undefined) catalogMemo.delete(oldest);
    }
  }
  return value;
}

async function searchCatalogNow(fields: Required<Omit<CatalogFields, "year">> & { year: number | null }): Promise<CatalogSearch> {
  const shown = fields.q || fields.name || [fields.sire, fields.dam].filter(Boolean).join(" x ");
  const searchable = [fields.q, fields.name, fields.sire, fields.dam].some((part) => normalizeQuery(part).length >= 2);
  if (!searchable) return { q: shown, results: [], suggestions: [], resolveStatus: "off" };
  // The single box takes a horse, a sire or a dam.
  const parent = fields.name || fields.sire || fields.dam || fields.breed === "TB" ? "" : fields.q;
  if (fields.breed === "QH") {
    const [qh, foals] = await Promise.all([searchQhCatalog(fields), qhFoalsOf(parent)]);
    const results = await fillCatalogDamSire(groupCatalogHits(arrangeHits(fields, dedupeCatalog([...qh.hits, ...foals].map(qhHit)), false)).slice(0, 12));
    const resolveStatus = results.length ? "ready" : qhResolveStatus();
    const suggestions = results.length ? [] : await suggestNames(fields.name || fields.dam || fields.sire || fields.q || shown);
    return { q: shown, results, suggestions, resolveStatus, ...(qh.conflict ? { conflict: qh.conflict } : {}) };
  }
  const ask = parseAsk(fields.q);
  if (fields.sire) ask.sire = normalizeQuery(fields.sire);
  if (fields.dam) ask.dam = normalizeQuery(fields.dam);
  const quarter = fields.breed === "TB" ? Promise.resolve({ hits: [] as QhSearchHit[], conflict: null }) : searchQhCatalog(fields);
  const extra = [fields.name, fields.sire, fields.dam].flatMap((part) => normalizeQuery(part).split(" ")).filter((token) => token.length >= 3);
  // Miss-path reads start beside the hip index. An exact index hit still ignores them.
  const indexedWait = featureOn("catalogLookup") ? indexedRows(fields, ask.hip) : Promise.resolve([] as ScoredIndex[]);
  const missWait = Promise.all([candidates(ask, extra).catch(() => null), onlineHits(fields), quarter, qhFoalsOf(parent)]);
  const indexed = await indexedWait;
  if (featureOn("catalogLookup") && !resolveOnRequest()) {
    const asked = fields.name || (!fields.sire && !fields.dam ? fields.q : "");
    const exact = indexResults(indexed, { ...fields, name: asked }).filter((hit) => hit.identity === "exact");
    if (exact.length) {
      // A Quarter Horse and a Thoroughbred can carry the same name. Both are shown.
      const alsoQh = (await quarter).hits.filter((hit) => hit.identity === "exact").map(qhHit);
      const merged = await fillCatalogDamSire(groupCatalogHits(arrangeHits(fields, [...exact.map((hit) => ({ ...hit, breed: "TB" as const })), ...alsoQh], false)).slice(0, 12));
      return { q: shown, results: merged, suggestions: [], resolveStatus: "ready" };
    }
  }
  const [rows, online, qh, foals] = await missWait;
  if (!rows) return { q: shown, results: [], suggestions: [], resolveStatus: "off" };
  const ranked = rows
    .filter((row) => !isQhHouse(row.source))
    .map((row) => scoreRow(row, ask))
    .filter((row): row is Scored => !!row && row.score >= RESULT_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
  const ids = await pageIds(ranked.map((row) => row.row.hip_id));
  const results = ranked.map((row) => ({ ...hit(row.row, row.reason), catalogPageId: ids.get(row.row.hip_id) ?? row.row.hip_id }));
  const indexHits = indexResults(indexed, fields);
  const merged = groupCatalogHits(arrangeHits(
    fields,
    dedupeCatalog([
      ...qh.hits.map(qhHit),
      ...online.hits.map((hit) => ({ ...hit, breed: "TB" as const })),
      ...results.map((hit) => ({ ...hit, breed: "TB" as const })),
      ...indexHits.map((hit) => ({ ...hit, breed: "TB" as const })),
      ...foals.map(qhHit),
    ]),
    online.status === "pending",
  )).slice(0, 12);
  const suggestions = merged.length ? [] : await suggestNames(fields.name || fields.dam || fields.sire || fields.q || shown);
  let resolveStatus = merged.length ? "ready" : online.status;
  if (!merged.length && fields.breed === "QH") resolveStatus = qhResolveStatus();
  if (!resolveOnRequest()) {
    for (const hit of merged) {
      if (hit.breed !== "QH" && hit.identity === "exact" && hit.hipIndexId) ensureStoredCatalogById(hit.hipIndexId);
    }
  }
  return { q: shown, results: await fillCatalogDamSire(merged), suggestions, resolveStatus, ...(qh.conflict ? { conflict: qh.conflict } : {}) };
}

function damSireFromBuilt(built: BuiltCatalog | undefined): string {
  const named = built?.bracket?.find((row) => row.role === "ds")?.name;
  return typeof named === "string" ? named.trim() : "";
}

export async function fillCatalogDamSire(hits: CatalogHit[]): Promise<CatalogHit[]> {
  const missing = hits.filter((hit) => !hit.damSire && hit.hip);
  if (!missing.length) return hits;
  const hips = [...new Set(missing.map((hit) => hit.hip))];
  const { data } = await supabase.from("auction_catalog_search").select("hip,sale_name,sire,dam,damsire").in("hip", hips).limit(80);
  const rows = data ?? [];
  return hits.map((hit) => {
    if (hit.damSire) return hit;
    const found = rows.find((row) => row.hip === hit.hip && (!hit.sale || row.sale_name === hit.sale) && (!hit.sire || row.sire === hit.sire) && (!hit.dam || row.dam === hit.dam));
    return found?.damsire ? { ...hit, damSire: String(found.damsire) } : hit;
  });
}

function qhResolveStatus(): ResolveStatus {
  if (!featureOn("qhCatalogs")) return "off";
  return scheduleQhBooks() ? "pending" : "miss";
}

async function onlineHits(fields: { q: string; name: string; sire: string; dam: string; year: number | null }): Promise<{ hits: CatalogHit[]; status: ResolveStatus }> {
  if (!featureOn("catalogLookup") || !onlineResolveOn()) return { hits: [], status: "off" };
  const ask = { name: fields.name || (!fields.sire && !fields.dam ? fields.q : ""), sire: fields.sire, dam: fields.dam, year: fields.year };
  if (auctionNameKey(ask.name).length < 3 && auctionNameKey(ask.sire).length < 3) return { hits: [], status: "off" };
  const cached = await peekResolve(ask);
  if (cached?.length) {
    await rememberExact(cached).catch(() => undefined);
    return { hits: await withIndexIds(cached.map(resolveHit)), status: "ready" };
  }
  // Tests wait. A live request returns the index immediately and finishes the sale-site read off to the side,
  // so a book cannot stall paddock alerts and unread messages.
  if (resolveOnRequest()) {
    try {
      const hits = await withIndexIds(await resolvedHits(fields));
      return { hits, status: hits.length ? "ready" : "miss" };
    } catch {
      return { hits: [], status: "miss" };
    }
  }
  if (!ask.sire || !ask.dam) return { hits: [], status: "ready" };
  return { hits: [], status: scheduleResolve(ask) ? "pending" : "miss" };
}

/** A title of "Sire – Dam, 2019" is an unnamed hip. A registered name is the horse the page is about. */
function printedName(hit: CatalogHit): string {
  const title = hit.displayName.trim();
  const parents = [hit.sire, hit.dam].filter(Boolean).join(" – ");
  if (title.startsWith("Unnamed, by ")) return "";
  if (!title || (parents && (title === parents || title.startsWith(`${parents},`) || title.startsWith(`${parents} `)))) return "";
  return title;
}

function factOf(hit: CatalogHit): { name: string; sire: string; dam: string; foalingYear: number | null; saleYear: number | null } {
  const foalingYear = hit.foalingYear ?? null;
  return {
    name: printedName(hit),
    sire: hit.sire,
    dam: hit.dam,
    foalingYear,
    saleYear: saleYearOf(hit.officialCatalogUrl || "", hit.saleDate, foalingYear),
  };
}

/** Drop another horse and the wrong year. Prefer the yearling page. While a fetch is still running, don't lead with a later sale. */
function arrangeHits(ask: { name: string; sire: string; dam: string; year: number | null }, hits: CatalogHit[], pending: boolean): CatalogHit[] {
  if (!auctionNameKey(ask.sire) || !auctionNameKey(ask.dam)) return hits;
  const tagged = hits.map((hit) => ({ hit, kind: pageKind(ask, factOf(hit)) as PageKind }));
  const kept = tagged.filter((row) => row.kind !== "reject");
  const found = kept.some((row) => row.kind === "found");
  const visible = pending && !found ? [] : kept;
  return visible
    .sort((a, b) => ownRank(ask, factOf(a.hit)) - ownRank(ask, factOf(b.hit)) || a.hit.hip.localeCompare(b.hit.hip))
    .map((row) => ({ ...row.hit, identity: row.kind === "found" ? "exact" as const : "suggested" as const }));
}

function qhHit(hit: QhSearchHit): CatalogHit {
  return {
    catalogPageId: hit.id,
    hipIndexId: hit.id,
    horseId: null,
    displayName: hit.displayName,
    hip: hit.hip,
    sale: hit.sale,
    saleDate: hit.saleDate,
    sire: hit.sire,
    dam: hit.dam,
    damSire: damSireFromBuilt(hit.built),
    ...(hit.foalingYear ? { foalingYear: hit.foalingYear } : {}),
    ...(hit.officialCatalogUrl.startsWith("https://") ? { officialCatalogUrl: hit.officialCatalogUrl } : {}),
    matchReason: hit.matchReason,
    source: "index",
    identity: hit.identity,
    breed: "QH",
    ...(hit.note ? { note: hit.note } : {}),
    ...(hit.built ? { built: hit.built } : {}),
    ...provenance(hit.officialCatalogUrl, hit.sale, hit.hip, hit.saleDate),
  };
}

/** One search row per horse. A later sale of the same sire, dam, and foal year stays behind the first hit. */
export function groupCatalogHits(hits: CatalogHit[]): CatalogHit[] {
  const order: string[] = [];
  const byKey = new Map<string, CatalogHit>();
  for (const hit of hits) {
    const key = [
      hit.breed ?? "TB",
      auctionNameKey(printedName(hit)),
      auctionNameKey(hit.sire),
      auctionNameKey(hit.dam),
      hit.foalingYear ?? "",
    ].join("|");
    const have = byKey.get(key);
    if (!have) {
      order.push(key);
      byKey.set(key, { ...hit, sire: hit.sire || "", dam: hit.dam || "", foalingYear: hit.foalingYear ?? null });
      continue;
    }
    if (have.foalingYear == null && hit.foalingYear != null) have.foalingYear = hit.foalingYear;
    if (!have.sire && hit.sire) have.sire = hit.sire;
    if (!have.dam && hit.dam) have.dam = hit.dam;
  }
  return order.map((key) => byKey.get(key)!);
}

function dedupeCatalog(rows: CatalogHit[]): CatalogHit[] {
  const kept: CatalogHit[] = [];
  for (const row of rows) {
    const same = kept.find((have) => (have.breed ?? "TB") === (row.breed ?? "TB") && have.hip.toLowerCase() === row.hip.toLowerCase() && auctionNameKey(have.sire) === auctionNameKey(row.sire) && auctionNameKey(have.dam) === auctionNameKey(row.dam));
    if (!same) kept.push(row);
  }
  return kept;
}

async function resolvedHits(fields: { q: string; name: string; sire: string; dam: string; year: number | null }): Promise<CatalogHit[]> {
  const name = fields.name || (!fields.sire && !fields.dam ? fields.q : "");
  if (auctionNameKey(name).length < 3 && auctionNameKey(fields.sire).length < 3) return [];
  try {
    const hits = await resolveOnline({ name, sire: fields.sire, dam: fields.dam, year: fields.year });
    return hits.map((hit) => ({
      catalogPageId: "",
      horseId: null,
      displayName: hit.displayName,
      hip: hit.hip,
      sale: hit.sale,
      saleDate: hit.saleDate,
      sire: hit.sire,
      dam: hit.dam,
      damSire: "",
      ...(hit.foalingYear ? { foalingYear: hit.foalingYear } : {}),
      ...(hit.officialCatalogUrl.startsWith("https://") ? { officialCatalogUrl: hit.officialCatalogUrl } : {}),
      matchReason: hit.identity === "exact" ? "name" as const : "sire_dam" as const,
      source: "index" as const,
      identity: hit.identity,
      lines: hit.lines,
      ...(hit.note ? { note: hit.note } : {}),
      ...provenance(hit.officialCatalogUrl, hit.sale, hit.hip, hit.saleDate, hit.lines.find((line) => line.fetchedAt)?.fetchedAt),
    }));
  } catch {
    return [];
  }
}

function provenance(url: string, sale: string, hip: string, saleDate: string | null, fetchedAt?: string): { provenance: CatalogSourceLine } | Record<string, never> {
  const line = sourceLine({ url, sale, hip, saleDate, fetchedAt });
  if (!line.officialCatalogUrl && !line.sale) return {};
  return { provenance: line };
}

function resolveHit(hit: Awaited<ReturnType<typeof resolveOnline>>[number]): CatalogHit {
  return {
    catalogPageId: "",
    horseId: null,
    displayName: hit.displayName,
    hip: hit.hip,
    sale: hit.sale,
    saleDate: hit.saleDate,
    sire: hit.sire,
    dam: hit.dam,
    damSire: "",
    ...(hit.foalingYear ? { foalingYear: hit.foalingYear } : {}),
    ...(hit.officialCatalogUrl.startsWith("https://") ? { officialCatalogUrl: hit.officialCatalogUrl } : {}),
    matchReason: hit.identity === "exact" ? "name" as const : "sire_dam" as const,
    source: "index" as const,
    identity: hit.identity,
    lines: hit.lines,
    ...(hit.note ? { note: hit.note } : {}),
    ...provenance(hit.officialCatalogUrl, hit.sale, hit.hip, hit.saleDate, hit.lines.find((line) => line.fetchedAt)?.fetchedAt),
  };
}

/** The id the catalog page opens. A cached hit learns it from the hip index after the row is stored. */
async function withIndexIds(hits: CatalogHit[]): Promise<CatalogHit[]> {
  const urls = [...new Set(hits.map((hit) => hit.officialCatalogUrl).filter((url): url is string => !!url?.startsWith("https://")))];
  if (!urls.length) return hits;
  const found = await supabase.from("auction_hip_index").select("id,catalog_url").in("catalog_url", urls);
  const ids = new Map((found.data ?? []).map((row) => [row.catalog_url as string, row.id as string]));
  return hits.map((hit) => {
    const id = hit.hipIndexId || ids.get(hit.officialCatalogUrl || "");
    return id ? { ...hit, hipIndexId: id, catalogPageId: id } : hit;
  });
}

/** A yearling page that does not print the name still belongs to the horse he was named later. */
function nameNote(
  row: { registered_name?: string; sale_name: string; catalog_url: string },
  fields: { name: string },
): string {
  if (!fields.name || auctionNameKey(row.registered_name || "") !== auctionNameKey(fields.name)) return "";
  if (/digital\.fasigtipton\.com/i.test(row.catalog_url)) return "";
  if (!/yearling/i.test(row.sale_name)) return "";
  return "Sold as an unnamed yearling";
}

function indexIdentity(
  row: { registered_name?: string; sire: string; dam: string; foaling_year: number | null },
  fields: { name: string; sire: string; dam: string; year: number | null },
): "exact" | "suggested" {
  const named = auctionNameKey(row.registered_name || "");
  const asked = auctionNameKey(fields.name);
  if (!named || !asked || named !== asked) return "suggested";
  if (fields.sire && auctionNameKey(row.sire) !== auctionNameKey(fields.sire)) return "suggested";
  if (fields.dam && auctionNameKey(row.dam) !== auctionNameKey(fields.dam)) return "suggested";
  if (fields.year != null && row.foaling_year != null && fields.year !== row.foaling_year) return "suggested";
  return "exact";
}

type IndexAsk = { q: string; name: string; sire: string; dam: string; year: number | null; breed?: string };

/** The index rows that fit what was typed. Breed, when known, keeps Quarter Horses off Thoroughbred hips. */
async function indexedRows(fields: IndexAsk, hip: string): Promise<ScoredIndex[]> {
  try {
    const breed = auctionBreed(fields.breed) ?? "";
    const rows = await searchHipIndex({ q: fields.q, name: fields.name, sire: fields.sire, dam: fields.dam, hip, year: fields.year, breed });
    if (breed === "QH") return rows.filter((row) => row.breed === "QH" || isQhHouse(row.house));
    return rows.filter((row) => !isQhHouse(row.house) && row.breed !== "QH");
  } catch {
    return [];
  }
}

function indexResults(rows: ScoredIndex[], fields: IndexAsk): CatalogHit[] {
  return rows.map((row) => ({
    catalogPageId: row.id,
    hipIndexId: row.id,
    horseId: null,
    displayName: listedTitle(row),
    hip: row.hip,
    sale: row.sale_name,
    saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : null,
    sire: row.sire,
    dam: row.dam,
    damSire: "",
    ...(row.foaling_year ? { foalingYear: row.foaling_year } : {}),
    ...(row.catalog_url.startsWith("https://") ? { officialCatalogUrl: row.catalog_url } : {}),
    matchReason: row.matchReason,
    source: "index" as const,
    identity: indexIdentity(row, fields),
    ...(nameNote(row, fields) ? { note: nameNote(row, fields) } : {}),
    ...provenance(row.catalog_url, row.sale_name, row.hip, row.sale_date ? String(row.sale_date).slice(0, 10) : null),
  }));
}

/** Up to five closest names when nothing matched. Horses, stallions, and catalog names. */
export async function suggestNames(raw: string): Promise<string[]> {
  const q = normalizeQuery(raw);
  if (q.length < 2) return [];
  const letter = q[0] ?? "";
  const like = `${letter}%`;
  const names: string[] = [];
  const cached = catalogMemoOn() ? suggestBuckets.get(letter) : undefined;
  if (cached && Date.now() - cached.at < CATALOG_MEMO_MS) {
    names.push(...cached.names);
  } else {
    const catalogPages = (await catalogSearchReady())
      ? Promise.all(
          ["registered_name", "sire", "dam", "title"].map((column) =>
            supabase.from("auction_catalog_search").select("registered_name,sire,dam,title").ilike(column, like).limit(40),
          ),
        )
      : Promise.resolve([]);
    const [horses, stallions, pages] = await Promise.all([
      supabase.from("racing_horses").select("name").ilike("name", like).limit(80),
      supabase.from("stallions").select("name").ilike("name", like).limit(80),
      catalogPages,
    ]);
    for (const row of horses.data ?? []) names.push(row.name);
    for (const row of stallions.data ?? []) names.push(row.name);
    for (const page of pages) for (const row of page.data ?? []) names.push(row.registered_name, row.sire, row.dam, row.title);
    if (catalogMemoOn()) suggestBuckets.set(letter, { at: Date.now(), names: [...names] });
  }
  const best = new Map<string, { name: string; score: number }>();
  for (const name of names) {
    const clean = name?.trim();
    if (!clean) continue;
    const score = trigramScore(q, clean);
    if (score < 0.3) continue;
    const key = normalizeQuery(clean);
    const have = best.get(key);
    if (!have || score > have.score) best.set(key, { name: clean, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 5).map((row) => row.name);
}

export async function refreshCatalogIndex(hipId: string): Promise<void> {
  const page = await supabase.from("auction_catalog_pages").select("hip_id,document,linked_horse_id").eq("hip_id", hipId).maybeSingle();
  if (page.error || !page.data) return;
  const hip = await supabase.from("auction_hips").select("sale_id,horse_name,foaling_year").eq("id", hipId).maybeSingle();
  if (hip.error || !hip.data) return;
  const sale = await supabase.from("auction_sales").select("name,start_date,breed").eq("id", hip.data.sale_id).maybeSingle();
  const confirmed = await supabase.from("hip_matches").select("horse_id").eq("hip_id", hipId).eq("confirmed", true).eq("rejected", false).limit(1);
  const horseId = (page.data.linked_horse_id as string | null) || (confirmed.data?.[0]?.horse_id as string | undefined) || null;
  let registered = String(hip.data.horse_name ?? "");
  if (horseId) {
    const horse = await supabase.from("racing_horses").select("name").eq("id", horseId).maybeSingle();
    if (horse.data?.name) registered = String(horse.data.name);
  }
  const doc = page.data.document as CatalogPage;
  const family = catalogFamilyNames(doc.paragraphs);
  const parsedYear = doc.foalingDate ? Number(doc.foalingDate.slice(0, 4)) : hip.data.foaling_year;
  const year = Number.isInteger(parsedYear) ? parsedYear : null;
  const row = {
    registered_name: registered.slice(0, 80),
    title: (doc.title ?? "").slice(0, 80),
    sire: (doc.pedigree?.sire?.name ?? "").slice(0, 80),
    dam: (doc.pedigree?.dam?.name ?? "").slice(0, 80),
    damsire: (doc.pedigree?.grandparents?.[2]?.name || doc.dams?.[0]?.by || "").slice(0, 80),
    sex: (doc.sex ?? "").slice(0, 20),
    foaling_year: year,
    sale_name: String(sale.data?.name ?? "").slice(0, 160),
    sale_date: sale.data?.start_date ?? null,
    hip: doc.hip,
    consignor: (doc.consignor ?? "").slice(0, 160),
    source: doc.source,
    family_names: family.join("\n").slice(0, 4000),
    identity_text: "",
    family_text: normalizeQuery(family.join(" ")),
    horse_id: horseId,
  };
  row.identity_text = normalizeQuery(
    [row.registered_name, row.title, row.sire, row.dam, row.damsire, row.foaling_year ?? "", row.sale_name, row.hip, row.consignor, row.source].join(" "),
  );
  const existing = await supabase.from("auction_catalog_search").select("hip_id").eq("hip_id", hipId).maybeSingle();
  if (existing.data) await supabase.from("auction_catalog_search").update(row).eq("hip_id", hipId);
  else await supabase.from("auction_catalog_search").insert({ hip_id: hipId, ...row });
  if (registered.trim()) await notifySearchAlerts(registered.trim(), horseId ? `/racing/horses/${horseId}` : `/search/catalog?q=${encodeURIComponent(registered.trim())}`);
}

/** One bell per saved search, the first time that name appears. */
export async function notifySearchAlerts(name: string, link: string): Promise<void> {
  const key = normalizeQuery(name).slice(0, 80);
  if (key.length < 2) return;
  const waiting = await supabase.from("search_alerts").select("id,user_id").eq("normalized_query", key).is("notified_at", null).limit(50);
  if (waiting.error || !waiting.data?.length) return;
  const stamp = new Date().toISOString();
  for (const row of waiting.data) {
    await supabase.from("search_alerts").update({ notified_at: stamp }).eq("id", row.id).is("notified_at", null);
  }
  await sendNotice({
    kind: "search",
    to: waiting.data.map((row: { user_id: string }) => row.user_id),
    title: `Now on Stayblz: ${name}`,
    body: `${name} is on Stayblz.`,
    link,
    ref: `search:${key}`,
  });
}

export async function ensureCatalogHorse(pageId: string): Promise<{ horseId: string; created: boolean; claimed: false } | null> {
  const page = await supabase.from("auction_catalog_pages").select("id,hip_id,document,linked_horse_id").eq("id", pageId).maybeSingle();
  if (page.error || !page.data) return null;
  if (page.data.linked_horse_id) return { horseId: page.data.linked_horse_id, created: false, claimed: false };
  await matchHip(page.data.hip_id);
  const confirmed = await supabase.from("hip_matches").select("horse_id").eq("hip_id", page.data.hip_id).eq("confirmed", true).eq("rejected", false).limit(1);
  const already = confirmed.data?.[0]?.horse_id as string | undefined;
  if (already) {
    await supabase.from("auction_catalog_pages").update({ linked_horse_id: already }).eq("hip_id", page.data.hip_id);
    await refreshCatalogIndex(page.data.hip_id);
    return { horseId: already, created: false, claimed: false };
  }
  const doc = page.data.document as CatalogPage;
  const hip = await supabase.from("auction_hips").select("sale_id,horse_name,foaling_year,sire,dam").eq("id", page.data.hip_id).maybeSingle();
  const sale = hip.data ? await supabase.from("auction_sales").select("breed").eq("id", hip.data.sale_id).maybeSingle() : null;
  const breed = auctionBreed(sale?.data?.breed) === "QH" ? "quarter_horse" : "thoroughbred";
  const sire = doc.pedigree?.sire?.name || hip.data?.sire || "";
  const dam = doc.pedigree?.dam?.name || hip.data?.dam || "";
  const registered = String(hip.data?.horse_name ?? "").trim();
  let name = (registered || `${sire} x ${dam}` || doc.title || `Hip ${doc.hip}`).replace(/\s+/g, " ").trim().slice(0, 40);
  if (!name) name = `Hip ${doc.hip}`;
  const year = doc.foalingDate ? Number(doc.foalingDate.slice(0, 4)) : hip.data?.foaling_year ?? null;
  const sex = ["colt", "filly", "gelding", "horse", "mare", "ridgling"].includes(doc.sex) ? doc.sex : "";
  const inserted = await supabase
    .from("racing_horses")
    .insert({
      name,
      country: "",
      foaled_year: year,
      sex,
      color: (doc.color ?? "").slice(0, 30),
      sire: sire.slice(0, 40),
      dam: dam.slice(0, 40),
      breed,
    })
    .select("id")
    .single();
  if (inserted.error || !inserted.data) return null;
  const horseId = inserted.data.id as string;
  await supabase.from("hip_matches").insert({
    hip_id: page.data.hip_id,
    horse_id: horseId,
    score: 0.96,
    method: "sire_dam_year",
    confirmed: true,
  });
  await supabase.from("sales_history").update({ horse_id: horseId }).eq("hip_id", page.data.hip_id);
  await supabase.from("auction_catalog_pages").update({ linked_horse_id: horseId }).eq("hip_id", page.data.hip_id);
  await refreshCatalogIndex(page.data.hip_id);
  return { horseId, created: true, claimed: false };
}

export async function saveSearchAlert(userId: string, raw: string): Promise<{ id: string; created: boolean; count: number } | { error: "too_many" | "short" }> {
  const normalized = normalizeQuery(raw).slice(0, 80);
  if (normalized.length < 2) return { error: "short" };
  const existing = await supabase.from("search_alerts").select("id").eq("user_id", userId).eq("normalized_query", normalized).maybeSingle();
  const count = await supabase.from("search_alerts").select("id").eq("user_id", userId).limit(21);
  const total = count.data?.length ?? 0;
  if (existing.data) return { id: existing.data.id, created: false, count: total };
  if (total >= 20) return { error: "too_many" };
  const inserted = await supabase.from("search_alerts").insert({ user_id: userId, normalized_query: normalized }).select("id").single();
  if (inserted.error || !inserted.data) return { error: "short" };
  return { id: inserted.data.id, created: true, count: total + 1 };
}

