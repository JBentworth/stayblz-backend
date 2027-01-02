/**
 * Auction sale rows for Claim Game cards.
 * Loaded only during background board enrichment. Live /board and /entries
 * reads copy whatever the snapshot already stored.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { horseNameKey } from "./entriesEnrich";
import { auctionNameKey } from "./auction/facts";
import { sameHorseCompatible } from "./claimPickEnrich";
import { yieldEvery, yieldLoop } from "./yieldLoop";

type Row = Record<string, unknown>;

export type ClaimAuctionSaleStatus = "sold" | "rna" | "out" | "private_sale";

export type ClaimAuctionSale = {
  saleName: string | null;
  saleDate: string | null;
  year: number | null;
  hip: string | null;
  status: ClaimAuctionSaleStatus | null;
  price: number | null;
  consignor: string | null;
  buyer: string | null;
};

export type AuctionSaleEntry = {
  horseName: string;
  sire?: string | null;
  dam?: string | null;
  sex?: string | null;
  salesHistory?: unknown;
  auctionSaleHistory?: ClaimAuctionSale[] | null;
};

const HIP_COLUMNS = "id,sale_id,hip,horse_name,sire,dam,sex,consignor,name_key";
const SALE_COLUMNS = "id,name,year,start_date";
const HISTORY_COLUMNS = "hip_id,sale_id,hip,status,price,buyer,consignor,sale_date";
const IN_BATCH = 80;
const PAGE = 1000;
const MAX_ROWS_PER_HORSE = 12;
const STATUSES = new Set<ClaimAuctionSaleStatus>(["sold", "rna", "out", "private_sale"]);

function text(value: unknown): string | null {
  if (typeof value !== "string") return value == null ? null : String(value).trim() || null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed || null;
}

function num(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function day(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  return match ? match[1]! : null;
}

function nameKey(name: string) {
  return auctionNameKey(name) || horseNameKey(name) || name.trim().toLowerCase();
}

function hipNameKey(hip: Row) {
  return text(hip.name_key) || nameKey(String(hip.horse_name ?? ""));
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
  const unique = [...new Set(values.filter((value) => value.length >= 1))];
  if (!unique.length) return { rows, error: null };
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
    await yieldLoop();
  }
  return { rows, error: null };
}

function saleStatus(value: unknown): ClaimAuctionSaleStatus | null {
  const token = text(value)?.toLowerCase() ?? "";
  return STATUSES.has(token as ClaimAuctionSaleStatus) ? token as ClaimAuctionSaleStatus : null;
}

function saleRow(hip: Row, sale: Row | undefined, history: Row | undefined): ClaimAuctionSale {
  const consignor = text(history?.consignor) || text(hip.consignor);
  const price = history?.price == null || history.price === "" ? null : num(history.price);
  return {
    saleName: text(sale?.name),
    saleDate: day(history?.sale_date) ?? day(sale?.start_date),
    year: num(sale?.year),
    hip: text(history?.hip) || text(hip.hip),
    status: saleStatus(history?.status),
    price: price != null && price >= 0 ? price : null,
    consignor,
    buyer: text(history?.buyer),
  };
}

function saleKey(row: ClaimAuctionSale) {
  return [
    (row.saleName ?? "").toLowerCase(),
    row.year ?? "",
    row.saleDate ?? "",
    (row.hip ?? "").toLowerCase(),
    row.status ?? "",
    row.price ?? "",
  ].join("|");
}

export function dedupeAuctionSales(rows: ClaimAuctionSale[]): ClaimAuctionSale[] {
  const kept: ClaimAuctionSale[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = saleKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(row);
  }
  kept.sort((left, right) => {
    const leftDate = left.saleDate ?? (left.year != null ? `${left.year}-01-01` : "");
    const rightDate = right.saleDate ?? (right.year != null ? `${right.year}-01-01` : "");
    return rightDate.localeCompare(leftDate) || (left.saleName ?? "").localeCompare(right.saleName ?? "");
  });
  return kept.slice(0, MAX_ROWS_PER_HORSE);
}

function horseIdentity(hips: Row[]) {
  const keys = new Set(hips.map((hip) => `${nameKey(String(hip.sire ?? ""))}|${nameKey(String(hip.dam ?? ""))}`));
  return keys.size;
}

function hipsForEntry(entry: AuctionSaleEntry, hips: Row[]) {
  const wanted = nameKey(entry.horseName);
  if (!wanted) return [] as Row[];
  const named = hips.filter((hip) => hipNameKey(hip) === wanted || nameKey(String(hip.horse_name ?? "")) === wanted);
  const compatible = named.filter((hip) => sameHorseCompatible(entry, hip));
  if (!compatible.length) return [];
  if (!text(entry.sire) && !text(entry.dam) && horseIdentity(compatible) > 1) return [];
  return compatible;
}

/**
 * Attach stored auction sale rows onto board entries.
 * Call only from background board build / snapshot restore, never from a live GET.
 */
export async function attachClaimAuctionSales(entries: AuctionSaleEntry[]) {
  if (!entries.length) return;
  const names = [...new Set(entries.map((entry) => entry.horseName.trim()).filter((name) => name.length >= 2))];
  const keys = [...new Set(names.map((name) => nameKey(name)).filter(Boolean))];
  if (!keys.length) return;

  const keyed = await readIn("auction_hips", "name_key", keys, HIP_COLUMNS);
  if (keyed.error) {
    if (!schemaMissing(keyed.error)) warnOnce("claim-game-auction-hips", "[claim-game] auction hips could not be read.");
    return;
  }
  const named = await readIn("auction_hips", "horse_name", names, HIP_COLUMNS);
  if (named.error && !schemaMissing(named.error)) {
    warnOnce("claim-game-auction-hips-name", "[claim-game] auction hips could not be read by name.");
  }
  const hipsById = new Map<string, Row>();
  for (const hip of [...keyed.rows, ...(named.error ? [] : named.rows)]) {
    const id = text(hip.id);
    if (id) hipsById.set(id, hip);
  }
  const hips = [...hipsById.values()];
  if (!hips.length) {
    for (const entry of entries) entry.auctionSaleHistory = null;
    return;
  }

  const hipIds = [...hipsById.keys()];
  const saleIds = [...new Set(hips.map((hip) => text(hip.sale_id)).filter((id): id is string => !!id))];
  const [history, sales] = await Promise.all([
    readIn("sales_history", "hip_id", hipIds, HISTORY_COLUMNS),
    readIn("auction_sales", "id", saleIds, SALE_COLUMNS),
  ]);
  if (history.error && !schemaMissing(history.error)) {
    warnOnce("claim-game-sales-history", "[claim-game] sales history could not be read.");
  }
  if (sales.error && !schemaMissing(sales.error)) {
    warnOnce("claim-game-auction-sales", "[claim-game] auction sales could not be read.");
  }
  const historyByHip = new Map<string, Row>();
  for (const row of history.error ? [] : history.rows) {
    const hipId = text(row.hip_id);
    if (hipId) historyByHip.set(hipId, row);
  }
  const saleById = new Map<string, Row>();
  for (const row of sales.error ? [] : sales.rows) {
    const id = text(row.id);
    if (id) saleById.set(id, row);
  }

  let attached = 0;
  for (const entry of entries) {
    await yieldEvery(++attached);
    const matched = hipsForEntry(entry, hips);
    if (!matched.length) {
      entry.auctionSaleHistory = null;
      continue;
    }
    const rows = matched.map((hip) => saleRow(hip, saleById.get(String(hip.sale_id ?? "")), historyByHip.get(String(hip.id ?? ""))));
    const deduped = dedupeAuctionSales(rows);
    entry.auctionSaleHistory = deduped.length ? deduped : null;
  }
}

export function auctionSalesForCard(entry: { auctionSaleHistory?: ClaimAuctionSale[] | null }): ClaimAuctionSale[] | undefined {
  return entry.auctionSaleHistory?.length ? entry.auctionSaleHistory : undefined;
}
