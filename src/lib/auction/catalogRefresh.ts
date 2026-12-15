/**
 * Weekly catalog refresh. Reads newly published public sale lists and writes hip-index rows only.
 * It does not write user accounts or horse records. Requests go through the polite catalog client.
 */
import { supabase } from "../supabase";
import { auctionNameKey } from "./facts";
import { catalogFetch, catalogGet, catalogHead } from "./http";
import { digitalEventsFrom, digitalListingsFrom } from "./fasigDigital";
import { fasigSaleMeta, fasigSales, hipsFromCatalogText, hipsFromKeenelandIndex, readPublic } from "./hipCrawl";
import { indexConfiguredBooks } from "./qhIndex";
import { extractPdfText } from "./pdfText";
import { qhCatalogsOn } from "../features";

export type RefreshNote = { house: string; status: "ok" | "failed"; detail: string; pages: number };

const OBS_API = "https://obssales.com/wp-json/obs-catalog-wp-plugin/v1/horse-sales";
const DIGITAL = "https://digital.fasigtipton.com";

type Listed = {
  house: string;
  saleCode: string;
  saleName: string;
  saleDate: string | null;
  hip: string;
  sire: string;
  dam: string;
  year: number | null;
  sex: string;
  color: string;
  consignor: string;
  name: string;
  catalogUrl: string;
  breed: "TB" | "QH";
};

function cleanUrl(url: string): string {
  return url.split("?")[0].slice(0, 500);
}

function hipOk(hip: string): boolean {
  return /^[0-9]{1,5}[A-Za-z]?$/.test(hip);
}

/** Insert hips that are not already on file. An existing hip is left as it is. */
export async function rememberListedHips(rows: Listed[]): Promise<number> {
  let added = 0;
  for (const row of rows) {
    if (!hipOk(row.hip) || row.sire.trim().length < 2 || row.dam.trim().length < 2) continue;
    if (!row.catalogUrl.startsWith("https://")) continue;
    const saleCode = row.saleCode.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    if (!saleCode) continue;
    const existing = await supabase.from("auction_hip_index").select("id").eq("house", row.house).eq("sale_code", saleCode).eq("hip", row.hip.toUpperCase()).maybeSingle();
    if (existing.error || existing.data) continue;
    const written = await supabase.from("auction_hip_index").insert({
      house: row.house,
      sale_code: saleCode,
      sale_name: row.saleName.slice(0, 160),
      sale_date: row.saleDate,
      hip: row.hip.toUpperCase(),
      sire: row.sire.slice(0, 80),
      dam: row.dam.slice(0, 80),
      sire_key: auctionNameKey(row.sire).slice(0, 80),
      dam_key: auctionNameKey(row.dam).slice(0, 80),
      foaling_year: row.year,
      sex: row.sex.slice(0, 20),
      color: row.color.slice(0, 40),
      consignor: row.consignor.slice(0, 160),
      catalog_url: cleanUrl(row.catalogUrl),
      source_url: cleanUrl(row.catalogUrl),
      registered_name: row.name.slice(0, 80),
      name_key: auctionNameKey(row.name).slice(0, 80),
      breed: row.breed,
      fetched_at: new Date().toISOString(),
    });
    if (!written.error) added += 1;
  }
  return added;
}

async function saleAlreadyIndexed(house: string, saleCode: string): Promise<boolean> {
  const found = await supabase.from("auction_hip_index").select("id").eq("house", house).eq("sale_code", saleCode).limit(1);
  return !found.error && (found.data?.length ?? 0) > 0;
}

type ObsSale = {
  sale_id?: number;
  sale_name?: string;
  sale_starts?: string;
  next_sale_id?: number | null;
  sale_hip?: {
    hip_number?: number;
    sire_name?: string;
    dam_name?: string;
    foaling_year?: number | null;
    color?: string;
    consignor_name?: string;
    horse_name?: string;
    pedigree_pdf_link?: string;
  }[];
};

async function readObsSale(id: number): Promise<ObsSale | null> {
  const file = await catalogGet(`${OBS_API}/${id}?is_digital=false`, 20_000);
  if (file.status !== 200) return null;
  try {
    return JSON.parse(file.body.toString("utf8")) as ObsSale;
  } catch {
    return null;
  }
}

/** New OBS sales from the public horse-sales API. One sale JSON lists every hip and its current PDF. */
export async function indexNewObsSales(startId = 156, maxSales = 4): Promise<RefreshNote> {
  let id: number | null = startId;
  let added = 0;
  let sales = 0;
  const seen = new Set<number>();
  let misses = 0;
  while (id && sales < maxSales && !seen.has(id) && misses < 2) {
    seen.add(id);
    let sale: ObsSale | null = null;
    try {
      sale = await readObsSale(id);
    } catch (error) {
      return { house: "obs", status: "failed", detail: error instanceof Error ? error.message : "OBS did not answer", pages: added };
    }
    if (!sale?.sale_id) {
      misses += 1;
      id = id + 1;
      continue;
    }
    misses = 0;
    const code = String(sale.sale_id);
    if (!(await saleAlreadyIndexed("obs", code))) {
      const date = typeof sale.sale_starts === "string" ? sale.sale_starts.slice(0, 10) : null;
      const rows: Listed[] = (sale.sale_hip ?? []).map((hip) => ({
        house: "obs",
        saleCode: code,
        saleName: (sale.sale_name || `OBS ${code}`).slice(0, 160),
        saleDate: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
        hip: String(hip.hip_number ?? ""),
        sire: hip.sire_name ?? "",
        dam: hip.dam_name ?? "",
        year: typeof hip.foaling_year === "number" ? hip.foaling_year : null,
        sex: "",
        color: hip.color ?? "",
        consignor: hip.consignor_name ?? "",
        name: hip.horse_name ?? "",
        catalogUrl: hip.pedigree_pdf_link ?? "",
        breed: "TB",
      }));
      added += await rememberListedHips(rows);
      sales += 1;
    }
    id = sale.next_sale_id || id + 1;
  }
  return { house: "obs", status: "ok", detail: sales ? `Indexed ${added} hips from ${sales} new sales` : "No new OBS sale", pages: added };
}

/** Fasig Digital's public event list. New entries are indexed. An entry already on file is not rewritten. */
export async function indexNewDigitalSales(): Promise<RefreshNote> {
  const year = new Date().getUTCFullYear();
  let added = 0;
  let events = 0;
  try {
    const page = await catalogGet(`${DIGITAL}/results/${year}`, 20_000);
    if (page.status !== 200) return { house: "fasig-digital", status: "failed", detail: `HTTP ${page.status}`, pages: 0 };
    const found = digitalEventsFrom(page.body.toString("utf8")).filter((row) => /digital/i.test(row.title));
    for (const event of found.slice(0, 2)) {
      const catalog = await catalogGet(`${DIGITAL}/events/catalog/${event.id}`, 20_000);
      if (catalog.status !== 200) continue;
      const listings = digitalListingsFrom(catalog.body.toString("utf8"));
      const rows: Listed[] = listings.map((row) => ({
        house: "fasig",
        saleCode: `d${row.id}`.slice(0, 40),
        saleName: event.title.slice(0, 160),
        saleDate: null,
        hip: row.hip,
        sire: row.sire,
        dam: row.dam,
        year: row.year,
        sex: row.sex,
        color: row.color,
        consignor: row.seller,
        name: row.name,
        catalogUrl: row.entryUrl,
        breed: "TB",
      }));
      const wrote = await rememberListedHips(rows);
      if (wrote) events += 1;
      added += wrote;
    }
  } catch (error) {
    return { house: "fasig-digital", status: "failed", detail: error instanceof Error ? error.message : "Fasig Digital did not answer", pages: added };
  }
  return { house: "fasig-digital", status: "ok", detail: added ? `Indexed ${added} new digital entries` : "No new Fasig Digital entries", pages: added };
}

/** One new Keeneland book, when Book1.pdf is published and that sale code is not indexed yet. */
export async function indexNewKeenelandBook(): Promise<RefreshNote> {
  const codes = ["k226", "k227", "k228", "k229", "k230"];
  for (const code of codes) {
    if (await saleAlreadyIndexed("keeneland", code)) continue;
    const bookUrl = `https://secure.keeneland.com/sales/${code}/pdfs/Book1.pdf`;
    let status = 0;
    try {
      status = await catalogHead(bookUrl);
    } catch (error) {
      return { house: "keeneland", status: "failed", detail: error instanceof Error ? error.message : "Keeneland did not answer", pages: 0 };
    }
    if (status === 404) continue;
    if (status !== 200) return { house: "keeneland", status: "failed", detail: `HTTP ${status} for ${code}`, pages: 0 };
    try {
      const file = await catalogFetch(bookUrl);
      if (file.status !== 200) return { house: "keeneland", status: "failed", detail: `HTTP ${file.status}`, pages: 0 };
      const text = await extractPdfText(file.body, 2_000_000);
      const hips = hipsFromKeenelandIndex(text, {
        house: "keeneland",
        saleCode: code,
        saleName: `Keeneland ${code}`,
        saleDate: null,
        sourceUrl: bookUrl,
        catalogFor: (hip) => `https://secure.keeneland.com/sales/${code}/pdfs/${hip}.pdf`,
      });
      const added = await rememberListedHips(hips.map((hip) => ({
        house: "keeneland",
        saleCode: code,
        saleName: `Keeneland ${code}`,
        saleDate: null,
        hip: hip.hip,
        sire: hip.sire,
        dam: hip.dam,
        year: hip.foalingYear,
        sex: hip.sex,
        color: "",
        consignor: hip.consignor,
        name: "",
        catalogUrl: hip.catalogUrl,
        breed: "TB",
      })));
      return { house: "keeneland", status: "ok", detail: `Indexed ${added} hips from ${code}`, pages: added };
    } catch (error) {
      return { house: "keeneland", status: "failed", detail: error instanceof Error ? error.message : "Keeneland book could not be read", pages: 0 };
    }
  }
  return { house: "keeneland", status: "ok", detail: "No new Keeneland book", pages: 0 };
}

/** One new Fasig printed sale whose code is on the public catalogue list and not yet indexed. */
export async function indexNewFasigBook(): Promise<RefreshNote> {
  const year = new Date().getUTCFullYear();
  let html = "";
  try {
    html = await readPublic(`https://www.fasigtipton.com/catalogues/${year}`);
  } catch (error) {
    return { house: "fasig", status: "failed", detail: error instanceof Error ? error.message : "Fasig did not answer", pages: 0 };
  }
  if (!html) return { house: "fasig", status: "failed", detail: "The Fasig catalogue list did not answer", pages: 0 };
  for (const sale of fasigSales(html, year).slice(0, 8)) {
    const page = await readPublic(sale.url);
    const meta = fasigSaleMeta(page);
    const mmdd = meta?.saleCode.match(/^\d{4}$/)?.[0] ?? "";
    const code = (mmdd || sale.saleCode).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    if (!code || (await saleAlreadyIndexed("fasig", code))) continue;
    const book = mmdd ? `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/web.pdf` : "";
    if (!book) continue;
    try {
      const head = await catalogHead(book);
      if (head !== 200) continue;
      const file = await catalogFetch(book);
      if (file.status !== 200) return { house: "fasig", status: "failed", detail: `HTTP ${file.status}`, pages: 0 };
      const text = await extractPdfText(file.body, 2_000_000);
      const hips = hipsFromCatalogText(text, {
        house: "fasig",
        saleCode: code,
        saleName: sale.name,
        saleDate: null,
        sourceUrl: book,
        catalogFor: (hip) => `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/${hip}.pdf`,
      });
      const added = await rememberListedHips(hips.map((hip) => ({
        house: "fasig",
        saleCode: code,
        saleName: sale.name,
        saleDate: hip.saleDate,
        hip: hip.hip,
        sire: hip.sire,
        dam: hip.dam,
        year: hip.foalingYear,
        sex: hip.sex,
        color: "",
        consignor: hip.consignor,
        name: "",
        catalogUrl: hip.catalogUrl,
        breed: "TB",
      })));
      return { house: "fasig", status: "ok", detail: `Indexed ${added} hips from ${sale.name}`, pages: added };
    } catch (error) {
      return { house: "fasig", status: "failed", detail: error instanceof Error ? error.message : "Fasig book could not be read", pages: 0 };
    }
  }
  return { house: "fasig", status: "ok", detail: "No new Fasig book", pages: 0 };
}

export async function indexQuarterHorseBooks(): Promise<RefreshNote[]> {
  if (!qhCatalogsOn()) {
    return ["heritage", "ruidoso", "nmhb", "losalamitos"].map((house) => ({
      house,
      status: "ok" as const,
      detail: "Quarter Horse catalogs are off",
      pages: 0,
    }));
  }
  const rows = await indexConfiguredBooks();
  return rows.map((row) => ({
    house: row.house,
    status: row.saved > 0 || row.detail === "Quarter Horse catalogs are off" ? "ok" : "failed",
    detail: row.detail,
    pages: row.saved,
  }));
}

/** Probe, then pull new sale lists. The caller records each note and refreshes stored blocks. */
export async function refreshCatalogSources(): Promise<RefreshNote[]> {
  const notes: RefreshNote[] = [];
  const steps = [indexNewObsSales, indexNewDigitalSales, indexNewKeenelandBook, indexNewFasigBook];
  for (const step of steps) {
    try {
      notes.push(await step());
    } catch (error) {
      notes.push({ house: "all", status: "failed", detail: error instanceof Error ? error.message : "The refresh stopped", pages: 0 });
    }
  }
  try {
    notes.push(...(await indexQuarterHorseBooks()));
  } catch (error) {
    notes.push({ house: "heritage", status: "failed", detail: error instanceof Error ? error.message : "Quarter Horse books could not be read", pages: 0 });
  }
  return notes;
}
