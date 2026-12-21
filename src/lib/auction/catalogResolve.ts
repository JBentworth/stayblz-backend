/**
 * When the sale index has no exact page, look up public Fasig catalogs.
 * Fasig Digital's sale JSON, then the printed October yearling book for a foal's sale year.
 * Equibase is never requested. A field is omitted when the page does not state it.
 */
import { supabase } from "../supabase";
import { auctionNameKey } from "./facts";
import { catalogGet } from "./http";
import { crawlBlocked } from "./robots";
import { extractPdfText } from "./pdfText";
import { chooseCatalog, type CatalogFact } from "./catalogFallback";
import {
  digitalEventsFrom,
  digitalListingsFrom,
  listingMatches,
  printedPagesFrom,
  saleCodeFromOctoberPage,
  type DigitalListing,
  type PrintedPage,
} from "./fasigDigital";
import { resolveHouseJson, sortBySaleDateDesc, type HouseHip } from "./houseJsonSync";

export type ResolveAsk = { name: string; sire: string; dam: string; year: number | null };

export type ResolveLine = { label: string; value: string; sourceUrl: string; fetchedAt: string };

export type ResolveHit = {
  identity: "exact" | "suggested";
  reason: string;
  displayName: string;
  hip: string;
  sale: string;
  saleDate: string | null;
  sire: string;
  dam: string;
  foalingYear: number | null;
  officialCatalogUrl: string;
  imageUrl: string;
  lines: ResolveLine[];
  /** Set when the page is this foal but does not print the name. */
  note: string;
};

const DIGITAL = "https://digital.fasigtipton.com";

export function onlineResolveOn(): boolean {
  if ((process.env.CATALOG_RESOLVE_ONLINE ?? "").trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test") return (process.env.CATALOG_RESOLVE_ONLINE ?? "").trim().toLowerCase() === "on";
  return true;
}

const CACHE_MS = 24 * 60 * 60 * 1000;

export async function resolveOnline(ask: ResolveAsk): Promise<ResolveHit[]> {
  const key = queryKey(ask);
  if (keyOk(key)) {
    const cached = await readCache(key).catch(() => null);
    // An empty list is a miss that used to be stored for a day. It is not an answer.
    if (cached?.length) {
      await rememberExact(cached).catch(() => undefined);
      return cached;
    }
  }
  const fetched = await fetchCatalogs(ask);
  const hits = sortBySaleDateDesc(fetched.hits);
  if (keyOk(key) && hits.length) {
    await writeCache(key, hits).catch(() => undefined);
    await rememberExact(hits).catch(() => undefined);
  }
  return hits;
}

async function fetchCatalogs(ask: ResolveAsk): Promise<{ hits: ResolveHit[]; sawCatalog: boolean }> {
  const fetchedAt = new Date().toISOString();
  let sawCatalog = false;
  const facts: CatalogFact[] = [];
  const houseHits = (await resolveHouseJson(ask).catch(() => [] as HouseHip[])).map((hip) => hitFromHouse(hip, fetchedAt, ask));
  if (houseHits.length) sawCatalog = true;
  if (houseHits.some((hit) => hit.identity === "exact") && auctionNameKey(ask.name) && !ask.sire && !ask.dam) {
    return { hits: houseHits, sawCatalog };
  }
  const extras = new Map<string, { price: string; buyer: string; coveringSire: string; imageUrl: string; color: string; sex: string; seller: string }>();
  const year = new Date().getUTCFullYear();
  for (const eventYear of [year, year - 1]) {
    let events: { id: string; title: string }[] = [];
    try {
      const page = await catalogGet(`${DIGITAL}/results/${eventYear}`);
      const text = page.body.toString("utf8");
      if (page.status === 200 && !crawlBlocked(page.status, text)) {
        sawCatalog = true;
        events = digitalEventsFrom(text);
      }
    } catch (error) {
      console.error("catalog resolve results", eventYear, error instanceof Error ? error.message : "failed");
      events = [];
    }
    for (const event of events.filter((row) => /digital/i.test(row.title)).slice(0, 3)) {
      let listings: DigitalListing[] = [];
      try {
        const catalog = await catalogGet(`${DIGITAL}/events/catalog/${event.id}`, 20_000);
        const body = catalog.body.toString("utf8");
        if (catalog.status === 200 && !crawlBlocked(catalog.status, body)) {
          sawCatalog = true;
          listings = digitalListingsFrom(body);
        }
      } catch (error) {
        console.error("catalog resolve digital", event.id, error instanceof Error ? error.message : "failed");
        listings = [];
      }
      for (const row of listings) {
        const kind = listingMatches(row, ask);
        if (!kind) continue;
        const url = row.entryUrl;
        facts.push({
          name: row.name,
          sire: row.sire,
          dam: row.dam,
          year: row.year,
          hip: row.hip,
          sale: event.title,
          url,
          fetchedAt,
          namedOnPage: true,
          coveringSire: row.coveringSire,
        });
        extras.set(url, {
          price: row.price,
          buyer: row.buyer,
          coveringSire: row.coveringSire,
          imageUrl: row.imageUrl,
          color: row.color,
          sex: row.sex,
          seller: row.seller,
        });
      }
      if (facts.some((fact) => chooseCatalog(ask, [fact])?.kind === "exact")) break;
    }
    if (facts.some((fact) => chooseCatalog(ask, [fact])?.kind === "exact")) break;
  }
  if (!facts.some((fact) => chooseCatalog(ask, [fact])?.kind === "exact") && ask.sire && ask.dam && ask.year) {
    const printed = await octoberYearlings(ask.year + 1);
    if (printed.saw) sawCatalog = true;
    for (const page of printed.pages) {
      if (auctionNameKey(page.sire) !== auctionNameKey(ask.sire) || auctionNameKey(page.dam) !== auctionNameKey(ask.dam)) continue;
      if (page.year != null && page.year !== ask.year) continue;
      facts.push({
        name: page.name,
        sire: page.sire,
        dam: page.dam,
        year: page.year,
        hip: page.hip,
        sale: printed.sale,
        url: page.url || printed.url,
        fetchedAt,
        namedOnPage: page.namedOnPage,
      });
    }
  }
  const chosen = chooseCatalog(ask, facts);
  const existing = chosen ? [hitFrom(chosen.fact, chosen.kind, extras.get(chosen.fact.url), fetchedAt, ask)] : [];
  const hits = mergeHits([...houseHits, ...existing]);
  if (!hits.length) return { hits: [], sawCatalog };
  return { hits, sawCatalog };
}

function hitFromHouse(hip: HouseHip, fetchedAt: string, ask: ResolveAsk): ResolveHit {
  const displayName = hip.horseName || [hip.sire, hip.dam].filter(Boolean).join(" – ") + (hip.foalYear ? `, ${hip.foalYear}` : "");
  const lines = [
    line("Hip", hip.hip, hip.catalogUrl, fetchedAt),
    hip.horseName ? line("Name", hip.horseName, hip.catalogUrl, fetchedAt) : null,
    line("Sire", hip.sire, hip.catalogUrl, fetchedAt),
    line("Dam", hip.dam, hip.catalogUrl, fetchedAt),
    hip.foalYear ? line("Foaled", String(hip.foalYear), hip.catalogUrl, fetchedAt) : null,
    hip.sex ? line("Sex", hip.sex, hip.catalogUrl, fetchedAt) : null,
    hip.color ? line("Color", hip.color, hip.catalogUrl, fetchedAt) : null,
    hip.consignor ? line("Consignor", hip.consignor, hip.catalogUrl, fetchedAt) : null,
  ].filter((row): row is ResolveLine => !!row && !!row.value);
  const named = !!hip.horseName && auctionNameKey(hip.horseName) === auctionNameKey(ask.name || hip.horseName);
  return {
    identity: named || (!ask.name && !!ask.sire && !!ask.dam) ? "exact" : hip.horseName ? "exact" : "suggested",
    note: "",
    reason: named ? "exact" : "parents",
    displayName,
    hip: hip.hip,
    sale: hip.saleName,
    saleDate: hip.saleDate,
    sire: hip.sire,
    dam: hip.dam,
    foalingYear: hip.foalYear,
    officialCatalogUrl: hip.catalogUrl,
    imageUrl: "",
    lines,
  };
}

function mergeHits(hits: ResolveHit[]): ResolveHit[] {
  const kept: ResolveHit[] = [];
  for (const hit of sortBySaleDateDesc(hits)) {
    if (kept.some((have) => have.officialCatalogUrl === hit.officialCatalogUrl || (have.hip === hit.hip && have.sale === hit.sale))) continue;
    kept.push(hit);
  }
  return kept;
}

async function octoberYearlings(saleYear: number): Promise<{ sale: string; url: string; pages: (PrintedPage & { url?: string })[]; saw: boolean }> {
  const empty = { sale: "", url: "", pages: [] as PrintedPage[], saw: false };
  let code = "";
  let sale = "Kentucky October Yearlings";
  try {
    const page = await catalogGet(`https://www.fasigtipton.com/${saleYear}/Kentucky-October-Yearlings`);
    if (page.status !== 200 || crawlBlocked(page.status, page.body.toString("utf8"))) return empty;
    const html = page.body.toString("utf8");
    code = saleCodeFromOctoberPage(html);
    const named = html.match(/"sale_name"\s*:\s*"([^"]+)"/);
    if (named?.[1]) sale = named[1];
  } catch (error) {
    console.error("catalog resolve october page", saleYear, error instanceof Error ? error.message : "failed");
    return empty;
  }
  if (!code) return empty;
  const url = `https://www.fasigtipton.com/catalogs/${saleYear}/${code}/web.pdf`;
  try {
    const book = await catalogGet(url, 25_000);
    if (book.status !== 200 || book.body.subarray(0, 4).toString("latin1") !== "%PDF") {
      console.error("catalog resolve october book", saleYear, code, book.status);
      return empty;
    }
    // The whole book. Cutting the text at 200,000 characters dropped hip 98.
    const text = await extractPdfText(book.body, 8_000_000);
    const pages = printedPagesFrom(text).map((page) => ({ ...page, url: fasigHipPdf(saleYear, code, page.hip) }));
    return { sale, url, pages, saw: true };
  } catch (error) {
    console.error("catalog resolve october book", saleYear, code, error instanceof Error ? error.message : "failed");
    return empty;
  }
}

/** One hip's PDF. Fasig does not zero-pad: hip 98 is 98.pdf. 098.pdf is not a file. */
export function fasigHipPdf(saleYear: number, code: string, hip: string): string {
  const number = String(hip).replace(/\D/g, "").replace(/^0+/, "") || String(hip);
  return `https://www.fasigtipton.com/catalogs/${saleYear}/${code}/${number}.pdf`;
}

function hitFrom(
  fact: CatalogFact,
  kind: string,
  extra: { price: string; buyer: string; coveringSire: string; imageUrl: string; color: string; sex: string; seller: string } | undefined,
  fetchedAt: string,
  ask: ResolveAsk,
): ResolveHit {
  const yearMatches = ask.year != null && fact.year != null && ask.year === fact.year;
  const unnamedYearling = kind === "parents" && yearMatches;
  const exact = kind === "exact" || unnamedYearling;
  const displayName = fact.namedOnPage && fact.name
    ? fact.name
    : unnamedYearling && ask.name
      ? ask.name
      : [fact.sire, fact.dam].filter(Boolean).join(" – ") + (fact.year ? `, ${fact.year}` : "");
  const lines = [
    line("Hip", fact.hip, fact.url, fetchedAt),
    fact.namedOnPage ? line("Name", fact.name, fact.url, fetchedAt) : null,
    line("Sire", fact.sire, fact.url, fetchedAt),
    line("Dam", fact.dam, fact.url, fetchedAt),
    fact.year ? line("Foaled", String(fact.year), fact.url, fetchedAt) : null,
    extra?.color ? line("Color", extra.color, fact.url, fetchedAt) : null,
    extra?.sex ? line("Sex", extra.sex, fact.url, fetchedAt) : null,
    extra?.coveringSire ? line("In foal to", extra.coveringSire, fact.url, fetchedAt) : null,
    fact.coveringSire && !extra?.coveringSire ? line("In foal to", fact.coveringSire, fact.url, fetchedAt) : null,
    extra?.price ? line("Price", extra.price, fact.url, fetchedAt) : null,
    extra?.buyer ? line("Buyer", extra.buyer, fact.url, fetchedAt) : null,
    extra?.seller ? line("Consignor", extra.seller, fact.url, fetchedAt) : null,
    !exact ? line("Why", reasonText(kind), fact.url, fetchedAt) : null,
  ].filter((row): row is ResolveLine => !!row && !!row.value);
  return {
    identity: exact ? "exact" : "suggested",
    note: unnamedYearling ? "Sold as an unnamed yearling" : "",
    reason: kind,
    displayName,
    hip: fact.hip,
    sale: fact.sale,
    saleDate: null,
    sire: fact.sire,
    dam: fact.dam,
    foalingYear: fact.year,
    officialCatalogUrl: fact.url,
    imageUrl: extra?.imageUrl ?? "",
    lines,
  };
}

function line(label: string, value: string, sourceUrl: string, fetchedAt: string): ResolveLine {
  return { label, value, sourceUrl, fetchedAt };
}

function queryKey(ask: ResolveAsk): string {
  return [auctionNameKey(ask.name), auctionNameKey(ask.sire), auctionNameKey(ask.dam), ask.year ?? ""].join("|").slice(0, 200);
}

function keyOk(key: string): boolean {
  return key.replace(/\|/g, "").trim().length >= 2;
}

/** Tests wait for the fetch. A live request returns the index and cache, and finishes the fetch in the background. */
export function resolveOnRequest(): boolean {
  if ((process.env.CATALOG_RESOLVE_ASYNC ?? "").trim().toLowerCase() === "on") return false;
  return process.env.NODE_ENV === "test";
}

export async function peekResolve(ask: ResolveAsk): Promise<ResolveHit[] | null> {
  const key = queryKey(ask);
  if (!keyOk(key)) return null;
  const cached = await readCache(key).catch(() => null);
  // An empty cache used to stick for a day after a book was cut short. Try again.
  if (!cached?.length) return null;
  return cached;
}

/** A search waits this long for the sale company's website. The page stops asking after 15 seconds. */
const LOOK_MS = 12_000;
/** A horse that website does not have is not asked for again for this long. */
const NOTHING_MS = 10 * 60_000;
const NOTHING_KEPT = 500;

/** When each running fetch began, and when a fetch last ended with nothing. */
const resolving = new Map<string, number>();
const nothing = new Map<string, number>();

/**
 * Start one fetch for this horse. A second call while it is running does not fetch again.
 * True while the answer is worth waiting for. False once it ended with nothing or takes too long,
 * so the search can show what is already on file.
 */
export function scheduleResolve(ask: ResolveAsk): boolean {
  if (!onlineResolveOn()) return false;
  const key = queryKey(ask);
  if (!keyOk(key)) return false;
  const now = Date.now();
  const began = resolving.get(key);
  if (began !== undefined) return now - began < LOOK_MS;
  if (now - (nothing.get(key) ?? 0) < NOTHING_MS) return false;
  resolving.set(key, now);
  void resolveOnline(ask)
    .catch(() => [] as ResolveHit[])
    .then((hits) => {
      resolving.delete(key);
      nothing.delete(key);
      if (hits.length) return;
      nothing.set(key, Date.now());
      if (nothing.size > NOTHING_KEPT) nothing.delete(nothing.keys().next().value!);
    });
  return true;
}

async function readCache(key: string): Promise<ResolveHit[] | null> {
  const found = await supabase.from("catalog_resolve_cache").select("fetched_at,payload").eq("query_key", key).maybeSingle();
  if (found.error || !found.data) return null;
  const at = new Date(found.data.fetched_at).getTime();
  if (!Number.isFinite(at) || Date.now() - at > CACHE_MS) return null;
  const payload = typeof found.data.payload === "string" ? JSON.parse(found.data.payload) : found.data.payload;
  return hitsFrom(payload);
}

async function writeCache(key: string, hits: ResolveHit[]): Promise<void> {
  const payload = { hits };
  if (JSON.stringify(payload).length > 400_000) return;
  await supabase.from("catalog_resolve_cache").upsert({ query_key: key, fetched_at: new Date().toISOString(), payload }, { onConflict: "query_key" });
}

function hitsFrom(payload: unknown): ResolveHit[] | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const hits = (payload as { hits?: unknown }).hits;
  if (!Array.isArray(hits)) return null;
  const clean: ResolveHit[] = [];
  for (const row of hits) {
    if (!row || typeof row !== "object") return null;
    const hit = row as ResolveHit;
    if (hit.identity !== "exact" && hit.identity !== "suggested") return null;
    if (!hit.officialCatalogUrl?.startsWith("https://") || !hit.hip) return null;
    clean.push(hit);
  }
  return clean;
}

/** An exact page is stored on the hip index, including an unnamed yearling under the name he was given later. */
export async function rememberExact(hits: ResolveHit[]): Promise<void> {
  for (const hit of hits) {
    if (hit.identity !== "exact" || !hit.officialCatalogUrl.startsWith("https://")) continue;
    let host = "";
    try {
      host = new URL(hit.officialCatalogUrl).hostname;
    } catch {
      continue;
    }
    const house = catalogHouse(host);
    if (!house) continue;
    const saleCode = saleCodeFor(hit.officialCatalogUrl, hit.hip);
    const parents = auctionNameKey(`${hit.sire} ${hit.dam}`);
    const called = auctionNameKey(hit.displayName);
    const registered = called && called !== parents && !called.startsWith(`${parents} `) ? hit.displayName : "";
    const line = (label: string) => hit.lines.find((row) => row.label === label)?.value ?? "";
    const image = hit.imageUrl.startsWith("https://") && hit.imageUrl.length <= 500 ? hit.imageUrl : "";
    const row = {
      house,
      sale_code: saleCode,
      sale_name: hit.sale.slice(0, 160),
      sale_date: hit.saleDate,
      hip: hit.hip,
      sire: hit.sire.slice(0, 80),
      dam: hit.dam.slice(0, 80),
      sire_key: auctionNameKey(hit.sire).slice(0, 80),
      dam_key: auctionNameKey(hit.dam).slice(0, 80),
      foaling_year: hit.foalingYear,
      sex: line("Sex").slice(0, 20),
      color: line("Color").slice(0, 40),
      consignor: line("Consignor").slice(0, 160),
      catalog_url: hit.officialCatalogUrl.slice(0, 500),
      source_url: hit.officialCatalogUrl.slice(0, 500),
      ...(registered ? { registered_name: registered.slice(0, 80), name_key: auctionNameKey(registered).slice(0, 80) } : {}),
      page_image_url: image,
      covering_sire: line("In foal to").slice(0, 80),
    };
    const saved = await supabase.from("auction_hip_index").upsert(row, { onConflict: "house,sale_code,hip" });
    if (!saved.error) continue;
    const { registered_name, name_key, page_image_url, covering_sire, ...plain } = row;
    void registered_name;
    void name_key;
    void page_image_url;
    void covering_sire;
    await supabase.from("auction_hip_index").upsert(plain, { onConflict: "house,sale_code,hip" });
  }
}

function catalogHouse(host: string): "fasig" | "keeneland" | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "fasigtipton.com" || name.endsWith(".fasigtipton.com")) return "fasig";
  if (name === "keeneland.com" || name.endsWith(".keeneland.com")) return "keeneland";
  return null;
}

function saleCodeFor(url: string, hip: string): string {
  const entry = url.match(/\/sales\/entry\/(\d+)/);
  if (entry) return `d${entry[1]}`.slice(0, 40);
  const book = url.match(/\/catalogs\/(\d{4})\/(\d{4})\//);
  if (book) return `${book[1]}${book[2]}`.slice(0, 40);
  const keeneland = url.match(/\/sales\/([A-Za-z0-9_-]+)\/pdfs\//i);
  if (keeneland) return keeneland[1]!.slice(0, 40);
  return `h${hip}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "hip";
}

function reasonText(kind: string): string {
  if (kind === "full_sibling") return "Full sibling page. Same sire and dam. Not this horse's own page.";
  if (kind === "maternal_half") return "Maternal half sibling. Dam sections only.";
  if (kind === "paternal_half") return "Paternal half sibling. Sire section only.";
  if (kind === "dam") return "Dam's catalog page. Dam sections move up one generation.";
  if (kind === "parents") return "Sire, dam, and year match this catalog page. The page does not print this horse's name.";
  return "Suggested from a related catalog page.";
}
