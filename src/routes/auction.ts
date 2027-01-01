import { Router, type Request, type Response } from "express";
import { optionalAuth, requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { roleRank } from "../lib/accounts";
import { fillFresh, refreshFresh, remember } from "../lib/freshCache";
import { dropAuctionSaleReads } from "../lib/auction/saleCache";
import { supabase } from "../lib/supabase";
import { loadCommunityHorse } from "../lib/communityHorses";
import { sourceLine, type CatalogSourceLine } from "../lib/auction/catalogMatch";
import { featureGate, featureOn } from "../lib/features";
import { ingestJob, parseIngestRequest, startIngestJob } from "../lib/auction/ingest";
import { houseContact, isoToday, knownSale, latestCalendarRun, orderSales, runPublicCalendar, saleIsShown, saleWindow, VERIFIED_SALES } from "../lib/auction/publicCalendar";
import { latestCatalogSync, runHouseCatalogs, syncGoldCoastCatalog, syncHeritageWinterCatalog, syncKeenelandJanuaryCatalog } from "../lib/auction/hipSync";
import { isJanuarySale, januarySession, saleNameKey } from "../lib/auction/keenelandJanuary";
import { samplePublicIndexes } from "../lib/auction/hipCrawl";
import { catalogSheet, type CatalogParagraph } from "../lib/auction/pdfEmphasis";
import { canManageCatalogHorse, catalogMatchesForHorse, confirmedArchiveHipIds, confirmedCatalogPages, loadCatalogHorse } from "../lib/auction/catalogLookup";
import { auctionBreed } from "../lib/auction/facts";
import { auctionStore, PHOTO_BUCKET, SIGNED_URL_SECONDS } from "../lib/auction/storage";
import { CatalogPageError, catalogPagePdfForHip } from "../lib/auction/catalogPagePdf";

const readLimit = authLimit("auction-read", 120, 60_000);
const ingestLimit = authLimit("auction-ingest", 10, 60 * 60_000);

export const AUCTION_SETUP =
  "The auction archive isn't set up on this database yet: run migrations/202612120001_auction_archive.sql in the Supabase SQL Editor.";

function down(res: Response, error?: { code?: string; message?: string } | null) {
  if (error && ["PGRST205", "42P01", "42703"].includes(error.code ?? ""))
    return res.status(503).json({ error: AUCTION_SETUP, code: "setup_database" });
  return res.status(503).json({ error: "The auction archive is temporarily unavailable. Please try again." });
}

const money = (value: unknown) => (value == null || value === "" ? null : Number(value));
const day = (value: unknown) => (typeof value === "string" && value ? value.slice(0, 10) : null);

type House = { id: string; name: string; slug: string; breed: "TB" | "QH"; website?: string };
type Sale = {
  id: string;
  house_id: string;
  breed: "TB" | "QH";
  sale_code: string;
  name: string;
  year: number;
  start_date: string | null;
  end_date: string | null;
  catalog_url: string;
  results_url: string;
  source: string;
  location?: string;
  country?: string;
  listed_hips?: number | null;
  last_synced_at?: string | null;
};

function houseJson(house: House) {
  const known = houseContact(house.slug);
  return {
    id: house.id,
    name: house.name,
    slug: house.slug,
    breed: house.breed,
    websiteUrl: known?.websiteUrl || house.website || null,
    phone: known?.phone ?? null,
    email: known?.email ?? null,
    fax: known?.fax ?? null,
    address: known?.address ?? null,
    mailingAddress: known?.mailingAddress ?? null,
    consignmentUrl: known?.consignmentUrl ?? null,
    contactNotes: known?.contactNotes ?? null,
  };
}

const SALE_COLUMNS = "id,house_id,breed,sale_code,name,year,start_date,end_date,catalog_url,results_url,source,location,country,listed_hips,last_synced_at";
const SALE_COLUMNS_BASE = "id,house_id,breed,sale_code,name,year,start_date,end_date,catalog_url,results_url,source";
const SALE_HIP_PAGE_COLUMNS = "id,sale_code,year,name,start_date,end_date,house_id";
const HIP_LIST_COLUMNS = "id,hip,horse_name,sire,dam,damsire,sex,color,foaling_date,foaling_year,consignor,barn,in_foal_to,source_pdf_url";
const PUBLIC_CATALOG_CACHE = "public, max-age=30, stale-while-revalidate=300";

function saleJson(sale: Sale, house: House | null | undefined) {
  const startDate = day(sale.start_date);
  const endDate = day(sale.end_date);
  const hips = sale.listed_hips == null || sale.listed_hips === ("" as unknown) ? null : Number(sale.listed_hips);
  const listedHips = hips != null && Number.isFinite(hips) ? hips : null;
  return {
    id: sale.id,
    name: sale.name,
    year: sale.year,
    breed: sale.breed,
    saleCode: sale.sale_code,
    startDate,
    endDate,
    start_date: startDate,
    end_date: endDate,
    catalogUrl: sale.catalog_url || null,
    catalog_url: sale.catalog_url || null,
    resultsUrl: sale.results_url || null,
    source: sale.source,
    location: sale.location || "",
    country: sale.country || "",
    listedHips,
    hipCount: listedHips,
    hip_count: listedHips,
    lastSyncedAt: sale.last_synced_at ?? null,
    when: saleWindow(startDate, endDate, isoToday()),
    houseName: house?.name ?? "",
    house: house ? houseJson(house) : null,
  };
}

const SALES_HOUSES_CACHE = { ttlMs: 90_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };

async function housesById(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map<string, House>();
  const houses = await loadHouses();
  return new Map(houses.filter((row) => unique.includes(row.id)).map((row) => [row.id, row]));
}

/** Cached sale rows. Hip detail used to re-read the sale table on every cold request. */
export async function loadSales(): Promise<Sale[]> {
  return remember("auction-sales-all", SALES_HOUSES_CACHE, async () => {
    const load = async (columns: string) => supabase.from("auction_sales").select(columns).order("start_date", { ascending: true }).order("name").range(0, 499);
    let { data, error } = await load(SALE_COLUMNS);
    if (error && ["42703", "PGRST204"].includes(error.code ?? "")) ({ data, error } = await load(SALE_COLUMNS_BASE));
    if (error) throw error;
    return (data ?? []) as unknown as Sale[];
  });
}

/** Cached auction houses. Hip detail used to re-read the house row on every cold request. */
export async function loadHouses(): Promise<House[]> {
  return remember("auction-houses-all", SALES_HOUSES_CACHE, async () => {
    const { data, error } = await supabase.from("auction_houses").select("id,name,slug,breed,website");
    if (error) throw error;
    return (data ?? []) as House[];
  });
}

async function salesById(ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map<string, Sale>();
  const full = await supabase.from("auction_sales").select(SALE_COLUMNS).in("id", unique);
  const { data, error } = full.error && ["42703", "PGRST204"].includes(full.error.code ?? "")
    ? await supabase.from("auction_sales").select(SALE_COLUMNS_BASE).in("id", unique)
    : full;
  if (error) throw error;
  return new Map((data ?? []).map((row: Sale) => [row.id, row]));
}

function historyItem(row: any, sale: Sale | undefined, house: House | undefined) {
  return {
    id: row.id,
    saleName: sale?.name ?? "",
    house: house ? houseJson(house) : null,
    date: day(row.sale_date),
    hip: row.hip,
    hipId: row.hip_id,
    status: row.status,
    price: money(row.price),
    currency: row.currency || "USD",
    buyer: row.buyer ?? "",
    consignor: row.consignor ?? "",
    source: row.source,
    sourceUrl: row.source_url || null,
  };
}

async function historyFor(column: "horse_id" | "stallion_id" | "owner_horse_id", id: string, res: Response) {
  const { data, error } = await supabase.from("sales_history").select("id,hip_id,sale_id,sale_date,hip,status,price,currency,buyer,consignor,source,source_url").eq(column, id).limit(100);
  if (error) return down(res, error);
  const sales = await salesById((data ?? []).map((row: { sale_id: string }) => row.sale_id)).catch((reason) => {
    down(res, reason);
    return null;
  });
  if (!sales) return;
  const houses = await housesById([...sales.values()].map((sale) => sale.house_id)).catch((reason) => {
    down(res, reason);
    return null;
  });
  if (!houses) return;
  const salesOut = (data ?? [])
    .map((row: any) => historyItem(row, sales.get(row.sale_id), houses.get(sales.get(row.sale_id)?.house_id ?? "")))
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || b.id.localeCompare(a.id));
  if (column === "owner_horse_id") {
    const { horsePublicLookupV2On } = await import("../lib/features.js");
    if (horsePublicLookupV2On()) {
      const profile = await supabase.from("horse_public_profiles").select("sales").eq("owner_horse_id", id).maybeSingle();
      const extra = Array.isArray(profile.data?.sales) ? profile.data.sales : [];
      for (const row of extra) {
        if (!row || typeof row !== "object") continue;
        const sale = row as { sale?: string; year?: number; hip?: string; price?: number; buyer?: string; consignor?: string };
        if (salesOut.some((have: { hip?: string; sale?: { name?: string } }) => String(have.hip ?? "") === String(sale.hip ?? "") && String(have.sale?.name ?? "") === String(sale.sale ?? ""))) continue;
        salesOut.push({
          id: `public:${sale.hip ?? ""}:${sale.year ?? ""}`,
          saleName: sale.sale ?? "",
          house: null,
          date: sale.year ? `${sale.year}-01-01` : null,
          hip: sale.hip ?? "",
          hipId: null,
          status: sale.price != null ? "sold" : "out",
          price: sale.price ?? null,
          currency: "USD",
          buyer: sale.buyer ?? "",
          consignor: sale.consignor ?? "",
          source: "public_web",
          sourceUrl: null,
        });
      }
    }
  }
  res.json({ [column === "horse_id" ? "horseId" : column === "stallion_id" ? "stallionId" : "ownerHorseId"]: id, sales: salesOut });
}

/** A community horse the caller is not allowed to see stays a 404. An empty viewer is not a uuid. */
async function communityHorseVisible(viewer: string, horse: { owner_id: string; visibility: string }): Promise<boolean> {
  if (viewer && viewer === horse.owner_id) return true;
  let level = horse.visibility;
  if (level === "inherit") {
    const profile = await supabase.from("community_profiles").select("inventory_visibility").eq("user_id", horse.owner_id).maybeSingle();
    if (profile.error) throw profile.error;
    level = profile.data?.inventory_visibility ?? "members";
  }
  if (level === "members") return true;
  if (level !== "followers" || !isUuid(viewer)) return false;
  const follow = await supabase.from("community_follows").select("follower_id").eq("follower_id", viewer).eq("followee_id", horse.owner_id).maybeSingle();
  if (follow.error) throw follow.error;
  return !!follow.data;
}

function pageSource(
  sale: { name?: string; startDate?: string | null } | null,
  house: House | undefined,
  document: Record<string, unknown>,
  hip: { hip?: string; source_pdf_url?: string } | undefined,
): CatalogSourceLine {
  const url = (typeof document.officialUrl === "string" && document.officialUrl) || hip?.source_pdf_url || "";
  const hipNo = (typeof document.hip === "string" && document.hip) || hip?.hip || "";
  return sourceLine({
    url,
    house: house?.name || "",
    sale: sale?.name || "",
    hip: hipNo,
    saleDate: sale?.startDate ?? null,
  });
}

type HorseSubject = { kind: "racing" | "owner"; id: string; name: string; sire: string; dam: string; year: number | null; breed: "TB" | "QH" | "" };

/**
 * A profile id is either a racing horse or a community horse (owner_horses).
 * A private community horse stays hidden. A racing horse stays public, as before.
 */
async function horseSubject(req: Request, res: Response): Promise<HorseSubject | null> {
  if (!isUuid(req.params.id)) {
    res.status(404).json({ error: "Horse not found." });
    return null;
  }
  const racing = await supabase.from("racing_horses").select("id,name,sire,dam,foaled_year,breed").eq("id", req.params.id).maybeSingle();
  if (racing.error) {
    down(res, racing.error);
    return null;
  }
  if (racing.data) {
    return { kind: "racing", id: racing.data.id, name: racing.data.name ?? "", sire: racing.data.sire ?? "", dam: racing.data.dam ?? "", year: racing.data.foaled_year ?? null, breed: auctionBreed(racing.data.breed) ?? "" };
  }
  const owner = await supabase.from("owner_horses").select("id,owner_id,name,sire,dam,foaled_year,visibility,breed").eq("id", req.params.id).maybeSingle();
  if (owner.error) {
    down(res, owner.error);
    return null;
  }
  if (!owner.data) {
    const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
    if (viewer) {
      const followed = await supabase
        .from("virtual_horses")
        .select("id,name,sire,dam,foaled_year,breed")
        .eq("id", req.params.id)
        .eq("user_id", viewer)
        .maybeSingle();
      if (followed.error) {
        down(res, followed.error);
        return null;
      }
      if (followed.data) {
        return {
          kind: "owner",
          id: followed.data.id,
          name: followed.data.name ?? "",
          sire: followed.data.sire ?? "",
          dam: followed.data.dam ?? "",
          year: followed.data.foaled_year ?? null,
          breed: auctionBreed(followed.data.breed) ?? "",
        };
      }
    }
    res.status(404).json({ error: "Horse not found." });
    return null;
  }
  const viewer = (req as Partial<AuthenticatedRequest>).user?.id ?? "";
  const visible = await communityHorseVisible(viewer, owner.data).catch((error: { code?: string }) => {
    down(res, error);
    return null;
  });
  if (visible == null) return null;
  if (!visible) {
    res.status(404).json({ error: "Horse not found." });
    return null;
  }
  return { kind: "owner", id: owner.data.id, name: owner.data.name ?? "", sire: owner.data.sire ?? "", dam: owner.data.dam ?? "", year: owner.data.foaled_year ?? null, breed: auctionBreed(owner.data.breed) ?? "" };
}

/** GET /api/horses/:id/sales-history and GET /api/public/racing/horses/:id/sales-history. */
export const horseSalesHistory = [
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horse = await horseSubject(req, res);
    if (!horse) return;
    await historyFor(horse.kind === "owner" ? "owner_horse_id" : "horse_id", horse.id, res);
  }),
];

/** GET /api/horses/:id/catalog-pages and the public racing horse page. Off means 404. */
export const horseCatalogPages = [
  featureGate("auctionArchive"),
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horse = await horseSubject(req, res);
    if (!horse) return;
    const record = horse.kind === "racing" ? await stayblzRaceRecord(horse.id) : { error: null, record: null };
    if (record.error) return down(res, record.error);
    const historyColumn = horse.kind === "owner" ? "owner_horse_id" : "horse_id";
    const history = await supabase.from("sales_history").select("hip_id,status,price,currency,buyer,consignor").eq(historyColumn, horse.id).limit(50);
    if (history.error) return down(res, history.error);
    const matches = await supabase.from("hip_matches").select("hip_id").eq(historyColumn, horse.id).eq("confirmed", true).eq("rejected", false).limit(50);
    if (matches.error) return down(res, matches.error);
    const viewer = (req as Partial<AuthenticatedRequest>).user;
    const includeDismissed = String(req.query.includeDismissed ?? "") === "1";
    const catalogHorse = await loadCatalogHorse(horse.id);
    const canSeeDismissed = !!(
      viewer &&
      catalogHorse &&
      !("error" in catalogHorse) &&
      (await canManageCatalogHorse(viewer.id, viewer.role, catalogHorse))
    );
    const matchesForHorse = featureOn("catalogLookup")
      ? await catalogMatchesForHorse(
          { id: horse.id, sire: horse.sire, dam: horse.dam, year: horse.year, breed: horse.breed },
          { includeDismissed: includeDismissed && canSeeDismissed },
        )
      : { suggestions: [], dismissed: [] };
    const suggestions = matchesForHorse.suggestions;
    const dismissed = canSeeDismissed ? matchesForHorse.dismissed : [];
    const confirmedHipIds = await confirmedArchiveHipIds(horse.id);
    const hipIds = [...new Set([
      ...(history.data ?? []).map((row: { hip_id: string }) => row.hip_id),
      ...(matches.data ?? []).map((row: { hip_id: string }) => row.hip_id),
      ...confirmedHipIds,
    ])];
    const linkedPages = async (pagesOut: Record<string, unknown>[]) => {
      const urls = new Set(pagesOut.map((page) => String(page.officialCatalogUrl || page.officialUrl || "")).filter(Boolean));
      const hips = new Set(pagesOut.map((page) => String(page.hipId || "")).filter(Boolean));
      const extra = await confirmedCatalogPages(horse.id, { urls, hips });
      const confirmedIds = new Set((matchesForHorse.suggestions ?? []).filter((row) => row.status === "confirmed").map((row) => row.hipIndexId));
      const marked = pagesOut.map((page) => {
        const url = String(page.officialCatalogUrl || page.officialUrl || "");
        const hipIndexId = (matchesForHorse.suggestions ?? []).find((row) => row.officialUrl === url)?.hipIndexId;
        if (hipIndexId && confirmedIds.has(hipIndexId)) return { ...page, hipIndexId, status: "confirmed", confirmationStatus: "confirmed" };
        return page;
      });
      return [...marked, ...extra].sort((a, b) => ((Number((b.sale as { year?: number } | null)?.year) || 0) - (Number((a.sale as { year?: number } | null)?.year) || 0)) || String(a.hipId).localeCompare(String(b.hipId)));
    };
    if (!hipIds.length) {
      const pages = await linkedPages([]);
      return res.json({ horseId: horse.id, raceRecord: record.record, pages, suggestions, dismissed });
    }
    const pages = await supabase.from("auction_catalog_pages").select("id,hip_id,source,document").in("hip_id", hipIds).limit(50);
    if (pages.error) return down(res, pages.error);
    const hips = await supabase.from("auction_hips").select("id,sale_id,hip,source_pdf_url").in("id", hipIds).limit(50);
    if (hips.error) return down(res, hips.error);
    const sales = await salesById((hips.data ?? []).map((row: { sale_id: string }) => row.sale_id)).catch((reason) => {
      down(res, reason);
      return null;
    });
    if (!sales) return;
    const houses = await housesById([...sales.values()].map((sale) => sale.house_id)).catch((reason) => {
      down(res, reason);
      return null;
    });
    if (!houses) return;
    const resultByHip = new Map((history.data ?? []).map((row: { hip_id: string }) => [row.hip_id, row]));
    const hipById = new Map((hips.data ?? []).map((row: { id: string }) => [row.id, row]));
    const pagesOut = (pages.data ?? [])
      .map((row: { id: string; hip_id: string; document: Record<string, unknown> }) => {
        const hip = hipById.get(row.hip_id) as { sale_id: string; hip?: string; source_pdf_url?: string } | undefined;
        const sale = hip ? sales.get(hip.sale_id) : undefined;
        const result = resultByHip.get(row.hip_id) as { status?: string; price?: unknown; currency?: string; buyer?: string; consignor?: string } | undefined;
        const document = row.document ?? {};
        const sheet = catalogSheet(document.paragraphs as CatalogParagraph[] | undefined);
        const dams = Array.isArray(document.dams) ? document.dams : [];
        const saleView = sale ? saleJson(sale, houses.get(sale.house_id)) : null;
        const provenance = pageSource(saleView, houses.get(sale?.house_id ?? ""), document, hip);
        return {
          ...document,
          ...(sheet
            ? {
                sireParagraph: sheet.sireParagraph.runs.length ? sheet.sireParagraph : document.sireParagraph,
                dams: dams.map((dam, index) => {
                  const blocks = sheet.dams[index]?.paragraphs ?? [];
                  return blocks.length ? { ...dam, label: sheet.dams[index]!.label, paragraphs: blocks } : dam;
                }),
              }
            : {}),
          id: row.id,
          horseId: horse.id,
          hipId: row.hip_id,
          officialUrl: (document.officialUrl as string) || hip?.source_pdf_url || null,
          officialCatalogUrl: (document.officialUrl as string) || hip?.source_pdf_url || null,
          footerFlags: Array.isArray(document.flags) ? document.flags : [],
          dateCode: typeof document.pageCode === "string" ? document.pageCode : "",
          saleName: saleView?.name ?? "",
          saleDate: saleView?.startDate ?? null,
          sale: saleView,
          result: result
            ? { status: result.status, price: money(result.price), currency: result.currency || "USD", buyer: result.buyer ?? "", consignor: result.consignor ?? "" }
            : null,
          saleCompany: provenance.company,
          sourceDate: provenance.sourceDate,
          source: provenance,
        };
      })
      .sort((a, b) => ((b.sale?.year ?? 0) - (a.sale?.year ?? 0)) || String(a.hipId).localeCompare(String(b.hipId)));
    res.json({ horseId: horse.id, raceRecord: record.record, pages: await linkedPages(pagesOut), suggestions, dismissed });
  }),
];

async function stayblzRaceRecord(horseId: string): Promise<{ error: { code?: string; message?: string } | null; record: { starts: number; wins: number; places: number; shows: number; earnings: number; currency: string } | null }> {
  const runners = await supabase.from("racing_runners").select("race_id,finish_position,earnings,scratched").eq("horse_id", horseId).limit(200);
  if (runners.error) return { error: runners.error, record: null };
  const rows = (runners.data ?? []).filter((row: { scratched?: boolean }) => !row.scratched);
  if (!rows.length) return { error: null, record: null };
  const races = await supabase.from("racing_races").select("id,status,day_id").in("id", [...new Set(rows.map((row: { race_id: string }) => row.race_id))]).limit(200);
  if (races.error) return { error: races.error, record: null };
  const official = new Map((races.data ?? []).filter((row: { status: string }) => row.status === "official").map((row: { id: string; day_id: string }) => [row.id, row.day_id]));
  if (!official.size) return { error: null, record: null };
  const days = await supabase.from("racing_days").select("id,status").in("id", [...new Set([...official.values()])]).limit(200);
  if (days.error) return { error: days.error, record: null };
  const published = new Set((days.data ?? []).filter((row: { status: string }) => row.status === "published").map((row: { id: string }) => row.id));
  const counted = rows.filter((row: { race_id: string }) => published.has(official.get(row.race_id) ?? ""));
  if (!counted.length) return { error: null, record: null };
  return {
    error: null,
    record: {
      starts: counted.length,
      wins: counted.filter((row: { finish_position?: number }) => row.finish_position === 1).length,
      places: counted.filter((row: { finish_position?: number }) => row.finish_position === 2).length,
      shows: counted.filter((row: { finish_position?: number }) => row.finish_position === 3).length,
      earnings: counted.reduce((sum: number, row: { earnings?: number | null }) => sum + (Number(row.earnings) || 0), 0),
      currency: "USD",
    },
  };
}

/** GET /api/stallions/:id/sales-history and the public stallion page. Drafts stay with the owner and staff. */
export const stallionSalesHistory = [
  optionalAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Stallion not found." });
    const stallion = await supabase.from("stallions").select("id,status,owner_id").eq("id", req.params.id).maybeSingle();
    if (stallion.error) return down(res, stallion.error);
    if (!stallion.data) return res.status(404).json({ error: "Stallion not found." });
    const viewer = (req as Partial<AuthenticatedRequest>).user;
    const staff = !!viewer && roleRank(viewer.role) >= roleRank("admin");
    if (stallion.data.status !== "published" && stallion.data.owner_id !== viewer?.id && !staff)
      return res.status(404).json({ error: "Stallion not found." });
    await historyFor("stallion_id", req.params.id, res);
  }),
];

/** GET /api/community/horses/:id/sales-history. Same visibility as the horse profile. */
export const communitySalesHistory = [
  requireAuth,
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That horse" });
    let horse;
    try {
      horse = await loadCommunityHorse((req as AuthenticatedRequest).user.id, req.params.id);
    } catch (error) {
      return down(res, error as { code?: string });
    }
    if (!horse) return res.status(404).json({ error: "That horse" });
    await historyFor("owner_horse_id", req.params.id, res);
  }),
];

const publicRouter = Router();

/** The public sale list. The startup warm-up fills the first page. */
export async function auctionSalesPage(breed: string | null, index: number, size: number) {
  return remember(`auction-sales:${breed ?? ""}:${index}:${size}`, { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 8_000 }, async () => {
    const load = async (columns: string) => {
      let query = supabase.from("auction_sales").select(columns).order("start_date", { ascending: true }).order("name");
      if (breed) query = query.eq("breed", breed);
      return query.range(0, 499);
    };
    let { data, error } = await load(SALE_COLUMNS);
    if (error && ["42703", "PGRST204"].includes(error.code ?? "")) ({ data, error } = await load(SALE_COLUMNS_BASE));
    if (error) throw error;
    const rows = (data ?? []) as unknown as Sale[];
    const [houses, counts] = await Promise.all([housesById(rows.map((row) => row.house_id)), hipCounts(rows.map((row) => row.id))]);
    const today = isoToday();
    const shown = directorySales(rows, houses, counts, today, breed);
    const start = index * size;
    const slice = shown.slice(start, start + size);
    return { sales: slice, page: index, pageSize: size, more: shown.length > start + size };
  });
}

publicRouter.get(
  "/sales",
  readLimit,
  asyncRoute(async (req, res) => {
    const breed = req.query.breed == null || req.query.breed === "" ? null : String(req.query.breed);
    if (breed && breed !== "TB" && breed !== "QH") return res.status(400).json({ error: "Breed is TB or QH." });
    const page = pageOf(req);
    if (page == null) return res.status(400).json({ error: "Page isn't valid." });
    try {
      const body = await auctionSalesPage(breed, page.index, page.size);
      res.set("Cache-Control", PUBLIC_CATALOG_CACHE);
      res.json(body);
    } catch (error) {
      return down(res, error as { code?: string; message?: string });
    }
  }),
);

publicRouter.get(
  "/sales/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    const saleId = String(req.params.id ?? "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saleId)) {
      const [prefix, slug, yearText, ...codeParts] = saleId.split("~");
      const known = prefix === "cal" && slug && yearText ? knownSale(slug, Number(yearText), codeParts.join("~")) : undefined;
      if (!known) return res.status(404).json({ error: "Sale not found." });
      const hipCount = positiveCount(known.listedHips);
      const today = isoToday();
      const sale = {
        id: saleId,
        name: known.name,
        year: known.year,
        breed: known.breed,
        saleCode: known.saleCode,
        startDate: known.start,
        endDate: known.end,
        start_date: known.start,
        end_date: known.end,
        catalogUrl: known.catalogUrl,
        catalog_url: known.catalogUrl,
        resultsUrl: null,
        location: known.location,
        country: known.country,
        listedHips: hipCount,
        hipCount,
        hip_count: hipCount,
        when: saleWindow(known.start, known.end, today),
        houseName: known.houseName,
        house: houseJson({ id: "", name: known.houseName, slug: known.houseSlug, breed: known.breed, website: known.website }),
      };
      res.set("Cache-Control", PUBLIC_CATALOG_CACHE);
      return res.json({ sale, listed: saleIsShown(sale) });
    }
    try {
      const body = await remember(`auction-sale:${saleId}`, SALE_DETAIL_CACHE, () => loadSaleDetail(saleId));
      if (!body) return res.status(404).json({ error: "Sale not found." });
      res.set("Cache-Control", PUBLIC_CATALOG_CACHE);
      return res.json(body);
    } catch (error) {
      return down(res, error as { code?: string; message?: string });
    }
  }),
);

publicRouter.get(
  "/sales/:id/hips",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Sale not found." });
    const page = pageOf(req);
    if (page == null) return res.status(400).json({ error: "Page isn't valid." });
    const q = typeof req.query.q === "string" ? req.query.q.replace(/[%_\\,()*]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";
    const sex = typeof req.query.sex === "string" ? req.query.sex.replace(/[%_\\,()*]/g, "").trim().slice(0, 20) : "";
    const saleId = String(req.params.id);
    try {
      const body = await remember(
        hipPageKey(saleId, page.index, page.size, q, sex),
        HIP_PAGE_CACHE,
        () => loadSaleHipPageById(saleId, page.index, page.size, q, sex),
      );
      if (!body) return res.status(404).json({ error: "Sale not found." });
      res.set("Cache-Control", PUBLIC_CATALOG_CACHE);
      res.json(body);
    } catch (error) {
      return down(res, error as { code?: string; message?: string });
    }
  }),
);

publicRouter.get(
  "/hips/:id/catalog-page.pdf",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Hip not found." });
    try {
      const page = await catalogPagePdfForHip(String(req.params.id));
      const hipName = String(page.hip || "hip").replace(/[^0-9A-Za-z]/g, "") || "hip";
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="hip-${hipName}.pdf"`);
      res.set("Cache-Control", "public, max-age=86400");
      res.set("X-Catalog-Page", String(page.pageNumber));
      res.send(page.bytes);
    } catch (error) {
      if (error instanceof CatalogPageError) return res.status(error.status).json({ error: error.message });
      return down(res, error as { code?: string; message?: string });
    }
  }),
);

publicRouter.get(
  "/hips/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Hip not found." });
    try {
      const body = await remember(`auction-hip:${req.params.id}`, HIP_DETAIL_CACHE, () => loadHipDetail(String(req.params.id)));
      if (!body) return res.status(404).json({ error: "Hip not found." });
      res.json(body);
    } catch (error) {
      return down(res, error as { code?: string; message?: string });
    }
  }),
);

function hipSummary(row: any, history?: { status?: string; price?: number | string | null; buyer?: string }) {
  const year = row.foaling_year ?? (typeof row.foaling_date === "string" ? Number(row.foaling_date.slice(0, 4)) : null);
  const price = history?.price == null || history.price === "" ? null : Number(history.price);
  return {
    id: row.id,
    hip: row.hip,
    horseName: row.horse_name,
    horse_name: row.horse_name,
    sire: row.sire,
    dam: row.dam,
    damsire: row.damsire,
    sex: row.sex,
    color: row.color,
    foalingDate: day(row.foaling_date),
    foaling_year: Number.isFinite(year) ? year : null,
    consignor: row.consignor,
    barn: row.barn ?? "",
    catalogPageUrl: row.source_pdf_url || null,
    session: row.session_label || "",
    status: history?.status ?? null,
    price: price != null && Number.isFinite(price) ? price : null,
    buyer: history?.buyer ?? "",
  };
}

function pageOf(req: Request): { index: number; size: number } | null {
  const raw = req.query.page == null || req.query.page === "" ? 0 : Number(req.query.page);
  // The auctions page sends page 2 for the second page. Page 0 and an omitted page are both the first page.
  const index = raw <= 0 ? 0 : raw - 1;
  const size = req.query.pageSize == null || req.query.pageSize === "" ? 200 : Number(req.query.pageSize);
  if (!Number.isInteger(raw) || raw < 0 || raw > 10000) return null;
  if (!Number.isInteger(size) || size < 1 || size > 200) return null;
  return { index, size };
}

function positiveCount(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

async function hipCountForSale(id: string) {
  return remember(`auction-hip-count:${id}`, HIP_COUNT_CACHE, async () => {
    const result = await supabase.from("auction_hips").select("id", { count: "exact", head: true }).eq("sale_id", id);
    if (result.error || result.count == null) throw result.error ?? new Error("count");
    return result.count;
  });
}

async function hipCounts(ids: string[]) {
  const counts = new Map<string, number>();
  if (!ids.length) return counts;
  const unique = [...new Set(ids)];
  if (unique.length === 1) {
    counts.set(unique[0], await hipCountForSale(unique[0]));
    return counts;
  }
  const key = `auction-hip-counts:${unique.slice().sort().join(",")}`;
  return remember(key, HIP_COUNT_CACHE, async () => {
    try {
      const scanned = await scanHipCounts(unique);
      const next = new Map<string, number>();
      for (const id of unique) next.set(id, scanned.get(id) ?? 0);
      return next;
    } catch {
      const next = new Map<string, number>();
      for (let index = 0; index < unique.length; index += 4) {
        const group = unique.slice(index, index + 4);
        const counted = await Promise.all(group.map(async (id) => ({ id, count: await hipCountForSale(id) })));
        for (const row of counted) next.set(row.id, row.count);
      }
      return next;
    }
  });
}

async function scanHipCounts(ids: string[]) {
  const counts = new Map<string, number>();
  // PostgREST returns at most 1,000 rows. A sale such as the Gold Coast yearlings has more hips than that.
  for (let from = 0; from < 20_000; from += 1000) {
    const { data, error } = await supabase.from("auction_hips").select("sale_id").in("sale_id", ids).order("id").range(from, from + 999);
    if (error || !data) throw error ?? new Error("count");
    for (const row of data as { sale_id: string }[]) counts.set(row.sale_id, (counts.get(row.sale_id) ?? 0) + 1);
    if (data.length < 1000) break;
  }
  return counts;
}

const HIP_PAGE_CACHE = { ttlMs: 5 * 60_000, staleMs: 30 * 60_000, timeoutMs: 8_000, keepLast: true };
const HIP_DETAIL_CACHE = { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };
const SALE_DETAIL_CACHE = { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };
const HIP_COUNT_CACHE = { ttlMs: 60_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };
const SALE_ROW_CACHE = { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true };

function hipPageKey(saleId: string, index: number, size: number, q: string, sex: string) {
  return `auction-hips:${saleId}:${index}:${size}:${q}:${sex}`;
}

function saleStillOpen(sale: { start_date?: string | null; end_date?: string | null }) {
  const when = saleWindow(day(sale.start_date), day(sale.end_date), isoToday());
  return when === "upcoming" || when === "live";
}

type SaleHipPageRow = {
  id: string;
  sale_code?: string | null;
  year?: number | null;
  name?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  house_id?: string | null;
};

async function loadSaleRowForHips(saleId: string): Promise<SaleHipPageRow | null> {
  return remember(`auction-sale-row:${saleId}`, SALE_ROW_CACHE, async () => {
    const sale = await supabase.from("auction_sales").select(SALE_HIP_PAGE_COLUMNS).eq("id", saleId).maybeSingle();
    if (sale.error) throw sale.error;
    return (sale.data as SaleHipPageRow | null) ?? null;
  });
}

async function loadSaleHipPageById(saleId: string, index: number, size: number, q: string, sex: string) {
  const saleRow = await loadSaleRowForHips(saleId);
  if (!saleRow) return null;
  return loadSaleHipPage(saleRow, index, size, q, sex);
}

async function loadSaleHipPage(
  saleRow: SaleHipPageRow,
  index: number,
  size: number,
  q: string,
  sex: string,
) {
  let query = supabase
    .from("auction_hips")
    .select(HIP_LIST_COLUMNS)
    .eq("sale_id", saleRow.id)
    .order("hip_num")
    .order("hip");
  if (q) query = query.or(`horse_name.ilike.%${q}%,sire.ilike.%${q}%,dam.ilike.%${q}%,consignor.ilike.%${q}%,hip.ilike.%${q}%`);
  if (sex) query = query.ilike("sex", sex);
  const hipsRead = query.range(index * size, index * size + size);
  const countRead = hipCounts([saleRow.id]);
  const [{ data, error }, counts] = await Promise.all([hipsRead, countRead]);
  if (error) throw error;
  const rows = data ?? [];
  const more = rows.length > size;
  const pageRows = more ? rows.slice(0, size) : rows;
  const ids = pageRows.map((row: { id: string }) => row.id);
  const history = ids.length
    ? await supabase.from("sales_history").select("hip_id,status,price,buyer").in("hip_id", ids).limit(200)
    : { data: [], error: null };
  const byHip = new Map((history.error ? [] : history.data ?? []).map((row: { hip_id: string; status?: string; price?: number | string | null; buyer?: string }) => [row.hip_id, row]));
  if (!pageRows.length && !q && index === 0 && saleStillOpen(saleRow) && process.env.NODE_ENV !== "test") {
    const saleId = saleRow.id;
    const refresh = () => refreshSaleHipCache(saleId);
    if (saleRow.sale_code === "gc-yrl" && Number(saleRow.year) === 2027) {
      void syncGoldCoastCatalog().then(refresh).catch((error) => {
        console.error("[auction] Gold Coast catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
      });
    }
    if (isJanuarySale(String(saleRow.name ?? ""), Number(saleRow.year), saleRow.start_date)) {
      void syncKeenelandJanuaryCatalog().then(refresh).catch((error) => {
        console.error("[auction] Keeneland January catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
      });
    }
    if (saleRow.sale_code === "winter" && Number(saleRow.year) === 2027 && /winter mixed/i.test(String(saleRow.name ?? ""))) {
      void syncHeritageWinterCatalog().then(refresh).catch((error) => {
        console.error("[auction] Heritage Winter catalogue:", String((error as Error)?.message ?? "not saved").slice(0, 180));
      });
    }
  }
  return {
    saleId: saleRow.id,
    hips: pageRows.map((row: { id: string; hip: string }) => ({
      ...hipSummary(row, byHip.get(row.id)),
      session: isJanuarySale(String(saleRow.name ?? ""), Number(saleRow.year), saleRow.start_date) ? januarySession(row.hip) : "",
      inFoalTo: (row as { in_foal_to?: string }).in_foal_to || "",
      coveringSire: (row as { in_foal_to?: string }).in_foal_to || "",
    })),
    page: index,
    pageSize: size,
    total: counts.get(saleRow.id) ?? pageRows.length,
    more,
  };
}

async function loadHipDetail(hipId: string) {
  const hip = await supabase
    .from("auction_hips")
    .select("id,sale_id,breed,hip,horse_name,registration_number,sex,color,foaling_date,sire,dam,damsire,state_bred,consignor,barn,in_foal_to,cover_date,sire_summary,dam_produce,family_black_type,source_pdf_url,parse_version,fetched_at")
    .eq("id", hipId)
    .maybeSingle();
  if (hip.error) throw hip.error;
  if (!hip.data) return null;
  const row = hip.data;
  const mediaRead = supabase.from("auction_media_links").select("id,type,url,host,credit,public_ok").eq("hip_id", row.id).eq("public_ok", true);
  const [sales, houses, media] = await Promise.all([loadSales(), loadHouses(), mediaRead]);
  if (media.error) throw media.error;
  const saleRow = sales.find((item) => item.id === row.sale_id) ?? null;
  const houseRow = saleRow ? houses.find((item) => item.id === saleRow.house_id) ?? null : null;
  const sale = { data: saleRow, error: null };
  const house = { data: houseRow, error: null };
  return {
    hip: {
      id: row.id,
      saleId: row.sale_id,
      breed: row.breed,
      hip: row.hip,
      horseName: row.horse_name,
      registrationNumber: row.registration_number,
      sex: row.sex,
      color: row.color,
      foalingDate: day(row.foaling_date),
      sire: row.sire,
      dam: row.dam,
      damsire: row.damsire,
      stateBred: row.state_bred,
      consignor: row.consignor,
      barn: row.barn,
      inFoalTo: row.in_foal_to,
      coverDate: day(row.cover_date),
      sireSummary: row.sire_summary ?? {},
      damProduce: row.dam_produce ?? {},
      familyBlackType: row.family_black_type ?? [],
      sourcePdfUrl: row.source_pdf_url || null,
      sourceUrl: row.source_pdf_url || sale.data?.catalog_url || sale.data?.results_url || null,
      parseVersion: row.parse_version,
      fetchedAt: row.fetched_at,
      sale: sale.data ? saleJson(sale.data, house.data) : null,
      media: (media.data ?? []).map((item: { id: string; type: string; url: string; host: string; credit: string }) => ({
        id: item.id,
        type: item.type,
        url: item.url,
        host: item.host,
        credit: item.credit,
      })),
    },
  };
}

export async function refreshSaleHipCache(saleId: string) {
  dropAuctionSaleReads(saleId);
  const saleRow = await loadSaleRowForHips(saleId);
  if (!saleRow || !saleStillOpen(saleRow)) return;
  await warmSaleHipPages(saleRow);
}

/** A sale is worth warming only when it is still open and already has hips on file. */
export function hipSaleWorthWarming(sale: { id?: string; when?: string | null; hipCount?: number | null; listedHips?: number | null }) {
  if (!sale.id || String(sale.id).startsWith("cal~")) return false;
  if (sale.when !== "upcoming" && sale.when !== "live") return false;
  return Number(sale.hipCount ?? sale.listedHips ?? 0) > 0;
}

async function loadSaleDetail(saleId: string) {
  const full = await supabase.from("auction_sales").select(SALE_COLUMNS).eq("id", saleId).maybeSingle();
  const row = full.error && ["42703", "PGRST204"].includes(full.error.code ?? "")
    ? await supabase.from("auction_sales").select(SALE_COLUMNS_BASE).eq("id", saleId).maybeSingle()
    : full;
  if (row.error) throw row.error;
  if (!row.data) return null;
  const [houses, counts] = await Promise.all([housesById([row.data.house_id]), hipCounts([row.data.id])]);
  const sale = enrichSale(row.data as Sale, houses.get(row.data.house_id), counts.get(row.data.id) ?? 0, isoToday());
  return { sale, listed: saleIsShown(sale) };
}

let hipWarmRunning = false;

async function warmSaleHipPages(saleRow: SaleHipPageRow) {
  const first = await fillFresh(hipPageKey(saleRow.id, 0, 200, "", ""), () => loadSaleHipPage(saleRow, 0, 200, "", "")).catch(() => null);
  const total = Number(first && typeof first === "object" && "total" in first ? (first as { total?: number }).total : 0);
  const pages = Math.min(30, Math.max(1, Math.ceil((Number.isFinite(total) ? total : 0) / 200)));
  for (let index = 1; index < pages; index += 1) {
    await fillFresh(hipPageKey(saleRow.id, index, 200, "", ""), () => loadSaleHipPage(saleRow, index, 200, "", "")).catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Fill every hip page of upcoming and live sales that already have hips. One sale at a time. */
export async function warmUpcomingHipPages() {
  if (hipWarmRunning) return;
  hipWarmRunning = true;
  try {
    const page = await auctionSalesPage(null, 0, 200);
    for (const sale of page.sales as { id?: string; when?: string | null; hipCount?: number | null; listedHips?: number | null }[]) {
      if (!hipSaleWorthWarming(sale) || !sale.id) continue;
      const saleRow = await loadSaleRowForHips(sale.id);
      if (!saleRow || !saleStillOpen(saleRow)) continue;
      await warmSaleHipPages(saleRow);
    }
  } finally {
    hipWarmRunning = false;
  }
}

function enrichSale(row: Sale, house: House | undefined, importedCount: number, today: string) {
  const known = house ? knownSale(house.slug, row.year, row.sale_code) : undefined;
  const base = saleJson(row, house);
  const startDate = base.startDate || known?.start || null;
  const endDate = base.endDate || known?.end || null;
  const imported = positiveCount(importedCount);
  const listed = positiveCount(base.listedHips) ?? positiveCount(known?.listedHips ?? null);
  const hipCount = imported ?? listed;
  return {
    ...base,
    startDate,
    endDate,
    start_date: startDate,
    end_date: endDate,
    location: base.location || known?.location || "",
    country: base.country || known?.country || "",
    catalogUrl: base.catalogUrl || known?.catalogUrl || null,
    catalog_url: base.catalog_url || known?.catalogUrl || null,
    listedHips: listed,
    hipCount,
    hip_count: hipCount,
    when: saleWindow(startDate, endDate, today),
    houseName: base.houseName || known?.houseName || "",
  };
}

function directorySales(rows: Sale[], houses: Map<string, House>, counts: Map<string, number>, today: string, breed: string | null) {
  const seen = new Set<string>();
  const items = [];
  for (const row of rows) {
    const house = houses.get(row.house_id);
    if (house) seen.add(`${house.slug}:${row.year}:${row.sale_code}`);
    const item = enrichSale(row, house, counts.get(row.id) ?? 0, today);
    if (saleIsShown(item)) items.push(item);
  }
  for (const known of VERIFIED_SALES) {
    if (breed && known.breed !== breed) continue;
    if (seen.has(`${known.houseSlug}:${known.year}:${known.saleCode}`)) continue;
    const hipCount = positiveCount(known.listedHips);
    const item = {
      id: `cal~${known.houseSlug}~${known.year}~${known.saleCode}`,
      name: known.name,
      year: known.year,
      breed: known.breed,
      saleCode: known.saleCode,
      startDate: known.start,
      endDate: known.end,
      start_date: known.start,
      end_date: known.end,
      catalogUrl: known.catalogUrl,
      catalog_url: known.catalogUrl,
      resultsUrl: null,
      source: "calendar",
      location: known.location,
      country: known.country,
      listedHips: hipCount,
      hipCount,
      hip_count: hipCount,
      lastSyncedAt: null,
      when: saleWindow(known.start, known.end, today),
      houseName: known.houseName,
      house: houseJson({ id: "", name: known.houseName, slug: known.houseSlug, breed: known.breed, website: known.website }),
    };
    if (saleIsShown(item)) items.push(item);
  }
  const kept = new Map<string, (typeof items)[number]>();
  for (const item of items) {
    const house = item.house && typeof item.house === "object" ? String((item.house as { slug?: string }).slug ?? item.houseName ?? "") : String(item.houseName ?? "");
    const key = `${house}|${item.startDate ?? ""}|${saleNameKey(String(item.name ?? ""))}`;
    const prior = kept.get(key);
    if (!prior) {
      kept.set(key, item);
      continue;
    }
    const priorHips = Number(prior.hipCount ?? 0);
    const nextHips = Number(item.hipCount ?? 0);
    if (nextHips > priorHips || (nextHips === priorHips && !/^in[\s-]+person\b/i.test(String(item.name ?? "")))) kept.set(key, item);
  }
  return orderSales([...kept.values()]);
}

const adminRouter = Router();
adminRouter.use(requireAuth, requireRole("superadmin"));

adminRouter.get("/calendar", (_req, res) => {
  res.json(latestCalendarRun());
});

adminRouter.post(
  "/calendar",
  ingestLimit,
  asyncRoute(async (_req, res) => {
    const report = await runPublicCalendar();
    res.json(report);
  }),
);

adminRouter.get("/catalogs", (_req, res) => {
  res.json(latestCatalogSync());
});

adminRouter.post(
  "/catalogs",
  ingestLimit,
  asyncRoute(async (_req, res) => {
    const report = await runHouseCatalogs();
    res.json(report);
  }),
);

adminRouter.get(
  "/matches",
  asyncRoute(async (_req, res) => {
    const { data, error } = await supabase
      .from("hip_matches")
      .select("id,hip_id,horse_id,stallion_id,owner_horse_id,score,method,confirmed,rejected,reviewed_by,reviewed_at")
      .eq("confirmed", false)
      .eq("rejected", false)
      .order("score", { ascending: false })
      .limit(100);
    if (error) return down(res, error);
    const hipIds = [...new Set((data ?? []).map((row: { hip_id: string }) => row.hip_id))];
    const hips = hipIds.length
      ? await supabase.from("auction_hips").select("id,hip,horse_name,breed,foaling_date,sire,dam,registration_number,sale_id").in("id", hipIds)
      : { data: [], error: null };
    if (hips.error) return down(res, hips.error);
    const hipMap = new Map((hips.data ?? []).map((row: any) => [row.id, row]));
    const sales = await salesById((hips.data ?? []).map((row: { sale_id: string }) => row.sale_id));
    const names = await subjectNames(data ?? []);
    res.json({
      matches: (data ?? []).map((row: any) => {
        const hip = hipMap.get(row.hip_id);
        return {
          id: row.id,
          hipId: row.hip_id,
          horseId: row.horse_id,
          stallionId: row.stallion_id,
          ownerHorseId: row.owner_horse_id,
          score: Number(row.score),
          method: row.method,
          confirmed: row.confirmed,
          rejected: row.rejected,
          reviewedBy: row.reviewed_by,
          reviewedAt: row.reviewed_at,
          subjectName: names.get(row.horse_id || row.stallion_id || row.owner_horse_id) ?? "",
          saleName: hip ? (sales.get(hip.sale_id)?.name ?? "") : "",
          hip: hip
            ? {
                hip: hip.hip,
                horseName: hip.horse_name,
                breed: hip.breed,
                foalingDate: day(hip.foaling_date),
                sire: hip.sire,
                dam: hip.dam,
                registrationNumber: hip.registration_number,
              }
            : null,
        };
      }),
    });
  }),
);

adminRouter.post(
  "/matches/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That match is no longer in the queue." });
    const decision = req.body?.decision;
    if (decision !== "confirm" && decision !== "reject") return res.status(400).json({ error: "Choose confirm or reject." });
    const match = await supabase.from("hip_matches").select("id,hip_id,horse_id,stallion_id,owner_horse_id,confirmed,rejected").eq("id", req.params.id).maybeSingle();
    if (match.error) return down(res, match.error);
    if (!match.data) return res.status(404).json({ error: "That match is no longer in the queue." });
    const reviewer = (req as AuthenticatedRequest).user.id;
    const now = new Date().toISOString();
    const column = match.data.horse_id ? "horse_id" : match.data.stallion_id ? "stallion_id" : "owner_horse_id";
    const subjectId = match.data[column];
    const updated = await supabase
      .from("hip_matches")
      .update({ confirmed: decision === "confirm", rejected: decision === "reject", reviewed_by: reviewer, reviewed_at: now })
      .eq("id", match.data.id)
      .select("id,hip_id,horse_id,stallion_id,owner_horse_id,score,method,confirmed,rejected,reviewed_by,reviewed_at")
      .single();
    if (updated.error || !updated.data) return down(res, updated.error);
    if (decision === "confirm") {
      const linked = await supabase.from("sales_history").update({ [column]: subjectId }).eq("hip_id", match.data.hip_id);
      if (linked.error) return down(res, linked.error);
    } else {
      const cleared = await supabase.from("sales_history").update({ [column]: null }).eq("hip_id", match.data.hip_id).eq(column, subjectId);
      if (cleared.error) return down(res, cleared.error);
    }
    const row = updated.data;
    res.json({
      match: {
        id: row.id,
        hipId: row.hip_id,
        horseId: row.horse_id,
        stallionId: row.stallion_id,
        ownerHorseId: row.owner_horse_id,
        score: Number(row.score),
        method: row.method,
        confirmed: row.confirmed,
        rejected: row.rejected,
        reviewedBy: row.reviewed_by,
        reviewedAt: row.reviewed_at,
      },
    });
  }),
);

adminRouter.post(
  "/hip-index",
  ingestLimit,
  asyncRoute(async (_req, res) => {
    if (!featureOn("catalogLookup")) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const counts = await samplePublicIndexes();
    res.json({ counts });
  }),
);

adminRouter.post(
  "/ingest",
  ingestLimit,
  asyncRoute(async (req, res) => {
    const parsed = parseIngestRequest(req.body ?? {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const job = startIngestJob(parsed.value);
    res.status(202).json({ jobId: job.id, status: job.status });
  }),
);

adminRouter.get(
  "/ingest/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That ingest is not on this server." });
    const job = ingestJob(req.params.id);
    if (!job) return res.status(404).json({ error: "That ingest is not on this server." });
    res.json({
      jobId: job.id,
      status: job.status,
      source: job.source,
      saleId: job.saleId,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      counts: job.counts,
      messages: job.messages,
    });
  }),
);

adminRouter.get(
  "/media/:id/url",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That photo is not in the archive." });
    const media = await supabase.from("auction_media_links").select("id,type,private_storage_path").eq("id", req.params.id).maybeSingle();
    if (media.error) return down(res, media.error);
    if (!media.data || media.data.type !== "photo" || !media.data.private_storage_path)
      return res.status(404).json({ error: "That photo is not in the archive." });
    const url = await auctionStore().signedUrl(PHOTO_BUCKET, media.data.private_storage_path, SIGNED_URL_SECONDS);
    if (!url) return res.status(503).json({ error: "A signed link for that photo could not be made." });
    res.json({ url, expiresIn: SIGNED_URL_SECONDS, expiresAt: new Date(Date.now() + SIGNED_URL_SECONDS * 1000).toISOString() });
  }),
);

async function subjectNames(rows: { horse_id: string | null; stallion_id: string | null; owner_horse_id: string | null }[]) {
  const names = new Map<string, string>();
  const stallions = rows.map((row) => row.stallion_id).filter((id): id is string => !!id);
  const horses = rows.map((row) => row.horse_id).filter((id): id is string => !!id);
  const owners = rows.map((row) => row.owner_horse_id).filter((id): id is string => !!id);
  if (stallions.length) {
    const { data } = await supabase.from("stallions").select("id,name").in("id", stallions);
    for (const row of data ?? []) names.set(row.id, row.name);
  }
  if (horses.length) {
    const { data } = await supabase.from("racing_horses").select("id,name").in("id", horses);
    for (const row of data ?? []) names.set(row.id, row.name);
  }
  if (owners.length) {
    const { data } = await supabase.from("owner_horses").select("id,name").in("id", owners);
    for (const row of data ?? []) names.set(row.id, row.name);
  }
  return names;
}

export default publicRouter;
export { adminRouter as auctionAdminRouter };
