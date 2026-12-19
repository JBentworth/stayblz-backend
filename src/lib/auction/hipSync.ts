/**
 * Reads a published hip index and stores those hips on the sale.
 * A house page with no index stores nothing and says so.
 */
import { auctionNameKey } from "./facts";
import { catalogFetch } from "./http";
import { extractPdfText } from "./pdfText";
import { supabase } from "../supabase";
import { CALENDAR_SOURCES, VERIFIED_SALES } from "./publicCalendar";
import { GOLD_COAST_PDF, GOLD_COAST_SALE, goldCoastKeys, parseGoldCoastCatalog } from "./magicMillions";
import {
  catalogDocument,
  isCatalogHouse,
  parseHouseCatalog,
  type CatalogHouse,
  type HouseCatalog,
  type HouseCatalogHip,
} from "./houseCatalog";

export type CatalogSourceReport = {
  id: CatalogHouse;
  status: "ok" | "down" | "empty";
  hips: number;
  note: string;
  url: string;
};

export type CatalogSyncReport = {
  status: "ok" | "partial" | "failed";
  startedAt: string;
  finishedAt: string;
  hips: number;
  sources: CatalogSourceReport[];
};

type Loader = (url: string) => Promise<{ body: string; pdf: Buffer | null }>;

const HOUSES: Record<CatalogHouse, { name: string; breed: "TB" | "QH"; website: string }> = {
  keeneland: { name: "Keeneland", breed: "TB", website: "https://www.keeneland.com/sales" },
  "fasig-tipton": { name: "Fasig-Tipton", breed: "TB", website: "https://www.fasigtipton.com" },
  obs: { name: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com" },
  tattersalls: { name: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com" },
  ruidoso: { name: "Ruidoso Horse Sales", breed: "QH", website: "https://www.raceruidoso.com" },
  "los-alamitos": { name: "Los Alamitos Equine Sale", breed: "QH", website: "https://www.losalamitosequinesale.com" },
  tqha: { name: "Texas Quarter Horse Association", breed: "QH", website: "https://www.tqha.com" },
  ctba: { name: "California Thoroughbred Breeders Association", breed: "TB", website: "https://www.ctba.com" },
};

let latest: CatalogSyncReport = { status: "failed", startedAt: "", finishedAt: "", hips: 0, sources: [] };
let active: Promise<CatalogSyncReport> | null = null;
let loaderOverride: Loader | null = null;

export function latestCatalogSync() {
  return latest;
}

/** Tests stand in for the live pages. Production ignores this. */
export function useCatalogLoader(next: Loader | null) {
  if (process.env.NODE_ENV !== "test") return;
  loaderOverride = next;
}

async function liveLoad(url: string) {
  const response = await catalogFetch(url, { timeoutMs: 25_000, maxBytes: 2_500_000 });
  const pdf = response.body.subarray(0, 4).toString("latin1") === "%PDF" ? response.body : null;
  const body = pdf ? await extractPdfText(response.body) : response.body.toString("utf8").slice(0, 1_600_000);
  return { body, pdf };
}

function yearIn(url: string): number | null {
  const year = url.match(/20\d{2}/);
  return year ? Number(year[0]) : null;
}

async function houseId(slug: CatalogHouse) {
  const seed = HOUSES[slug];
  const found = await supabase.from("auction_houses").select("id").eq("slug", slug).maybeSingle();
  if (found.error) throw found.error;
  if (found.data) return found.data.id as string;
  const inserted = await supabase.from("auction_houses").insert({ name: seed.name, slug, breed: seed.breed, website: seed.website }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("house");
  return inserted.data.id as string;
}

async function saleId(slug: CatalogHouse, catalog: HouseCatalog, url: string) {
  const known = VERIFIED_SALES.find((item) => item.houseSlug === slug && item.year === catalog.year && (catalog.saleCode ? item.saleCode === catalog.saleCode : true));
  const year = catalog.year ?? known?.year ?? yearIn(url);
  const saleCode = catalog.saleCode || known?.saleCode || "";
  const name = catalog.saleName || known?.name || "";
  if (!year || !saleCode || name.length < 2) return null;
  const id = await houseId(slug);
  const existing = await supabase.from("auction_sales").select("id").eq("house_id", id).eq("year", year).eq("sale_code", saleCode).maybeSingle();
  if (existing.error) throw existing.error;
  const fields = {
    name,
    breed: HOUSES[slug].breed,
    catalog_url: url.startsWith("https://") ? url.slice(0, 500) : known?.catalogUrl ?? "",
    source: "catalog",
    listed_hips: catalog.hips.length > 0 && catalog.hips.length <= 20000 ? catalog.hips.length : null,
    last_synced_at: new Date().toISOString(),
  };
  if (existing.data) {
    const updated = await supabase.from("auction_sales").update(fields).eq("id", existing.data.id);
    const reason = String((updated.error as { message?: string } | null)?.message ?? "");
    if (updated.error && /listed_hips|last_synced_at/.test(reason)) {
      const again = await supabase.from("auction_sales").update({ name, breed: fields.breed, catalog_url: fields.catalog_url, source: "catalog" }).eq("id", existing.data.id);
      if (again.error) throw again.error;
    } else if (updated.error) throw updated.error;
    return existing.data.id as string;
  }
  const inserted = await supabase.from("auction_sales").insert({
    house_id: id,
    sale_code: saleCode,
    year,
    start_date: known?.start ?? null,
    end_date: known?.end ?? null,
    results_url: "",
    ...fields,
  }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("sale");
  return inserted.data.id as string;
}

function keep(next: string, prior: string) {
  return next || prior;
}

async function saveHip(saleId: string, breed: "TB" | "QH", row: HouseCatalogHip) {
  const existing = await supabase.from("auction_hips").select("id,horse_name,sex,color,foaling_date,foaling_year,sire,dam,damsire,consignor,source_pdf_url").eq("sale_id", saleId).eq("hip", row.hip).maybeSingle();
  if (existing.error) throw existing.error;
  const prior = existing.data;
  const fields = {
    breed,
    hip: row.hip,
    hip_num: Number(row.hip.replace(/[^0-9]/g, "")) || null,
    horse_name: keep(row.horseName, prior?.horse_name ?? "").slice(0, 80),
    sex: keep(row.sex, prior?.sex ?? "").slice(0, 20),
    color: keep(row.color, prior?.color ?? "").slice(0, 40),
    foaling_date: row.foalingDate || prior?.foaling_date || null,
    foaling_year: row.foalingYear || prior?.foaling_year || null,
    sire: keep(row.sire, prior?.sire ?? "").slice(0, 80),
    dam: keep(row.dam, prior?.dam ?? "").slice(0, 80),
    damsire: keep(row.damsire, prior?.damsire ?? "").slice(0, 80),
    name_key: auctionNameKey(keep(row.horseName, prior?.horse_name ?? "")),
    sire_key: auctionNameKey(keep(row.sire, prior?.sire ?? "")),
    dam_key: auctionNameKey(keep(row.dam, prior?.dam ?? "")),
    consignor: keep(row.consignor, prior?.consignor ?? "").slice(0, 160),
    source_pdf_url: (row.catalogUrl || prior?.source_pdf_url || "").slice(0, 500),
    fetched_at: new Date().toISOString(),
  };
  if (prior) {
    const updated = await supabase.from("auction_hips").update(fields).eq("id", prior.id).select("id").single();
    if (updated.error || !updated.data) throw updated.error ?? new Error("hip");
    return updated.data.id as string;
  }
  const inserted = await supabase.from("auction_hips").insert({ sale_id: saleId, ...fields }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("hip");
  return inserted.data.id as string;
}

async function saveResult(saleId: string, hipId: string, row: HouseCatalogHip, url: string) {
  if (!row.status) return;
  const fields = {
    sale_id: saleId,
    hip: row.hip,
    status: row.status,
    price: row.price,
    currency: row.currency,
    buyer: row.buyer.slice(0, 160),
    consignor: row.consignor.slice(0, 160),
    source: "catalog",
    source_url: (url || row.catalogUrl).slice(0, 500),
  };
  const existing = await supabase.from("sales_history").select("id").eq("hip_id", hipId).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) {
    const updated = await supabase.from("sales_history").update(fields).eq("id", existing.data.id);
    if (updated.error) throw updated.error;
    return;
  }
  const inserted = await supabase.from("sales_history").insert({ hip_id: hipId, ...fields });
  if (inserted.error) throw inserted.error;
}

async function readHouse(slug: CatalogHouse, load: Loader, pageUrl: string): Promise<{ catalog: HouseCatalog; url: string }> {
  const page = await load(pageUrl);
  const deeper = catalogDocument(slug, page.body, pageUrl);
  if (!deeper || deeper.url === pageUrl) {
    const year = yearIn(pageUrl);
    const catalog = parseHouseCatalog(slug, page.body, pageUrl);
    if (!catalog.year && year && catalog.published) catalog.year = year;
    return { catalog, url: pageUrl };
  }
  const file = await load(deeper.url);
  const catalog = parseHouseCatalog(slug, file.body, deeper.url);
  if (!catalog.year) catalog.year = yearIn(deeper.url);
  return { catalog, url: deeper.url };
}

export async function syncHouseCatalogs(load?: Loader): Promise<CatalogSyncReport> {
  const reader = load ?? loaderOverride ?? liveLoad;
  const startedAt = new Date().toISOString();
  const sources: CatalogSourceReport[] = [];
  let hips = 0;
  for (const source of CALENDAR_SOURCES) {
    if (!isCatalogHouse(source.id)) continue;
    try {
      const read = await readHouse(source.id, reader, source.url);
      if (!read.catalog.published || !read.catalog.hips.length) {
        sources.push({ id: source.id, status: "empty", hips: 0, note: read.catalog.note, url: read.url });
        continue;
      }
      const id = await saleId(source.id, read.catalog, read.url);
      if (!id) {
        sources.push({ id: source.id, status: "empty", hips: 0, note: "The index did not name a sale.", url: read.url });
        continue;
      }
      const breed = HOUSES[source.id].breed;
      let saved = 0;
      for (const row of read.catalog.hips) {
        const hipId = await saveHip(id, breed, row);
        await saveResult(id, hipId, row, read.url);
        saved += 1;
      }
      hips += saved;
      sources.push({ id: source.id, status: "ok", hips: saved, note: read.catalog.note, url: read.url });
    } catch (error) {
      sources.push({ id: source.id, status: "down", hips: 0, note: String((error as Error)?.message ?? "The catalog page did not answer.").slice(0, 180), url: source.url });
    }
  }
  const down = sources.filter((item) => item.status === "down").length;
  const report: CatalogSyncReport = {
    status: down === sources.length ? "failed" : down ? "partial" : "ok",
    startedAt,
    finishedAt: new Date().toISOString(),
    hips,
    sources,
  };
  latest = report;
  return report;
}

let goldCoastText: (() => Promise<string>) | null = null;

/** Tests stand in for the published Gold Coast catalogue. Production ignores this. */
export function useGoldCoastCatalog(next: (() => Promise<string>) | null) {
  if (process.env.NODE_ENV !== "test") return;
  goldCoastText = next;
}

async function liveGoldCoastText() {
  const response = await catalogFetch(GOLD_COAST_PDF, { timeoutMs: 90_000, maxBytes: 42 * 1024 * 1024 });
  if (response.body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  return extractPdfText(response.body, 6_000_000);
}

/** Store the published Gold Coast yearling lots. The sale page lists 1,280 hips; the hip rows were never imported. */
export async function syncGoldCoastCatalog() {
  if (process.env.NODE_ENV === "test" && !goldCoastText) return { hips: 0, note: "The Gold Coast catalogue was not read in tests." };
  const text = await (goldCoastText ?? liveGoldCoastText)();
  const hips = parseGoldCoastCatalog(text);
  if (!hips.length) return { hips: 0, note: "The Gold Coast catalogue did not list any lots." };
  const house = await supabase.from("auction_houses").select("id").eq("slug", GOLD_COAST_SALE.houseSlug).maybeSingle();
  if (house.error || !house.data) return { hips: 0, note: "The Magic Millions sale house is not on file." };
  const sale = await supabase
    .from("auction_sales")
    .select("id")
    .eq("house_id", house.data.id)
    .eq("year", GOLD_COAST_SALE.year)
    .eq("sale_code", GOLD_COAST_SALE.saleCode)
    .maybeSingle();
  if (sale.error || !sale.data) return { hips: 0, note: "The Gold Coast Yearling Sale is not on file." };
  const saleId = sale.data.id as string;
  let saved = 0;
  for (let index = 0; index < hips.length; index += 50) {
    const chunk = hips.slice(index, index + 50).map((row) => ({
      sale_id: saleId,
      breed: "TB",
      hip: row.hip,
      hip_num: Number(row.hip) || null,
      horse_name: row.horseName,
      sex: row.sex,
      color: row.color,
      foaling_date: row.foalingDate,
      foaling_year: row.foalingYear,
      sire: row.sire,
      dam: row.dam,
      consignor: row.consignor,
      source_pdf_url: row.catalogUrl,
      fetched_at: new Date().toISOString(),
      ...goldCoastKeys(row),
    }));
    const written = await supabase.from("auction_hips").upsert(chunk, { onConflict: "sale_id,hip" });
    if (written.error) throw written.error;
    saved += chunk.length;
  }
  await supabase.from("auction_sales").update({ listed_hips: saved, last_synced_at: new Date().toISOString() }).eq("id", saleId);
  return { hips: saved, note: "Gold Coast yearling lots were read from the published catalogue." };
}

export function runHouseCatalogs(load?: Loader) {
  const chosen = load ?? loaderOverride ?? liveLoad;
  if (active) return active;
  active = syncHouseCatalogs(chosen)
    .then(async (report) => {
      try {
        await syncGoldCoastCatalog();
      } catch (error) {
        console.error("[auction] Gold Coast catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
      }
      return report;
    })
    .finally(() => {
      active = null;
    });
  return active;
}
