/**
 * Which catalog page is this horse's own sale entry.
 * An exact sire, dam, and foal year is Found. The foal year has to be the horse's birth year.
 * A page that names a different horse, or a different foal year, is not a match.
 * When the same foal was sold again later, the yearling sale (the year after birth) is the one to show first.
 */
import { auctionNameKey } from "./facts";

export type MatchAsk = { name: string; sire: string; dam: string; year: number | null };

export type MatchPage = {
  name: string;
  sire: string;
  dam: string;
  foalingYear: number | null;
  saleYear: number | null;
};

/** found: this horse's own entry. later: the same foal in a sale after the yearling year. reject: someone else, or the wrong year. */
export type PageKind = "found" | "later" | "reject";

export type CatalogSourceLine = {
  company: string;
  sale: string;
  hip: string;
  officialCatalogUrl: string;
  /** The sale date when the book prints one, otherwise the day the page was fetched. */
  sourceDate: string;
  fetchedAt: string;
};

export function pageKind(ask: MatchAsk, page: MatchPage): PageKind {
  const askedName = auctionNameKey(ask.name);
  const pageName = auctionNameKey(page.name);
  if (askedName && pageName && askedName !== pageName) return "reject";
  if (ask.year != null && page.foalingYear != null && ask.year !== page.foalingYear) return "reject";
  const sireOk = !auctionNameKey(ask.sire) || auctionNameKey(page.sire) === auctionNameKey(ask.sire);
  const damOk = !auctionNameKey(ask.dam) || auctionNameKey(page.dam) === auctionNameKey(ask.dam);
  const askedParents = !!auctionNameKey(ask.sire) && !!auctionNameKey(ask.dam);
  if (askedParents && (!sireOk || !damOk)) return "reject";
  const named = !!askedName && pageName === askedName;
  const yearExact = ask.year != null && page.foalingYear === ask.year;
  if (named && sireOk && damOk && (ask.year == null || page.foalingYear == null || yearExact)) return "found";
  if (askedParents && sireOk && damOk && ask.year == null) return "later";
  // Same sire, dam, and foal year is this horse, including a later sale of that foal.
  if (askedParents && yearExact) return "found";
  return "reject";
}

/** Lower sorts first. A rejected page sorts last. */
export function ownRank(ask: MatchAsk, page: MatchPage): number {
  const kind = pageKind(ask, page);
  if (kind === "reject") return 100;
  const yearling = ask.year != null && page.saleYear === ask.year + 1 ? 0 : 2;
  const named = auctionNameKey(ask.name) && auctionNameKey(page.name) === auctionNameKey(ask.name) ? 0 : 1;
  return (kind === "found" ? 0 : 20) + yearling + named;
}

/** Sale year from a Fasig-style /catalogs/YYYY/ path, else from a sale date that is not just the foal year. */
export function saleYearOf(url: string, saleDate: string | null, foalingYear: number | null): number | null {
  const fromUrl = url.match(/\/catalogs\/((?:19|20)\d{2})\//)?.[1];
  if (fromUrl) return Number(fromUrl);
  if (saleDate && /^(?:19|20)\d{2}/.test(saleDate)) {
    const year = Number(saleDate.slice(0, 4));
    if (foalingYear == null || year !== foalingYear) return year;
  }
  return null;
}

export function catalogCompany(url: string, house = ""): string {
  const host = url.toLowerCase();
  const code = house.toLowerCase();
  if (host.includes("digital.fasigtipton") || (code === "fasig" && host.includes("digital"))) return "Fasig-Tipton Digital";
  if (host.includes("fasigtipton") || code === "fasig") return "Fasig-Tipton";
  if (host.includes("keeneland") || code === "keeneland") return "Keeneland";
  if (host.includes("obs") || code === "obs") return "OBS";
  if (host.includes("heritage") || code === "heritage") return "Heritage Place";
  if (host.includes("ruidoso") || host.includes("robinglenn") || code === "ruidoso" || code === "nmhb") return "Ruidoso";
  if (host.includes("losalamitos") || code === "losalamitos") return "Los Alamitos";
  return "Catalog";
}

export function sourceLine(input: {
  url: string;
  house?: string;
  sale: string;
  hip: string;
  saleDate?: string | null;
  fetchedAt?: string;
}): CatalogSourceLine {
  const fetchedAt = input.fetchedAt && !Number.isNaN(Date.parse(input.fetchedAt)) ? input.fetchedAt : "";
  const filed = input.saleDate?.trim() ?? "";
  const saleDate = /^\d{4}-\d{2}-\d{2}/.test(filed)
    ? filed.slice(0, 10)
    : /^(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+20\d{2}$/.test(filed) || /^20\d{2}$/.test(filed)
      ? filed
      : "";
  return {
    company: catalogCompany(input.url, input.house ?? ""),
    sale: input.sale,
    hip: input.hip,
    officialCatalogUrl: input.url.startsWith("https://") ? input.url : "",
    sourceDate: saleDate || (fetchedAt ? fetchedAt.slice(0, 10) : ""),
    fetchedAt,
  };
}
