/**
 * Public Thoroughbred and Quarter Horse sale calendar.
 * Dates, places, and links below were read from each house's own site on 2026-12-17.
 * A daily pass reads those pages again. A house that does not answer keeps the verified row.
 * Nothing here invents a date, a hip count, or a URL.
 */
import { catalogFetch } from "./http";
import { supabase } from "../supabase";
import { dropAuctionSaleReads } from "./saleCache";

export type AuctionBreed = "TB" | "QH";

export type CalendarSale = {
  source: string;
  houseSlug: string;
  houseName: string;
  breed: AuctionBreed;
  website: string;
  saleCode: string;
  name: string;
  year: number;
  start: string;
  end: string;
  location: string;
  country: string;
  catalogUrl: string;
  listedHips: number | null;
};

export type SourceReport = { id: string; status: "ok" | "down"; found: number; error: string };
export type CalendarReport = {
  status: "ok" | "partial" | "failed" | "running" | "never";
  startedAt: string | null;
  finishedAt: string | null;
  created: number;
  updated: number;
  sources: SourceReport[];
  error: string;
};

type Loader = (url: string) => Promise<string>;

const DASH = "(?:-|–|&ndash;|&#8211;|&#x2013;|to)";

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const DATE_AFTER = new RegExp(String.raw`\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:\s*${DASH}\s*(\d{1,2}))?,?\s+(20\d{2})\b`, "i");
const DATE_BEFORE = new RegExp(String.raw`\b(\d{1,2})(?:\s*${DASH}\s*(\d{1,2}))?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(20\d{2})\b`, "i");

export function isoToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function knownSale(slug: string, year: number, code: string) {
  return VERIFIED_SALES.find((item) => item.houseSlug === slug && item.year === year && item.saleCode === code);
}

/** A directory card needs a date, and a finished sale also needs horses or a results link. */
export function saleIsShown(sale: { when: string | null; startDate: string | null; hipCount: number | null; resultsUrl: string | null }) {
  const horses = typeof sale.hipCount === "number" && sale.hipCount > 0;
  const results = !!sale.resultsUrl;
  if (!sale.startDate && !horses && !results) return false;
  if (sale.when === "past" || sale.when == null) return horses || results;
  return true;
}

export function orderSales<T extends { when: string | null; startDate: string | null; name: string }>(rows: T[]) {
  const rank = (row: T) => (row.when === "upcoming" || row.when === "live" ? 0 : row.when === "past" ? 1 : 2);
  return [...rows].sort((a, b) => {
    const group = rank(a) - rank(b);
    if (group) return group;
    const as = a.startDate || "";
    const bs = b.startDate || "";
    if (rank(a) === 0) return as.localeCompare(bs) || a.name.localeCompare(b.name);
    return bs.localeCompare(as) || a.name.localeCompare(b.name);
  });
}

export function saleWindow(start: string | null, end: string | null, today: string): "upcoming" | "live" | "past" | null {
  if (!start || !/^\d{4}-\d{2}-\d{2}$/.test(start)) return null;
  const last = end && /^\d{4}-\d{2}-\d{2}$/.test(end) ? end : start;
  if (today < start) return "upcoming";
  if (today > last) return "past";
  return "live";
}

function iso(year: number, month: number, day: number) {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function readDate(fragment: string): { start: string; end: string; year: number } | null {
  const forward = DATE_AFTER.exec(fragment);
  if (forward) {
    const month = MONTHS[forward[1].toLowerCase().replace(".", "")];
    const startDay = Number(forward[2]);
    const endDay = Number(forward[3] || forward[2]);
    const year = Number(forward[4]);
    if (!month || startDay < 1 || endDay < startDay || endDay > 31) return null;
    return { start: iso(year, month, startDay), end: iso(year, month, endDay), year };
  }
  const reverse = DATE_BEFORE.exec(fragment);
  if (!reverse) return null;
  const month = MONTHS[reverse[3].toLowerCase()];
  const startDay = Number(reverse[1]);
  const endDay = Number(reverse[2] || reverse[1]);
  const year = Number(reverse[4]);
  if (!month || startDay < 1 || endDay < startDay || endDay > 31) return null;
  return { start: iso(year, month, startDay), end: iso(year, month, endDay), year };
}

export function stripHtml(html: string) {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function sale(partial: Omit<CalendarSale, "year"> & { year?: number }): CalendarSale {
  return { ...partial, year: partial.year ?? Number(partial.start.slice(0, 4)), listedHips: partial.listedHips ?? null };
}

const K = "https://www.keeneland.com";
const F = "https://www.fasigtipton.com";
const T = "https://secure.tattersalls.com/4DCGI/Sale/SaleDates?display=upcoming&site=NMT";
const M = "https://www.magicmillions.com.au/sales-list/";

/** Verified from each house's public calendar on 2026-12-17. Hip counts only where that page stated one. */
export const VERIFIED_SALES: CalendarSale[] = [
  sale({ source: "keeneland", houseSlug: "keeneland", houseName: "Keeneland", breed: "TB", website: `${K}/sales`, saleCode: "jan-hoa", name: "January Horses of All Ages Sale", start: "2027-01-11", end: "2027-01-12", location: "Lexington, Kentucky", country: "US", catalogUrl: `${K}/sales/2027/17/january-horses-of-all-ages-sale/about/`, listedHips: null }),
  sale({ source: "keeneland", houseSlug: "keeneland", houseName: "Keeneland", breed: "TB", website: `${K}/sales`, saleCode: "sep-yrl", name: "September Yearling Sale", start: "2027-09-13", end: "2027-09-25", location: "Lexington, Kentucky", country: "US", catalogUrl: `${K}/sales/2027/18/september-yearling-sale/about/`, listedHips: null }),
  sale({ source: "keeneland", houseSlug: "keeneland", houseName: "Keeneland", breed: "TB", website: `${K}/sales`, saleCode: "championship", name: "Championship Sale", start: "2027-10-27", end: "2027-10-27", location: "Lexington, Kentucky", country: "US", catalogUrl: `${K}/sales`, listedHips: null }),
  sale({ source: "keeneland", houseSlug: "keeneland", houseName: "Keeneland", breed: "TB", website: `${K}/sales`, saleCode: "nov-bstk", name: "November Breeding Stock Sale", start: "2027-11-02", end: "2027-11-10", location: "Lexington, Kentucky", country: "US", catalogUrl: `${K}/sales`, listedHips: null }),
  sale({ source: "keeneland", houseSlug: "keeneland", houseName: "Keeneland", breed: "TB", website: `${K}/sales`, saleCode: "nov-hra", name: "November Horses of Racing Age Sale", start: "2027-11-11", end: "2027-11-11", location: "Lexington, Kentucky", country: "US", catalogUrl: `${K}/sales`, listedHips: null }),

  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-jan", name: "January Digital Sale", start: "2027-01-14", end: "2027-01-19", location: "Online", country: "US", catalogUrl: "https://digital.fasigtipton.com/sales", listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "kwm", name: "Kentucky Winter Mixed", start: "2027-02-08", end: "2027-02-08", location: "Lexington, Kentucky", country: "US", catalogUrl: `${F}/2027/Kentucky-Winter-Mixed`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-feb", name: "February Digital Sale", start: "2027-02-18", end: "2027-02-23", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-mar", name: "March Digital Sale", start: "2027-03-18", end: "2027-03-23", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-apr", name: "April Digital Sale", start: "2027-04-15", end: "2027-04-20", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "mid-may", name: "Midlantic May Two-Year-Olds in Training", start: "2027-05-24", end: "2027-05-25", location: "Timonium, Maryland", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-jun", name: "June Digital Sale", start: "2027-06-24", end: "2027-06-29", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "july-hra", name: "July Selected Horses of Racing Age", start: "2027-07-13", end: "2027-07-13", location: "Lexington, Kentucky", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "july", name: "The July Sale", start: "2027-07-13", end: "2027-07-13", location: "Lexington, Kentucky", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-jul", name: "July Digital Sale", start: "2027-07-22", end: "2027-07-27", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "saratoga", name: "The Saratoga Sale", start: "2027-08-09", end: "2027-08-10", location: "Saratoga Springs, New York", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "ny-bred", name: "New York Bred Yearlings", start: "2027-08-15", end: "2027-08-16", location: "Saratoga Springs, New York", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-aug", name: "August Digital Sale", start: "2027-08-26", end: "2027-08-31", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "cal-fall", name: "California Fall Yearlings", start: "2027-09-29", end: "2027-09-29", location: "Pomona, California", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-oct", name: "October Digital Sale", start: "2027-10-07", end: "2027-10-12", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "sar-fall", name: "Saratoga Fall Mixed", start: "2027-10-11", end: "2027-10-11", location: "Saratoga Springs, New York", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "ky-oct", name: "Kentucky October Yearlings", start: "2027-10-18", end: "2027-10-21", location: "Lexington, Kentucky", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "eastern-fall", name: "Eastern Fall Yearlings", start: "2027-10-25", end: "2027-10-25", location: "Timonium, Maryland", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "november", name: "The November Sale", start: "2027-11-01", end: "2027-11-01", location: "Lexington, Kentucky", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),
  sale({ source: "fasig-tipton", houseSlug: "fasig-tipton", houseName: "Fasig-Tipton", breed: "TB", website: F, saleCode: "dig-dec", name: "December Digital Sale", start: "2027-12-02", end: "2027-12-07", location: "Online", country: "US", catalogUrl: `${F}/calendar/2027`, listedHips: null }),

  sale({ source: "obs", houseSlug: "obs", houseName: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com", saleCode: "winter", name: "Winter Mixed Sale", start: "2027-01-26", end: "2027-01-26", location: "Ocala, Florida", country: "US", catalogUrl: "https://obssales.com/sales-calendar/", listedHips: null }),
  sale({ source: "obs", houseSlug: "obs", houseName: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com", saleCode: "mar-2yo", name: "March Two-Year-Olds in Training Sale", start: "2027-03-09", end: "2027-03-11", location: "Ocala, Florida", country: "US", catalogUrl: "https://obssales.com/sales-calendar/", listedHips: null }),
  sale({ source: "obs", houseSlug: "obs", houseName: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com", saleCode: "spring-2yo", name: "Spring Two-Year-Olds in Training Sale", start: "2027-04-13", end: "2027-04-16", location: "Ocala, Florida", country: "US", catalogUrl: "https://obssales.com/sales-calendar/", listedHips: null }),
  sale({ source: "obs", houseSlug: "obs", houseName: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com", saleCode: "june", name: "June Two-Year-Olds and Horses of Racing Age Sale", start: "2027-06-15", end: "2027-06-17", location: "Ocala, Florida", country: "US", catalogUrl: "https://obssales.com/sales-calendar/", listedHips: null }),
  sale({ source: "obs", houseSlug: "obs", houseName: "Ocala Breeders' Sales", breed: "TB", website: "https://obssales.com", saleCode: "oct-yrl", name: "October Yearling Sale", start: "2027-10-05", end: "2027-10-06", location: "Ocala, Florida", country: "US", catalogUrl: "https://obssales.com/sales-calendar/", listedHips: null }),

  sale({ source: "ctba", houseSlug: "ctba", houseName: "California Thoroughbred Breeders Association", breed: "TB", website: "https://www.ctba.com", saleCode: "winter", name: "CTBA Winter Mixed Sale", start: "2027-01-19", end: "2027-01-19", location: "Pomona, California", country: "US", catalogUrl: "https://ctba.com/wp-content/uploads/stakessalesdate.pdf", listedHips: null }),

  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "february", name: "February Sale", start: "2027-02-04", end: "2027-02-05", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "craven", name: "Craven Breeze Up Sale", start: "2027-04-12", end: "2027-04-14", location: "Newmarket, England", country: "GB", catalogUrl: "https://www.tattersalls.com/sales/craven-breeze-up-sale/overview/", listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "guineas-bu", name: "Guineas Breeze Up Sale", start: "2027-04-28", end: "2027-04-29", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "guineas-hit", name: "Guineas HIT Sale", start: "2027-04-29", end: "2027-04-29", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "july", name: "July Sale", start: "2027-07-06", end: "2027-07-09", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "somerville", name: "Somerville Yearling Sale", start: "2027-09-01", end: "2027-09-01", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "oct-b1", name: "October Yearling Sale Book 1", start: "2027-10-05", end: "2027-10-07", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "oct-b2", name: "October Yearling Sale Book 2", start: "2027-10-11", end: "2027-10-13", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "oct-b3", name: "October Yearling Sale Book 3", start: "2027-10-14", end: "2027-10-15", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "oct-b4", name: "October Yearling Sale Book 4", start: "2027-10-15", end: "2027-10-15", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "autumn-hit", name: "Autumn Horses in Training Sale", start: "2027-10-25", end: "2027-10-29", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "dec-yrl", name: "December Yearling Sale", start: "2027-11-22", end: "2027-11-22", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "dec-foal", name: "December Foal Sale", start: "2027-11-23", end: "2027-11-27", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),
  sale({ source: "tattersalls", houseSlug: "tattersalls", houseName: "Tattersalls", breed: "TB", website: "https://www.tattersalls.com", saleCode: "dec-mares", name: "December Mares Sale", start: "2027-11-29", end: "2027-12-02", location: "Newmarket, England", country: "GB", catalogUrl: T, listedHips: null }),

  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "gc-yrl", name: "Gold Coast Yearling Sale", start: "2027-01-12", end: "2027-01-17", location: "Gold Coast, Queensland", country: "AU", catalogUrl: "https://www.magicmillions.com.au/calendar/2027-gold-coast-yearling-sale/", listedHips: 1280 }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "tas-yrl", name: "Tasmanian Yearling Sale", start: "2027-02-15", end: "2027-02-15", location: "Tasmania", country: "AU", catalogUrl: M, listedHips: null }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "perth-yrl", name: "Perth Yearling Sale", start: "2027-02-18", end: "2027-02-19", location: "Perth", country: "AU", catalogUrl: M, listedHips: null }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "adel-yrl", name: "Adelaide Yearling Sale", start: "2027-03-14", end: "2027-03-15", location: "Adelaide", country: "AU", catalogUrl: M, listedHips: null }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "gc-mar", name: "Gold Coast March Yearling Sale", start: "2027-03-22", end: "2027-03-23", location: "Gold Coast, Queensland", country: "AU", catalogUrl: M, listedHips: null }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "cap-yrl", name: "Capricornia Yearling Sale", start: "2027-04-11", end: "2027-04-11", location: "", country: "AU", catalogUrl: M, listedHips: null }),
  sale({ source: "magic-millions", houseSlug: "magic-millions", houseName: "Magic Millions", breed: "TB", website: "https://www.magicmillions.com.au", saleCode: "gc-hit", name: "Gold Coast Horses In Training Sale", start: "2027-10-11", end: "2027-10-11", location: "Gold Coast, Queensland", country: "AU", catalogUrl: M, listedHips: null }),

  sale({ source: "heritage-place", houseSlug: "heritage-place", houseName: "Heritage Place", breed: "QH", website: "https://heritageplace.com", saleCode: "winter", name: "Winter Mixed Sale", start: "2027-01-14", end: "2027-01-16", location: "Oklahoma City, Oklahoma", country: "US", catalogUrl: "https://heritageplace.com/services/49th-annual-winter-mixed-sale/", listedHips: 1063 }),
  sale({ source: "heritage-place", houseSlug: "heritage-place", houseName: "Heritage Place", breed: "QH", website: "https://heritageplace.com", saleCode: "summer", name: "Summer Mixed Online Sale", start: "2027-06-01", end: "2027-06-03", location: "Online", country: "US", catalogUrl: "https://heritageplace.com/", listedHips: null }),
  sale({ source: "heritage-place", houseSlug: "heritage-place", houseName: "Heritage Place", breed: "QH", website: "https://heritageplace.com", saleCode: "yearling", name: "Quarter Horse Yearling Sale", start: "2027-09-22", end: "2027-09-25", location: "Oklahoma City, Oklahoma", country: "US", catalogUrl: "https://heritageplace.com/", listedHips: null }),
  sale({ source: "heritage-place", houseSlug: "heritage-place", houseName: "Heritage Place", breed: "QH", website: "https://heritageplace.com", saleCode: "fall", name: "Fall Mixed Sale", start: "2027-11-04", end: "2027-11-06", location: "Oklahoma City, Oklahoma", country: "US", catalogUrl: "https://heritageplace.com/", listedHips: null }),
  sale({ source: "heritage-place", houseSlug: "heritage-place", houseName: "Heritage Place", breed: "QH", website: "https://heritageplace.com", saleCode: "champions", name: "Champions of the Future Online Sale", start: "2027-12-07", end: "2027-12-09", location: "Online", country: "US", catalogUrl: "https://heritageplace.com/", listedHips: null }),

  sale({ source: "ruidoso", houseSlug: "ruidoso", houseName: "Ruidoso Horse Sales", breed: "QH", website: "https://www.raceruidoso.com", saleCode: "nm-bred", name: "New Mexico-Bred Yearling Sale", start: "2026-08-15", end: "2026-08-15", location: "Ruidoso Downs, New Mexico", country: "US", catalogUrl: "https://www.raceruidoso.com/horse-sales", listedHips: null }),
  sale({ source: "ruidoso", houseSlug: "ruidoso", houseName: "Ruidoso Horse Sales", breed: "QH", website: "https://www.raceruidoso.com", saleCode: "select", name: "Ruidoso Select Yearling Sale", start: "2026-09-04", end: "2026-09-05", location: "Ruidoso Downs, New Mexico", country: "US", catalogUrl: "https://www.raceruidoso.com/horse-sales", listedHips: null }),
  sale({ source: "ruidoso", houseSlug: "ruidoso", houseName: "Ruidoso Horse Sales", breed: "QH", website: "https://www.raceruidoso.com", saleCode: "super-select", name: "All-American Super Select Sale", start: "2027-09-03", end: "2027-09-04", location: "Grand Prairie, Texas", country: "US", catalogUrl: "https://www.raceruidoso.com/horse-sales", listedHips: null }),

  sale({ source: "los-alamitos", houseSlug: "los-alamitos", houseName: "Los Alamitos Equine Sale", breed: "QH", website: "https://www.losalamitosequinesale.com", saleCode: "equine", name: "Los Alamitos Equine Sale", start: "2026-10-03", end: "2026-10-04", location: "Los Alamitos, California", country: "US", catalogUrl: "https://www.losalamitosequinesale.com/", listedHips: null }),

  sale({ source: "tqha", houseSlug: "tqha", houseName: "Texas Quarter Horse Association", breed: "QH", website: "https://www.tqha.com", saleCode: "yearling", name: "TQHA Annual Yearling Sale", start: "2027-07-30", end: "2027-07-31", location: "San Antonio, Texas", country: "US", catalogUrl: "https://www.tqha.com/events/annual-yearling-sale/", listedHips: null }),
];

export const CALENDAR_SOURCES: { id: string; url: string }[] = [
  { id: "keeneland", url: `${K}/sales/` },
  { id: "fasig-tipton", url: `${F}/calendar/2027` },
  { id: "obs", url: "https://obssales.com/sales-calendar/" },
  { id: "ctba", url: "https://ctba.com/wp-content/uploads/stakessalesdate.pdf" },
  { id: "tattersalls", url: T },
  { id: "magic-millions", url: M },
  { id: "heritage-place", url: "https://heritageplace.com/" },
  { id: "ruidoso", url: "https://www.raceruidoso.com/horse-sales" },
  { id: "los-alamitos", url: "https://www.losalamitosequinesale.com/" },
  { id: "tqha", url: "https://www.tqha.com/events/annual-yearling-sale/" },
];

export type HouseContact = {
  websiteUrl: string;
  phone: string | null;
  email: string | null;
  fax: string | null;
  address: string | null;
  mailingAddress: string | null;
  consignmentUrl: string | null;
  contactNotes: string | null;
};

/** Official contacts read from each house's own site. A missing field was not published there. */
export const HOUSE_CONTACTS: Record<string, HouseContact> = {
  keeneland: {
    websiteUrl: "https://www.keeneland.com/sales",
    phone: "859-254-3412",
    email: null,
    fax: null,
    address: "4201 Versailles Road, Lexington, Kentucky 40510",
    mailingAddress: null,
    consignmentUrl: "https://www.keeneland.com/sales",
    contactNotes: "Toll free 800-456-3412",
  },
  "fasig-tipton": {
    websiteUrl: "https://www.fasigtipton.com",
    phone: "859-255-1555",
    email: "info@fasigtipton.com",
    fax: "859-254-0794",
    address: "2400 Newtown Pike, Lexington, KY 40511",
    mailingAddress: null,
    consignmentUrl: "https://www.fasigtipton.com",
    contactNotes: null,
  },
  obs: {
    websiteUrl: "https://obssales.com",
    phone: "352-237-2154",
    email: "obs@obssales.com",
    fax: null,
    address: "1701 SW 60th Avenue, Ocala, FL 34474",
    mailingAddress: null,
    consignmentUrl: "https://obssales.com/sales-calendar/",
    contactNotes: null,
  },
  ctba: {
    websiteUrl: "https://www.ctba.com",
    phone: null,
    email: null,
    fax: null,
    address: null,
    mailingAddress: null,
    consignmentUrl: null,
    contactNotes: null,
  },
  tattersalls: {
    websiteUrl: "https://www.tattersalls.com",
    phone: null,
    email: null,
    fax: null,
    address: "Newmarket, England",
    mailingAddress: null,
    consignmentUrl: "https://www.tattersalls.com",
    contactNotes: null,
  },
  "magic-millions": {
    websiteUrl: "https://www.magicmillions.com.au",
    phone: null,
    email: null,
    fax: null,
    address: null,
    mailingAddress: null,
    consignmentUrl: "https://www.magicmillions.com.au/sales-list/",
    contactNotes: null,
  },
  "heritage-place": {
    websiteUrl: "https://heritageplace.com",
    phone: "405-682-4551",
    email: "info@heritageplace.com",
    fax: "405-686-1267",
    address: "2829 S. MacArthur Blvd., Oklahoma City, Oklahoma 73128",
    mailingAddress: null,
    consignmentUrl: "https://heritageplace.com/",
    contactNotes: "Consignments: Leslie@heritageplace.com",
  },
  ruidoso: {
    websiteUrl: "https://www.raceruidoso.com/horse-sales",
    phone: "575-378-4474",
    email: "dreed@raceruidoso.com",
    fax: "575-378-4788",
    address: null,
    mailingAddress: null,
    consignmentUrl: "https://www.raceruidoso.com/horse-sales",
    contactNotes: "Also wwiggins@raceruidoso.com",
  },
  "los-alamitos": {
    websiteUrl: "https://www.losalamitosequinesale.com",
    phone: "714-236-1755",
    email: "office@pcqhra.com",
    fax: null,
    address: "Los Alamitos Race Course, Cypress, California",
    mailingAddress: "P.O. Box 919, Los Alamitos, CA 90720",
    consignmentUrl: "https://www.losalamitosequinesale.com",
    contactNotes: null,
  },
  tqha: {
    websiteUrl: "https://www.tqha.com",
    phone: "512-458-5202",
    email: null,
    fax: "512-458-1713",
    address: "14 N Main Street, Suite B, Elgin, TX 78621",
    mailingAddress: null,
    consignmentUrl: "https://www.tqha.com/events/annual-yearling-sale/",
    contactNotes: "Toll free 800-945-6157. Sale ring: Exposition Hall at The Freeman, San Antonio, Texas",
  },
};

export function houseContact(slug: string) {
  return HOUSE_CONTACTS[slug] ?? null;
}

function codeFrom(name: string) {
  const code = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
  return code || "sale";
}

function knownHit(sourceId: string, text: string, item: CalendarSale): CalendarSale | null {
  const at = text.toLowerCase().indexOf(item.name.toLowerCase());
  if (at < 0) return null;
  const dated = readDate(text.slice(at, at + item.name.length + 90));
  if (!dated) return null;
  return { ...item, start: dated.start, end: dated.end, year: dated.year };
}

const DISCOVER = new RegExp(String.raw`([A-Z][A-Za-z0-9'’&/ .-]{8,70}?\bSale)\b[^.]{0,80}?((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z.]*\s+\d{1,2}(?:\s*${DASH}\s*\d{1,2})?,?\s+20\d{2})`, "g");

/** Reads sale names and dates out of a house page. Known sales keep their sale code. A new "* Sale" with a date is added. */
export function readSourcePage(sourceId: string, html: string): CalendarSale[] {
  const text = stripHtml(html);
  const known = VERIFIED_SALES.filter((item) => item.source === sourceId);
  const found = new Map<string, CalendarSale>();
  for (const item of known) {
    const hit = knownHit(sourceId, text, item);
    if (hit) found.set(`${hit.houseSlug}:${hit.year}:${hit.saleCode}`, hit);
  }
  if (sourceId === "keeneland" || sourceId === "obs" || sourceId === "fasig-tipton" || sourceId === "heritage-place") {
    const house = known[0];
    if (house) {
      for (const match of text.matchAll(DISCOVER)) {
        const name = match[1].replace(/\s+/g, " ").trim();
        if (/entries|deadline|information|catalogued/i.test(name)) continue;
        const plain = name.toLowerCase().replace(/^in[\s-]+person\s+/, "");
        if ([...found.values()].some((item) => item.name.toLowerCase().replace(/^in[\s-]+person\s+/, "") === plain)) continue;
        const dated = readDate(match[2]);
        if (!dated || dated.year < 2026 || dated.year > 2029) continue;
        const saleCode = codeFrom(name);
        const key = `${house.houseSlug}:${dated.year}:${saleCode}`;
        if (found.has(key) || known.some((item) => item.saleCode === saleCode && item.year === dated.year)) continue;
        found.set(key, {
          ...house,
          saleCode,
          name,
          year: dated.year,
          start: dated.start,
          end: dated.end,
          listedHips: null,
          catalogUrl: house.website,
        });
      }
    }
  }
  return [...found.values()];
}

function keyOf(item: CalendarSale) {
  return `${item.houseSlug}:${item.year}:${item.saleCode}`;
}

async function liveLoad(url: string) {
  const response = await catalogFetch(url, { timeoutMs: 20_000, maxBytes: 1_500_000 });
  return response.body.toString("utf8").slice(0, 400_000);
}

function missingColumn(error: unknown) {
  const code = (error as { code?: string })?.code ?? "";
  const message = String((error as { message?: string })?.message ?? error ?? "");
  return code === "42703" || code === "PGRST204" || /column .* does not exist/i.test(message);
}

async function houseId(item: CalendarSale) {
  const found = await supabase.from("auction_houses").select("id,breed").eq("slug", item.houseSlug).maybeSingle();
  if (found.error) throw found.error;
  if (found.data) return found.data.id as string;
  const inserted = await supabase
    .from("auction_houses")
    .insert({ name: item.houseName, slug: item.houseSlug, breed: item.breed, website: item.website })
    .select("id")
    .single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("house");
  return inserted.data.id as string;
}

async function saveSale(item: CalendarSale, syncedAt: string) {
  const id = await houseId(item);
  const existing = await supabase.from("auction_sales").select("id").eq("house_id", id).eq("year", item.year).eq("sale_code", item.saleCode).maybeSingle();
  if (existing.error) throw existing.error;
  const full = {
    name: item.name,
    breed: item.breed,
    start_date: item.start,
    end_date: item.end,
    catalog_url: item.catalogUrl,
    results_url: "",
    source: "calendar",
    location: item.location,
    country: item.country,
    last_synced_at: syncedAt,
    ...(item.listedHips != null ? { listed_hips: item.listedHips } : {}),
  };
  const base = {
    name: item.name,
    breed: item.breed,
    start_date: item.start,
    end_date: item.end,
    catalog_url: item.catalogUrl,
    results_url: "",
    source: "calendar",
  };
  const write = async (fields: Record<string, unknown>) => {
    if (existing.data) {
      const { results_url: _results, ...kept } = fields;
      const updated = await supabase.from("auction_sales").update(kept).eq("id", existing.data.id).select("id").single();
      return { error: updated.error, created: false };
    }
    const inserted = await supabase.from("auction_sales").insert({ house_id: id, sale_code: item.saleCode, year: item.year, ...fields }).select("id").single();
    return { error: inserted.error, created: true };
  };
  let result = await write(full);
  if (result.error && missingColumn(result.error)) result = await write(base);
  if (result.error) throw result.error;
  return result.created;
}

let latest: CalendarReport = { status: "never", startedAt: null, finishedAt: null, created: 0, updated: 0, sources: [], error: "" };
let active: Promise<CalendarReport> | null = null;
let loaderOverride: Loader | null = null;

/** Tests stand in for the live pages. Production ignores this. */
export function useCalendarLoader(next: Loader | null) {
  if (process.env.NODE_ENV !== "test") return;
  loaderOverride = next;
}

export function latestCalendarRun() {
  return latest;
}

async function remember(report: CalendarReport) {
  const row = {
    started_at: report.startedAt,
    finished_at: report.finishedAt,
    status: report.status,
    created_count: report.created,
    updated_count: report.updated,
    sources: report.sources,
    error: report.error.slice(0, 500),
  };
  const inserted = await supabase.from("auction_calendar_runs").insert(row).select("id").single();
  if (inserted.error && !missingColumn(inserted.error) && (inserted.error as { code?: string }).code !== "42P01" && (inserted.error as { code?: string }).code !== "PGRST205") {
    console.error("[auction-calendar] run log skipped");
  }
}

/** One pass. Each house is independent: a down site is recorded and the verified sales for that house are kept. */
export async function syncPublicCalendar(load: Loader = liveLoad): Promise<CalendarReport> {
  const { recordPipelineRun } = await import("../reliabilityGuards.js");
  return recordPipelineRun("auction_calendar", () => syncPublicCalendarInner(load), (report) => ({
    status: report.status === "failed" ? "failed" : report.status === "partial" ? "partial" : "ok",
    counts: { created: report.created, updated: report.updated },
    errorReason: report.error || "",
  }));
}

async function syncPublicCalendarInner(load: Loader = liveLoad): Promise<CalendarReport> {
  const startedAt = new Date().toISOString();
  const sources: SourceReport[] = [];
  const merged = new Map<string, CalendarSale>();
  for (const item of VERIFIED_SALES) merged.set(keyOf(item), item);
  for (const source of CALENDAR_SOURCES) {
    try {
      const html = await load(source.url);
      const parsed = readSourcePage(source.id, html);
      for (const item of parsed) merged.set(keyOf(item), item);
      sources.push({ id: source.id, status: "ok", found: parsed.length, error: "" });
    } catch (error) {
      const message = String((error as Error)?.message ?? "unavailable").slice(0, 180);
      console.error(`[auction-calendar] ${source.id} unavailable`);
      sources.push({ id: source.id, status: "down", found: 0, error: message });
    }
  }
  let created = 0;
  let updated = 0;
  const syncedAt = new Date().toISOString();
  const failures: string[] = [];
  for (const item of merged.values()) {
    try {
      if (await saveSale(item, syncedAt)) created += 1;
      else updated += 1;
    } catch (error) {
      failures.push(item.saleCode);
      console.error(`[auction-calendar] ${item.houseSlug} ${item.saleCode} did not save`);
    }
  }
  const down = sources.filter((item) => item.status === "down").length;
  const status = failures.length && created + updated === 0 ? "failed" : down || failures.length ? "partial" : "ok";
  const report: CalendarReport = {
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    created,
    updated,
    sources,
    error: failures.length ? `${failures.length} sales did not save` : "",
  };
  latest = report;
  dropAuctionSaleReads();
  try {
    await remember(report);
  } catch {
    console.error("[auction-calendar] run log skipped");
  }
  return report;
}

export function runPublicCalendar(load?: Loader) {
  const chosen = load ?? loaderOverride ?? liveLoad;
  if (active) return active;
  active = syncPublicCalendar(chosen).finally(() => {
    active = null;
  });
  return active;
}

let timer: ReturnType<typeof setInterval> | null = null;
let afterPass: (() => Promise<unknown>) | null = null;

/** The daily pass can read hip indexes after the calendar, without this file importing that reader. */
export function onCalendarPass(next: () => Promise<unknown>) {
  afterPass = next;
}

/** Once a day while the API is awake. AUCTION_CALENDAR=off stops it. Tests do not start it. */
export function startPublicCalendarSchedule() {
  if (timer || process.env.NODE_ENV === "test" || process.env.AUCTION_CALENDAR === "off") return false;
  const run = () => {
    void runPublicCalendar()
      .then(() => afterPass?.())
      .catch((error) => {
        console.error(`[auction-calendar] pass failed: ${String((error as Error)?.message ?? error).slice(0, 180)}`);
      });
  };
  setTimeout(run, 90_000).unref?.();
  timer = setInterval(run, 24 * 60 * 60_000);
  timer.unref?.();
  return true;
}
