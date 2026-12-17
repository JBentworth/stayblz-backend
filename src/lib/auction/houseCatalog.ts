/**
 * Hip indexes published by the sale companies. A page with no hip, lot, or name index
 * comes back with zero hips. Nothing in here invents a horse.
 */
import { digitalListingsFrom } from "./fasigDigital";
import { factsFromHtml } from "./parse";
import type { CatalogFacts } from "./parse";

export const CATALOG_HOUSES = ["keeneland", "fasig-tipton", "obs", "tattersalls", "ruidoso", "los-alamitos", "tqha", "ctba"] as const;
export type CatalogHouse = (typeof CATALOG_HOUSES)[number];

export type HouseCatalogHip = {
  hip: string;
  horseName: string;
  sex: string;
  color: string;
  foalingDate: string | null;
  foalingYear: number | null;
  sire: string;
  dam: string;
  damsire: string;
  consignor: string;
  session: string;
  catalogUrl: string;
  price: number | null;
  currency: "USD" | "GBP";
  buyer: string;
  status: "" | "sold" | "rna" | "out" | "private_sale";
};

export type HouseCatalog = {
  house: CatalogHouse;
  saleName: string;
  saleCode: string;
  year: number | null;
  published: boolean;
  note: string;
  hips: HouseCatalogHip[];
};

const SEX: Record<string, string> = { c: "colt", f: "filly", m: "mare", g: "gelding", h: "horse", r: "ridgling" };

export function isCatalogHouse(value: string): value is CatalogHouse {
  return (CATALOG_HOUSES as readonly string[]).includes(value);
}

export function emptyCatalog(house: CatalogHouse, note: string, year: number | null = null, saleCode = "", saleName = ""): HouseCatalog {
  return { house, saleName, saleCode, year, published: false, note, hips: [] };
}

function sexOf(value: string) {
  const raw = value.trim().toLowerCase();
  return (SEX[raw] ?? raw).slice(0, 20);
}

function isoDate(value: string): string | null {
  const us = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (!us) return null;
  const month = Number(us[1]);
  const day = Number(us[2]);
  const year = Number(us[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1980 || year > 2100) return null;
  return `${year}-${us[1]}-${us[2]}`;
}

function yearFrom(date: string | null, raw = ""): number | null {
  if (date) return Number(date.slice(0, 4));
  const year = raw.match(/\b(19|20)\d{2}\b/);
  return year ? Number(year[0]) : null;
}

function money(value: string): number | null {
  const cleaned = value.replace(/[$,£]/g, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const amount = Number(cleaned);
  return amount >= 0 && amount <= 1_000_000_000 ? amount : null;
}

function hipOf(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

/** The host is the site itself or a subdomain of it, never a lookalike buried in the path. */
function hostIs(url: string, host: string) {
  try {
    const name = new URL(url).hostname.toLowerCase();
    const want = host.toLowerCase();
    return name === want || name.endsWith(`.${want}`);
  } catch {
    return false;
  }
}

function blank(hip: string): HouseCatalogHip {
  return {
    hip, horseName: "", sex: "", color: "", foalingDate: null, foalingYear: null,
    sire: "", dam: "", damsire: "", consignor: "", session: "", catalogUrl: "",
    price: null, currency: "USD", buyer: "", status: "",
  };
}

function fromFacts(row: CatalogFacts, pageUrl: string): HouseCatalogHip | null {
  const hip = hipOf(row.hip);
  if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) return null;
  const next = blank(hip);
  next.horseName = row.horseName;
  next.sex = sexOf(row.sex);
  next.color = row.color;
  next.foalingDate = row.foalingDate;
  next.foalingYear = yearFrom(row.foalingDate);
  next.sire = row.sire;
  next.dam = row.dam;
  next.damsire = row.damsire;
  next.consignor = row.consignor;
  next.buyer = row.buyer;
  next.price = row.price;
  next.status = row.status ?? "";
  next.catalogUrl = pageUrl.startsWith("https://") ? pageUrl : "";
  return next;
}

/** A published HTML index with Hip or Lot, plus Sire and Dam, or Horse. */
export function parseIndexTable(html: string, pageUrl = ""): HouseCatalogHip[] {
  const fromSheet = factsFromHtml(html).map((row) => fromFacts(row, pageUrl)).filter((row): row is HouseCatalogHip => !!row);
  if (fromSheet.length) return fromSheet;
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) ?? [];
  for (const table of tables) {
    const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((row) =>
      [...row[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => cell[1]!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()),
    );
    const headerAt = rows.findIndex((row) => {
      const names = row.map((cell) => cell.toLowerCase());
      return (names.includes("hip") || names.includes("lot")) && names.some((name) => name === "sire" || name === "horse" || name === "name");
    });
    if (headerAt < 0) continue;
    const headers = rows[headerAt]!.map((cell) => cell.toLowerCase());
    const at = (row: string[], name: string) => {
      const index = headers.indexOf(name);
      return index >= 0 ? row[index] ?? "" : "";
    };
    const hips: HouseCatalogHip[] = [];
    for (const row of rows.slice(headerAt + 1)) {
      const hip = hipOf(at(row, "hip") || at(row, "lot"));
      if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) continue;
      const next = blank(hip);
      next.horseName = (at(row, "horse") || at(row, "name")).slice(0, 80);
      next.sex = sexOf(at(row, "sex"));
      next.color = at(row, "color").slice(0, 40);
      const dated = isoDate(at(row, "foaling date") || at(row, "dob"));
      next.foalingDate = dated;
      next.foalingYear = yearFrom(dated, at(row, "year"));
      next.sire = at(row, "sire").slice(0, 80);
      next.dam = at(row, "dam").slice(0, 80);
      next.damsire = (at(row, "damsire") || at(row, "dam's sire") || at(row, "broodmare sire")).slice(0, 80);
      next.consignor = (at(row, "consignor") || at(row, "vendor") || at(row, "seller")).slice(0, 160);
      next.session = (at(row, "session") || at(row, "day") || at(row, "book")).slice(0, 40);
      const href = pageUrl;
      next.catalogUrl = href.startsWith("https://") ? href : "";
      const price = money(at(row, "price") || at(row, "hammer"));
      next.price = price;
      next.buyer = at(row, "buyer").slice(0, 160);
      const status = at(row, "status").toLowerCase();
      if (/rna|not sold|bought in/.test(status)) next.status = "rna";
      else if (/out|withdrawn/.test(status)) next.status = "out";
      else if (price != null) next.status = "sold";
      if (at(row, "currency").toUpperCase() === "GBP" || /£/.test(at(row, "price"))) next.currency = "GBP";
      hips.push(next);
    }
    if (hips.length) return hips;
  }
  return [];
}

/** Robinglenn sale preview. Columns are Hip, Horse, Foal Date, Color, Sex, Sire, Dam, Dam's Sire, Consignor. */
export function parseRobinglenn(html: string): HouseCatalogHip[] {
  const chunks = html.split(/<tr class="(?:odd|even)">/i).slice(1);
  const hips: HouseCatalogHip[] = [];
  for (const chunk of chunks) {
    const texts = [...chunk.matchAll(/<(?:span|a)\b[^>]*>([^<]*)<\/(?:span|a)>/gi)]
      .map((match) => match[1]!.replace(/\s+/g, " ").trim())
      .filter((text) => text && text !== "Click For Video");
    const hip = hipOf(texts[0] ?? "");
    if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) continue;
    const name = texts[1] ?? "";
    const rest = texts.slice(name && texts[2] === name ? 3 : 2);
    const dateAt = rest.findIndex((text) => /^\d{2}\/\d{2}\/\d{4}$/.test(text));
    if (dateAt < 0) continue;
    const next = blank(hip);
    next.horseName = name.slice(0, 80);
    next.foalingDate = isoDate(rest[dateAt]!);
    next.foalingYear = yearFrom(next.foalingDate);
    next.color = (rest[dateAt + 1] ?? "").slice(0, 40);
    next.sex = sexOf(rest[dateAt + 2] ?? "");
    next.sire = (rest[dateAt + 3] ?? "").slice(0, 80);
    next.dam = (rest[dateAt + 4] ?? "").slice(0, 80);
    next.damsire = (rest[dateAt + 5] ?? "").slice(0, 80);
    next.consignor = (rest[dateAt + 6] ?? "").replace(/\s+\d+$/, "").slice(0, 160);
    const href = [...chunk.matchAll(/href="([^"]+)"/gi)].map((match) => match[1]!.replace(/&amp;/g, "&")).find((link) => hostIs(link, "catalogs.robinglenn.com"));
    next.catalogUrl = href ?? "";
    hips.push(next);
  }
  return hips;
}

/** TQHA results text. Sire and dam are not split when the PDF prints them in one run. */
export function parseTqhaResults(text: string): HouseCatalogHip[] {
  const hips: HouseCatalogHip[] = [];
  for (const line of text.split(/\n/)) {
    const match = line.trim().match(/^(\d{1,4})\s+([A-Z0-9][A-Z0-9 .'/&-]{1,70}?)\$([0-9,]+\.\d{2})\s+([CFGMRH])\s+(\d{2}\/\d{2}\/\d{4})\b/i);
    if (!match) continue;
    const next = blank(match[1]!);
    next.horseName = match[2]!.trim().slice(0, 80);
    next.price = money(match[3]!);
    next.sex = sexOf(match[4]!);
    next.foalingDate = isoDate(match[5]!);
    next.foalingYear = yearFrom(next.foalingDate);
    next.status = next.price == null ? "" : "sold";
    hips.push(next);
  }
  return hips;
}

/** Los Alamitos index: the horse name and the hip number on one line. */
export function parseNameHipIndex(text: string): HouseCatalogHip[] {
  const hips: HouseCatalogHip[] = [];
  for (const line of text.split(/\n/)) {
    const match = line.trim().match(/^([A-Za-z][A-Za-z0-9 '/.&-]{0,70}?)(\d{1,4})$/);
    if (!match) continue;
    if (/^index to /i.test(match[1]!)) continue;
    const next = blank(match[2]!);
    next.horseName = match[1]!.trim().slice(0, 80);
    hips.push(next);
  }
  return hips;
}

function saleTitle(text: string): { name: string; year: number | null; code: string } {
  const titled = text.match(/\b(20\d{2})\s+([A-Z][A-Za-z0-9' -]{6,80}?Sale)\b/);
  if (!titled) return { name: "", year: null, code: "" };
  const name = titled[2]!.replace(/\s+/g, " ").trim();
  const code = /select/i.test(name) ? "select" : /new mexico/i.test(name) ? "nm-bred" : /super/i.test(name) ? "super-select" : "sale";
  return { name: name.slice(0, 160), year: Number(titled[1]), code };
}

export function parseHouseCatalog(house: CatalogHouse, body: string, pageUrl = ""): HouseCatalog {
  if (house === "ruidoso") {
    const hips = parseRobinglenn(body);
    const title = saleTitle(body.replace(/<[^>]+>/g, " "));
    if (!hips.length) return emptyCatalog(house, "No hip index is published on this page.", title.year, title.code, title.name);
    return { house, saleName: title.name, saleCode: title.code, year: title.year, published: true, note: "", hips };
  }
  if (house === "tqha") {
    const hips = parseTqhaResults(body);
    if (!hips.length) return emptyCatalog(house, "No hip index is published on this page.");
    return { house, saleName: "TQHA Annual Yearling Sale", saleCode: "yearling", year: null, published: true, note: "Sire and dam are not separated in the results file.", hips };
  }
  if (house === "los-alamitos") {
    const hips = parseNameHipIndex(body);
    if (!hips.length) return emptyCatalog(house, "No hip index is published on this page.");
    return { house, saleName: "Los Alamitos Equine Sale", saleCode: "equine", year: null, published: true, note: "The public index names the horse and the hip. It does not print sire or dam.", hips };
  }
  if (house === "fasig-tipton") {
    const listings = digitalListingsFrom(body);
    const hips = listings.map((row) => {
      const next = blank(hipOf(row.hip));
      if (!/^[0-9]{1,5}[A-Z]?$/.test(next.hip)) return null;
      next.horseName = row.name.slice(0, 80);
      next.sex = sexOf(row.sex);
      next.color = row.color.slice(0, 40);
      next.foalingDate = isoDate(row.foaled) || (/^\d{4}-\d{2}-\d{2}$/.test(row.foaled) ? row.foaled : null);
      next.foalingYear = row.year ?? yearFrom(next.foalingDate);
      next.sire = row.sire.slice(0, 80);
      next.dam = row.dam.slice(0, 80);
      next.damsire = row.sireOfDam.slice(0, 80);
      next.consignor = row.seller.slice(0, 160);
      next.buyer = row.buyer.slice(0, 160);
      next.price = money(row.price);
      next.catalogUrl = row.entryUrl.startsWith("https://") ? row.entryUrl : "";
      if (/rna|not sold/i.test(row.price) || /rna/i.test(row.buyer)) next.status = "rna";
      else if (next.price != null) next.status = "sold";
      return next;
    }).filter((row): row is HouseCatalogHip => !!row);
    if (hips.length) return { house, saleName: "", saleCode: "", year: null, published: true, note: "", hips };
  }
  const table = parseIndexTable(body, pageUrl);
  if (table.length) return { house, saleName: "", saleCode: "", year: null, published: true, note: "", hips: table };
  return emptyCatalog(house, "No hip index is published on this page.");
}

/** A deeper catalog file linked from the house page, when that page is not the index itself. */
export function catalogDocument(house: CatalogHouse, html: string, pageUrl: string): { url: string; kind: "html" | "pdf" } | null {
  const links = [...html.matchAll(/href="([^"]+)"/gi)].map((match) => match[1]!.replace(/&amp;/g, "&"));
  const abs = (href: string) => {
    if (href.startsWith("https://")) return href;
    if (href.startsWith("/")) {
      try { return new URL(href, pageUrl).toString(); } catch { return ""; }
    }
    return "";
  };
  const onHost = (href: string, host: string) => {
    if (!hostIs(href, host)) return "";
    try {
      return new URL(href).pathname;
    } catch {
      return "";
    }
  };
  if (house === "ruidoso") {
    const found = links.map(abs).find((href) => /\/salepreview$/i.test(onHost(href, "catalogs.robinglenn.com")));
    return found ? { url: found, kind: "html" } : null;
  }
  if (house === "los-alamitos") {
    const found = links.map(abs).find((href) => /\/IndexToHorses\.pdf$/i.test(onHost(href, "losalamitosequinesale.com")));
    return found ? { url: found, kind: "pdf" } : null;
  }
  if (house === "tqha") {
    const found = links.map(abs).find((href) => /(?:YSResults[^/]*|ResultsAllHips)\.pdf$/i.test(onHost(href, "tqha.com")));
    return found ? { url: found, kind: "pdf" } : null;
  }
  return null;
}
