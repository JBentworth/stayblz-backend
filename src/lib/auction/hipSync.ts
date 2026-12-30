/**
 * Reads a published hip index and stores those hips on the sale.
 * A house page with no index stores nothing and says so.
 */
import { auctionNameKey } from "./facts";
import { catalogFetch } from "./http";
import { extractPdfText } from "./pdfText";
import { supabase } from "../supabase";
import { dropFreshPrefix } from "../freshCache";
import { dropAuctionSaleReads } from "./saleCache";
import { CALENDAR_SOURCES, VERIFIED_SALES, isoToday, saleWindow } from "./publicCalendar";
import { GOLD_COAST_PDF, GOLD_COAST_SALE, parseGoldCoastCatalog } from "./magicMillions";
import { KEENELAND_JANUARY, fillFromHipPage, isJanuarySale, januaryKeys, mergeJanuaryHips, parseHipPage, publishedHipNumbers } from "./keenelandJanuary";
import { HERITAGE_WINTER, heritageKeys, parseHeritageBook } from "./heritageWinter";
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
  return prior || next;
}

async function saleStillOpen(saleId: string) {
  const sale = await supabase.from("auction_sales").select("start_date,end_date,results_url").eq("id", saleId).maybeSingle();
  if (sale.error || !sale.data) return true;
  const start = typeof sale.data.start_date === "string" ? sale.data.start_date.slice(0, 10) : null;
  const end = typeof sale.data.end_date === "string" ? sale.data.end_date.slice(0, 10) : null;
  const when = saleWindow(start, end, isoToday());
  if (when !== "past") return true;
  return !sale.data.results_url;
}

async function saveHip(saleId: string, breed: "TB" | "QH", row: HouseCatalogHip & { barn?: string; inFoalTo?: string }) {
  const existing = await supabase.from("auction_hips").select("id,horse_name,sex,color,foaling_date,foaling_year,sire,dam,damsire,consignor,barn,in_foal_to,source_pdf_url").eq("sale_id", saleId).eq("hip", row.hip).maybeSingle();
  if (existing.error) throw existing.error;
  const prior = existing.data;
  const fields = {
    breed,
    hip: row.hip,
    hip_num: Number(row.hip.replace(/[^0-9]/g, "")) || null,
    horse_name: keep(row.horseName, prior?.horse_name ?? "").slice(0, 80),
    sex: keep(row.sex, prior?.sex ?? "").slice(0, 20),
    color: keep(row.color, prior?.color ?? "").slice(0, 40),
    foaling_date: prior?.foaling_date || row.foalingDate || null,
    foaling_year: prior?.foaling_year || row.foalingYear || null,
    sire: keep(row.sire, prior?.sire ?? "").slice(0, 80),
    dam: keep(row.dam, prior?.dam ?? "").slice(0, 80),
    damsire: keep(row.damsire, prior?.damsire ?? "").slice(0, 80),
    name_key: auctionNameKey(keep(row.horseName, prior?.horse_name ?? "")),
    sire_key: auctionNameKey(keep(row.sire, prior?.sire ?? "")),
    dam_key: auctionNameKey(keep(row.dam, prior?.dam ?? "")),
    consignor: keep(row.consignor, prior?.consignor ?? "").slice(0, 160),
    barn: keep(row.barn ?? "", prior?.barn ?? "").slice(0, 40),
    in_foal_to: keep(row.inFoalTo ?? "", prior?.in_foal_to ?? "").slice(0, 80),
    source_pdf_url: (prior?.source_pdf_url || row.catalogUrl || "").slice(0, 500),
    fetched_at: new Date().toISOString(),
  };
  if (prior) {
    const updated = await supabase.from("auction_hips").update(fields).eq("id", prior.id).select("id").single();
    if (updated.error || !updated.data) throw updated.error ?? new Error("hip");
    dropFreshPrefix(`auction-hip:${updated.data.id}`);
    return updated.data.id as string;
  }
  const inserted = await supabase.from("auction_hips").insert({ sale_id: saleId, ...fields }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("hip");
  dropFreshPrefix(`auction-hip:${inserted.data.id}`);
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
  const existing = await supabase.from("sales_history").select("id,status,price,buyer").eq("hip_id", hipId).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) {
    const kept = {
      status: existing.data.status || fields.status,
      price: existing.data.price ?? fields.price,
      buyer: existing.data.buyer || fields.buyer,
    };
    const updated = await supabase.from("sales_history").update(kept).eq("id", existing.data.id);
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
      if (!(await saleStillOpen(id))) {
        sources.push({ id: source.id, status: "empty", hips: 0, note: "The sale has finished and its results are recorded.", url: read.url });
        continue;
      }
      const breed = HOUSES[source.id].breed;
      let saved = 0;
      for (const row of read.catalog.hips) {
        const hipId = await saveHip(id, breed, row);
        await saveResult(id, hipId, row, read.url);
        saved += 1;
      }
      dropAuctionSaleReads(id);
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
  if (!(await saleStillOpen(saleId))) return { hips: 0, note: "The Gold Coast sale has finished and its results are recorded." };
  let saved = 0;
  for (let index = 0; index < hips.length; index += 50) {
    for (const row of hips.slice(index, index + 50)) {
      await saveHip(saleId, "TB", {
        hip: row.hip,
        horseName: row.horseName,
        sex: row.sex,
        color: row.color,
        foalingDate: row.foalingDate,
        foalingYear: row.foalingYear,
        sire: row.sire,
        dam: row.dam,
        damsire: "",
        consignor: row.consignor,
        session: "",
        catalogUrl: row.catalogUrl,
        price: null,
        currency: "USD",
        buyer: "",
        status: "",
      });
      saved += 1;
    }
  }
  await supabase.from("auction_sales").update({ listed_hips: saved, last_synced_at: new Date().toISOString() }).eq("id", saleId);
  dropAuctionSaleReads(saleId);
  return { hips: saved, note: "Gold Coast yearling lots were read from the published catalogue." };
}

async function pdfText(url: string, maxBytes: number) {
  const response = await catalogFetch(url, { timeoutMs: 90_000, maxBytes });
  if (response.body.subarray(0, 4).toString("latin1") !== "%PDF") return "";
  return extractPdfText(response.body, 6_000_000);
}

async function saleIdsFor(houseSlug: string, year: number, match: (row: { sale_code: string; name: string; start_date: string | null }) => boolean) {
  const house = await supabase.from("auction_houses").select("id").eq("slug", houseSlug).maybeSingle();
  if (house.error || !house.data) return [];
  const sales = await supabase.from("auction_sales").select("id,sale_code,name,start_date").eq("house_id", house.data.id).eq("year", year).limit(40);
  if (sales.error) throw sales.error;
  return ((sales.data ?? []) as { id: string; sale_code: string; name: string; start_date: string | null }[]).filter(match).map((row) => row.id);
}

let januarySync: Promise<{ hips: number; note: string }> | null = null;

async function saveJanuaryHips(ids: string[], hips: ReturnType<typeof mergeJanuaryHips>) {
  for (const saleId of ids) {
    for (const row of hips) {
      await saveHip(saleId, "TB", {
        hip: row.hip,
        horseName: row.horseName,
        sex: row.sex,
        color: row.color,
        foalingDate: null,
        foalingYear: row.foalingYear,
        sire: row.sire,
        dam: row.dam,
        damsire: row.damsire,
        consignor: row.consignor,
        session: row.session,
        catalogUrl: row.catalogUrl,
        price: null,
        currency: "USD",
        buyer: "",
        status: "",
        barn: row.barn,
        inFoalTo: row.inFoalTo,
      });
    }
    await supabase.from("auction_sales").update({ listed_hips: hips.length, last_synced_at: new Date().toISOString() }).eq("id", saleId);
    dropAuctionSaleReads(saleId);
  }
}

/** Store the published Keeneland January catalog. Index hips are saved before any hip page is read. */
export async function syncKeenelandJanuaryCatalog() {
  if (process.env.NODE_ENV === "test") return { hips: 0, note: "The Keeneland January catalogue was not read in tests." };
  if (januarySync) return januarySync;
  januarySync = readKeenelandJanuaryCatalog().finally(() => {
    januarySync = null;
  });
  return januarySync;
}

async function readKeenelandJanuaryCatalog() {
  const barnText = await pdfText(KEENELAND_JANUARY.barnIndex, 4_000_000);
  const consignorText = await pdfText(KEENELAND_JANUARY.consignorIndex, 4_000_000);
  let coveringText = "";
  try {
    coveringText = await pdfText(KEENELAND_JANUARY.coveringIndex, 4_000_000);
  } catch {
    // A mare with no covering line stays blank until a hip page is read.
  }
  const hips = mergeJanuaryHips({ barnText, consignorText, coveringText });
  const found = await saleIdsFor(KEENELAND_JANUARY.houseSlug, KEENELAND_JANUARY.year, (row) => isJanuarySale(row.name, KEENELAND_JANUARY.year, row.start_date) || row.sale_code === KEENELAND_JANUARY.saleCode);
  const ids = [];
  for (const id of found) if (await saleStillOpen(id)) ids.push(id);
  if (!found.length) return { hips: 0, note: "The Keeneland January sale is not on file." };
  if (!ids.length) return { hips: 0, note: "The Keeneland January sale has finished and its results are recorded." };
  await saveJanuaryHips(ids, hips);
  const have = new Set(hips.map((row) => row.hip));
  for (const hip of publishedHipNumbers()) {
    if (have.has(hip)) continue;
    try {
      const page = parseHipPage(await pdfText(KEENELAND_JANUARY.hipPdf(hip), 2_000_000), hip);
      if (page) {
        hips.push(page);
        have.add(page.hip);
      }
    } catch {
      // A missing supplement page is not a catalogued horse.
    }
  }
  for (const row of hips) {
    if (row.dam && row.damsire && (row.sex !== "mare" || row.inFoalTo)) continue;
    try {
      const page = parseHipPage(await pdfText(row.catalogUrl, 2_000_000), row.hip);
      if (page) fillFromHipPage(row, page);
    } catch {
      // The index row stays. A later pass can fill the hip page.
    }
  }
  await saveJanuaryHips(ids, hips);
  return { hips: hips.length, note: "Keeneland January hips were read from the published catalog." };
}

/** Store the published Heritage Place Winter Mixed catalog. */
export async function syncHeritageWinterCatalog() {
  if (process.env.NODE_ENV === "test") return { hips: 0, note: "The Heritage Winter catalogue was not read in tests." };
  const hips = [];
  for (const [index, url] of HERITAGE_WINTER.books.entries()) {
    try {
      const text = await pdfText(url, 12_000_000);
      hips.push(...parseHeritageBook(text, `Session ${index + 1}`, url));
    } catch {
      // One book that is not published yet does not drop the others.
    }
  }
  const unique = [...new Map(hips.map((row) => [row.hip, row])).values()];
  if (!unique.length) return { hips: 0, note: "The Heritage Winter catalog did not list any hips." };
  const found = await saleIdsFor(HERITAGE_WINTER.houseSlug, HERITAGE_WINTER.year, (row) => row.sale_code === HERITAGE_WINTER.saleCode);
  const ids = [];
  for (const id of found) if (await saleStillOpen(id)) ids.push(id);
  if (!found.length) return { hips: 0, note: "The Heritage Winter Mixed Sale is not on file." };
  if (!ids.length) return { hips: 0, note: "The Heritage Winter sale has finished and its results are recorded." };
  for (const saleId of ids) {
    for (const row of unique) {
      await saveHip(saleId, "QH", {
        hip: row.hip,
        horseName: row.horseName,
        sex: row.sex,
        color: row.color,
        foalingDate: null,
        foalingYear: row.foalingYear,
        sire: row.sire,
        dam: row.dam,
        damsire: row.damsire,
        consignor: row.consignor,
        session: row.session,
        catalogUrl: row.catalogUrl,
        price: null,
        currency: "USD",
        buyer: "",
        status: "",
      });
    }
    await supabase.from("auction_sales").update({ listed_hips: unique.length, last_synced_at: new Date().toISOString() }).eq("id", saleId);
    dropAuctionSaleReads(saleId);
  }
  return { hips: unique.length, note: "Heritage Winter hips were read from the published session books." };
}

export function runHouseCatalogs(load?: Loader) {
  const chosen = load ?? loaderOverride ?? liveLoad;
  if (active) return active;
  active = recordCatalogRun(chosen).finally(() => {
    active = null;
  });
  return active;
}

async function recordCatalogRun(load: Loader) {
  const { recordPipelineRun, cleanupCatalogTemps } = await import("../reliabilityGuards.js");
  return recordPipelineRun("catalogs", async () => {
    const report = await syncHouseCatalogs(load);
    try {
      await syncGoldCoastCatalog();
    } catch (error) {
      console.error("[auction] Gold Coast catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
    }
    try {
      await syncKeenelandJanuaryCatalog();
    } catch (error) {
      console.error("[auction] Keeneland January catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
    }
    try {
      await syncHeritageWinterCatalog();
    } catch (error) {
      console.error("[auction] Heritage Winter catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
    }
    try {
      const { warmUpcomingHipPages } = await import("../../routes/auction.js");
      await warmUpcomingHipPages();
    } catch (error) {
      console.error("[auction] hip cache:", String((error as Error)?.message ?? "not refreshed").slice(0, 180));
    }
    await cleanupCatalogTemps();
    return report;
  }, (report) => ({
    status: report.status === "failed" ? "failed" : report.status === "partial" ? "partial" : "ok",
    counts: { hips: report.hips },
    errorReason: report.status === "ok" ? "" : `catalog sync ${report.status}`,
  }));
}
