/**
 * Public hip lists only. One page at a time, through the polite catalog client.
 * Equibase, DRF, and aggregators are not read. Odds and past performances are not stored.
 */
import { auctionNameKey, tidyName } from "./facts";
import { blockedCatalogHost } from "./facts";
import { catalogFetch } from "./http";
import { foalingYearOf } from "./catalogAccuracy";
import { fasigHipPdf, keenelandHipPdf, obsHipPdf } from "./parse";

export type ListedHip = {
  house: "fasig" | "keeneland" | "obs";
  saleCode: string;
  saleName: string;
  saleDate: string | null;
  hip: string;
  sire: string;
  dam: string;
  sireKey: string;
  damKey: string;
  foalingYear: number | null;
  sex: string;
  color: string;
  consignor: string;
  catalogUrl: string;
  sourceUrl: string;
};

const BLOCKED = ["drf.com", "equibase.com", "equineline.com", "bloodhorse.com", "thoroughbreddailynews.com"];

export function catalogHostAllowed(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (blockedCatalogHost(host)) return false;
    return !BLOCKED.some((name) => host === name || host.endsWith(`.${name}`));
  } catch {
    return false;
  }
}

function decode(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

function yearOf(text: string): number | null {
  const year = text.match(/\b(19|20)\d{2}\b/)?.[0];
  return year ? Number(year) : null;
}

function sexOf(text: string): string {
  const word = text.match(/\b(filly|colt|mare|gelding|ridgling|stallion|horse)\b/i)?.[1];
  if (word) return word.toLowerCase();
  const short = text.trim().toUpperCase();
  if (short === "F") return "filly";
  if (short === "C") return "colt";
  if (short === "M") return "mare";
  if (short === "G") return "gelding";
  if (short === "H") return "horse";
  if (short === "R") return "ridgling";
  return "";
}

function dateOf(text: string): string | null {
  const us = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  if (!us) return null;
  const month = us[1]!.padStart(2, "0");
  const day = us[2]!.padStart(2, "0");
  return `${us[3]}-${month}-${day}`;
}

/** A results or index table whose header names hip, sire, and dam. */
export function hipsFromTable(html: string, base: Omit<ListedHip, "hip" | "sire" | "dam" | "sireKey" | "damKey" | "foalingYear" | "sex" | "color" | "consignor" | "catalogUrl"> & { catalogFor: (hip: string) => string }): ListedHip[] {
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (!rows.length) return [];
  let columns: Record<string, number> | null = null;
  const out: ListedHip[] = [];
  for (const row of rows) {
    const cells = [...row[1]!.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => decode(cell[1] ?? ""));
    if (!cells.length) continue;
    const labels = cells.map((cell) => cell.toLowerCase());
    if (!columns && labels.some((cell) => cell === "hip" || cell.startsWith("hip")) && labels.some((cell) => cell.includes("sire")) && labels.some((cell) => cell === "dam" || cell.startsWith("dam"))) {
      columns = {
        hip: labels.findIndex((cell) => cell === "hip" || cell.startsWith("hip")),
        sire: labels.findIndex((cell) => cell.includes("sire") && !cell.includes("dam")),
        dam: labels.findIndex((cell) => cell === "dam" || cell.startsWith("dam")),
        sex: labels.findIndex((cell) => cell === "sex"),
        color: labels.findIndex((cell) => cell.includes("color")),
        year: labels.findIndex((cell) => cell.includes("year") || cell.includes("foal")),
        consignor: labels.findIndex((cell) => cell.includes("consign")),
      };
      continue;
    }
    if (!columns) continue;
    const hip = (cells[columns.hip] ?? "").match(/(\d{1,5}[A-Za-z]?)/)?.[1]?.toUpperCase() ?? "";
    const sire = tidyName(cells[columns.sire] ?? "");
    const dam = tidyName(cells[columns.dam] ?? "");
    if (!hip || !sire || !dam || /blank page/i.test(sire) || /blank page/i.test(dam)) continue;
    const yearText = columns.year >= 0 ? cells[columns.year] ?? "" : "";
    out.push({
      house: base.house,
      saleCode: base.saleCode,
      saleName: base.saleName,
      saleDate: base.saleDate,
      hip,
      sire,
      dam,
      sireKey: auctionNameKey(sire),
      damKey: auctionNameKey(dam),
      foalingYear: yearOf(yearText),
      sex: columns.sex >= 0 ? sexOf(cells[columns.sex] ?? "") : "",
      color: columns.color >= 0 ? tidyName(cells[columns.color] ?? "").slice(0, 40) : "",
      consignor: columns.consignor >= 0 ? tidyName(cells[columns.consignor] ?? "").slice(0, 160) : "",
      catalogUrl: base.catalogFor(hip),
      sourceUrl: base.sourceUrl,
    });
  }
  return out;
}

export function fasigSales(html: string, year: number): { saleCode: string; name: string; url: string }[] {
  const seen = new Set<string>();
  const out: { saleCode: string; name: string; url: string }[] = [];
  for (const match of html.matchAll(new RegExp(`href="(?:https://www\\.fasigtipton\\.com)?/(${year}/[A-Za-z0-9-]+)"`, "g"))) {
    const path = match[1]!;
    if (seen.has(path) || path.includes("catalogues")) continue;
    seen.add(path);
    const slug = path.split("/")[1] ?? path;
    out.push({
      saleCode: slug.slice(0, 40),
      name: slug.replace(/-/g, " ").slice(0, 160),
      url: `https://www.fasigtipton.com/${path}`,
    });
  }
  return out;
}

export function fasigSaleMeta(html: string): { saleCode: string; name: string; saleDate: string | null } | null {
  const code = html.match(/"sale_identifier"\s*:\s*"([A-Za-z0-9_-]{2,32})"/)?.[1] ?? "";
  const name = html.match(/"sale_name"\s*:\s*"([^"]{2,160})"/)?.[1] ?? "";
  const start = html.match(/"sale_start_date"\s*:\s*"(\d{2}-\d{2}-\d{4})"/)?.[1] ?? "";
  if (!code || !name) return null;
  const parts = start.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  return { saleCode: code, name, saleDate: parts ? `${parts[3]}-${parts[1]}-${parts[2]}` : null };
}

export function keenelandSales(html: string): { saleCode: string; name: string; url: string; year: number }[] {
  const out: { saleCode: string; name: string; url: string; year: number }[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/href="(\/sales\/(20\d{2})\/(\d+)\/([a-z0-9-]+)\/)"/gi)) {
    const path = match[1]!;
    if (seen.has(path)) continue;
    seen.add(path);
    out.push({
      saleCode: `${match[2]}-${match[3]}`.slice(0, 40),
      name: (match[4] ?? "").replace(/-/g, " ").slice(0, 160),
      url: `https://www.keeneland.com${path}`,
      year: Number(match[2]),
    });
  }
  return out;
}

export function obsSales(html: string): { saleCode: string; name: string; url: string }[] {
  const out: { saleCode: string; name: string; url: string }[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/href="(https:\/\/obscatalog\.com\/(20\d{2})\/(\d+)\/?)"/gi)) {
    if (seen.has(match[1]!)) continue;
    seen.add(match[1]!);
    out.push({ saleCode: `${match[2]}-${match[3]}`, name: `OBS ${match[2]} ${match[3]}`, url: match[1]! });
  }
  return out;
}

type HipBase = Omit<ListedHip, "hip" | "sire" | "dam" | "sireKey" | "damKey" | "foalingYear" | "sex" | "color" | "consignor" | "catalogUrl"> & {
  catalogFor: (hip: string) => string;
};

function listedFrom(base: HipBase, hip: string, sire: string, dam: string, sex: string, year: number | null): ListedHip {
  return {
    house: base.house,
    saleCode: base.saleCode,
    saleName: base.saleName,
    saleDate: base.saleDate,
    hip,
    sire: tidyName(sire),
    dam: tidyName(dam),
    sireKey: auctionNameKey(sire),
    damKey: auctionNameKey(dam),
    foalingYear: year,
    sex,
    color: "",
    consignor: "",
    catalogUrl: base.catalogFor(hip),
    sourceUrl: base.sourceUrl,
  };
}

/** A Fasig-Tipton web catalog. The hip number sits on the line under "Hip No.", and the page names sire and dam. */
export function hipsFromCatalogText(text: string, base: HipBase): ListedHip[] {
  const seen = new Set<string>();
  const out: ListedHip[] = [];
  for (const part of text.split(/Hip No\.?/).slice(1)) {
    const hip = part
      .split("\n")
      .slice(0, 4)
      .map((line) => line.trim().match(/(\d{1,4}[A-Za-z]?)$/)?.[1]?.toUpperCase())
      .find(Boolean);
    if (!hip || seen.has(hip)) continue;
    const sire = (part.match(/\n\s*By\s+([A-Z][A-Za-z0-9'’ .()-]{2,60}?)\s+\((\d{4})\)/)?.[1] ?? "").replace(/\s+/g, " ").trim();
    const dam = (part.match(/\n\s*1st dam\s*\n\s*([A-Z][A-Z0-9'’ .()-]{2,80}?)\s*,\s*by\s+/i)?.[1] ?? "").replace(/\s+/g, " ").trim();
    if (!sire || !dam) continue;
    seen.add(hip);
    const sexWord = part.slice(0, 800).match(/\b(Filly|Colt|Mare|Gelding|Ridgling|Stallion|Horse)\b/i)?.[1] ?? "";
    out.push(listedFrom(base, hip, sire, dam, sexWord.toLowerCase(), foalingYearOf(part.slice(0, 1500))));
  }
  return out;
}

/** Keeneland's Index to Consignors: hip, sex, sire, and dam in columns. */
export function hipsFromKeenelandIndex(text: string, base: HipBase): ListedHip[] {
  const seen = new Set<string>();
  const out: ListedHip[] = [];
  const sexName: Record<string, string> = { c: "colt", f: "filly", g: "gelding", h: "horse", m: "mare", r: "ridgling" };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\f/g, "").trim();
    const match = line.match(/^(\d{1,4})\s+(.+)$/);
    if (!match || seen.has(match[1]!)) continue;
    const parts = match[2]!.split(/\s{2,}/).map((item) => item.trim()).filter(Boolean);
    const sexCode = parts[0]?.match(/([cfghmr])\./i)?.[1]?.toLowerCase()
      ?? parts.find((part) => /^[cfghmr]\.?$/i.test(part) || /\b(mare|filly|colt|gelding|horse|ridgling)\b/i.test(part))?.match(/([cfghmr])|mare|filly|colt|gelding|horse|ridgling/i)?.[0]?.[0]?.toLowerCase();
    if (!sexCode || parts.length < 2) continue;
    const named = parts.find((part) => /,\s*(?:19|20)\d{2}\s*$/.test(part));
    const sire = named ? (parts[parts.indexOf(named) + 1] ?? "") : (parts[1] ?? "");
    const dam = named ? (parts[parts.indexOf(named) + 2] ?? "") : (parts[2] ?? "");
    if (!sire || !dam) continue;
    seen.add(match[1]!);
    const year = named?.match(/((?:19|20)\d{2})\s*$/)?.[1];
    out.push(listedFrom(base, match[1]!, sire, dam, sexName[sexCode] ?? "", year ? Number(year) : null));
  }
  return out;
}

export function listedHip(partial: {
  house: ListedHip["house"];
  saleCode: string;
  saleName: string;
  saleDate: string | null;
  hip: string;
  sire: string;
  dam: string;
  foalingYear: number | null;
  sex: string;
  color?: string;
  consignor?: string;
  catalogUrl: string;
  sourceUrl: string;
}): ListedHip {
  return {
    house: partial.house,
    saleCode: partial.saleCode,
    saleName: partial.saleName,
    saleDate: partial.saleDate,
    hip: partial.hip.toUpperCase(),
    sire: tidyName(partial.sire),
    dam: tidyName(partial.dam),
    sireKey: auctionNameKey(partial.sire),
    damKey: auctionNameKey(partial.dam),
    foalingYear: partial.foalingYear,
    sex: partial.sex.toLowerCase(),
    color: partial.color ?? "",
    consignor: partial.consignor ?? "",
    catalogUrl: partial.catalogUrl,
    sourceUrl: partial.sourceUrl,
  };
}

export type IndexSample = { house: string; sales: number; inWindow: number; hips: number; note: string };

/** One public page per house. Hip rows are counted only when that page has a hip, sire, and dam table. */
export async function samplePublicIndexes(window: { from: number; to: number } = { from: 2016, to: 2026 }): Promise<IndexSample[]> {
  const out: IndexSample[] = [];
  const fasigIndex = await readPublic("https://www.fasigtipton.com/catalogues/2024");
  const fasig = fasigSales(fasigIndex, 2024);
  const sale = fasig.find((row) => /october/i.test(row.name)) ?? fasig[0];
  let fasigHips = 0;
  let fasigName = "";
  if (sale) {
    const page = await readPublic(sale.url);
    const meta = fasigSaleMeta(page);
    fasigName = meta?.name ?? sale.name;
    fasigHips = hipsFromTable(page, {
      house: "fasig",
      saleCode: (meta?.saleCode || sale.saleCode).slice(0, 40),
      saleName: fasigName,
      saleDate: meta?.saleDate ?? null,
      sourceUrl: sale.url,
      catalogFor: (hip) => `https://www.fasigtipton.com/catalogs/2024/1021/${hip}.pdf`,
    }).length;
  }
  out.push({
    house: "fasig",
    sales: fasig.length,
    inWindow: fasig.length,
    hips: fasigHips,
    note: fasigName ? `${fasigName} is on the 2024 index. The sale page has no hip table.` : "The 2024 index has no sale links.",
  });
  const keenelandIndex = await readPublic("https://www.keeneland.com/sales/all-sales/");
  const keeneland = keenelandSales(keenelandIndex);
  const inWindow = keeneland.filter((row) => row.year >= window.from && row.year <= window.to);
  out.push({
    house: "keeneland",
    sales: keeneland.length,
    inWindow: inWindow.length,
    hips: 0,
    note: "The public all-sales page lists upcoming sales. Hip rows are read when a catalog table is on the page.",
  });
  const obsIndex = await readPublic("https://obssales.com/");
  const obsHips = hipsFromTable(obsIndex, {
    house: "obs",
    saleCode: "home",
    saleName: "OBS",
    saleDate: null,
    sourceUrl: "https://obssales.com/",
    catalogFor: (hip) => `https://obscatalog.com/2026/147/${hip}.pdf`,
  }).length;
  out.push({
    house: "obs",
    sales: obsSales(obsIndex).length,
    inWindow: 0,
    hips: obsHips,
    note: "The OBS homepage does not list a hip table.",
  });
  return out;
}

export async function readPublic(url: string): Promise<string> {
  if (!catalogHostAllowed(url)) throw new Error("That catalog address is not one Stayblz will fetch.");
  const file = await catalogFetch(url);
  if (file.status !== 200) return "";
  const kind = file.contentType.toLowerCase();
  if (kind.includes("pdf") || file.body.subarray(0, 4).toString("latin1") === "%PDF") return "";
  return file.body.toString("utf8").slice(0, 1_500_000);
}

export function pdfFor(house: ListedHip["house"], saleCode: string, hip: string, year: number): string {
  if (house === "fasig") {
    const mmdd = saleCode.match(/(\d{4})$/)?.[1] ?? "0101";
    return fasigHipPdf(year, mmdd, hip);
  }
  if (house === "keeneland") return keenelandHipPdf(saleCode, hip);
  const [y, id] = saleCode.split("-");
  return obsHipPdf(Number(y) || year, id || saleCode, hip);
}

export { dateOf, yearOf, sexOf };
