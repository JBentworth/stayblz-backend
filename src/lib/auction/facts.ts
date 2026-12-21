/**
 * Shared facts for the auction archive: name keys, breed (TB and QH never mix), dates, money,
 * and the match score. Nothing here talks to the network or the database.
 */

export const AUCTION_BREEDS = ["TB", "QH"] as const;
export type AuctionBreed = (typeof AUCTION_BREEDS)[number];
export const SALE_STATUSES = ["sold", "rna", "out", "private_sale"] as const;
export type SaleStatus = (typeof SALE_STATUSES)[number];
export const MATCH_METHODS = ["aqha", "name_year", "sire_dam_year"] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function isSpace(ch: string) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isLetter(ch: string) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isAlphaNum(ch: string) {
  return isLetter(ch) || (ch >= "0" && ch <= "9");
}

/** Drop a trailing country suffix such as " (IRE)". Linear in the name length. */
function stripCountrySuffix(name: string) {
  let end = name.length;
  while (end > 0 && isSpace(name[end - 1]!)) end--;
  if (end === 0 || name[end - 1] !== ")") return name;
  let i = end - 2;
  let letters = 0;
  while (i >= 0 && isLetter(name[i]!)) {
    letters++;
    i--;
  }
  if (letters < 2 || letters > 3 || i < 0 || name[i] !== "(") return name;
  while (i > 0 && isSpace(name[i - 1]!)) i--;
  return name.slice(0, i);
}

function foldNameKey(name: string, dropMarks: boolean) {
  let out = "";
  let pendingSpace = false;
  for (const ch of name) {
    if (dropMarks && (ch === "'" || ch === "’" || ch === ".")) continue;
    if (isAlphaNum(ch)) {
      if (pendingSpace && out) out += " ";
      pendingSpace = false;
      out += ch.toLowerCase();
    } else {
      pendingSpace = true;
    }
  }
  return out;
}

/** Lower case, country suffix like "(IRE)" removed, punctuation removed. "A.P. Indy" and "AP Indy" meet. */
export function auctionNameKey(name: unknown): string {
  if (typeof name !== "string") return "";
  return foldNameKey(stripCountrySuffix(name), true);
}

type ListedRow = { sire: string; dam: string; registered_name?: string | null; foaling_year?: number | null };
const NAME_YEAR = /^(.+), ((?:19|20)\d{2})(?: ?([^\d\s].*))?$/;

/**
 * Keeneland's mixed sales list "Name, year", sire, and dam. An older read of those books saved "Name, year" as the sire
 * and the sire as the dam (the dam was lost), or ran the name and the sire together.
 * This puts such a row the right way round. Any other row comes back untouched.
 */
export function listedHorse<T extends ListedRow>(row: T): T {
  const found = row.sire.match(NAME_YEAR);
  if (!found) return row;
  const name = /^unnamed$/i.test(found[1]!) ? "" : found[1]!;
  return {
    ...row,
    registered_name: row.registered_name?.trim() || name,
    foaling_year: row.foaling_year ?? Number(found[2]),
    sire: found[3] ?? row.dam,
    dam: found[3] ? row.dam : "",
  };
}

/** A name, else "Sire – Dam, 2022". A foal whose dam isn't known is never titled as if the sire were its name. */
export function listedTitle(row: ListedRow): string {
  if (row.registered_name?.trim()) return row.registered_name.trim();
  if (!row.dam) return row.sire ? `Unnamed, by ${row.sire}` : "";
  return `${[row.sire, row.dam].filter(Boolean).join(" – ")}${row.foaling_year ? `, ${row.foaling_year}` : ""}`;
}

/** AQHA numbers compared with spaces and dashes removed. Empty stays empty. */
export function registrationKey(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 40);
}

/** thoroughbred / quarter_horse / "Quarter Horse" / TB / QH. Anything else, including harness, is null. */
export function auctionBreed(value: unknown): AuctionBreed | null {
  const v = String(value ?? "").trim().toLowerCase().replace(/[^a-z]/g, "");
  if (v === "tb" || v === "thoroughbred") return "TB";
  if (v === "qh" || v === "quarterhorse" || v === "aqha") return "QH";
  return null;
}

export function profileBreedColumn(breed: AuctionBreed): "thoroughbred" | "quarter_horse" {
  return breed === "TB" ? "thoroughbred" : "quarter_horse";
}

export function tidyName(value: string): string {
  const text = value.replace(/\s+/g, " ").trim().replace(/[.,;]+$/g, "");
  if (!text || text !== text.toUpperCase() || !/[A-Z]/.test(text)) return text.slice(0, 80);
  return text
    .toLowerCase()
    .replace(/\b([a-z])/g, (letter) => letter.toUpperCase())
    .slice(0, 80);
}

export function clip(value: string, max: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** A calendar day, or an Excel serial (foaling dates and out dates, not prices). */
export function parseDate(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (/^\d{5}$/.test(text)) {
    const serial = Number(text);
    if (serial >= 29000 && serial <= 73415) {
      return new Date(Date.UTC(1899, 11, 30) + serial * 86400000).toISOString().slice(0, 10);
    }
  }
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return validDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (us) {
    const year = us[3]!.length === 2 ? (Number(us[3]) > 50 ? 1900 + Number(us[3]) : 2000 + Number(us[3])) : Number(us[3]);
    return validDay(year, Number(us[1]), Number(us[2]));
  }
  const long = text.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s*(\d{4})$/i);
  if (long) return validDay(Number(long[3]), MONTHS.indexOf(long[1]!.toLowerCase()) + 1, Number(long[2]));
  return null;
}

function validDay(year: number, month: number, day: number): string | null {
  if (year < 1980 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const check = new Date(`${iso}T00:00:00Z`);
  return check.toISOString().slice(0, 10) === iso ? iso : null;
}

export function yearOf(date: string | null): number | null {
  if (!date) return null;
  const year = Number(date.slice(0, 4));
  return year >= 1980 && year <= 2100 ? year : null;
}

export function parseMoney(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return money(value);
  const text = String(value ?? "").replace(/[$,\s]/g, "");
  if (!text || text === "-" || !/^\d+(\.\d+)?$/.test(text)) return null;
  return money(Number(text));
}

function money(n: number): number | null {
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000_000) return null;
  return Math.round(n * 100) / 100;
}

/**
 * OBS puts a sale in two shapes: a buyer and a price, or "Not Sold" in the price column with the
 * final bid in the buyer column, or "Withdrawn" / "Out". PS marks a private sale.
 */
export function interpretResult(input: { buyer?: string; price?: string; ps?: string; status?: string }): {
  status: SaleStatus | null;
  price: number | null;
  buyer: string;
} {
  const buyer = clip(input.buyer ?? "", 160);
  const priceText = clip(input.price ?? "", 40);
  const statusText = clip(input.status ?? "", 40).toLowerCase();
  const ps = clip(input.ps ?? "", 20).toLowerCase();
  const privateSale = ps === "ps" || ps === "y" || ps === "yes" || ps === "1" || ps === "private";
  if (priceText.toLowerCase() === "out" || buyer.toLowerCase() === "withdrawn" || statusText === "out" || statusText === "withdrawn")
    return { status: "out", price: parseMoney(priceText), buyer: buyer.toLowerCase() === "withdrawn" ? "" : buyer };
  if (priceText.toLowerCase() === "not sold" || statusText === "rna" || statusText === "not sold" || statusText === "r.n.a.") {
    const bid = parseMoney(buyer);
    return { status: "rna", price: bid ?? parseMoney(priceText), buyer: bid != null ? "" : buyer };
  }
  const price = parseMoney(priceText);
  if (privateSale && (price != null || buyer)) return { status: "private_sale", price, buyer };
  if (price != null) return { status: privateSale ? "private_sale" : "sold", price, buyer };
  if (statusText === "sold" || statusText === "s") return { status: "sold", price: null, buyer };
  if (statusText === "private" || statusText === "private sale") return { status: "private_sale", price: null, buyer };
  return { status: null, price: null, buyer };
}

const PRIVATE_NET = /^(localhost|.*\.localhost|.*\.local)$/i;

/** Equibase is never fetched. Link-local and private addresses are never fetched. */
export function blockedCatalogHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || PRIVATE_NET.test(host)) return true;
  if (host === "equibase.com" || host.endsWith(".equibase.com")) return true;
  if (host === "equineline.com" || host.endsWith(".equineline.com")) return true;
  if (host === "0.0.0.0" || host === "::1" || host === "[::1]") return true;
  const ip = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!ip) return false;
  const a = Number(ip[1]);
  const b = Number(ip[2]);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function httpsHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (blockedCatalogHost(parsed.hostname)) return null;
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function hostAllowed(url: string, roots: string[]): boolean {
  const host = httpsHost(url);
  if (!host) return false;
  return roots.some((root) => host === root || host.endsWith(`.${root}`));
}

const VIDEO_HOSTS = new Set(["youtube.com", "youtu.be", "vimeo.com", "player.vimeo.com"]);

export function isVideoUrl(url: string): boolean {
  const host = httpsHost(url);
  if (!host) return false;
  if (VIDEO_HOSTS.has(host) || host.endsWith(".youtube.com")) return true;
  return /\.(mp4|webm|mov)(\?|$)/i.test(url);
}

export type MatchSide = {
  id: string;
  breed: AuctionBreed;
  nameKey: string;
  year: number | null;
  sireKey: string;
  damKey: string;
  registrationKey: string;
};

export type ScoredMatch = { id: string; score: number; method: MatchMethod };

/**
 * One candidate. Breed is already required to be equal by the caller; a mismatch scores nothing.
 * AQHA number (QH only) is 1. Name + foaling year is at least 0.96. An unnamed hip with the same
 * sire, dam, and foaling year is 0.96, so the later registered name can attach when it is the only one.
 * A named hip that only shares sire and dam is 0.90 and waits for a person.
 */
export function matchScore(hip: MatchSide, subject: MatchSide): ScoredMatch | null {
  if (hip.breed !== subject.breed) return null;
  if (hip.breed === "QH" && hip.registrationKey.length >= 5 && hip.registrationKey === subject.registrationKey) {
    const yearsDisagree = hip.year != null && subject.year != null && hip.year !== subject.year;
    return { id: subject.id, score: yearsDisagree ? 0.94 : 1, method: "aqha" };
  }
  if (hip.year == null || subject.year == null || hip.year !== subject.year) return null;
  const name = hip.nameKey.length >= 3 && hip.nameKey === subject.nameKey;
  const sire = hip.sireKey.length >= 3 && hip.sireKey === subject.sireKey;
  const dam = hip.damKey.length >= 3 && hip.damKey === subject.damKey;
  if (name && sire && dam) return { id: subject.id, score: 0.99, method: "name_year" };
  if (name && (sire || dam)) return { id: subject.id, score: 0.97, method: "name_year" };
  if (name) return { id: subject.id, score: 0.96, method: "name_year" };
  if (sire && dam && !hip.nameKey) return { id: subject.id, score: 0.96, method: "sire_dam_year" };
  if (sire && dam) return { id: subject.id, score: 0.9, method: "sire_dam_year" };
  return null;
}

/** Confirm only when one candidate is alone at 0.95 or above. Everyone at 0.90 or above is kept for review. */
export function decideMatches(scored: ScoredMatch[]): { id: string; score: number; method: MatchMethod; confirmed: boolean }[] {
  const best = new Map<string, ScoredMatch>();
  for (const row of scored) {
    const have = best.get(row.id);
    if (!have || row.score > have.score) best.set(row.id, row);
  }
  const rows = [...best.values()].filter((row) => row.score >= 0.9);
  const strong = rows.filter((row) => row.score >= 0.95);
  const confirmId = strong.length === 1 ? strong[0]!.id : null;
  return rows
    .sort((a, b) => b.score - a.score)
    .map((row) => ({ ...row, confirmed: row.id === confirmId }));
}
