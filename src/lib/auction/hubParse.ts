/**
 * Sale facts from a company's public sales page: name, dates, place, live or digital, a catalog link,
 * and a hip count when the page states one. News paragraphs and photo captions are not kept.
 */
import type { AuctionBreed } from "./facts";

export type HubStatus = "upcoming" | "catalog_posted" | "bidding_open" | "in_progress" | "results";
export type HubFormat = "live" | "digital" | "mixed";

export type HubSaleDraft = {
  company: string;
  name: string;
  breed: AuctionBreed;
  startDate: string | null;
  endDate: string | null;
  sessions: string;
  location: string;
  format: HubFormat;
  catalogUrl: string;
  hipCount: number | null;
  status: HubStatus;
  sourceUrl: string;
};

export type HubHipDraft = {
  hip: string;
  horseName: string;
  sex: string;
  year: number | null;
  sire: string;
  dam: string;
  consignor: string;
  linkUrl: string;
};

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

export function htmlText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, "-")
    .replace(/&#039;|&apos;|&#8217;/gi, "'")
    .replace(/&amp;|&#038;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function iso(year: number, month: number, day: number): string | null {
  if (year < 1980 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value ? value : null;
}

function monthOf(word: string): number {
  return MONTHS[word.toLowerCase().replace(/\./g, "")] ?? 0;
}

/** "Jan. 11 - 12, 2027" or "January 14, 15 & 16, 2027" or "August 15, 2026". */
export function parseRange(text: string, yearHint?: number): { start: string; end: string; sessions: string } | null {
  const months = "Jan\\.?|January|Feb\\.?|February|Mar\\.?|March|Apr\\.?|April|May|Jun\\.?|June|Jul\\.?|July|Aug\\.?|August|Sep\\.?|Sept\\.?|September|Oct\\.?|October|Nov\\.?|November|Dec\\.?|December";
  const cross = text.match(new RegExp(`(${months})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*-\\s*(?:(?:${months})\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(20\\d{2})`, "i"));
  if (cross) {
    const year = Number(cross[4]);
    const month = monthOf(cross[1]!);
    const start = iso(year, month, Number(cross[2]));
    const end = iso(year, month, Number(cross[3]));
    const span = Number(cross[3]) - Number(cross[2]) + 1;
    if (start && end) return { start, end: end < start ? start : end, sessions: span > 1 ? `${span} sessions` : "1 session" };
  }
  const match = text.match(new RegExp(`(${months})\\s+(\\d{1,2})((?:\\s*(?:-|–|&|,)\\s*\\d{1,2}(?!\\d))*)\\s*,?\\s*(20\\d{2})?`, "i"));
  if (!match) return null;
  const year = match[4] ? Number(match[4]) : yearHint;
  if (!year) return null;
  const month = monthOf(match[1]!);
  const days = [Number(match[2]), ...(match[3] ?? "").match(/\d{1,2}/g)?.map(Number) ?? []].filter((day) => day >= 1 && day <= 31);
  if (!days.length) return null;
  const start = iso(year, month, days[0]!);
  const end = iso(year, month, days[days.length - 1]!);
  if (!start || !end) return null;
  return { start, end: end < start ? start : end, sessions: days.length > 1 ? `${days.length} sessions` : "1 session" };
}

export function saleStatus(input: { start: string | null; end: string | null; catalog: boolean; bidding: boolean; today: string }): HubStatus {
  const end = input.end ?? input.start;
  if (end && end < input.today) return "results";
  if (input.start && input.start <= input.today && (!end || end >= input.today)) return "in_progress";
  if (input.bidding) return "bidding_open";
  if (input.catalog) return "catalog_posted";
  return "upcoming";
}

function formatOf(text: string): HubFormat {
  const online = /online|digital/i.test(text);
  const live = /in person|live/i.test(text);
  if (online && live) return "mixed";
  if (online) return "digital";
  return "live";
}

function pushSale(out: HubSaleDraft[], sale: HubSaleDraft) {
  const key = `${sale.company}|${sale.name.toLowerCase()}|${sale.startDate}`;
  if (out.some((row) => `${row.company}|${row.name.toLowerCase()}|${row.startDate}` === key)) return;
  out.push(sale);
}

export function parseKeeneland(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const out: HubSaleDraft[] = [];
  const pattern = /(In Person|Online)\s+((?:January|September|November|Championship)[^.]{0,80}?Sale)\s+((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+\d{1,2}(?:\s*-\s*\d{1,2})?,?\s*20\d{2})/gi;
  for (const match of text.matchAll(pattern)) {
    const range = parseRange(match[3]!);
    if (!range) continue;
    const catalog = /catalog/i.test(html) ? "https://www.keeneland.com/sales/" : "";
    pushSale(out, {
      company: "keeneland",
      name: match[2]!.replace(/\s+/g, " ").trim(),
      breed: "TB",
      startDate: range.start,
      endDate: range.end,
      sessions: range.sessions,
      location: "",
      format: /online/i.test(match[1]!) ? "digital" : "live",
      catalogUrl: catalog,
      hipCount: null,
      status: saleStatus({ start: range.start, end: range.end, catalog: /Online Catalog/i.test(html), bidding: false, today }),
      sourceUrl: "https://www.keeneland.com/sales/",
    });
  }
  return out;
}

export function parseObs(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const out: HubSaleDraft[] = [];
  const pattern = /(20\d{2}\s+(?:Winter Mixed|March Two-Year-Olds in Training|Spring Two-Year-Olds in Training|June Two-Year-Olds and Horses of Racing Age|October Yearling) Sale)\s+([^.]{0,48})/gi;
  for (const match of text.matchAll(pattern)) {
    const range = parseRange(match[2]!.replace(/(st|nd|rd|th)/gi, ""));
    if (!range) continue;
    const window = text.slice(Math.max(0, match.index! - 40), match.index! + match[0].length + 80);
    const count = window.match(/\b(\d{2,5})\s+horses\b/i);
    pushSale(out, {
      company: "obs",
      name: match[1]!.replace(/\s+/g, " ").trim(),
      breed: "TB",
      startDate: range.start,
      endDate: range.end,
      sessions: range.sessions,
      location: "Ocala, FL",
      format: /obsonline/i.test(window) && /under tack|at \d/i.test(window) ? "mixed" : "live",
      catalogUrl: "https://obscatalog.com/",
      hipCount: count ? Number(count[1]) : null,
      status: saleStatus({ start: range.start, end: range.end, catalog: /catalog/i.test(window), bidding: /bidding/i.test(window), today }),
      sourceUrl: "https://obssales.com/sales-calendar/",
    });
  }
  return out;
}

export function parseFasig(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const out: HubSaleDraft[] = [];
  const pageYear = text.match(/\b(20\d{2})\b/)?.[1];
  const digital = /((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\.?\s+\d{1,2}\s*-\s*\d{1,2})\s+Online\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+Digital Sale)/gi;
  for (const match of text.matchAll(digital)) {
    const year = match[0].match(/20\d{2}/)?.[0] ?? pageYear;
    const range = parseRange(`${match[1]}, ${year ?? ""}`.trim());
    if (!range) continue;
    pushSale(out, baseFasig(match[2]!, range, "digital", "", today, /bidding open/i.test(text)));
  }
  const named = /([A-Z][^.]{0,60}?Sale),\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:\s*-\s*\d{1,2})?,\s*20\d{2})/g;
  for (const match of text.matchAll(named)) {
    if (/digital sale/i.test(match[1]!)) continue;
    const range = parseRange(match[2]!);
    if (!range) continue;
    const name = match[1]!.match(/((?:Kentucky|Saratoga|New York|Midlantic|The)\s+[A-Za-z' ]{2,40}Sale)\s*$/i)?.[1];
    if (!name || /deadline|print|view|close/i.test(name)) continue;
    const place = /Saratoga/i.test(name) ? "Saratoga Springs, New York" : /Kentucky|July Sale|November Sale/i.test(name) ? "Lexington, Kentucky" : /Midlantic|Timonium/i.test(match[1]!) ? "Timonium, Maryland" : "";
    pushSale(out, baseFasig(name.replace(/\s+/g, " ").trim(), range, "live", place, today, false));
  }
  const next = text.match(/Next Event\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+[A-Za-z ]+Sale)\s+((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\s*-\s*\d{1,2},\s*20\d{2})/i);
  if (next) {
    const range = parseRange(next[2]!);
    if (range) pushSale(out, baseFasig(next[1]!, range, /digital/i.test(next[1]!) ? "digital" : "live", "", today, /bidding open/i.test(text)));
  }
  return out.filter((sale) => !/the |has developed|premier|atmosphere/i.test(sale.name));
}

function baseFasig(name: string, range: { start: string; end: string; sessions: string }, format: HubFormat, location: string, today: string, bidding: boolean): HubSaleDraft {
  return {
    company: "fasig-tipton",
    name: name.replace(/\s+/g, " ").trim(),
    breed: "TB",
    startDate: range.start,
    endDate: range.end,
    sessions: range.sessions,
    location,
    format,
    catalogUrl: "https://www.fasigtipton.com/catalogues/2026",
    hipCount: null,
    status: saleStatus({ start: range.start, end: range.end, catalog: true, bidding, today }),
    sourceUrl: "https://www.fasigtipton.com/calendar/2027",
  };
}

export function parseHeritage(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const out: HubSaleDraft[] = [];
  const pattern = /(Champions of the Future Online Sale|Winter Mixed Sale|Summer Mixed Online Sale|Quarter Horse Yearling Sale|Fall Mixed Sale)\s+([^!]{0,80})/gi;
  for (const match of text.matchAll(pattern)) {
    const range = parseRange(match[2]!);
    if (!range) continue;
    const online = /online/i.test(match[1]!);
    pushSale(out, {
      company: "heritage-place",
      name: match[1]!.replace(/\s+/g, " ").trim(),
      breed: "QH",
      startDate: range.start,
      endDate: range.end,
      sessions: range.sessions,
      location: "Oklahoma City, Oklahoma",
      format: online ? "digital" : "live",
      catalogUrl: "https://heritageplace.com/catalogs/",
      hipCount: null,
      status: saleStatus({ start: range.start, end: range.end, catalog: /catalog now online/i.test(text.slice(match.index!, match.index! + match[0].length + 40)), bidding: false, today }),
      sourceUrl: "https://heritageplace.com/",
    });
  }
  return out;
}

export function parseRuidoso(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const out: HubSaleDraft[] = [];
  const pattern = /(NEW MEXICO BRED YEARLING SALE|RUIDOSO SELECT YEARLING SALE)\s+((?:JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)[^.]{0,24}?20\d{2})/gi;
  for (const match of text.matchAll(pattern)) {
    const range = parseRange(match[2]!);
    if (!range) continue;
    pushSale(out, {
      company: "ruidoso",
      name: match[1]!.replace(/\s+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()).replace(/\bOf\b/g, "of"),
      breed: "QH",
      startDate: range.start,
      endDate: range.end,
      sessions: range.sessions,
      location: "Ruidoso Downs, NM",
      format: "live",
      catalogUrl: "https://www.raceruidoso.com/horse-sales",
      hipCount: null,
      status: saleStatus({ start: range.start, end: range.end, catalog: /catalog/i.test(text), bidding: false, today }),
      sourceUrl: "https://www.raceruidoso.com/horse-sales",
    });
  }
  return out;
}

/** Los Alamitos publishes a catalog link. A results headline is not stored. A sale is kept only when a date is printed. */
export function parseLosAlamitos(html: string, today: string): HubSaleDraft[] {
  const text = htmlText(html);
  const dated = text.match(/(Los Alamitos Equine Sale)[^.]{0,40}?((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:\s*-\s*\d{1,2})?,?\s*20\d{2})/i);
  if (!dated) return [];
  const range = parseRange(dated[2]!);
  if (!range) return [];
  return [{
    company: "los-alamitos",
    name: "Los Alamitos Equine Sale",
    breed: "QH",
    startDate: range.start,
    endDate: range.end,
    sessions: range.sessions,
    location: "Los Alamitos, California",
    format: "live",
    catalogUrl: "https://www.losalamitosequinesale.com/Catalogs.aspx",
    hipCount: null,
    status: saleStatus({ start: range.start, end: range.end, catalog: /catalog/i.test(text), bidding: false, today }),
    sourceUrl: "https://www.losalamitosequinesale.com/",
  }];
}

/** A hip table or a line of facts. Links only. Paragraphs are ignored. */
export function parseHipTable(html: string): HubHipDraft[] {
  const rows = [...html.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((row) =>
    [...row[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => ({
      text: htmlText(cell[1]!).slice(0, 160),
      href: cell[1]!.match(/href="(https:[^"]+)"/i)?.[1] ?? "",
    })),
  );
  const headerAt = rows.findIndex((row) => row.some((cell) => /^hip$/i.test(cell.text)) && row.some((cell) => /^(horse|name)$/i.test(cell.text)));
  if (headerAt < 0) return [];
  const headers = rows[headerAt]!.map((cell) => cell.text.toLowerCase());
  const at = (row: { text: string; href: string }[], name: string) => row[headers.indexOf(name)] ?? { text: "", href: "" };
  const out: HubHipDraft[] = [];
  for (const row of rows.slice(headerAt + 1)) {
    const hip = at(row, "hip").text.replace(/\s+/g, "").toUpperCase();
    if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) continue;
    const year = Number(at(row, "year").text || at(row, "foaled").text);
    out.push({
      hip,
      horseName: at(row, "horse").text || at(row, "name").text,
      sex: (at(row, "sex").text || "").toLowerCase(),
      year: year >= 1980 && year <= 2100 ? year : null,
      sire: at(row, "sire").text,
      dam: at(row, "dam").text,
      consignor: at(row, "consignor").text,
      linkUrl: at(row, "hip").href || at(row, "link").href,
    });
  }
  return out;
}

export function upcomingOnly(sales: HubSaleDraft[], today: string): HubSaleDraft[] {
  return sales.filter((sale) => sale.status !== "results" && (!sale.endDate || sale.endDate >= today));
}
