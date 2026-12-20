import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { StayblzAiUnavailable } from "./stayblzAiEngine";
import { auctionNameKey } from "./auction/facts";
import { parseCatalogPage, type CatalogPage } from "./auction/catalogPage";
import { extractPdfText } from "./auction/pdfText";
import {
  catalogPageNumber,
  catalogPdfUrlAllowed,
  extractCatalogPage,
  singleHipPdf,
} from "./auction/catalogPagePdf";

/**
 * Grounded facts for Analyze Hip with AI. Catalog words, stallion fees, and sale
 * comps come from Stayblz rows or the hip's catalog page. Nothing here invents a
 * stud fee, a track, or a sale price.
 */

type Row = Record<string, any>;

export const STUD_FEE_NOT_ON_FILE = "Stud fee not on file in Stayblz";
export const AI_VALUE_LABEL = "AI valuation estimate";

const CATALOG_TIMEOUT_MS = 8_000;
const CATALOG_TEXT_MAX = 20_000;
const CACHE_MAX = 200;
const CACHE_TTL_MS = 10 * 60_000;

type CacheEntry = { text: string; at: number };
const catalogTextCache = new Map<string, CacheEntry>();
const catalogTextInflight = new Map<string, Promise<string>>();

export type StallionFeeOnFile = {
  stallionId: string;
  name: string;
  farm: string | null;
  location: string | null;
  region: string | null;
  feeCents: number | null;
  feeCurrency: string | null;
  feeTerms: string | null;
  studFee: string;
  studFeeOnFile: boolean;
};

export type SaleComp = {
  hipId: string;
  hip: string | null;
  horseName: string | null;
  sire: string | null;
  dam: string | null;
  saleName: string | null;
  saleYear: number | null;
  status: string | null;
  price: number;
  currency: string | null;
  buyer: string | null;
  saleDate: string | null;
  match: "sire" | "dam" | "sire_and_dam";
};

export type CatalogFacts = {
  textOnFile: boolean;
  source: "stored" | "pdf" | "request" | null;
  pageNumber: number | null;
  excerpt: string;
  parsed: {
    hip: string;
    consignor: string;
    title: string;
    color: string;
    sex: string;
    foalingDate: string | null;
    sire: string;
    dam: string;
    damsire: string;
    sireParagraph: string;
    firstDam: string;
    secondDam: string;
    flags: string[];
  } | null;
  firstDamText: string;
  secondDamText: string;
  subjectRaceText: string;
  tracksNamed: string[];
  unracedOrYearling: boolean;
};

export type HipAnalysisGround = {
  catalog: CatalogFacts;
  stallion: StallionFeeOnFile;
  saleComps: SaleComp[];
};

export type HipAnalysisSections = {
  pedigreeRundown: string;
  raceRecord: string;
  sireAndStudFee: string;
  damsBreakdown: string;
  estimatedValue: {
    range: string;
    label: string;
    why: string[];
    text: string;
  };
};

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function fold(value: string) {
  return auctionNameKey(stripSpeedIndex(value));
}

/** Drop speed-index marks such as SI 94 or SI 105 so a catalog sire matches the stallions table. */
export function stripSpeedIndex(name: string) {
  return String(name ?? "")
    .replace(/\bSI\s*\d{2,3}\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatStudFee(cents: number, currency = "USD") {
  const dollars = cents / 100;
  const amount = Number.isInteger(dollars) ? dollars.toLocaleString("en-US") : dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency === "USD" ? `$${amount}` : `${amount} ${currency}`;
}

function cacheGet(key: string) {
  const hit = catalogTextCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    catalogTextCache.delete(key);
    return null;
  }
  catalogTextCache.delete(key);
  catalogTextCache.set(key, hit);
  return hit.text;
}

function cacheSet(key: string, value: string) {
  if (catalogTextCache.has(key)) catalogTextCache.delete(key);
  catalogTextCache.set(key, { text: value, at: Date.now() });
  while (catalogTextCache.size > CACHE_MAX) {
    const oldest = catalogTextCache.keys().next().value;
    if (oldest == null) break;
    catalogTextCache.delete(oldest);
  }
}

/** Tests clear the in-memory catalog text cache. */
export function clearHipCatalogTextCache() {
  catalogTextCache.clear();
  catalogTextInflight.clear();
}

async function tableRows(build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build();
  if (result.error) {
    if (schemaMissing(result.error)) return [] as Row[];
    throw new StayblzAiUnavailable();
  }
  return (result.data ?? []) as Row[];
}

function damChunk(pageText: string, label: "1st" | "2nd") {
  const start = pageText.search(new RegExp(`(?:^|\\n)\\s*${label} dam\\b`, "i"));
  if (start < 0) return "";
  const from = pageText.slice(start).replace(/^\s+/, "");
  const next = label === "1st" ? from.search(/\n\s*2nd dam\b/i) : from.search(/\n\s*3rd dam\b/i);
  const chunk = next < 0 ? from : from.slice(0, next);
  return chunk.replace(/\s+/g, " ").trim().slice(0, 2500);
}

function subjectChunk(pageText: string) {
  const cut = pageText.search(/(?:^|\n)\s*1st dam\b/i);
  const head = cut < 0 ? pageText : pageText.slice(0, cut);
  return head.replace(/\s+/g, " ").trim().slice(0, 2500);
}

function tracksFrom(pageText: string) {
  const found = new Set<string>();
  for (const match of pageText.matchAll(/\(([A-Z]{2,4})(?:,|\s|\))/g)) {
    const code = match[1] ?? "";
    if (code && !/^(USA|CAN|IRE|GB|FR|AUS|NZ|JPN|ARG|BRZ|CHI|SAF|UAE)$/i.test(code)) found.add(code);
  }
  for (const match of pageText.matchAll(/\b(Remington|Keeneland|Churchill Downs|Santa Anita|Del Mar|Saratoga|Belmont|Aqueduct|Gulfstream|Oaklawn|Fair Grounds|Lone Star|Los Alamitos|Ruidoso|Heritage Place|Prairie Meadows|Evangeline|Delta Downs|Sunland|Zia Park|Canterbury|Woodbine|Laurel|Pimlico|Monmouth|Ellis Park|Kentucky Downs|Indiana Grand|Tampa Bay Downs)\b/gi)) {
    found.add(match[1]!.replace(/\s+/g, " "));
  }
  return [...found].slice(0, 16);
}

function looksUnraced(subject: string, sex: string | null, year: string | null) {
  if (/\bunraced\b/i.test(subject) && !/\b\d+\s+wins?\b/i.test(subject)) return true;
  if (/\b(yearling|weanling|foal)\b/i.test(subject)) return true;
  const foaled = year && /^\d{4}$/.test(year) ? Number(year) : null;
  if (foaled && foaled >= new Date().getUTCFullYear() - 1 && /colt|filly|gelding|ridgling/i.test(sex ?? "")) return true;
  return false;
}

function parsedView(page: CatalogPage | null) {
  if (!page) return null;
  const first = page.dams.find((dam) => dam.generation === 1);
  const second = page.dams.find((dam) => dam.generation === 2);
  return {
    hip: page.hip,
    consignor: page.consignor,
    title: page.title,
    color: page.color,
    sex: page.sex,
    foalingDate: page.foalingDate,
    sire: page.pedigree.sire.name,
    dam: page.pedigree.dam.name,
    damsire: page.pedigree.grandparents[2]?.name || first?.by || "",
    sireParagraph: page.sireParagraph,
    firstDam: first ? `${first.name}${first.by ? `, by ${first.by}` : ""}. ${first.intro}`.trim() : "",
    secondDam: second ? `${second.name}${second.by ? `, by ${second.by}` : ""}. ${second.intro}`.trim() : "",
    flags: page.flags,
  };
}

function catalogHost(url: string) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
}

function hostIs(host: string, root: string) {
  return host === root || host.endsWith(`.${root}`);
}

function catalogSourceFromUrl(url: string): "fasig" | "keeneland" | "obs" | "heritage" | "losalamitos" {
  const host = catalogHost(url);
  if (hostIs(host, "heritageplace.com")) return "heritage";
  if (host.split(".").includes("losalamitos")) return "losalamitos";
  if (hostIs(host, "keeneland.com")) return "keeneland";
  if (hostIs(host, "obssales.com")) return "obs";
  return "fasig";
}

export function extractCatalogFacts(pageText: string, url = "", pageNumber: number | null = null, source: CatalogFacts["source"] = "stored"): CatalogFacts {
  const clean = pageText.replace(/\u0000/g, "").trim();
  if (!clean) {
    return {
      textOnFile: false,
      source: null,
      pageNumber,
      excerpt: "",
      parsed: null,
      firstDamText: "",
      secondDamText: "",
      subjectRaceText: "",
      tracksNamed: [],
      unracedOrYearling: false,
    };
  }
  const parsed = parseCatalogPage(clean, catalogSourceFromUrl(url), url) ?? parseCatalogPage(clean, "heritage", url);
  const view = parsedView(parsed);
  const subject = subjectChunk(clean);
  const firstDamText = damChunk(clean, "1st") || view?.firstDam || "";
  const secondDamText = damChunk(clean, "2nd") || view?.secondDam || "";
  return {
    textOnFile: true,
    source,
    pageNumber,
    excerpt: clean.slice(0, CATALOG_TEXT_MAX),
    parsed: view,
    firstDamText,
    secondDamText,
    subjectRaceText: subject,
    tracksNamed: tracksFrom(clean),
    unracedOrYearling: looksUnraced(subject, view?.sex ?? null, view?.foalingDate?.slice(-4) ?? null),
  };
}

async function downloadCatalogPdf(url: string) {
  if (!catalogPdfUrlAllowed(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
  try {
    const response = await fetch(url.split("#")[0], {
      redirect: "follow",
      signal: controller.signal,
      headers: { Accept: "application/pdf,*/*", "User-Agent": "StayblzArchiveBot/1.0 (+https://stayblz-app.com)" },
    });
    if (!response.ok) return null;
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length < 5 || body.length > 45 * 1024 * 1024 || body.subarray(0, 4).toString("latin1") !== "%PDF") return null;
    return body;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function textFromPdf(url: string, hip: string, hipNum: number | null, storedPage: number | null) {
  const key = `${url.split("#")[0]}:${storedPage ?? ""}:${hip}:${hipNum ?? ""}`;
  const cached = cacheGet(key);
  if (cached != null) return cached;
  const running = catalogTextInflight.get(key);
  if (running) return running;
  const job = (async () => {
    const pdf = await downloadCatalogPdf(url);
    if (!pdf) {
      cacheSet(key, "");
      return "";
    }
    const planned = catalogPageNumber({ hip, hipNum, url, storedPage });
    let pageBytes: Buffer = pdf;
    if (!singleHipPdf(url)) {
      try {
        const extracted = await extractCatalogPage(pdf, planned);
        pageBytes = Buffer.from(extracted.bytes);
      } catch {
        pageBytes = pdf;
      }
    }
    const extracted = await Promise.race([
      extractPdfText(pageBytes, CATALOG_TEXT_MAX),
      new Promise<string>((resolve) => setTimeout(() => resolve(""), CATALOG_TIMEOUT_MS)),
    ]);
    cacheSet(key, extracted);
    return extracted;
  })().finally(() => catalogTextInflight.delete(key));
  catalogTextInflight.set(key, job);
  return job;
}

export async function loadCatalogFacts(input: {
  storedText?: string | null;
  catalogPageUrl?: string | null;
  catalogPageNumber?: number | null;
  catalogPageText?: string | null;
  hip?: string | null;
  hipNum?: number | null;
}): Promise<CatalogFacts> {
  const stored = typeof input.storedText === "string" ? input.storedText.trim() : "";
  if (stored) return extractCatalogFacts(stored, input.catalogPageUrl ?? "", input.catalogPageNumber ?? null, "stored");
  const url = text(input.catalogPageUrl, 500);
  const page = input.catalogPageNumber != null && Number.isInteger(Number(input.catalogPageNumber)) ? Number(input.catalogPageNumber) : null;
  if (url && catalogPdfUrlAllowed(url)) {
    const pdfText = await textFromPdf(url, String(input.hip ?? ""), input.hipNum ?? null, page);
    if (pdfText.trim()) return extractCatalogFacts(pdfText, url, page, "pdf");
  }
  const supplied = typeof input.catalogPageText === "string" ? input.catalogPageText.trim() : "";
  if (supplied) return extractCatalogFacts(supplied.slice(0, CATALOG_TEXT_MAX), url ?? "", page, "request");
  return extractCatalogFacts("", url ?? "", page, null);
}

function stallionFromRow(row: Row): StallionFeeOnFile {
  const feeCents = row.fee_cents == null || row.fee_cents === "" ? null : Number(row.fee_cents);
  const onFile = feeCents != null && Number.isFinite(feeCents);
  return {
    stallionId: String(row.id),
    name: String(row.name ?? ""),
    farm: text(row.farm, 80),
    location: text(row.location, 80),
    region: text(row.region, 12),
    feeCents: onFile ? feeCents : null,
    feeCurrency: text(row.fee_currency, 3),
    feeTerms: text(row.fee_terms, 40),
    studFee: onFile ? formatStudFee(feeCents!, text(row.fee_currency, 3) ?? "USD") : STUD_FEE_NOT_ON_FILE,
    studFeeOnFile: onFile,
  };
}

function missingStallion(sire: string | null): StallionFeeOnFile {
  return {
    stallionId: "",
    name: sire ?? "",
    farm: null,
    location: null,
    region: null,
    feeCents: null,
    feeCurrency: null,
    feeTerms: null,
    studFee: STUD_FEE_NOT_ON_FILE,
    studFeeOnFile: false,
  };
}

export async function lookupSireStallion(sireName: string | null): Promise<StallionFeeOnFile> {
  const raw = text(sireName, 80);
  if (!raw) return missingStallion(null);
  const stripped = stripSpeedIndex(raw);
  const want = fold(raw);
  const exact = await tableRows(() =>
    supabase
      .from("stallions")
      .select("id,name,farm,location,region,fee_cents,fee_currency,fee_terms,status,season_year")
      .eq("status", "published")
      .ilike("name", stripped)
      .limit(8),
  );
  let rows = exact.filter((row) => fold(String(row.name ?? "")) === want);
  if (!rows.length) {
    const prefixed = await tableRows(() =>
      supabase
        .from("stallions")
        .select("id,name,farm,location,region,fee_cents,fee_currency,fee_terms,status,season_year")
        .eq("status", "published")
        .ilike("name", `${stripped}%`)
        .limit(20),
    );
    rows = prefixed.filter((row) => fold(String(row.name ?? "")) === want);
  }
  if (!rows.length) return missingStallion(stripped);
  rows.sort((a, b) => Number(b.fee_cents != null) - Number(a.fee_cents != null) || Number(b.season_year ?? 0) - Number(a.season_year ?? 0));
  return stallionFromRow(rows[0]!);
}

function soldPrice(row: Row) {
  const price = row.price ?? row.sold_price ?? row.sale_price;
  if (price == null || price === "") return null;
  const amount = Number(price);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

export async function loadSaleComps(input: { sire: string | null; dam: string | null; excludeHipId?: string | null }): Promise<SaleComp[]> {
  const sire = text(input.sire, 80);
  const dam = text(input.dam, 80);
  if (!sire && !dam) return [];
  const strippedSire = sire ? stripSpeedIndex(sire) : "";
  const hips: Row[] = [];
  if (sire) {
    hips.push(
      ...(await tableRows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("sire", sire).limit(40))),
    );
    if (strippedSire && strippedSire.toLowerCase() !== sire.toLowerCase()) {
      hips.push(
        ...(await tableRows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("sire", strippedSire).limit(40))),
      );
    }
  }
  if (dam) {
    hips.push(
      ...(await tableRows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("dam", dam).limit(40))),
    );
  }
  const byId = new Map<string, Row>();
  for (const hip of hips) {
    const id = String(hip.id ?? "");
    if (!id || id === input.excludeHipId) continue;
    byId.set(id, hip);
  }
  const ids = [...byId.keys()];
  if (!ids.length) return [];
  const history: Row[] = [];
  for (let index = 0; index < ids.length; index += 40) {
    history.push(
      ...(await tableRows(() =>
        supabase.from("sales_history").select("hip_id,sale_id,hip,status,price,currency,buyer,sale_date").in("hip_id", ids.slice(index, index + 40)).limit(40),
      )),
    );
  }
  const saleIds = [...new Set(history.map((row) => String(row.sale_id ?? "")).filter(Boolean))];
  const sales = saleIds.length
    ? await tableRows(() => supabase.from("auction_sales").select("id,name,year").in("id", saleIds).limit(40))
    : [];
  const saleById = new Map(sales.map((row) => [String(row.id), row]));
  const comps: SaleComp[] = [];
  for (const row of history) {
    const price = soldPrice(row);
    if (price == null) continue;
    const hip = byId.get(String(row.hip_id));
    if (!hip) continue;
    const sameSire = !!(sire && fold(String(hip.sire ?? "")) === fold(sire));
    const sameDam = !!(dam && fold(String(hip.dam ?? "")) === fold(dam));
    if (!sameSire && !sameDam) continue;
    const sale = saleById.get(String(row.sale_id));
    comps.push({
      hipId: String(hip.id),
      hip: text(hip.hip, 12),
      horseName: text(hip.horse_name, 80),
      sire: text(hip.sire, 80),
      dam: text(hip.dam, 80),
      saleName: text(sale?.name, 160),
      saleYear: sale?.year == null ? null : Number(sale.year),
      status: text(row.status, 20),
      price,
      currency: text(row.currency, 3) ?? "USD",
      buyer: text(row.buyer, 160),
      saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : null,
      match: sameSire && sameDam ? "sire_and_dam" : sameSire ? "sire" : "dam",
    });
  }
  comps.sort((a, b) => b.price - a.price || String(a.horseName ?? "").localeCompare(String(b.horseName ?? "")));
  return comps.slice(0, 12);
}

export async function loadHipAnalysisGround(input: {
  sire: string | null;
  dam: string | null;
  storedText?: string | null;
  catalogPageUrl?: string | null;
  catalogPageNumber?: number | null;
  catalogPageText?: string | null;
  hip?: string | null;
  hipNum?: number | null;
  excludeHipId?: string | null;
}): Promise<HipAnalysisGround> {
  const [catalog, stallion, saleComps] = await Promise.all([
    loadCatalogFacts(input),
    lookupSireStallion(input.sire),
    loadSaleComps({ sire: input.sire, dam: input.dam, excludeHipId: input.excludeHipId }),
  ]);
  return { catalog, stallion, saleComps };
}

function asRecord(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function sectionText(value: unknown, max = 4000) {
  if (typeof value === "string") return value.trim().slice(0, max);
  const row = asRecord(value);
  if (!row) return "";
  return text(row.text ?? row.body ?? row.summary ?? row.rundown, max) ?? "";
}

function whyList(value: unknown) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\n+/) : [];
  const out: string[] = [];
  for (const item of raw) {
    const line = String(item ?? "")
      .replace(/^[-*]\s*/, "")
      .trim()
      .slice(0, 280);
    if (line && !out.includes(line)) out.push(line);
    if (out.length >= 8) break;
  }
  return out;
}

function fallbackPedigree(fields: Record<string, string | null>, catalog: CatalogFacts) {
  const cross = [fields.sire, fields.dam].filter(Boolean).join(" × ");
  const oos = fields.damSire ? ` o/o ${fields.damSire}` : "";
  const bits = [
    fields.horseName || (fields.hipNumber ? `Hip ${fields.hipNumber}` : "This hip"),
    [fields.year, fields.color, fields.sex].filter(Boolean).join(" "),
    cross ? `${cross}${oos}` : "",
    fields.consignor ? `Consigned by ${fields.consignor}` : "",
    fields.coveringSire ? `Covering sire ${fields.coveringSire}` : "",
    catalog.parsed?.flags?.length ? catalog.parsed.flags.join(", ") : "",
    catalog.textOnFile ? "Catalog page text was read for this hip." : "Catalog page text is not on file for this hip.",
  ].filter(Boolean);
  return bits.join(". ") + ".";
}

function fallbackRace(fields: Record<string, string | null>, catalog: CatalogFacts) {
  if (catalog.unracedOrYearling) {
    const kind = /mare|broodmare/i.test(fields.sex ?? "") ? "broodmare" : "yearling or unraced horse";
    return `This hip is a ${kind} on the facts on file. No race record for the horse itself is on the catalog page.`;
  }
  if (catalog.subjectRaceText && /\b(\d+\s+wins?|stakes|\$[0-9,]+|SI\s*\d{2,3})\b/i.test(catalog.subjectRaceText)) {
    const tracks = catalog.tracksNamed.length ? ` Tracks named on the catalog page: ${catalog.tracksNamed.join(", ")}.` : "";
    return `${catalog.subjectRaceText.slice(0, 1200)}${tracks}`;
  }
  return "No race record is on file for this hip.";
}

function fallbackSire(fields: Record<string, string | null>, stallion: StallionFeeOnFile) {
  const name = stallion.name || fields.sire || "The sire";
  const place = [stallion.farm, stallion.location].filter(Boolean).join(", ");
  if (!stallion.studFeeOnFile) {
    return `${name}: ${STUD_FEE_NOT_ON_FILE}.${place ? ` ${place} is on the stallion listing.` : ""}`;
  }
  return `${name} stands${place ? ` at ${place}` : ""} with a stud fee of ${stallion.studFee} on file in Stayblz.`;
}

function fallbackDams(fields: Record<string, string | null>, catalog: CatalogFacts) {
  const first = catalog.firstDamText || (fields.dam ? `1st Dam ${fields.dam} is named on the hip. Catalog produce details are not on file.` : "1st Dam details are not on file.");
  const second = catalog.secondDamText || "2nd Dam details are not on file.";
  return `1st Dam: ${first}\n\n2nd Dam: ${second}`;
}

function fallbackValue(stallion: StallionFeeOnFile, comps: SaleComp[], catalog: CatalogFacts) {
  const why = [
    stallion.studFeeOnFile ? `Sire stud fee on file: ${stallion.studFee}.` : `${STUD_FEE_NOT_ON_FILE}.`,
    catalog.textOnFile ? "Race record and dam details are taken from the catalog page on file." : "Catalog page text is not on file.",
    comps.length ? `${comps.length} Stayblz sale ${comps.length === 1 ? "comp is" : "comps are"} on file.` : "No comparable sold outcomes are on file in Stayblz.",
  ];
  return {
    range: "Not enough sold comps on file for a numeric range",
    label: AI_VALUE_LABEL,
    why,
    text: `${AI_VALUE_LABEL}: a numeric range is not on file from the facts given. ${why.join(" ")}`,
  };
}

function ensureFeePhrase(section: string, stallion: StallionFeeOnFile) {
  if (stallion.studFeeOnFile) {
    if (section.includes(stallion.studFee)) return section;
    return `${section} Stud fee on file in Stayblz: ${stallion.studFee}.`.trim();
  }
  if (section.includes(STUD_FEE_NOT_ON_FILE)) return section;
  return `${STUD_FEE_NOT_ON_FILE}. ${section}`.trim();
}

function ensureValueLabel(range: string, textValue: string) {
  const labeled = textValue.includes(AI_VALUE_LABEL) ? textValue : `${AI_VALUE_LABEL}: ${textValue}`.trim();
  const cleanRange = range.trim() || "Not enough sold comps on file for a numeric range";
  return { range: cleanRange, text: labeled };
}

export function assembleHipAnalysis(json: Record<string, unknown>, ground: HipAnalysisGround, fields: Record<string, string | null>): HipAnalysisSections {
  const estimated = asRecord(json.estimatedValue);
  const pedigreeRundown = sectionText(json.pedigreeRundown) || fallbackPedigree(fields, ground.catalog);
  const raceRecord = sectionText(json.raceRecord) || fallbackRace(fields, ground.catalog);
  const sireAndStudFee = ensureFeePhrase(sectionText(json.sireAndStudFee) || fallbackSire(fields, ground.stallion), ground.stallion);
  const damsBreakdown = sectionText(json.damsBreakdown) || fallbackDams(fields, ground.catalog);
  const fallback = fallbackValue(ground.stallion, ground.saleComps, ground.catalog);
  const range = text(estimated?.range ?? json.estimatedValueRange ?? (typeof json.estimatedValue === "string" ? json.estimatedValue : ""), 80) ?? fallback.range;
  const why = whyList(estimated?.why ?? json.estimatedValueWhy);
  const valueText = sectionText(estimated?.text ?? estimated?.summary ?? (typeof json.estimatedValue === "string" ? json.estimatedValue : "")) || fallback.text;
  const labeled = ensureValueLabel(range, valueText);
  const whyOut = why.length ? why : fallback.why;
  if (!ground.saleComps.length && !whyOut.some((line) => /no comparable|no sale comp/i.test(line))) {
    whyOut.push("No comparable sold outcomes are on file in Stayblz.");
  }
  if (!ground.stallion.studFeeOnFile && !whyOut.some((line) => line.includes(STUD_FEE_NOT_ON_FILE))) {
    whyOut.unshift(`${STUD_FEE_NOT_ON_FILE}.`);
  }
  return {
    pedigreeRundown,
    raceRecord,
    sireAndStudFee,
    damsBreakdown,
    estimatedValue: {
      range: labeled.range,
      label: AI_VALUE_LABEL,
      why: whyOut.slice(0, 8),
      text: labeled.text.includes(labeled.range) ? labeled.text : `${labeled.text} Range: ${labeled.range}.`.trim(),
    },
  };
}

export function formatHipAnalysisMarkdown(sections: HipAnalysisSections) {
  const why = sections.estimatedValue.why.map((line) => `- ${line}`).join("\n");
  return [
    "## Pedigree rundown",
    sections.pedigreeRundown,
    "",
    "## Race record",
    sections.raceRecord,
    "",
    "## Sire and stud fee",
    sections.sireAndStudFee,
    "",
    "## 1st and 2nd dam",
    sections.damsBreakdown,
    "",
    "## Estimated value",
    `${sections.estimatedValue.label}: ${sections.estimatedValue.range}`,
    sections.estimatedValue.text,
    why,
  ]
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .join("\n")
    .trim();
}

export function hipAnalysisPrompt() {
  return [
    "Write a bloodstock-grade sale hip breakdown from only the supplied fields, the stored catalog hip, the catalog page text, the stallion row, the stored sale results, the race records on file, and the sale comps on file.",
    "They are not a registry check.",
    "If salesHistory and priorSales are empty, say no prior sale result is on file.",
    "If raceRecordsOnFile is empty and the catalog page has no race record for this horse, say no race record is on file.",
    "If catalog.textOnFile is false, say the catalog page text is not on file.",
    `If stallion.studFeeOnFile is false, the sire section must include the exact words "${STUD_FEE_NOT_ON_FILE}" and must not invent a fee.`,
    "Use a stud fee only from stallion.studFee when stallion.studFeeOnFile is true.",
    "Name tracks only when they appear on the catalog page or in raceRecordsOnFile.",
    "Use saleComps only. If saleComps is empty, say no comparable sold outcomes are on file in Stayblz. Do not invent a sale price or a buyer.",
    `estimatedValue is an ${AI_VALUE_LABEL}, not a sale result. Give a range only from the facts on file.`,
    "JSON: { summary: string, pedigreeRundown: string, raceRecord: string, sireAndStudFee: string, damsBreakdown: string, estimatedValue: { range: string, label: string, why: string[], text: string }, markdown: string, strengths: string[], questionsToCheck: string[], suggestedWatchNote: string, riskFlags: string[], notChecked: string[] }.",
    "markdown must contain these five headings: Pedigree rundown, Race record, Sire and stud fee, 1st and 2nd dam, Estimated value.",
    "pedigreeRundown covers age, sex, color, sire × dam o/o broodmare sire, consignor, covering sire, in-training, and stakes highlights from the catalog page.",
    "raceRecord covers starts, wins, placings, Speed Index or class, stakes wins or finals, earnings, and where it raced, or clearly states unraced, yearling, or broodmare.",
    "damsBreakdown covers the 1st Dam and the 2nd Dam: race record, black-type status, stakes winners or finalists, and notable siblings or produce from the catalog page.",
    "Do not invent earnings, vet work, a buyer, a sale price, a stud fee, or a track.",
  ].join(" ");
}
