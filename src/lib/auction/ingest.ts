import { randomUUID } from "node:crypto";
import { supabase } from "../supabase";
import { auctionNameKey, clip, httpsHost, isVideoUrl, registrationKey, yearOf, type AuctionBreed } from "./facts";
import { catalogFetch, catalogHead, CatalogFetchError } from "./http";
import { matchHip } from "./match";
import {
  emptyFacts,
  factsFromCatalogText,
  factsFromHtml,
  factsFromSpreadsheet,
  fasigHipPdf,
  heritageHipPdf,
  keenelandHipPdf,
  mergeFacts,
  obsHipPdf,
  obsHipPhoto,
  obsHipWalk,
  robinglennPreview,
  type CatalogFacts,
} from "./parse";
import { parseCatalogPage, type CatalogPage, type CatalogSource } from "./catalogPage";
import { useKnownParagraphs, withPdfEmphasis } from "./pdfEmphasis";
import { refreshCatalogIndex } from "./catalogSearch";
import { dropAuctionSaleReads } from "./saleCache";
import { extractPdfText } from "./pdfText";
import { auctionStore, CATALOG_BUCKET, imageType, PHOTO_BUCKET, sha256 } from "./storage";

export const PARSE_VERSION = 1;

export type IngestCounts = {
  hips: number;
  results: number;
  pdfs: number;
  photos: number;
  videos: number;
  matched: number;
  review: number;
  errors: number;
};

export type IngestSummary = IngestCounts & { saleId: string; messages: string[] };

const emptyCounts = (): IngestCounts => ({ hips: 0, results: 0, pdfs: 0, photos: 0, videos: 0, matched: 0, review: 0, errors: 0 });

type HouseSeed = { slug: string; name: string; breed: AuctionBreed; website: string };

const HOUSES: Record<string, HouseSeed> = {
  obs: { slug: "obs", name: "Ocala Breeders' Sales", breed: "TB", website: "https://obscatalog.com" },
  keeneland: { slug: "keeneland", name: "Keeneland", breed: "TB", website: "https://keeneland.com" },
  "fasig-tipton": { slug: "fasig-tipton", name: "Fasig-Tipton", breed: "TB", website: "https://www.fasigtipton.com" },
  "heritage-place": { slug: "heritage-place", name: "Heritage Place", breed: "QH", website: "https://heritageplace.com" },
  ruidoso: { slug: "ruidoso", name: "Ruidoso", breed: "QH", website: "" },
  "los-alamitos": { slug: "los-alamitos", name: "Los Alamitos", breed: "QH", website: "" },
  tqha: { slug: "tqha", name: "TQHA", breed: "QH", website: "" },
};

export type IngestSpec = {
  source: "obs" | "robinglenn" | "heritage" | "keeneland" | "fasig";
  year: number;
  name: string;
  saleCode: string;
  house: string;
  breed: AuctionBreed;
  resultsUrl: string;
  catalogUrl: string;
  startDate: string | null;
  endDate: string | null;
  maxHips: number | null;
  refresh: boolean;
  onlyHips: string[] | null;
  rows: CatalogFacts[];
  pdfFor?: (hip: string) => string | null;
  photoFor?: (hip: string) => string | null;
  videoFor?: (hip: string) => { url: string; kind: "walk_video" | "breeze" } | null;
};

export function parseIngestRequest(body: Record<string, unknown>): { error: string } | { value: IngestSpec } {
  const source = body.source;
  if (source !== "obs" && source !== "robinglenn" && source !== "heritage" && source !== "keeneland" && source !== "fasig")
    return { error: "Choose a catalog: obs, robinglenn, heritage, keeneland, or fasig." };
  const year = Number(body.year);
  if (!Number.isInteger(year) || year < 1980 || year > 2100) return { error: "Choose a sale year." };
  const name = typeof body.name === "string" ? clip(body.name, 160) : "";
  if (name.length < 2) return { error: "Name the sale." };
  const startDate = dateOrNull(body.startDate);
  const endDate = dateOrNull(body.endDate);
  if (body.startDate && !startDate) return { error: "Start date must be YYYY-MM-DD." };
  if (body.endDate && !endDate) return { error: "End date must be YYYY-MM-DD." };
  const maxHips = body.maxHips == null || body.maxHips === "" ? null : Number(body.maxHips);
  if (maxHips != null && (!Number.isInteger(maxHips) || maxHips < 1 || maxHips > 5000)) return { error: "maxHips must be between 1 and 5000." };
  const refresh = body.refresh === true;
  const listed = hipList(body.hips);
  if (body.hips != null && !listed) return { error: "Hips must be a list of numbers like 83 or 83A." };

  if (source === "obs") {
    const saleId = typeof body.saleId === "string" ? body.saleId.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(saleId)) return { error: "OBS needs a sale id, such as 147." };
    const resultsUrl = typeof body.resultsUrl === "string" ? body.resultsUrl.trim() : "";
    if (resultsUrl && !resultsUrl.startsWith("https://obscatalog.com/")) return { error: "OBS results must be an https://obscatalog.com file." };
    if (!resultsUrl && !listed?.length) return { error: "Give an OBS results file or a list of hips." };
    const numeric = /^[0-9]{1,6}$/.test(saleId);
    return {
      value: {
        source, year, name, saleCode: saleId, house: "obs", breed: "TB", resultsUrl, catalogUrl: numeric ? `https://obscatalog.com/${year}/${saleId}` : "",
        startDate, endDate, maxHips, refresh, onlyHips: listed, rows: resultsUrl ? [] : (listed ?? []).map((hip) => emptyFacts(hip)),
        pdfFor: numeric ? (hip) => obsHipPdf(year, saleId, hip) : undefined,
        photoFor: numeric ? (hip) => obsHipPhoto(year, saleId, hip) : undefined,
        videoFor: numeric ? (hip) => ({ url: obsHipWalk(year, saleId, hip), kind: "walk_video" as const }) : undefined,
      },
    };
  }
  if (source === "robinglenn") {
    const house = typeof body.house === "string" ? body.house.trim() : "";
    if (!HOUSES[house] || HOUSES[house].breed !== "QH") return { error: "Quarter Horse catalogs use house ruidoso, los-alamitos, or tqha." };
    const catId = typeof body.catId === "string" ? body.catId.trim() : "";
    const uid = typeof body.uid === "string" ? body.uid.trim() : "";
    if (!/^[0-9]{1,8}$/.test(catId)) return { error: "Robinglenn needs a numeric catID." };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid)) return { error: "Robinglenn needs the uid from the catalog link." };
    return {
      value: {
        source, year, name, saleCode: catId, house, breed: "QH", resultsUrl: robinglennPreview(catId, uid), catalogUrl: robinglennPreview(catId, uid),
        startDate, endDate, maxHips, refresh, onlyHips: listed, rows: [],
      },
    };
  }
  if (!listed?.length) return { error: "List the hips to read, such as [\"1\", \"83\"]." };
  if (source === "heritage") {
    const sale = typeof body.sale === "string" ? body.sale.trim() : "";
    if (!/^[A-Za-z0-9]{1,12}$/.test(sale)) return { error: "Heritage Place needs a sale code." };
    return {
      value: {
        source, year, name, saleCode: sale, house: "heritage-place", breed: "QH", resultsUrl: "", catalogUrl: `https://heritageplace.com/sales_${year}/${sale}/`,
        startDate, endDate, maxHips, refresh, onlyHips: null, rows: listed.map((hip) => emptyFacts(hip)),
        pdfFor: (hip) => heritageHipPdf(year, sale, hip),
      },
    };
  }
  if (source === "keeneland") {
    const saleCode = typeof body.saleCode === "string" ? body.saleCode.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(saleCode)) return { error: "Keeneland needs a sale code." };
    return {
      value: {
        source, year, name, saleCode, house: "keeneland", breed: "TB", resultsUrl: "", catalogUrl: `https://secure.keeneland.com/sales/${saleCode}/`,
        startDate, endDate, maxHips, refresh, onlyHips: null, rows: listed.map((hip) => emptyFacts(hip)),
        pdfFor: (hip) => keenelandHipPdf(saleCode, hip),
      },
    };
  }
  const mmdd = typeof body.mmdd === "string" ? body.mmdd.trim() : "";
  if (!/^[0-9]{4}$/.test(mmdd)) return { error: "Fasig-Tipton needs the catalog folder as MMDD." };
  return {
    value: {
      source, year, name, saleCode: mmdd, house: "fasig-tipton", breed: "TB", resultsUrl: "", catalogUrl: `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/`,
      startDate, endDate, maxHips, refresh, onlyHips: null, rows: listed.map((hip) => emptyFacts(hip)),
      pdfFor: (hip) => fasigHipPdf(year, mmdd, hip),
    },
  };
}

function dateOrNull(value: unknown): string | null {
  if (value == null || value === "") return null;
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function hipList(value: unknown): string[] | null {
  if (value == null) return null;
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (!list) return null;
  const hips = list.map((item) => String(item).trim().toUpperCase()).filter(Boolean);
  if (hips.some((hip) => !/^[0-9]{1,5}[A-Z]?$/.test(hip))) return null;
  return hips;
}

function note(messages: string[], text: string) {
  if (messages.length < 20) messages.push(text.slice(0, 180));
}

export async function ingestSale(spec: IngestSpec): Promise<IngestSummary> {
  const counts = emptyCounts();
  const messages: string[] = [];
  const house = await ensureHouse(HOUSES[spec.house]!);
  const sale = await ensureSale(house.id, spec);
  try {
    let rows = spec.rows;
    if (spec.source === "obs" && spec.resultsUrl) {
      try {
        const file = await catalogFetch(spec.resultsUrl);
        if (file.status !== 200) throw new CatalogFetchError(`The results file returned HTTP ${file.status}.`);
        rows = factsFromSpreadsheet(file.body);
      } catch (error) {
        counts.errors += 1;
        note(messages, error instanceof CatalogFetchError ? error.message : "The results file could not be read.");
        return { saleId: sale.id, ...counts, messages };
      }
    } else if (spec.source === "robinglenn") {
      try {
        const page = await catalogFetch(spec.resultsUrl);
        if (page.status !== 200) throw new CatalogFetchError(`The catalog page returned HTTP ${page.status}.`);
        rows = factsFromHtml(page.body.toString("utf8"));
        if (!rows.length) throw new CatalogFetchError("That catalog page has no hip table.");
      } catch (error) {
        counts.errors += 1;
        note(messages, error instanceof CatalogFetchError ? error.message : "The catalog page could not be read.");
        return { saleId: sale.id, ...counts, messages };
      }
    }
    if (spec.onlyHips?.length) {
      const wanted = new Set(spec.onlyHips);
      rows = rows.filter((row) => wanted.has(row.hip));
    }
    if (spec.maxHips != null) rows = rows.slice(0, spec.maxHips);
    for (const row of rows) {
      try {
        await ingestHip(sale.id, spec, row, counts, messages);
      } catch (error) {
        counts.errors += 1;
        const code = (error as { code?: string; message?: string })?.code;
        const detail = code === "breed_mismatch" ? "That hip's breed does not match the sale." : ((error as { message?: string })?.message ?? "could not be saved");
        note(messages, `Hip ${row.hip}: ${detail}`.slice(0, 180));
      }
    }
    return { saleId: sale.id, ...counts, messages };
  } finally {
    dropAuctionSaleReads(sale.id);
  }
}

async function ensureHouse(seed: HouseSeed): Promise<{ id: string }> {
  const existing = await supabase.from("auction_houses").select("id").eq("slug", seed.slug).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) return existing.data;
  const inserted = await supabase.from("auction_houses").insert({ name: seed.name, slug: seed.slug, breed: seed.breed, website: seed.website }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("house");
  return inserted.data;
}

async function ensureSale(houseId: string, spec: IngestSpec): Promise<{ id: string }> {
  const existing = await supabase.from("auction_sales").select("id").eq("house_id", houseId).eq("year", spec.year).eq("sale_code", spec.saleCode).maybeSingle();
  if (existing.error) throw existing.error;
  const fields = {
    name: spec.name,
    breed: spec.breed,
    start_date: spec.startDate,
    end_date: spec.endDate,
    catalog_url: spec.catalogUrl,
    results_url: spec.resultsUrl,
    source: spec.source,
  };
  if (existing.data) {
    const updated = await supabase.from("auction_sales").update(fields).eq("id", existing.data.id).select("id").single();
    if (updated.error || !updated.data) throw updated.error ?? new Error("sale");
    return updated.data;
  }
  const inserted = await supabase.from("auction_sales").insert({ house_id: houseId, sale_code: spec.saleCode, year: spec.year, ...fields }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("sale");
  return inserted.data;
}

async function ingestHip(saleId: string, spec: IngestSpec, row: CatalogFacts, counts: IngestCounts, messages: string[]) {
  let facts = row;
  const pdfUrl = spec.pdfFor?.(row.hip) ?? "";
  let pdfPath: string | null = null;
  let pdfBody: Buffer | null = null;
  let extracted = "";
  const existing = await supabase.from("auction_hips").select("id,private_storage_path,parse_version,extracted_text,horse_name,sex,color,foaling_date,sire,dam,damsire,consignor,barn,in_foal_to,registration_number,state_bred").eq("sale_id", saleId).eq("hip", row.hip).maybeSingle();
  if (existing.error) throw existing.error;
  const havePdf = !!existing.data?.private_storage_path && Number(existing.data.parse_version) >= PARSE_VERSION;
  if (pdfUrl && (!havePdf || spec.refresh)) {
    try {
      const file = await catalogFetch(pdfUrl);
      if (file.status === 200 && file.body.subarray(0, 4).toString("latin1") === "%PDF") {
        pdfPath = `${saleId}/${row.hip}.pdf`;
        pdfBody = file.body;
        await auctionStore().put(CATALOG_BUCKET, pdfPath, file.body, "application/pdf");
        extracted = await extractPdfText(file.body);
        facts = mergeFacts(row, factsFromCatalogText(extracted));
        counts.pdfs += 1;
      }
    } catch (error) {
      counts.errors += 1;
      note(messages, error instanceof CatalogFetchError ? `Hip ${row.hip}: ${error.message}` : `Hip ${row.hip}: the catalog PDF could not be saved.`);
    }
  } else if (havePdf) pdfPath = existing.data!.private_storage_path;

  const prior = existing.data;
  if (prior) {
    facts = {
      ...facts,
      horseName: prior.horse_name || facts.horseName,
      sex: prior.sex || facts.sex,
      color: prior.color || facts.color,
      foalingDate: prior.foaling_date || facts.foalingDate,
      sire: prior.sire || facts.sire,
      dam: prior.dam || facts.dam,
      damsire: prior.damsire || facts.damsire,
      consignor: prior.consignor || facts.consignor,
      barn: prior.barn || facts.barn,
      inFoalTo: prior.in_foal_to || facts.inFoalTo,
      registrationNumber: prior.registration_number || facts.registrationNumber,
      stateBred: prior.state_bred || facts.stateBred,
    };
  }
  const saved = await saveHip(saleId, spec.breed, facts, pdfUrl, pdfPath, extracted, prior?.id ?? null);
  counts.hips += 1;
  if (facts.status) {
    await saveResult(saleId, saved.id, spec, facts, pdfUrl);
    counts.results += 1;
  }
  const photoUrl = facts.photoUrl || spec.photoFor?.(row.hip) || "";
  if (photoUrl && httpsHost(photoUrl) && !isVideoUrl(photoUrl)) {
    const stored = await savePhoto(saved.id, saleId, row.hip, photoUrl, spec.refresh);
    if (stored === "stored") counts.photos += 1;
    else if (stored === "error") {
      counts.errors += 1;
      note(messages, `Hip ${row.hip}: the conformation photo could not be saved.`);
    }
  }
  const linked = facts.videoUrl && httpsHost(facts.videoUrl) ? { url: facts.videoUrl, kind: facts.videoKind } : spec.videoFor?.(row.hip);
  if (linked && httpsHost(linked.url)) {
    const exists = facts.videoUrl ? true : (await catalogHead(linked.url)) === 200;
    if (exists && (await saveVideo(saved.id, linked.url, linked.kind))) counts.videos += 1;
  }
  const pageText = extracted || (typeof existing.data?.extracted_text === "string" ? existing.data.extracted_text : "");
  const kind = catalogSource(spec);
  if (kind && pageText) {
    try {
      const page = parseCatalogPage(pageText, kind, pdfUrl);
      if (page) {
        if (pdfBody) withPdfEmphasis(page, pdfBody);
        else {
          const prior = await supabase.from("auction_catalog_pages").select("document").eq("hip_id", saved.id).maybeSingle();
          if (!prior.error) useKnownParagraphs(page, (prior.data?.document as CatalogPage | undefined)?.paragraphs);
        }
        await saveCatalogPage(saved.id, page);
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      const message = (error as { message?: string }).message ?? "";
      if (code !== "42P01" && code !== "PGRST205" && !/auction_catalog_pages/.test(message)) throw error;
    }
  }
  const scored = await matchHip(saved.id);
  counts.matched += scored.matched;
  counts.review += scored.review;
  if (kind && pageText) await refreshCatalogIndex(saved.id).catch(() => undefined);
}

function catalogSource(spec: IngestSpec): CatalogSource | null {
  if (spec.source === "fasig" || spec.source === "keeneland" || spec.source === "obs" || spec.source === "heritage") return spec.source;
  if (spec.source === "robinglenn" && spec.house === "los-alamitos") return "losalamitos";
  return null;
}

async function saveCatalogPage(hipId: string, page: CatalogPage) {
  const fields = { source: page.source, document: page, updated_at: new Date().toISOString() };
  const existing = await supabase.from("auction_catalog_pages").select("hip_id").eq("hip_id", hipId).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) {
    const updated = await supabase.from("auction_catalog_pages").update(fields).eq("hip_id", hipId);
    if (updated.error) throw updated.error;
    return;
  }
  const inserted = await supabase.from("auction_catalog_pages").insert({ hip_id: hipId, ...fields });
  if (inserted.error) throw inserted.error;
}

async function saveHip(
  saleId: string,
  breed: AuctionBreed,
  facts: CatalogFacts,
  pdfUrl: string,
  pdfPath: string | null,
  extracted: string,
  existingId: string | null,
) {
  const foaling = facts.foalingDate;
  const fields: Record<string, unknown> = {
    breed,
    hip: facts.hip,
    hip_num: Number(facts.hip.replace(/[^0-9]/g, "")) || null,
    horse_name: clip(facts.horseName, 80),
    registration_number: clip(facts.registrationNumber, 40),
    registration_key: registrationKey(facts.registrationNumber),
    sex: clip(facts.sex, 20),
    color: clip(facts.color, 40),
    foaling_date: foaling,
    foaling_year: yearOf(foaling),
    sire: clip(facts.sire, 80),
    dam: clip(facts.dam, 80),
    damsire: clip(facts.damsire, 80),
    name_key: auctionNameKey(facts.horseName),
    sire_key: auctionNameKey(facts.sire),
    dam_key: auctionNameKey(facts.dam),
    state_bred: clip(facts.stateBred, 40),
    consignor: clip(facts.consignor, 160),
    barn: clip(facts.barn, 40),
    in_foal_to: clip(facts.inFoalTo, 80),
    cover_date: facts.coverDate,
    sire_summary: facts.sireSummary,
    dam_produce: facts.damProduce,
    // An empty JavaScript array would be sent as a Postgres array `{}`, which is not a JSON array.
    family_black_type: facts.familyBlackType.length ? facts.familyBlackType.slice(0, 40) : "[]",
    source_pdf_url: pdfUrl,
    fetched_at: new Date().toISOString(),
  };
  if (pdfPath) fields.private_storage_path = pdfPath;
  if (extracted) {
    fields.extracted_text = extracted.slice(0, 200_000);
    fields.parse_version = PARSE_VERSION;
  }
  if (existingId) {
    const updated = await supabase.from("auction_hips").update(fields).eq("id", existingId).select("id").single();
    if (updated.error || !updated.data) throw updated.error ?? new Error("hip");
    await noteHipBlackType(facts);
    return updated.data;
  }
  const inserted = await supabase.from("auction_hips").insert({ sale_id: saleId, ...fields }).select("id").single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("hip");
  await noteHipBlackType(facts);
  return inserted.data;
}

async function noteHipBlackType(facts: CatalogFacts) {
  try {
    const { blackTypeFromSources, writeHorseBlackType } = await import("../claimGameBlackType.js");
    const progeny = Array.isArray(facts.damProduce?.progeny) ? facts.damProduce.progeny as Array<{ horse?: string; stakes?: string[] }> : [];
    const own = progeny.find((item) => String(item.horse ?? "").trim().toLowerCase() === facts.horseName.trim().toLowerCase());
    const ownText = Array.isArray(own?.stakes) ? own.stakes.join(", ") : "";
    const damText = facts.familyBlackType.flatMap((row) => row.stakes ?? []).join(", ");
    if (!facts.horseName) return;
    await writeHorseBlackType([blackTypeFromSources({
      horseName: facts.horseName,
      ownText,
      damText,
      ownKnown: !!ownText,
      damKnown: !!damText,
      source: "auction_hips",
    })]);
  } catch {
    // Black-type storage is optional until its migration is applied.
  }
}

async function saveResult(saleId: string, hipId: string, spec: IngestSpec, facts: CatalogFacts, pdfUrl: string) {
  const fields = {
    sale_date: facts.outDate || spec.endDate || spec.startDate,
    hip: facts.hip,
    status: facts.status,
    price: facts.price,
    currency: "USD",
    buyer: facts.buyer,
    consignor: facts.consignor,
    source: spec.source,
    source_url: pdfUrl || spec.resultsUrl,
  };
  const existing = await supabase.from("sales_history").select("id,status,price,buyer,sale_date").eq("hip_id", hipId).maybeSingle();
  if (existing.error) throw existing.error;
  if (existing.data) {
    const updated = await supabase.from("sales_history").update({
      status: existing.data.status || fields.status,
      price: existing.data.price ?? fields.price,
      buyer: existing.data.buyer || fields.buyer,
      sale_date: existing.data.sale_date || fields.sale_date,
    }).eq("id", existing.data.id);
    if (updated.error) throw updated.error;
    return;
  }
  const inserted = await supabase.from("sales_history").insert({ hip_id: hipId, sale_id: saleId, ...fields });
  if (inserted.error) throw inserted.error;
}

async function savePhoto(hipId: string, saleId: string, hip: string, url: string, refresh: boolean): Promise<"stored" | "skipped" | "error"> {
  const existing = await supabase.from("auction_media_links").select("id,private_storage_path,public_ok").eq("hip_id", hipId).eq("type", "photo").eq("url", url).maybeSingle();
  if (existing.error) return "error";
  if (existing.data?.private_storage_path && !refresh) return "skipped";
  try {
    const file = await catalogFetch(url);
    if (file.status !== 200) return "skipped";
    const kind = imageType(file.body);
    if (!kind || file.body.length > 8 * 1024 * 1024) return "skipped";
    const digest = sha256(file.body);
    const objectPath = `${saleId}/${hip}/${digest}.${kind.extension}`;
    await auctionStore().put(PHOTO_BUCKET, objectPath, file.body, kind.contentType);
    const media = {
      host: httpsHost(url) ?? "",
      private_storage_path: objectPath,
      content_type: kind.contentType,
      bytes: file.body.length,
      sha256: digest,
      downloaded_at: new Date().toISOString(),
    };
    if (existing.data) {
      const updated = await supabase.from("auction_media_links").update(media).eq("id", existing.data.id);
      if (updated.error) return "error";
    } else {
      const inserted = await supabase.from("auction_media_links").insert({ hip_id: hipId, type: "photo", url, public_ok: false, ...media });
      if (inserted.error) return "error";
    }
    return "stored";
  } catch {
    return "error";
  }
}

async function saveVideo(hipId: string, url: string, kind: "walk_video" | "breeze"): Promise<boolean> {
  if (!isVideoUrl(url) && kind === "walk_video" && !/\.mp4(\?|$)/i.test(url) && !/youtu|vimeo/i.test(url)) {
    /* A catalog can still label a page as the walk video. Keep the link either way when the caller found one. */
  }
  const existing = await supabase.from("auction_media_links").select("id").eq("hip_id", hipId).eq("type", kind).eq("url", url).maybeSingle();
  if (existing.error || existing.data) return !!existing.data && !existing.error;
  const inserted = await supabase.from("auction_media_links").insert({
    hip_id: hipId,
    type: kind,
    url,
    host: httpsHost(url) ?? "",
    public_ok: false,
  });
  return !inserted.error;
}

type Job = {
  id: string;
  status: "running" | "done" | "failed";
  source: string;
  startedAt: string;
  finishedAt: string | null;
  counts: IngestCounts;
  messages: string[];
  saleId: string | null;
};

const jobs = new Map<string, Job>();

export function ingestJob(id: string): Job | null {
  return jobs.get(id) ?? null;
}

export function startIngestJob(spec: IngestSpec): Job {
  const job: Job = {
    id: randomUUID(),
    status: "running",
    source: spec.source,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    counts: emptyCounts(),
    messages: [],
    saleId: null,
  };
  jobs.set(job.id, job);
  if (jobs.size > 40) {
    const oldest = [...jobs.keys()][0];
    if (oldest && oldest !== job.id) jobs.delete(oldest);
  }
  void ingestSale(spec)
    .then((summary) => {
      job.status = "done";
      job.finishedAt = new Date().toISOString();
      job.saleId = summary.saleId;
      job.counts = summary;
      job.messages = summary.messages;
    })
    .catch((error) => {
      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.counts.errors += 1;
      note(job.messages, error instanceof CatalogFetchError ? error.message : "The ingest stopped.");
    });
  return job;
}

