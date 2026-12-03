/**
 * Claiming prices from the tracks' own entry sheets ("overnights", free PDFs on a few tracks' websites), because FormFav
 * has sent none for Thoroughbreds and Quarter Horses since 2026-11-22. lib/formFavIndex.ts matches them to its races.
 *
 * READ FIRST: Laurel's and Remington's website terms ban robots and commercial use, Woodbine's allows personal,
 * non-commercial use only (Gulfstream's and Churchill's: none found on their sites, and their robots.txt allow it). The user (co-dev) chose to read them anyway on 2026-12-04; the site's owner should know.
 * TRACK_SHEETS=off stops it everywhere; TRACK_SHEETS=woodbine,laurel-park allows only those. Unset: on in production.
 *
 * What's kept: facts only (price, purse, sex, ages, horse names to match on). Never the PDF, its wording or its layout.
 * How it's read: one listing page at most every 6 hours per track, and only while a sheet is missing; each PDF once ever
 * (the result is saved next to the index's days); at least 10 seconds between requests to a site; robots.txt is
 * followed; a refusal (403, 429, a page instead of a PDF) stops that track for 24 hours. Never work around a refusal,
 * and never add equibase.com (docs/racing-data-feed.md).
 */
import { inflateSync } from "node:zlib";
import type { ClaimPrice } from "./formFavConditions";

export interface SheetHorse {
  name: string;
  /** What it can be claimed (bought) for, in the track's currency; null when it isn't entered for a price. */
  price: number | null;
  /** In the claiming race, but its trainer used the "waived" rule: it can't be claimed this time. */
  waived?: boolean;
  /** `name` goes on with the jockey's surname ("Do It Again Campos"): it starts with the horse's name. */
  nameAndMore?: boolean;
}
export interface SheetRace {
  number: number;
  claim: ClaimPrice | null;
  purse: number | null;
  sex: string | null;
  ages: string | null;
  horses: SheetHorse[];
}
export interface Sheet {
  v: 1;
  slug: string;
  date: string;
  races: SheetRace[];
}

// ── the PDF's text ───────────────────────────────────────────────────────────────────────────────────────────────────
/** Only what these sheets use (all from one generator, "FOP 0.20.5"): ASCII85 + Flate streams, text placed with Tm/TJ. */
function ascii85(data: string): Buffer {
  const out: number[] = [];
  let group: number[] = [];
  const flush = (keep: number) => {
    let n = 0;
    for (const x of group) n = n * 85 + x;
    out.push(...[(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].slice(0, keep));
    group = [];
  };
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (c === 0x7e) break;
    if (c <= 32) continue;
    if (c === 0x7a && !group.length) out.push(0, 0, 0, 0);
    else if (c < 33 || c > 117) throw new Error("not ASCII85");
    else if (group.push(c - 33) === 5) flush(4);
  }
  if (group.length > 1) {
    const keep = group.length - 1;
    while (group.length < 5) group.push(84);
    flush(keep);
  }
  return Buffer.from(out);
}
interface Word {
  x: number;
  y: number;
  text: string;
}
const MAX_PAGE = 4_000_000;
const unescape = (s: string) => s.replace(/\\(\d{1,3}|.)/g, (_, c: string) => (/^\d/.test(c) ? "" : c));
function pdfPages(pdf: Buffer): Word[][] {
  const pages: Word[][] = [];
  const raw = pdf.toString("latin1");
  for (const m of raw.matchAll(/<<([^<>]*)>>\s*stream\r?\n([\s\S]*?)endstream/g)) {
    if (/\/Subtype|\/Length1/.test(m[1])) continue; // pictures and fonts
    let page: string;
    try {
      const body = /ASCII85/.test(m[1]) ? ascii85(m[2]) : Buffer.from(m[2], "latin1");
      page = (/Flate/.test(m[1]) ? inflateSync(body, { maxOutputLength: MAX_PAGE }) : body).toString("latin1");
    } catch {
      continue;
    }
    const words = [...page.matchAll(/1 0 0 1 (-?[\d.]+) (-?[\d.]+) Tm \[((?:\((?:\\.|[^\\)])*\)|[^\]])*)\]\s*TJ/g)].map((t) => ({
      x: Number(t[1]),
      y: Number(t[2]),
      text: unescape([...t[3].matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map((s) => s[1]).join(" "))
        .replace(/\s+/g, " ")
        .trim(),
    }));
    if (words.length) pages.push(words.filter((w) => w.text));
  }
  return pages;
}
/**
 * Two columns a page, read down the left one and then the right one; words within 1.5 points are one line. Churchill's
 * and Gulfstream's races go across the page instead (runners with their birth year: see horseOf), with the race's kind
 * and price on the far right.
 */
const MIDDLE = 306;
const WIDE = /(?:^|\s)'\d{2}\s+[A-Z]\b/;
function linesOf(pages: Word[][]): Word[][] {
  const lines: Word[][] = [];
  for (const page of pages) {
    const middle = page.some((w) => WIDE.test(w.text)) ? Infinity : MIDDLE;
    for (const right of [false, true]) {
      let at = Infinity;
      for (const w of page.filter((x) => x.x >= middle === right).sort((a, b) => b.y - a.y || a.x - b.x)) {
        if (at - w.y > 1.5) {
          lines.push([]);
          at = w.y;
        }
        lines.at(-1)!.push(w);
      }
    }
  }
  return lines.map((l) => l.sort((a, b) => a.x - b.x));
}

// ── the races in it ──────────────────────────────────────────────────────────────────────────────────────────────────
const ORDINALS = "first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth".split(" ");
const HEAD = new RegExp(`^(?:(\\d{1,2})(?:st|nd|rd|th)|(${ORDINALS.join("|")})) race\\b`, "i");
const AGE_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
/** "12,500"; Laurel's sheets also have "16.000". */
const dollars = (s: string) => Number(s.replace(/[,.](?=\d{3}(?!\d))/g, "")) || 0;
/** Lower than any claiming price (the lowest seen is $4,500): misread, so say nothing. */
const MIN_PRICE = 1000;
const PRICE = /\$\s*(\d[\d,.]*)(?:\s*[-–]\s*\$?\s*(\d[\d,.]*))?/.source;
const OR_PRICE = new RegExp(`\\bclaiming\\s+price\\s*${PRICE}`, "i");
const CLAIMING = new RegExp(`\\bclaiming\\s*${PRICE}`, "i");

/** "For Fillies And Mares Three Years Old and Upward Which Have Never Won Two Races." → sex and ages. */
function eligibility(head: string): { sex: string | null; ages: string | null } {
  // The first sentence only: later ones are about weights ("Fillies and mares allowed 3 lbs.").
  const text = (/\bfor\s+([^.$]*\byears?\s+olds?\b[^.$]*)/i.exec(head.replace(/-/g, " "))?.[1] ?? "").toLowerCase();
  // Up to "which have never won…"; there can be two parts: "Three Year Olds or Four Year Olds and Upward".
  const found = [...text.split(/\bwhich\b/)[0].matchAll(/((?:two|three|four|five|six|seven|eight)(?:(?:\s*,\s*|\s+and\s+|\s*,?\s*and\s+)(?:three|four|five|six|seven|eight))*)\s+years?\s+olds?(\s+(?:and|&)\s+(?:upward|up|older))?/g)];
  if (!found.length) return { sex: null, ages: null };
  const years = found.flatMap((m) => m[1].split(/[^a-z]+/).flatMap((w) => AGE_WORDS[w] ?? []));
  const [lo, hi] = [Math.min(...years), Math.max(...years)];
  const sex = /fillies\s+(?:and|&)\s+mares/.test(text)
    ? "Fillies & mares"
    : /colts\s*(?:,|and|&)\s*(?:and\s+)?geldings/.test(text)
      ? "Colts & geldings"
      : /\bfillies\b/.test(text)
        ? "Fillies"
        : /\bmares\b/.test(text)
          ? "Mares"
          : /\b(?:colts|geldings)\b/.test(text)
            ? null // some other limit: say nothing rather than guess
            : "Open to all";
  return { sex, ages: found.some((m) => m[2]) ? `${lo} & up` : lo === hi ? `${lo}-year-olds` : `${lo} to ${hi}` };
}
function conditionsOf(head: string): Pick<SheetRace, "claim" | "purse" | "sex" | "ages"> {
  // "CLAIMING $12,500-$10,000". Not "…have started for a claiming price of $5,000" (who may enter).
  // Gulfstream's optional claiming races: "…Which Have Never Won Two Races or Claiming Price $25,000."
  const or = OR_PRICE.exec(head);
  const c = CLAIMING.exec(head) ?? or;
  const [a, b] = c ? [dollars(c[1]), dollars(c[2] ?? c[1])] : [0, 0];
  const purse = dollars(/\bpurse\s*\$\s*([\d,]+)/i.exec(head)?.[1] ?? "0");
  return {
    claim: a >= MIN_PRICE && b >= MIN_PRICE ? { min: Math.min(a, b), max: Math.max(a, b), kind: c === or || /\bopt(?:ional)?\b/i.test(head.split(/\bfor\b/i)[0]) ? "optional" : "claiming" } : null,
    purse: purse > 0 ? purse : null,
    ...eligibility(head),
  };
}

/**
 * A runner's line, which starts with its number and ends with its weight:
 *   "1 RED MILLER | 56 | (L) | $12,500 | E288 Sillaman, R Vargas, J | 126"
 *   "6 | MT O | -RED SPITFIRE | 42 | …" (runs only if the race moves to the main track)
 *   "1 Do It Again Campos, J Attard, S. C. L1 118" (Woodbine, no rating: the jockey follows the name in one piece)
 * Churchill Downs and Gulfstream Park give the birth year and sex after the name, and the weight before the jockey:
 *   "1 VANISH | 51 | (L) '23 F | $17,500 0 | 122 Meneses, M Hurtak, D Hurtak, D."
 *   "6 BENEVOLENCIA '24 F $50,000 R1 **112 Ortiz, Jr., Y Elements Racing LLC Oliver, V"
 */
const BORN = /^\d{1,2}[a-z]?\s+(?:MT ?O\s+)?(?:-\s*)?(\S.*?)\s+'\d{2}\s+[A-Z]\b(.*)$/i;
/** After a name there can be a medication mark, a stable number or a rating: "PLAYA ENCANTO (M)", "FRIZZLE R39 0". */
const AFTER_NAME = /(?:\s+(?:\([A-Z]{1,2}\)|[A-Z*]?\d+))+$/;
function horseOf(line: Word[]): SheetHorse | null {
  const text = line.map((w) => w.text).join(" ");
  const born = BORN.exec(text);
  if (born) {
    const asked = dollars(/^\s*\$\s*([\d,]+)/.exec(born[2])?.[1] ?? "0");
    return { name: born[1].replace(AFTER_NAME, ""), price: asked > 0 ? asked : null, ...(/^\s*\(?waived\b/i.test(born[2]) && { waived: true }) };
  }
  const first = /^(\d{1,2}[a-z]?)(?:\s+(\S.*))?$/i.exec(line[0].text);
  if (!first || !/\b1[0-4]\d$|\b9\d$/.test(text)) return null;
  const mainTrackOnly = !first[2] && /^MT ?O$/i.test(line[1]?.text ?? "") ? line[2]?.text.replace(/^-\s*/, "") : null;
  const named = mainTrackOnly ?? first[2];
  if (!named) return null;
  const price = dollars(/\$\s*([\d,]+)/.exec(text)?.[1] ?? "0");
  return {
    name: line.length > 1 ? named.replace(AFTER_NAME, "") : named.split(",")[0],
    ...(line.length === 1 && { nameAndMore: true }),
    price: price > 0 ? price : null,
    ...(/\bwaived\b/i.test(line.length > 1 ? line.slice(1).map((w) => w.text).join(" ") : text) && { waived: true }),
  };
}

/** Gulfstream gives the price only in the heading when every horse runs for the same one. */
function priced(horses: SheetHorse[], claim: ClaimPrice | null): SheetHorse[] {
  if (claim?.kind !== "claiming" || claim.min !== claim.max || horses.some((h) => h.price)) return horses;
  return horses.map((h) => (h.waived ? h : { ...h, price: claim.max }));
}

/** The races of a sheet's PDF (empty when it isn't one). */
export function parseSheet(pdf: Buffer): SheetRace[] {
  const races: SheetRace[] = [];
  let head: string[] = [];
  let race: SheetRace | null = null;
  const close = () => {
    if (race?.horses.length && !races.some((r) => r.number === race!.number)) {
      const said = conditionsOf(head.join(" "));
      races.push({ ...race, ...said, horses: priced(race.horses, said.claim) });
    }
    race = null;
  };
  for (const line of linesOf(pdfPages(pdf))) {
    const text = line.map((w) => w.text).join(" ");
    const h = HEAD.exec(text);
    if (h) {
      close();
      race = { number: h[1] ? Number(h[1]) : ORDINALS.indexOf(h[2].toLowerCase()) + 1, claim: null, purse: null, sex: null, ages: null, horses: [] };
      head = [text];
      continue;
    }
    if (!race) continue;
    const horse = horseOf(line);
    if (horse) {
      race.horses.push(horse);
    } else if (!race.horses.length && head.length < 14) head.push(text);
  }
  close();
  return races;
}

// ── matching ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A name as both sides write it: "Hot List (GB)" and "HOT LIST" are the same horse. */
export const sheetName = (s: string) =>
  s
    .replace(/\([A-Z]{1,3}\)/gi, "")
    .normalize("NFD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
const MIN_SAME = 0.8;

/**
 * The sheet's race with these horses in it. It goes by the horses, not the race number (a race can move on the card):
 * at least 80% of them, and at least 3, must be in it, else the sheet is about something else and nothing is said.
 */
export function sheetRaceOf(slug: string, date: string, names: string[]): { race: SheetRace; horse: (name: string) => SheetHorse | null } | null {
  const sheet = sheets.get(`${slug}/${date}`);
  const mine = new Set(names.map(sheetName).filter(Boolean));
  if (!sheet || mine.size < 3) return null;
  for (const race of sheet.races) {
    const theirs = race.horses.map((h) => ({ h, key: sheetName(h.name) }));
    const find = (n: string) => (theirs.find((t) => t.key === n) ?? theirs.find((t) => t.h.nameAndMore && t.key.startsWith(n)))?.h ?? null;
    if ([...mine].filter(find).length >= MIN_SAME * mine.size) return { race, horse: (name) => find(sheetName(name)) };
  }
  return null;
}

// ── reading them ─────────────────────────────────────────────────────────────────────────────────────────────────────
interface Track {
  /** The page that lists the sheets. */
  page: string;
  /** Month, day and year in a sheet's file name; or the weekday (named `weekday`), the month's name and the day. */
  file: RegExp;
  /** Where the PDFs are, when it isn't the page's own site. */
  files?: string;
}
export const SHEET_TRACKS: Record<string, Track> = {
  "laurel-park": { page: "https://laurelpark.com/horsemen/overnights/", file: /\/ON\s*-\s*(\d{1,2})-(\d{1,2})-(\d{4})[^/]*\.pdf$/i },
  "remington-park": { page: "https://www.remingtonpark.com/overnights/", file: /\/(\d{1,2})-(\d{1,2})-(\d{4})-Overnight[^/]*\.pdf$/i },
  "gulfstream-park": { page: "https://www.gulfstreampark.com/overnight/", file: /\/(?<weekday>[a-z]+)_+([a-z]+)\.?_+(\d{1,2})_+Overnight[^/]*\.pdf$/i },
  // Both sites are Churchill Downs's. "Overnight-11-4-26.pdf", "Overnight-Online-11-26-26.pdf", "Overnight-11-15-26-1.pdf"
  "churchill-downs": { page: "https://www.churchilldowns.com/overnights/", file: /\/Overnight(?:-[a-z]+)?(?:-\d)?-(\d{1,2})-(\d{1,2})-(\d{2,4})(?:-\d)?\.pdf$/i, files: "kentuckyderby.com" },
  woodbine: { page: "https://woodbine.com/horsepeople/", file: /\/Overnight Sheet (\d{1,2})-(\d{1,2})-(\d{2,4})[^/]*\.pdf$/i },
};

export interface SheetStore {
  get(key: string): Promise<string | null>;
  put(key: string, body: string): Promise<void>;
}
const HOUR = 3_600_000;
const LIST_EVERY_MS = 6 * HOUR;
const STOP_MS = 24 * HOUR;
const MAX_BYTES = 5_000_000;
const AGENT = "racing-entries/1.0";
const sheets = new Map<string, Sheet>(); // `${slug}/${date}`
const looked = new Set<string>(); // keys already asked for in the store
const state = new Map<string, { listedAt: number; stoppedUntil: number; files: Map<string, string>; nextAt: number; gap: number; robots: Map<string, { at: number; blocked: string[] }> }>();
let fetcher: ((url: string, init: RequestInit) => Promise<Response>) | null = null;
let minGap = 10_000;
let reading: Promise<number> | null = null;

/** For tests: a fake web (null: none, and forget everything). */
export function setSheetFetch(fn: typeof fetcher, gapMs = 0) {
  fetcher = fn;
  minGap = fn ? gapMs : 10_000;
  sheets.clear();
  looked.clear();
  state.clear();
}

/** The tracks that may be read now. */
export function sheetTracks(): string[] {
  const all = Object.keys(SHEET_TRACKS);
  const v = process.env.TRACK_SHEETS?.trim().toLowerCase();
  if (v === "off") return [];
  if (process.env.NODE_ENV === "test" && !fetcher) return [];
  if (!v) return process.env.NODE_ENV === "production" || fetcher ? all : [];
  return v === "on" ? all : all.filter((t) => v.split(",").some((x) => x.trim() === t));
}

class Refused extends Error {}
const trackState = (slug: string) => {
  let s = state.get(slug);
  if (!s) state.set(slug, (s = { listedAt: 0, stoppedUntil: 0, files: new Map(), nextAt: 0, gap: minGap, robots: new Map() }));
  return s;
};
async function read(slug: string, url: string): Promise<Response> {
  const s = trackState(slug);
  const wait = s.nextAt - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait).unref());
  s.nextAt = Date.now() + s.gap;
  const res = await (fetcher ?? fetch)(url, { headers: { "User-Agent": AGENT }, signal: AbortSignal.timeout(30_000), redirect: "follow" });
  if ([401, 403, 429, 451, 503].includes(res.status)) throw new Refused(String(res.status));
  return res;
}
/** The "User-agent: *" rules of a robots.txt: path prefixes that may not be read (wildcards count up to the first one). */
export function robotsRules(text: string): { blocked: string[]; delay: number } {
  const blocked: string[] = [];
  let delay = 0;
  let mine = false;
  let inAgents = false;
  for (const line of text.split("\n")) {
    const m = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "user-agent") {
      mine = (inAgents && mine) || value === "*";
      inAgents = true;
      continue;
    }
    inAgents = false;
    if (!mine) continue;
    // A rule that starts with a wildcard ("*/feed") or only matches a query isn't about these files.
    if (key === "disallow" && /^\/[^*?]*/.test(value) && !/^\/\*/.test(value) && !value.startsWith("/?")) blocked.push(value.replace(/[*?$].*$/, ""));
    if (key === "crawl-delay") delay = Number(value) || 0;
  }
  return { blocked, delay };
}
async function allowed(slug: string, url: string): Promise<boolean> {
  const s = trackState(slug);
  const { host, pathname } = new URL(url);
  let robots = s.robots.get(host);
  if (!robots || Date.now() - robots.at > STOP_MS) {
    const res = await read(slug, new URL("/robots.txt", url).href);
    const rules = res.ok ? robotsRules((await res.text()).slice(0, 100_000)) : { blocked: [], delay: 0 };
    s.robots.set(host, (robots = { at: Date.now(), blocked: rules.blocked }));
    s.gap = Math.max(s.gap, fetcher ? 0 : Math.min(rules.delay, 60) * 1000);
  }
  return !robots.blocked.some((p) => pathname.startsWith(p));
}

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** "Sunday", "December", "6" → the date near today that is that weekday (old sheets stay listed for years), or null. */
function dateByWeekday(weekday: string, month: string, day: string, today: string): string | null {
  const m = MONTHS.indexOf(month.slice(0, 3).toLowerCase());
  if (m < 0) return null;
  for (const y of [-1, 0, 1]) {
    const d = new Date(Date.UTC(Number(today.slice(0, 4)) + y, m, Number(day), 12));
    const away = (d.getTime() - Date.parse(`${today}T12:00:00Z`)) / (24 * HOUR);
    if (away < -60 || away > 30 || d.getUTCMonth() !== m) continue;
    if (d.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }).toLowerCase() === weekday.toLowerCase()) return d.toISOString().slice(0, 10);
  }
  return null;
}
/** `date → PDF address` from a listing page. Only files on the track's own site. */
export function listedSheets(slug: string, html: string, today: string): Map<string, string> {
  const { page, file, files } = SHEET_TRACKS[slug];
  const site = (u: URL) => u.hostname.replace(/^www\./, "");
  const home = files ?? site(new URL(page));
  const out = new Map<string, string>();
  for (const m of html.replace(/\\\//g, "/").matchAll(/["']([^"'<>\n]+\.pdf)["']/gi)) {
    try {
      const url = new URL(m[1].replace(/&amp;/g, "&"), page);
      const d = file.exec(decodeURIComponent(url.pathname));
      if (!d || url.protocol !== "https:" || site(url) !== home) continue;
      const date = d.groups?.weekday
        ? dateByWeekday(d[1], d[2], d[3], today)
        : `${d[3].length === 2 ? "20" : ""}${d[3]}-${d[1].padStart(2, "0")}-${d[2].padStart(2, "0")}`;
      if (date && !out.has(date)) out.set(date, url.href);
    } catch {
      // not an address
    }
  }
  return out;
}

const parseKept = (body: string, slug: string, date: string): Sheet | null => {
  try {
    const s = JSON.parse(body);
    return s?.v === 1 && s.slug === slug && s.date === date && Array.isArray(s.races) ? s : null;
  } catch {
    return null;
  }
};
/** Sheets read before, from the store: no request to any track. `days`: the racing days wanted, by track. */
export async function loadSheets(days: Map<string, string[]>, store: SheetStore | null): Promise<void> {
  if (!store) return;
  const keys = sheetTracks().flatMap((slug) => (days.get(slug) ?? []).map((date) => [slug, date] as const));
  await Promise.all(
    keys.map(async ([slug, date]) => {
      const key = `${slug}/${date}`;
      if (sheets.has(key) || looked.has(key)) return;
      try {
        const body = await store.get(`sheets/${key}`);
        looked.add(key);
        const sheet = body ? parseKept(body, slug, date) : null;
        if (sheet) sheets.set(key, sheet);
      } catch {
        // asked again at the next refresh
      }
    }),
  );
}

async function readTrack(slug: string, dates: string[], today: string, store: SheetStore | null): Promise<number> {
  const s = trackState(slug);
  const missing = () => dates.filter((d) => !sheets.has(`${slug}/${d}`));
  const soon = new Date(Date.parse(`${today}T12:00:00Z`) - 3 * 24 * HOUR).toISOString().slice(0, 10);
  if (Date.now() < s.stoppedUntil || !missing().some((d) => d >= soon || s.files.has(d))) return 0;
  let added = 0;
  try {
    const { page } = SHEET_TRACKS[slug];
    if (Date.now() - s.listedAt >= LIST_EVERY_MS) {
      if (!(await allowed(slug, page))) throw new Refused("robots.txt");
      const res = await read(slug, page);
      s.listedAt = Date.now();
      if (res.ok) s.files = listedSheets(slug, await res.text(), today);
    }
    for (const date of missing().sort().reverse()) {
      const url = s.files.get(date);
      if (!url || !(await allowed(slug, url))) continue;
      const res = await read(slug, url);
      s.files.delete(date); // once, whatever comes of it (until the next listing)
      if (!res.ok) continue;
      const pdf = Buffer.from(await res.arrayBuffer());
      if (pdf.length > MAX_BYTES) continue;
      if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Refused("not a PDF");
      const sheet: Sheet = { v: 1, slug, date, races: parseSheet(pdf) };
      if (!sheet.races.length) {
        console.error("[track-sheets]", slug, date, "couldn't be read: the layout may have changed.");
        continue;
      }
      sheets.set(`${slug}/${date}`, sheet);
      added++;
      await store?.put(`sheets/${slug}/${date}`, JSON.stringify(sheet)).catch(() => undefined);
    }
  } catch (e) {
    if (e instanceof Refused) {
      s.stoppedUntil = Date.now() + STOP_MS;
      console.error("[track-sheets]", slug, "refused:", e.message, "- not asked again for 24 hours.");
    } else console.error("[track-sheets]", slug, "couldn't be reached.");
  }
  return added;
}

/** Reads the sheets still missing for these racing days (by track). How many are new. One run at a time. */
export function readSheets(days: Map<string, string[]>, today: string, store: SheetStore | null): Promise<number> {
  return (reading ??= Promise.all(sheetTracks().map((slug) => readTrack(slug, days.get(slug) ?? [], today, store)))
    .then((n) => n.reduce((a, b) => a + b, 0))
    .finally(() => {
      reading = null;
    }));
}
