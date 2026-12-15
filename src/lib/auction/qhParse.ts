/**
 * Quarter Horse catalog pages from public sale books.
 * Speed index (SI) and ROM stay as printed. Sale price, buyer, and consignor are not part of the page.
 */
import { auctionNameKey } from "./facts";
import type { QhHouse } from "./qhHouses";

const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";
const COLORS = "Dark Bay or Brown|Dark Bay|Bay Roan|Blue Roan|Red Roan|Red Dun|Bay|Chestnut|Gray|Grey|Roan|Black|Brown|Sorrel|Palomino|Buckskin|Dun|Grullo|Grulla|Cremello|Perlino|White";
const SEXES = "Filly|Colt|Mare|Gelding|Horse|Ridgling|Stallion";

export type QhEntry = {
  breed: "QH";
  house: QhHouse;
  saleCode: string;
  saleName: string;
  saleYear: number;
  saleDate: string | null;
  hip: string;
  page: number | null;
  name: string;
  namedOnPage: boolean;
  sire: string;
  dam: string;
  damsire: string;
  sex: string;
  color: string;
  foalingYear: number | null;
  consignor: string;
  sourceUrl: string;
  fetchedAt: string;
  text: string;
};

export type QhSaleRow = {
  sale: string;
  hip: string;
  date: string;
  price: string;
  buyer: string;
  consignor: string;
  sourceUrl: string;
  fetchedAt: string;
};

/** Drop a trailing speed index so "Sumokin SI 103" and "Sumokin" are the same horse. */
export function qhNameKey(name: string): string {
  return auctionNameKey(String(name ?? "").replace(/\s+si\s+\d{2,3}\s*$/i, ""));
}

export function loginOnlyCatalog(url: string, status: number, body: string): boolean {
  if (status === 401 || status === 403) return true;
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    return true;
  }
  if (/robinglenn\.com$/i.test(new URL(url).hostname) && /\/account\//i.test(pathname) && !/salepreview|salepdf/i.test(pathname)) return true;
  const sample = body.slice(0, 2500).toLowerCase();
  if (sample.includes("sgcaptcha") || sample.includes("cf-challenge") || sample.includes("just a moment")) return true;
  if (/type="password"|name="password"|sign in to (view|continue)|log in to view/.test(sample) && !sample.includes("1st dam")) return true;
  return false;
}

/** One hip page from a QData-style book. Thoroughbred pages in a mixed book are left out. */
export function parseQhPage(text: string): Omit<QhEntry, "breed" | "house" | "saleCode" | "saleName" | "saleYear" | "saleDate" | "sourceUrl" | "fetchedAt"> | null {
  const raw = text.replace(/\u0000/g, "").replace(/\f/g, "").trim();
  if (!/\b1st dam\b/i.test(raw) || !/\bBy\s+[A-Z]/.test(raw)) return null;
  // The sire paragraph starts its own line. A horse called "BP CK By Design" doesn't start one.
  const line = raw.search(/^[ \t]*By\s+[A-Z].*\(\d{4}\)/m);
  const byAt = line >= 0 ? line : raw.search(/\bBy\s+[A-Z]/);
  const header = raw.slice(0, byAt);
  if (new RegExp(`\\b(?:${SEXES})\\s+TB\\b`, "i").test(header)) return null;
  if (/\bThoroughbred\b/.test(header) && !/\bSI\s+\d{2,3}\b/.test(header)) return null;
  const title = titleLine(header);
  const hip = title?.hip ?? header.match(/\b(\d{1,4})\b/)?.[1] ?? "";
  if (!hip) return null;
  const dated = header.match(new RegExp(`\\b(${MONTHS})\\s+(\\d{1,2}),\\s+(\\d{4})\\s+(?:(${COLORS})\\s+)?(${SEXES})\\b`, "i"));
  // An older horse's page prints only the year: "2022 Sorrel Mare".
  const yearOnly = dated ? null : header.match(new RegExp(`\\b((?:19|20)\\d{2})\\s+(${COLORS})\\s+(${SEXES})\\b`, "i"));
  const name = title?.name || horseName(header, dated?.[0] ?? "");
  if (!name || /\bTB$/i.test(name)) return null;
  const by = raw.slice(byAt).match(/\bBy\s+(.+?)\s+\((\d{4})\)/);
  const damLine = raw.match(/\b1st dam\s+([^,\n]+),\s+by\s+([^.\n]{2,80})/i);
  const sire = (by?.[1] ?? "").replace(/\s+/g, " ").trim();
  const dam = (damLine?.[1] ?? "").replace(/\s+/g, " ").trim();
  if (!sire || !dam) return null;
  const page = raw.match(/\bPAGE\s+(\d{1,4})\b/)?.[1];
  const consignor = header.match(/Consigned by\s+(.+?)\s+Hip No\./i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const pending = /^(pending|name pending|unnamed)\b/i.test(name);
  return {
    hip,
    page: page ? Number(page) : null,
    name: name.replace(/\s+/g, " ").trim(),
    namedOnPage: !pending,
    sire,
    dam,
    damsire: (damLine?.[2] ?? "").replace(/\s+/g, " ").trim(),
    sex: (dated?.[5] ?? yearOnly?.[3] ?? "").toLowerCase(),
    color: (dated?.[4] ?? yearOnly?.[2] ?? "").replace(/\s+/g, " ").trim(),
    foalingYear: dated ? Number(dated[3]) : yearOnly ? Number(yearOnly[1]) : null,
    consignor: consignor.slice(0, 160),
    text: raw,
  };
}

/** The page's title: the horse's name with the hip number on both sides of it. Its own speed index is not part of the name. */
function titleLine(header: string): { hip: string; name: string } | null {
  for (const line of header.split(/\n/)) {
    const found = line.match(/^\s*(\d{1,4})\s+(\S.*?)\s+\1\s*$/);
    if (!found) continue;
    const name = found[2]!.replace(/\s+/g, " ").replace(/\s+SI(?:\s+\d{2,3})?$/i, "").trim();
    if (/^[A-Za-z0-9][A-Za-z0-9' .’&-]{1,60}$/.test(name) && !/hip no|consigned/i.test(name)) return { hip: found[1]!, name };
  }
  return null;
}

function horseName(header: string, dateLine: string): string {
  const chunk = dateLine ? header.split(dateLine)[0] ?? header : header;
  const lines = chunk.split(/\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const mid = lines[i]!.replace(/^\d{1,4}\s+/, "").replace(/\s+\d{1,4}$/, "").replace(/\s+/g, " ").trim();
    if (!mid || /^\d{1,4}$/.test(mid) || /hip no|consigned|page\b/i.test(mid)) continue;
    if (/^[A-Za-z0-9][A-Za-z0-9' .’-]{1,60}$/.test(mid) && !mid.includes("{")) return mid;
  }
  return "";
}

export function hipsFromQhBook(
  book: string,
  meta: { house: QhHouse; saleCode: string; saleName: string; saleYear: number; saleDate: string | null; sourceUrl: string; fetchedAt: string; minHip?: number },
): QhEntry[] {
  const pages = book.split(/\f/).map((page) => page.trim()).filter(Boolean);
  const chunks = pages.length > 1 ? pages : book.split(/(?=Hip No\.)/i);
  const byHip = new Map<string, QhEntry>();
  for (const chunk of chunks) {
    const parsed = parseQhPage(chunk);
    if (!parsed || (meta.minHip != null && Number(parsed.hip) < meta.minHip)) continue;
    const entry: QhEntry = { breed: "QH", ...meta, ...parsed };
    const prev = byHip.get(parsed.hip);
    if (!prev || parsed.text.length > prev.text.length) byHip.set(parsed.hip, entry);
  }
  return [...byHip.values()].sort((a, b) => Number(a.hip) - Number(b.hip));
}

/**
 * A results sheet. Price, buyer, and consignor stay here. The breeding column is not used:
 * the catalog page is the source for sire and dam.
 */
export function salesFromQhResults(text: string, meta: { sale: string; sourceUrl: string; fetchedAt: string }): QhSaleRow[] {
  const out: QhSaleRow[] = [];
  for (const line of text.split(/\n/)) {
    const match = line.match(/^\s*(\d{1,4})\s{2,}([A-Z0-9][A-Z0-9 /'.-]{1,40}?)\s{2,}([0-9,]{1,12})\s{2,}(.+?)\s{2,}(?:[A-Z]{2,5}\s+)?(\d{1,2}\/\d{1,2}\/\d{2,4})\s+([CFGMRHS])\b/);
    if (!match) continue;
    const priceNum = match[3]!.replace(/,/g, "");
    const buyer = match[4]!.replace(/\s+/g, " ").trim();
    const withdrawn = buyer.toLowerCase() === "withdrawn" || priceNum === "0";
    out.push({
      sale: meta.sale,
      hip: match[1]!,
      date: match[5]!,
      price: withdrawn ? "" : `$${Number(priceNum).toLocaleString("en-US")}`,
      buyer: withdrawn ? "" : buyer.slice(0, 80),
      consignor: "",
      sourceUrl: meta.sourceUrl,
      fetchedAt: meta.fetchedAt,
    });
  }
  return out;
}
