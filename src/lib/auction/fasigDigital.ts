/**
 * Fasig-Tipton Digital sale catalog (public events/catalog JSON) and a printed Fasig book.
 * Fields come only from those pages. A missing name stays missing.
 */
import { auctionNameKey } from "./facts";

export type DigitalListing = {
  id: string;
  hip: string;
  name: string;
  sire: string;
  dam: string;
  coveringSire: string;
  /** Dam's sire, when the entry prints it. */
  sireOfDam: string;
  color: string;
  sex: string;
  foaled: string;
  year: number | null;
  price: string;
  buyer: string;
  seller: string;
  callout: string;
  entryUrl: string;
  imageUrl: string;
};

export type PrintedPage = {
  hip: string;
  sire: string;
  dam: string;
  year: number | null;
  foaling: string;
  color: string;
  sex: string;
  consignor: string;
  namedOnPage: boolean;
  name: string;
};

const COLOR: Record<string, string> = {
  CH: "Chestnut",
  B: "Bay",
  BL: "Black",
  GR: "Gray",
  "DK B/": "Dark bay or brown",
  "DK B": "Dark bay",
};
const SEX: Record<string, string> = { M: "mare", F: "filly", C: "colt", G: "gelding", H: "horse" };

export function digitalEventsFrom(body: string): { id: string; title: string }[] {
  const json = jsonFrom(body);
  const events = firstList(json?.events, json?.props?.events);
  return events
    .map((row) => ({ id: String(row?.id ?? ""), title: String(row?.title ?? "") }))
    .filter((row) => row.id && row.title);
}

/** One Fasig Digital entry page. Sire, dam, and foaling date live under `listing.meta`, not on the listing itself. */
export function digitalEntryFrom(body: string, origin = "https://digital.fasigtipton.com"): DigitalListing | null {
  const json = jsonFrom(body);
  const listing = (json?.props?.listing ?? json?.listing) as Record<string, unknown> | undefined;
  if (!listing || typeof listing !== "object" || Array.isArray(listing)) return null;
  const meta = listing.meta && typeof listing.meta === "object" && !Array.isArray(listing.meta) ? (listing.meta as Record<string, unknown>) : {};
  const id = clean(listing.id);
  const description = plainText(listing.description || meta.description);
  const row = listingFrom(
    {
      ...meta,
      ...listing,
      sire: listing.sire || meta.sire,
      dam: listing.dam || meta.dam,
      dob: listing.dob || meta.dob,
      color: listing.color || meta.color,
      sex: listing.sex || meta.sex,
      covering_sire: listing.covering_sire || meta.covering_sire || coveringFrom(description),
      sire_of_dam: listing.sire_of_dam || meta.sire_of_dam,
      winner_name: listing.winner_name || listing.public_winner_display_name,
      seller_name: listing.seller_name || meta.seller_name,
      callout: description,
      url: listing.url || (id ? `/sales/entry/${id}` : ""),
    },
    origin,
  );
  return row;
}

export function digitalListingsFrom(body: string, origin = "https://digital.fasigtipton.com"): DigitalListing[] {
  const json = jsonFrom(body);
  const rows = firstList(json?.listings?.data, json?.listings, json?.props?.listings?.data, json?.props?.listings);
  return rows.map((row) => listingFrom(row, origin)).filter((row): row is DigitalListing => !!row);
}

export function printedPagesFrom(text: string): PrintedPage[] {
  const pages: PrintedPage[] = [];
  const chunks = text.split(/(?=Hip No\.?)/i).filter((chunk) => /Hip No/i.test(chunk));
  for (const chunk of chunks) {
    const page = printedPage(chunk);
    if (page) pages.push(page);
  }
  if (!pages.length) {
    const page = printedPage(text);
    if (page) pages.push(page);
  }
  return pages;
}

export function saleCodeFromOctoberPage(body: string): string {
  const start = body.match(/sale_start_date"\s*:\s*"(\d{2})-(\d{2})-\d{4}"/);
  return start ? `${start[1]}${start[2]}` : "";
}

function listingFrom(row: Record<string, unknown>, origin: string): DigitalListing | null {
  const name = clean(row.title);
  const hip = clean(row.lot_number);
  const sire = clean(row.sire);
  const dam = clean(row.dam);
  if (!name || !hip || !sire || !dam) return null;
  const foaled = clean(row.dob);
  const year = foaled ? Number(foaled.slice(0, 4)) : null;
  const path = clean(row.url);
  const entryUrl = path.startsWith("http") ? path : `${origin}${path.startsWith("/") ? "" : "/"}${path}`;
  const sexCode = clean(row.sex).toUpperCase();
  const colorCode = clean(row.color).toUpperCase();
  return {
    id: clean(row.id),
    hip,
    name,
    sire,
    dam,
    coveringSire: clean(row.covering_sire),
    sireOfDam: clean(row.sire_of_dam),
    color: COLOR[colorCode] ?? (colorCode ? colorCode : ""),
    sex: SEX[sexCode] ?? "",
    foaled,
    year: Number.isInteger(year) ? year : null,
    price: money(row.sold_price),
    buyer: clean(row.winner_name),
    seller: clean(row.seller_name),
    callout: clean(row.callout),
    entryUrl,
    imageUrl: httpsOnly(row.hero),
  };
}

function printedPage(chunk: string): PrintedPage | null {
  const flat = chunk.replace(/[ \t]+/g, " ");
  const hip = flat.match(/Hip No\.?\s*(?:Barn[^\n]*\n)?\s*(\d{1,5})/i)?.[1] ?? "";
  const sire = flat.match(/\bBy\s+([A-Z][A-Za-z'’ .-]+?)\s+\(\d{4}\)/)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const dam = flat.match(/\b1st dam\s+([A-Z][A-Z'’ .-]+?)\s*,\s*by\b/)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  if (!hip || !sire || !dam) return null;
  const dated = flat.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})\b/);
  const foaling = dated ? `${dated[1]} ${dated[2]}, ${dated[3]}` : "";
  const year = dated ? Number(dated[3]) : null;
  const title = flat.match(/\b(Dark Bay or Brown|Dark Bay\/Br\.|Bay|Chestnut|Gray|Grey|Black|Brown)\s+(Colt|Filly|Mare|Gelding|Horse)\b/i);
  const named = flat.match(/\bConsigned by[^\n]*\n\s*([A-Z][A-Za-z'’ .-]{2,40})\n/);
  const consignor = flat.match(/Consigned by\s+([^\n]+)/i)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  const name = named?.[1]?.trim() ?? "";
  const looksLikeTitle = /colt|filly|mare|gelding|bay|chestnut|gray|brown/i.test(name);
  return {
    hip,
    sire: titleCase(sire),
    dam: titleCase(dam),
    year,
    foaling,
    color: title?.[1]?.replace(/\s+/g, " ") ?? "",
    sex: (title?.[2] ?? "").toLowerCase(),
    consignor: consignor.slice(0, 160),
    namedOnPage: !!name && !looksLikeTitle,
    name: name && !looksLikeTitle ? name : "",
  };
}

function jsonFrom(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const attr = body.match(/data-page="([^"]+)"/);
  if (!attr) return null;
  try {
    return JSON.parse(attr[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  } catch {
    return null;
  }
}

/** The first list that actually has rows. An empty list is not a hit, so a nested Inertia `props.events` is still read. */
function firstList(...values: unknown[]): Record<string, unknown>[] {
  for (const value of values) {
    if (!Array.isArray(value)) continue;
    const rows = value.filter((row) => row && typeof row === "object") as Record<string, unknown>[];
    if (rows.length) return rows;
  }
  return [];
}

function clean(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function httpsOnly(value: unknown): string {
  const url = clean(value);
  return url.startsWith("https://") ? url : "";
}

function money(value: unknown): string {
  const raw = clean(value).replace(/,/g, "");
  if (!raw) return "";
  const amount = Number(raw);
  if (!Number.isFinite(amount)) return "";
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function plainText(value: unknown): string {
  let text = clean(value);
  for (let pass = 0; pass < 2; pass++) {
    const next = text
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&nbsp;/g, " ");
    if (next === text) break;
    text = next;
  }
  return text
    .replace(/<li[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** "In foal early to promising young sire Rock Your World." */
function coveringFrom(text: string): string {
  const match = text.match(/in foal\b.{0,80}?\bto\s+(?:promising young sire\s+)?([A-Za-z][A-Za-z'’ .-]{1,40})/i);
  return match?.[1]?.replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim() ?? "";
}

function titleCase(value: string): string {
  return value
    .toLowerCase()
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
    .replace(/\bOf\b/g, "of");
}

export function listingMatches(
  row: DigitalListing,
  ask: { name: string; sire: string; dam: string; year: number | null },
): "exact" | "parents" | null {
  const name = auctionNameKey(ask.name);
  const sire = auctionNameKey(ask.sire);
  const dam = auctionNameKey(ask.dam);
  const sameName = !!name && auctionNameKey(row.name) === name;
  const sameSire = !!sire && auctionNameKey(row.sire) === sire;
  const sameDam = !!dam && auctionNameKey(row.dam) === dam;
  const yearOk = ask.year == null || row.year == null || ask.year === row.year;
  if (sameName && (!sire || sameSire) && (!dam || sameDam) && yearOk) return "exact";
  if (sameSire && sameDam && yearOk) return "parents";
  return null;
}
