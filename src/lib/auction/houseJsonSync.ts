/**
 * Public Fasig-Tipton and Keeneland hip lists, read from each house's JSON.
 * A sale whose page or feed is a different shape is logged and skipped.
 * Equibase is never requested. Nothing here invents a horse, a date, or a PDF.
 */
import { supabase } from "../supabase";
import { auctionNameKey, tidyName } from "./facts";
import { catalogFetch, catalogGet } from "./http";
import { crawlBlocked } from "./robots";
import { fasigHipPdf, keenelandHipPdf } from "./parse";
import { fasigSaleMeta, fasigSales } from "./hipCrawl";

export type HouseHip = {
  house: "fasig" | "keeneland";
  saleCode: string;
  saleName: string;
  saleDate: string | null;
  hip: string;
  horseName: string;
  sire: string;
  dam: string;
  foalYear: number | null;
  sex: string;
  color: string;
  consignor: string;
  catalogUrl: string;
  sourceUrl: string;
};

export type HouseSale = {
  house: "fasig" | "keeneland";
  saleCode: string;
  saleName: string;
  saleDate: string | null;
  year: number;
  sourceUrl: string;
  saleId?: string;
  identifier?: string;
  catalogYear?: number;
  catalogMmdd?: string;
  saleType?: string;
};

export type HouseJsonSyncReport = {
  status: "ok" | "partial" | "failed";
  startedAt: string;
  finishedAt: string;
  sales: number;
  hips: number;
  skipped: number;
  notes: string[];
};

export type HouseAsk = { name: string; sire: string; dam: string; year: number | null };

const FASIG = "https://www.fasigtipton.com";
const KEENELAND_SALES =
  "https://flex.keeneland.com/misc/GenerateJson.do?actionName=SalesSummarySales&paramNames=&paramValues=";
const YEARS_DEFAULT = 8;
const LIVE_BUDGET_MS = 12_000;
const CACHE_MS = 6 * 60 * 60 * 1000;

const SEX: Record<string, string> = {
  c: "colt",
  f: "filly",
  m: "mare",
  g: "gelding",
  h: "horse",
  r: "ridgling",
  colt: "colt",
  filly: "filly",
  mare: "mare",
  gelding: "gelding",
  horse: "horse",
  ridgling: "ridgling",
  stallion: "stallion",
};

type CachedSale = { at: number; hips: HouseHip[] };

const saleHips = new Map<string, CachedSale>();
const saleLists = new Map<string, { at: number; sales: HouseSale[] }>();
let syncing: Promise<HouseJsonSyncReport> | null = null;
let scheduleTimer: ReturnType<typeof setInterval> | null = null;

export function houseJsonYears(now = new Date()): number[] {
  const year = now.getUTCFullYear();
  return Array.from({ length: YEARS_DEFAULT }, (_, index) => year - index);
}

export function hipNumber(value: unknown): string {
  const raw = String(value ?? "").trim().toUpperCase();
  const match = raw.match(/^0*(\d{1,5})([A-Z]?)$/);
  if (!match) return "";
  return `${match[1]}${match[2] ?? ""}`;
}

export function sortBySaleDateDesc<T extends { saleDate?: string | null; sale_date?: string | null; hip?: string }>(rows: T[]): T[] {
  return [...rows].sort((left, right) => {
    const a = String(right.saleDate ?? right.sale_date ?? "");
    const b = String(left.saleDate ?? left.sale_date ?? "");
    return a.localeCompare(b) || String(left.hip ?? "").localeCompare(String(right.hip ?? ""), undefined, { numeric: true });
  });
}

export function fasigCatalogPath(html: string): { year: number; mmdd: string } | null {
  const match = html.match(/\/catalogs\/(20\d{2})\/(\d{4})\//);
  if (!match) return null;
  return { year: Number(match[1]), mmdd: match[2]! };
}

export function fasigSalesFromApi(payload: unknown): { id: string; identifier: string; saleDate: string | null } | null {
  const row = Array.isArray(payload) ? payload[0] : payload && typeof payload === "object" ? payload : null;
  if (!row || typeof row !== "object") return null;
  const sale = row as { id?: unknown; sale_identifier?: unknown; sale_start_day?: unknown };
  const id = sale.id == null ? "" : String(sale.id);
  const identifier = typeof sale.sale_identifier === "string" ? sale.sale_identifier.trim() : "";
  const day = typeof sale.sale_start_day === "string" ? sale.sale_start_day.slice(0, 10) : "";
  if (!id || !identifier) return null;
  return { id, identifier, saleDate: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null };
}

export function fasigHipsFromApi(
  payload: unknown,
  sale: { saleCode: string; saleName: string; saleDate: string | null; catalogYear: number; catalogMmdd: string; sourceUrl: string },
): HouseHip[] {
  if (!Array.isArray(payload)) return [];
  const hips: HouseHip[] = [];
  const seen = new Set<string>();
  for (const raw of payload) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const hip = hipNumber(row.hip);
    if (!hip || seen.has(hip)) continue;
    const sire = tidyName(String(row.sire ?? "")).slice(0, 80);
    const dam = tidyName(String(row.dam ?? "")).slice(0, 80);
    const horseName = named(String(row.name ?? ""));
    if (!sire && !dam && !horseName) continue;
    seen.add(hip);
    hips.push({
      house: "fasig",
      saleCode: sale.saleCode.slice(0, 40),
      saleName: sale.saleName.slice(0, 160),
      saleDate: sale.saleDate,
      hip,
      horseName,
      sire,
      dam,
      foalYear: yearFrom(row.year_of_birth),
      sex: sexOf(String(row.sex ?? "")),
      color: String(row.color ?? "").trim().slice(0, 40),
      consignor: String(row.consignor_name || row.consignor || row.property_line || "").trim().slice(0, 160),
      catalogUrl: fasigHipPdf(sale.catalogYear, sale.catalogMmdd, hip),
      sourceUrl: sale.sourceUrl,
    });
  }
  return hips;
}

export function keenelandSalesFromJson(payload: unknown, years: number[]): HouseSale[] {
  if (!Array.isArray(payload)) return [];
  const want = new Set(years);
  const sales: HouseSale[] = [];
  const seen = new Set<string>();
  for (const raw of payload) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const saleId = String(row.sale_id ?? row.sale_code ?? "").trim();
    const saleDate = isoDay(String(row.unformatted_begin_date ?? "")) || usDay(String(row.begin_date ?? ""));
    const year = saleDate ? Number(saleDate.slice(0, 4)) : yearFrom(row.sale_description ?? row.sale_name);
    if (!saleId || !year || !want.has(year) || seen.has(saleId)) continue;
    seen.add(saleId);
    const saleName = String(row.sale_description || row.sale_name || `Keeneland ${saleId}`).trim().slice(0, 160);
    sales.push({
      house: "keeneland",
      saleCode: saleId.slice(0, 40),
      saleName: saleName.length >= 2 ? saleName : `Keeneland ${saleId}`,
      saleDate,
      year,
      sourceUrl: KEENELAND_SALES,
      saleId,
      saleType: String(row.sale_type ?? ""),
    });
  }
  return sortBySaleDateDesc(sales);
}

export function keenelandPdfUrl(hipLink: string, hip: string): string {
  const link = hipLink.trim();
  const fromLink = link.match(/\/sales\/([A-Za-z0-9_-]+)\/pdfs\/(\d+[A-Za-z]?)\.pdf/i);
  if (fromLink) return keenelandHipPdf(fromLink[1]!, hipNumber(fromLink[2]) || hip);
  if (/^https:\/\/secure\.keeneland\.com\/sales\/[A-Za-z0-9_-]+\/pdfs\/\d+[A-Za-z]?\.pdf$/i.test(link)) return link;
  return "";
}

export function keenelandSaleCodeFromPdf(url: string, fallback: string): string {
  const code = url.match(/\/sales\/([A-Za-z0-9_-]+)\/pdfs\//i)?.[1] ?? fallback;
  return code.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || fallback.slice(0, 40);
}

export function keenelandHipsFromJson(
  payload: unknown,
  sale: { saleCode: string; saleName: string; saleDate: string | null; saleType?: string; sourceUrl: string },
): HouseHip[] {
  if (!Array.isArray(payload)) return [];
  const hips: HouseHip[] = [];
  const seen = new Set<string>();
  for (const raw of payload) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const hip = hipNumber(row.Hip ?? row.hip);
    if (!hip || seen.has(hip)) continue;
    const catalogUrl = keenelandPdfUrl(String(row.HipLink ?? row.hipLink ?? ""), hip);
    if (!catalogUrl) continue;
    const sire = tidyName(String(row.Sire ?? row.sire ?? "")).slice(0, 80);
    const dam = tidyName(String(row.Dam ?? row.dam ?? "")).slice(0, 80);
    const horseName = named(String(row.Name ?? row.name ?? ""));
    if (!sire && !dam && !horseName) continue;
    seen.add(hip);
    const saleCode = keenelandSaleCodeFromPdf(catalogUrl, sale.saleCode);
    hips.push({
      house: "keeneland",
      saleCode,
      saleName: String(row.ReportHeader || sale.saleName).trim().slice(0, 160) || sale.saleName,
      saleDate: sale.saleDate,
      hip,
      horseName,
      sire,
      dam,
      foalYear: keenelandFoalYear(sale.saleDate, sale.saleType),
      sex: sexOf(String(row.Sex ?? row.sex ?? "")),
      color: String(row.Color ?? row.color ?? "").trim().slice(0, 40),
      consignor: String(row.Consignor ?? row.consignor ?? "").trim().slice(0, 160),
      catalogUrl,
      sourceUrl: sale.sourceUrl,
    });
  }
  return hips;
}

export function keenelandHipsUrl(saleId: string): string {
  const params = new URLSearchParams({
    actionName: "SalesSummary",
    paramNames: "sale_id^!^session",
    paramValues: `${saleId}^!^0`,
  });
  return `https://flex.keeneland.com/misc/GenerateJson.do?${params.toString()}`;
}

export function hipMatchesAsk(hip: HouseHip, ask: HouseAsk): boolean {
  const asked = auctionNameKey(ask.name);
  if (asked) {
    if (!hip.horseName || auctionNameKey(hip.horseName) !== asked) return false;
  } else if (!auctionNameKey(ask.sire) && !auctionNameKey(ask.dam)) {
    return false;
  }
  if (ask.sire && auctionNameKey(hip.sire) !== auctionNameKey(ask.sire)) return false;
  if (ask.dam && auctionNameKey(hip.dam) !== auctionNameKey(ask.dam)) return false;
  if (ask.year != null && hip.foalYear != null && hip.foalYear !== ask.year) return false;
  return true;
}

export async function rememberHouseHips(hips: HouseHip[]): Promise<number> {
  let saved = 0;
  for (const hip of hips) {
    if (!hip.catalogUrl.startsWith("https://") || !hip.hip || hip.saleName.trim().length < 2) continue;
    const registered = hip.horseName.slice(0, 80);
    const row = {
      house: hip.house,
      sale_code: hip.saleCode.slice(0, 40),
      sale_name: hip.saleName.slice(0, 160),
      sale_date: hip.saleDate,
      hip: hip.hip,
      sire: hip.sire.slice(0, 80),
      dam: hip.dam.slice(0, 80),
      sire_key: auctionNameKey(hip.sire).slice(0, 80),
      dam_key: auctionNameKey(hip.dam).slice(0, 80),
      foaling_year: hip.foalYear,
      sex: hip.sex.slice(0, 20),
      color: hip.color.slice(0, 40),
      consignor: hip.consignor.slice(0, 160),
      catalog_url: hip.catalogUrl.slice(0, 500),
      source_url: hip.sourceUrl.slice(0, 500),
      breed: "TB",
      fetched_at: new Date().toISOString(),
      ...(registered ? { registered_name: registered, name_key: auctionNameKey(registered).slice(0, 80) } : {}),
    };
    const existing = await supabase.from("auction_hip_index").select("id").eq("catalog_url", hip.catalogUrl).limit(1);
    const written = existing.data?.[0]?.id
      ? await supabase.from("auction_hip_index").update(row).eq("id", existing.data[0].id)
      : await supabase.from("auction_hip_index").upsert(row, { onConflict: "house,sale_code,hip" });
    if (!written.error) {
      saved += 1;
      continue;
    }
    const { registered_name, name_key, breed, ...plain } = row;
    void registered_name;
    void name_key;
    void breed;
    const again = existing.data?.[0]?.id
      ? await supabase.from("auction_hip_index").update(plain).eq("id", existing.data[0].id)
      : await supabase.from("auction_hip_index").upsert(plain, { onConflict: "house,sale_code,hip" });
    if (!again.error) saved += 1;
  }
  return saved;
}

/** Live name lookup. Newest sales first. Found hips are stored so the next search is the index. */
export async function resolveHouseJson(ask: HouseAsk, budgetMs = LIVE_BUDGET_MS): Promise<HouseHip[]> {
  if (auctionNameKey(ask.name).length < 3 && auctionNameKey(ask.sire).length < 3) return [];
  const began = Date.now();
  const found: HouseHip[] = [];
  try {
    const sales = await recentHouseSales(houseJsonYears());
    for (const sale of sortBySaleDateDesc(sales)) {
      if (Date.now() - began > budgetMs) break;
      const hips = await hipsForSale(sale, true);
      for (const hip of hips) if (hipMatchesAsk(hip, ask)) found.push(hip);
    }
  } catch (error) {
    console.error("house json resolve", error instanceof Error ? error.message : "failed");
  }
  const matched = sortBySaleDateDesc(found);
  if (matched.length) await rememberHouseHips(matched).catch(() => undefined);
  return matched;
}

export async function syncHouseJsonIndex(options: { years?: number; write?: boolean } = {}): Promise<HouseJsonSyncReport> {
  if (syncing) return syncing;
  syncing = runSync(options).finally(() => {
    syncing = null;
  });
  return syncing;
}

export function startHouseJsonSchedule(): boolean {
  if (scheduleTimer || process.env.NODE_ENV === "test" || process.env.HOUSE_JSON_SYNC === "off") return false;
  const run = () => {
    void syncHouseJsonIndex({ years: YEARS_DEFAULT, write: true }).catch((error) => {
      console.error("[house-json-sync] pass failed:", error instanceof Error ? error.message : "failed");
    });
  };
  setTimeout(run, 120_000).unref?.();
  scheduleTimer = setInterval(run, 24 * 60 * 60_000);
  scheduleTimer.unref?.();
  return true;
}

/** Tests start without remembered sale lists. */
export function forgetHouseJsonCache() {
  saleHips.clear();
  saleLists.clear();
}

async function runSync(options: { years?: number; write?: boolean }): Promise<HouseJsonSyncReport> {
  const startedAt = new Date().toISOString();
  const years = houseJsonYears().slice(0, Math.max(1, Math.min(options.years ?? YEARS_DEFAULT, 12)));
  const notes: string[] = [];
  let sales = 0;
  let hips = 0;
  let skipped = 0;
  try {
    const listed = await recentHouseSales(years, false);
    for (const sale of listed) {
      try {
        const rows = await hipsForSale(sale, false);
        if (!rows.length) {
          skipped += 1;
          notes.push(`${sale.house} ${sale.saleName}: no hips`);
          continue;
        }
        sales += 1;
        hips += rows.length;
        if (options.write !== false) await rememberHouseHips(rows);
      } catch (error) {
        skipped += 1;
        const note = `${sale.house} ${sale.saleName}: ${error instanceof Error ? error.message : "failed"}`;
        notes.push(note.slice(0, 180));
        console.error("house json sale", note);
      }
    }
  } catch (error) {
    notes.push(error instanceof Error ? error.message : "failed");
    return { status: "failed", startedAt, finishedAt: new Date().toISOString(), sales, hips, skipped, notes };
  }
  return {
    status: skipped && sales ? "partial" : sales ? "ok" : "failed",
    startedAt,
    finishedAt: new Date().toISOString(),
    sales,
    hips,
    skipped,
    notes: notes.slice(0, 40),
  };
}

async function recentHouseSales(years: number[], live = true): Promise<HouseSale[]> {
  const key = years.join(",");
  const cached = saleLists.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.sales;
  const sales = [...(await fasigSalesForYears(years, live)), ...(await keenelandSalesForYears(years, live))];
  saleLists.set(key, { at: Date.now(), sales });
  return sales;
}

async function fasigSalesForYears(years: number[], live: boolean): Promise<HouseSale[]> {
  const sales: HouseSale[] = [];
  for (const year of years) {
    const url = `${FASIG}/catalogues/${year}`;
    const html = await readText(url, live);
    if (!html) continue;
    for (const listed of fasigSales(html, year)) {
      try {
        const page = await readText(listed.url, live);
        if (!page) continue;
        const meta = fasigSaleMeta(page);
        const path = fasigCatalogPath(page);
        const identifier = meta?.saleCode || page.match(/"sale_identifier"\s*:\s*"([A-Za-z0-9_-]{2,32})"/)?.[1] || "";
        if (!identifier) continue;
        const api = fasigSalesFromApi(await readJson(`${FASIG}/django/api/sales/?sale_identifier=${encodeURIComponent(identifier)}`, live));
        const saleDate = api?.saleDate || meta?.saleDate || (path ? `${path.year}-${path.mmdd.slice(0, 2)}-${path.mmdd.slice(2)}` : null);
        const catalogYear = path?.year ?? (saleDate ? Number(saleDate.slice(0, 4)) : year);
        const catalogMmdd = path?.mmdd ?? (saleDate ? saleDate.slice(5, 7) + saleDate.slice(8, 10) : "");
        if (!catalogMmdd) continue;
        sales.push({
          house: "fasig",
          saleCode: `${catalogYear}${catalogMmdd}`.slice(0, 40),
          saleName: (meta?.name || listed.name).slice(0, 160),
          saleDate,
          year: catalogYear,
          sourceUrl: listed.url,
          saleId: api?.id,
          identifier,
          catalogYear,
          catalogMmdd,
        });
      } catch (error) {
        console.error("house json fasig sale", listed.url, error instanceof Error ? error.message : "failed");
      }
    }
  }
  return sales;
}

async function keenelandSalesForYears(years: number[], live: boolean): Promise<HouseSale[]> {
  try {
    return keenelandSalesFromJson(await readJson(KEENELAND_SALES, live), years);
  } catch (error) {
    console.error("house json keeneland sales", error instanceof Error ? error.message : "failed");
    return [];
  }
}

async function hipsForSale(sale: HouseSale, live: boolean): Promise<HouseHip[]> {
  const key = `${sale.house}:${sale.saleId || sale.identifier || sale.saleCode}`;
  const cached = saleHips.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.hips;
  let hips: HouseHip[] = [];
  if (sale.house === "fasig") {
    if (!sale.saleId || !sale.catalogYear || !sale.catalogMmdd) return [];
    hips = fasigHipsFromApi(await readJson(`${FASIG}/django/api/horses/?sale=${encodeURIComponent(sale.saleId)}`, live), {
      saleCode: sale.saleCode,
      saleName: sale.saleName,
      saleDate: sale.saleDate,
      catalogYear: sale.catalogYear,
      catalogMmdd: sale.catalogMmdd,
      sourceUrl: sale.sourceUrl,
    });
  } else if (sale.saleId) {
    hips = keenelandHipsFromJson(await readJson(keenelandHipsUrl(sale.saleId), live), {
      saleCode: sale.saleCode,
      saleName: sale.saleName,
      saleDate: sale.saleDate,
      saleType: sale.saleType,
      sourceUrl: keenelandHipsUrl(sale.saleId),
    });
  }
  saleHips.set(key, { at: Date.now(), hips });
  return hips;
}

async function readText(url: string, live: boolean): Promise<string> {
  try {
    const page = live ? await catalogGet(url, 20_000) : await catalogFetch(url, { timeoutMs: 25_000, maxBytes: 4_000_000 });
    const text = page.body.toString("utf8");
    if (page.status !== 200 || crawlBlocked(page.status, text)) return "";
    return text;
  } catch {
    return "";
  }
}

async function readJson(url: string, live: boolean): Promise<unknown> {
  const text = await readText(url, live);
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function named(value: string): string {
  const text = tidyName(value.replace(/\s+/g, " ").trim());
  if (!text || /^unnamed$/i.test(text) || text.length < 2) return "";
  return text.slice(0, 80);
}

function sexOf(value: string): string {
  const raw = value.trim().toLowerCase();
  return (SEX[raw] ?? raw).slice(0, 20);
}

function yearFrom(value: unknown): number | null {
  const text = String(value ?? "");
  const iso = text.match(/\b((?:19|20)\d{2})\b/);
  if (!iso) return null;
  const year = Number(iso[1]);
  return year >= 1980 && year <= 2100 ? year : null;
}

function isoDay(value: string): string | null {
  const day = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

function usDay(value: string): string | null {
  const match = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  return `${match[3]}-${match[1]!.padStart(2, "0")}-${match[2]!.padStart(2, "0")}`;
}

function keenelandFoalYear(saleDate: string | null, saleType?: string): number | null {
  if (!saleDate || !/^\d{4}-/.test(saleDate)) return null;
  const year = Number(saleDate.slice(0, 4));
  if (saleType === "Y") return year - 1;
  return null;
}
