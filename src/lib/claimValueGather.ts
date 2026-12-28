import { claimingFromCondition, isClaimingRace } from "./raceMoney";
import { formfavShareId, publicRaceByName } from "./horseShare";
import { importValueReport, valueTierFor } from "./claimGameValue";
import { storedClaimRow } from "./claimValueProfile";

/**
 * Gathers the public facts Danny saved for a Claim Game value row.
 * Horse Racing Nation entries supply the race, the tag, scratches, also-eligible, and main-track-only.
 * PedigreeQuery supplies pedigree, sex, black type, earnings, and sales. The dam's page supplies first-dam black type.
 * The Horse Racing Nation horse page supplies current sex and the last start.
 * Equibase is never requested. Vet's list stays Not checked.
 * A page that is blocked does not invent the fact it would have carried. Static facts already saved are kept.
 */

const ENTRIES = "https://entries.horseracingnation.com";
const HORSE = "https://www.horseracingnation.com";
const PQ = "https://www.pedigreequery.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const FETCH_MS = 8_000;
const CARD_LIMIT = 4;
const HORSE_LIMIT = 80;
const RECORD_LIMIT = 5000;
const LAYOFF_DAYS = 90;
const VET_NOTE = "Not checked: HISA Veterinarians' List is not publicly searchable. No current public vet's list was available.";
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;

export function setClaimValueFetch(fn: Fetcher | null) {
  fetcher = fn;
}

export function claimValueSourceAllowed(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "equibase.com" || host.endsWith(".equibase.com")) return false;
  return host === "entries.horseracingnation.com" || host === "www.horseracingnation.com" || host === "www.pedigreequery.com";
}

type Row = Record<string, any>;

export interface ParsedRunner {
  horse: string;
  sireOnEntry: string | null;
  trainer: string | null;
  jockey: string | null;
  program: string | null;
  race: number;
  claimingPrice: number;
  optional: boolean;
  scratched: boolean;
  scratchNote: string | null;
  alsoEligible: boolean;
  mainTrackOnly: boolean;
  purse: string | null;
  distance: string | null;
  conditions: string | null;
  restrictions: string | null;
  postMt: string | null;
  hrnUrl: string | null;
  age: number | null;
}

export interface ParsedPedigree {
  blocked: boolean;
  ambiguous: boolean;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sexLetter: string | null;
  foalYear: number | null;
  earningsUsd: number | null;
  record: string | null;
  ownBlackType: string | null;
  sawRecord: boolean;
  salesPq: string | null;
  maxSaleUsd: number | null;
}

export interface ParsedHorsePage {
  blocked: boolean;
  sex: string | null;
  lastStartDate: string | null;
  lastStartLine: string | null;
}

function dropTagBlocks(html: string, tag: string) {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}`;
  let out = "";
  let cursor = 0;
  while (cursor < html.length) {
    const start = lower.indexOf(open, cursor);
    if (start < 0) return out + html.slice(cursor);
    const boundary = lower[start + open.length];
    if (boundary !== ">" && boundary !== " " && boundary !== "/" && boundary !== "\t" && boundary !== "\n" && boundary !== "\r") {
      out += html.slice(cursor, start + open.length);
      cursor = start + open.length;
      continue;
    }
    const openEnd = html.indexOf(">", start);
    const end = openEnd < 0 ? -1 : lower.indexOf(close, openEnd);
    const endGt = end < 0 ? -1 : html.indexOf(">", end);
    out += html.slice(cursor, start) + " ";
    if (endGt < 0) return out;
    cursor = endGt + 1;
  }
  return out;
}

function decodeEntities(value: string) {
  return value.replace(/&(?:nbsp|amp|apos|quot|#39);/gi, (entity) => {
    const name = entity.toLowerCase();
    if (name === "&nbsp;") return " ";
    if (name === "&amp;") return "&";
    if (name === "&apos;" || name === "&#39;") return "'";
    return '"';
  });
}

function textOf(html: string) {
  const withoutBlocks = dropTagBlocks(dropTagBlocks(html, "script"), "style");
  return decodeEntities(withoutBlocks.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function dollars(value: string) {
  const amounts: number[] = [];
  for (const match of value.matchAll(/\$([\d,]+(?:\.\d+)?)\s*([KkMm])?/g)) {
    let amount = Number(match[1].replace(/,/g, ""));
    const suffix = (match[2] ?? "").toUpperCase();
    if (suffix === "K") amount *= 1000;
    if (suffix === "M") amount *= 1_000_000;
    if (Number.isFinite(amount) && amount >= 1000) amounts.push(Math.round(amount));
  }
  return amounts;
}

function whole(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function asObject(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function oneDecimal(value: number) {
  return (Math.round(value * 10) / 10).toFixed(1);
}

function mtLabel(iso: string) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const mt = new Date(ms - 7 * 60 * 60 * 1000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hour24 = mt.getUTCHours();
  const hour = hour24 % 12 || 12;
  const minute = String(mt.getUTCMinutes()).padStart(2, "0");
  const ampm = hour24 >= 12 ? "PM" : "AM";
  return `${days[mt.getUTCDay()]} ${months[mt.getUTCMonth()]} ${mt.getUTCDate()} ${hour}:${minute} ${ampm} MT`;
}

function titleTrack(slug: string) {
  return slug.replace(/-/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** Table cells the way Danny split a PedigreeQuery page. */
export function pedigreeCells(html: string) {
  const stripped = dropTagBlocks(dropTagBlocks(html, "script"), "style");
  const parts = stripped.split(/<t[dh]\b[^>]*>/i).slice(1);
  return parts.map((part) => textOf(part.split(/<\/t[dh]>|<\/tr>/i)[0] ?? ""));
}

function raceSlices(html: string) {
  const headers = [...html.matchAll(/<a\b[^>]*class="[^"]*\brace-header\b[^"]*"[^>]*>[\s\S]*?<\/a>/gi)];
  if (headers.length) {
    return headers.flatMap((mark, index) => {
      const race = Number(mark[0].match(/Race\s*#\s*(\d+)/i)?.[1] ?? "");
      if (!Number.isInteger(race) || race < 1 || race > 20) return [];
      const slice = html.slice(mark.index ?? 0, headers[index + 1]?.index ?? html.length);
      const dt = mark[0].match(/\bdatetime="([^"]+)"/i)?.[1] ?? "";
      return [{ race, slice, postMt: dt ? mtLabel(dt) : null }];
    });
  }
  const marks = [...html.matchAll(/<a\b[^>]*\bid="race-(\d+)"[^>]*>/gi)];
  return marks.flatMap((mark, index) => {
    const race = Number(mark[1]);
    if (!Number.isInteger(race) || race < 1 || race > 20) return [];
    return [{ race, slice: html.slice(mark.index ?? 0, marks[index + 1]?.index ?? html.length), postMt: null as string | null }];
  });
}

function labeledCell(row: string, label: string) {
  return row.match(new RegExp(`<td\\b[^>]*data-label="[^"]*${label}[^"]*"[^>]*>([\\s\\S]*?)<\\/td>`, "i"))?.[1] ?? "";
}

function horseUrl(href: string) {
  const raw = href.trim();
  if (raw.startsWith(HORSE + "/")) return raw.split("?")[0];
  if (raw.startsWith("/horse/")) return `${HORSE}${raw.split("?")[0]}`;
  return null;
}

/** Claiming and optional-claiming runners on one Horse Racing Nation entries page. */
export function parseHrnClaimCard(html: string): ParsedRunner[] {
  const runners: ParsedRunner[] = [];
  for (const race of raceSlices(html)) {
    const distance = textOf(race.slice.match(/class="[^"]*\brace-distance\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    if (/\b\d+\s*Y\b/.test(distance)) continue;
    const conditions = distance;
    const restrictions = textOf(race.slice.match(/class="[^"]*\brace-restrictions\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    if (!isClaimingRace(conditions)) continue;
    const price = claimingFromCondition(conditions)?.price ?? null;
    if (price == null) continue;
    const heads = [...race.slice.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((item) => textOf(item[1]));
    if (heads.some((head) => /^fin(?:ish)?$/i.test(head))) continue;
    const purse = textOf(race.slice.match(/class="[^"]*\brace-purse\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    const time = textOf(race.slice.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i)?.[1] ?? "");
    for (const row of race.slice.split(/<tr\b/i).slice(1)) {
      const link = row.match(/<a\b[^>]*class="[^"]*\bhorse-link\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!link) continue;
      const horse = textOf(link[2]);
      if (!horse) continue;
      const horseCell = labeledCell(row, "Horse");
      const trainerCell = labeledCell(row, "Trainer");
      const people = [...trainerCell.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((item) => textOf(item[1])).filter(Boolean);
      const sire = textOf((horseCell || row).match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? "") || null;
      const rowText = textOf(row);
      const scratch = textOf(row.match(/<td\b[^>]*class="[^"]*\btable-entries-scratch-col\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "");
      const age = rowText.match(/\b([2-9]|1[0-5])\s*(?:yo|y\.o\.)\b/i);
      const program = textOf(row.match(/data-label="Program Number:\s*([^"]+)"/i)?.[1] ?? "");
      runners.push({
        horse,
        sireOnEntry: sire,
        trainer: people[0] ?? null,
        jockey: people[1] ?? null,
        program: program || null,
        race: race.race,
        claimingPrice: price,
        optional: /optional\s+claim/i.test(conditions),
        scratched: /\bscr\b|scratch/i.test(scratch) || /\(scratched\)/i.test(rowText),
        scratchNote: scratch || null,
        alsoEligible: /also-eligible/i.test(rowText),
        mainTrackOnly: /main track|\bmto\b/i.test(rowText),
        purse: purse || null,
        distance: distance || null,
        conditions: conditions || null,
        restrictions: restrictions || null,
        postMt: race.postMt || time || null,
        hrnUrl: horseUrl(link[1]),
        age: age ? Number(age[1]) : null,
      });
    }
  }
  return runners;
}

function ancestorName(cell: string) {
  const match = cell.match(/^([A-Z0-9][A-Z0-9 .'&()/-]*?)\s*\([A-Z]{2,3}\)/);
  if (!match) return null;
  return match[1].replace(/\*/g, "").trim().replace(/\b[A-Z]{2,}\b/g, (word) => word.charAt(0) + word.slice(1).toLowerCase()).replace(/\b([A-Z])\b/g, (letter) => letter.toUpperCase());
}

function tidyName(value: string) {
  return value
    .trim()
    .replace(/\b([A-Z])([A-Z]+)\b/g, (_, first: string, rest: string) => first + rest.toLowerCase());
}

/** Pedigree, sex, black type, earnings, and sales from one PedigreeQuery horse page. */
export function parsePedigreeQuery(html: string): ParsedPedigree {
  const empty: ParsedPedigree = {
    blocked: false,
    ambiguous: false,
    sire: null,
    dam: null,
    damSire: null,
    sexLetter: null,
    foalYear: null,
    earningsUsd: null,
    record: null,
    ownBlackType: null,
    sawRecord: false,
    salesPq: null,
    maxSaleUsd: null,
  };
  if (/captcha|access denied|just a moment/i.test(html) || textOf(html).length < 40) return { ...empty, blocked: true };
  const cells = pedigreeCells(html);
  const fresh = cells.filter((cell) => /fresh look/i.test(cell)).length;
  if (fresh > 1 || /horses found|matches for/i.test(textOf(html))) return { ...empty, ambiguous: true };
  const start = cells.findIndex((cell) => /fresh look/i.test(cell));
  const segment = start >= 0 ? cells.slice(start + 1) : cells;
  const header = segment.find((cell) => /\b(19|20)\d\d\b/.test(cell) && /\b[FCGHMR]\b/.test(cell)) ?? segment.find(Boolean) ?? "";
  const sex = header.match(/\b(?:dkb\/br|b|ch|gr\/r|gr|blk|ro|br)\.\s*([FCGHMR])\b/);
  const year = header.match(/\b(19\d\d|20\d\d)\b/);
  const infoAt = segment.findIndex((cell) => /\(\s*CLOSE\s*\)/i.test(cell) || /\d+\s*sts?:/i.test(cell) || /\d+\s*Starts?:/i.test(cell));
  const after = infoAt >= 0 ? segment.slice(infoAt + 1) : segment.slice(1);
  const ancestors: string[] = [];
  for (const cell of after) {
    if (/family summary/i.test(cell)) break;
    const name = ancestorName(cell);
    if (name) ancestors.push(name);
  }
  const cross = textOf(html).match(/\b([A-Z][A-Za-z0-9'’. -]{1,40})\s+-\s+([A-Z][A-Za-z0-9'’. -]{1,40}),\s+by\s+([A-Z][A-Za-z0-9'’. -]{1,40})/);
  const recordCell = segment.find((cell) => /\d+\s*(?:sts?|Starts?):/i.test(cell)) ?? "";
  const record = recordCell.match(/(\d+\s*Starts?:\s*[\d\s-]+,\s*\$[\d,]+)/i)?.[1] ?? recordCell.match(/(\d+\s*sts?:\s*[\d-]+)/i)?.[1] ?? null;
  const earnings = dollars(recordCell)[0] ?? (record ? dollars(record)[0] : null) ?? null;
  const blackCell = segment.find((cell) => /At\s+\d+\s*:/i.test(cell) && /Stakes|\bS\.|\bG[1-3]\b|Listed|\bH\./i.test(cell));
  const saleCell = segment.find((cell) => /\b(?:KEE|FTK|OBS|BAR|FTN)[A-Z]*\s*'?\d{2,4}\s+\$[\d,]+/i.test(cell));
  const saleMatch = saleCell?.match(/\b((?:KEE|FTK|OBS|BAR|FTN)[A-Z]*\s*'?\d{2,4}\s+\$[\d,]+(?:\s*[KkMm])?)/i);
  return {
    ...empty,
    sire: ancestors[0] ?? (cross ? tidyName(cross[1]) : null),
    dam: ancestors[1] ?? (cross ? tidyName(cross[2]) : null),
    damSire: ancestors[4] ?? (cross ? tidyName(cross[3]) : null),
    sexLetter: sex?.[1] ?? null,
    foalYear: year ? Number(year[1]) : null,
    earningsUsd: earnings,
    record: record?.replace(/\s+/g, " ").trim() ?? null,
    ownBlackType: blackCell?.replace(/\s+/g, " ").trim().slice(0, 4000) ?? null,
    sawRecord: !!record,
    salesPq: saleMatch?.[1]?.replace(/\s+/g, " ").trim() ?? null,
    maxSaleUsd: saleMatch ? dollars(saleMatch[1])[0] ?? null : null,
  };
}

/** Current sex and last start from one Horse Racing Nation horse page. */
export function parseHrnHorse(html: string): ParsedHorsePage {
  if (/captcha|access denied|just a moment/i.test(html) || textOf(html).length < 20) {
    return { blocked: true, sex: null, lastStartDate: null, lastStartLine: null };
  }
  const text = textOf(html);
  const labeled = text.match(/\bSex:\s*(Gelding|Filly|Mare|Colt|Horse|Ridgling)\b/i);
  const row = html.match(/<tr\b[^>]*>[\s\S]*?\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b[\s\S]*?<\/tr>/i);
  const us = row?.[1] ?? text.match(/\b(\d{1,2}\/\d{1,2}\/\d{2,4})\b/)?.[1] ?? null;
  let last: string | null = null;
  if (us) {
    const parts = us.split("/");
    const year = parts[2].length === 2 ? `20${parts[2]}` : parts[2];
    last = `${year}-${parts[0].padStart(2, "0")}-${parts[1].padStart(2, "0")}`;
  }
  const iso = !last ? text.match(/\b(20\d\d-\d\d-\d\d)\b/)?.[1] ?? null : null;
  return {
    blocked: false,
    sex: labeled?.[1]?.toLowerCase() ?? null,
    lastStartDate: last ?? iso,
    lastStartLine: row ? textOf(row[0]).slice(0, 500) : null,
  };
}

function pqSex(letter: string | null) {
  if (letter === "F") return "female (F)";
  if (letter === "M") return "female (M)";
  if (letter === "C") return "colt";
  if (letter === "G") return "gelding";
  if (letter === "H") return "horse";
  if (letter === "R") return "ridgling";
  return "";
}

function sexFrom(letter: string | null, hrn: string | null, age: number | null, femaleOnly: boolean) {
  const pq = pqSex(letter);
  const hrnSex = hrn === "horse" ? "horse" : hrn;
  const low = pq.toLowerCase();
  if (hrnSex === "gelding" || low === "gelding") {
    const extra = hrnSex === "gelding" && low !== "gelding" && (low === "colt" || low === "horse")
      ? " (PedigreeQuery listed colt/horse; HRN horse profile confirms gelding.)"
      : "";
    return { value: "gelding", sex_line: `Sex: GELDING — NO BREEDING FUTURE.${extra}`, breeding_future_category: "gelding", is_gelding: true, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  if (hrnSex === "ridgling" || low === "ridgling") {
    return { value: "ridgling", sex_line: "Sex: RIDGLING — BREEDING PROSPECT UNCERTAIN.", breeding_future_category: "ridgling", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  if (low === "female (m)" || hrnSex === "mare" || (low === "female (f)" && age != null && age >= 5)) {
    return { value: "mare", sex_line: "Sex: MARE — breeding-future prospect.", breeding_future_category: "breeding_future", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  if (low === "female (f)" || hrnSex === "filly") {
    return { value: "filly", sex_line: "Sex: FILLY — breeding-future prospect.", breeding_future_category: "breeding_future", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  if (!letter && !hrnSex && femaleOnly) {
    return { value: "filly/mare", sex_line: "Sex: FILLY/MARE (female-only race) — breeding-future prospect.", breeding_future_category: "breeding_future", is_gelding: false, pq_sex: null, hrn_sex: null };
  }
  if (low === "horse" || hrnSex === "horse" || (low === "colt" && age != null && age >= 5)) {
    const caveat = hrnSex ? "" : " (Verify current gelding status on official program; not checked on HRN.)";
    return { value: "entire horse", sex_line: `Sex: ENTIRE HORSE (ungelded male) — breeding-future prospect.${caveat}`, breeding_future_category: "breeding_future", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  if (low === "colt" || hrnSex === "colt") {
    const caveat = hrnSex ? "" : " (Verify current gelding status on official program; not checked on HRN.)";
    return { value: "colt", sex_line: `Sex: COLT — breeding-future prospect.${caveat}`, breeding_future_category: "breeding_future", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
  }
  return { value: "not verified", sex_line: "Sex: SEX NOT VERIFIED.", breeding_future_category: "unverified", is_gelding: false, pq_sex: pq || null, hrn_sex: hrnSex };
}

function sexFromRow(row: Row) {
  return {
    value: String(row.sex ?? "not verified"),
    sex_line: String(row.sex_line ?? "Sex: SEX NOT VERIFIED."),
    breeding_future_category: String(row.breeding_future_category ?? "unverified"),
    is_gelding: row.is_gelding === true,
    pq_sex: null as string | null,
    hrn_sex: null as string | null,
  };
}

function chooseSex(fresh: ReturnType<typeof sexFrom>, row: Row | null) {
  if (!row?.sex) return fresh;
  const staticSex = row.is_gelding === true || row.sex === "gelding" || row.breeding_future_category === "gelding" || row.sex === "filly" || row.sex === "mare" || row.sex === "filly/mare";
  if (staticSex) return sexFromRow(row);
  if (fresh.value === "not verified") return sexFromRow(row);
  return fresh;
}

function whyValue(input: { own: boolean; dam: boolean; earnings: number | null; sale: number | null; tag: number }) {
  const parts: string[] = [];
  if (input.own) parts.push("own black type");
  if (input.dam) parts.push("black-type first dam");
  if (input.sale != null && input.tag > 0) {
    parts.push(`auction sale $${input.sale.toLocaleString("en-US")} (${oneDecimal(input.sale / input.tag)}x $${input.tag.toLocaleString("en-US")} tag)`);
  }
  if (input.earnings != null && input.tag > 0) {
    parts.push(`career earnings $${input.earnings.toLocaleString("en-US")} (${oneDecimal(input.earnings / input.tag)}x $${input.tag.toLocaleString("en-US")} tag)`);
  }
  if (!parts.length) return "No standout public value signals (black type, high sale vs. tag, or high earnings vs. tag) found in checked sources.";
  return `${parts.join("; ")}.`;
}

function daysBetween(later: string, earlier: string) {
  const end = Date.parse(`${later}T00:00:00Z`);
  const start = Date.parse(`${earlier}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.round((end - start) / 86_400_000);
}

function pqSlug(name: string) {
  const cleaned = name.trim().toLowerCase().replace(/['.',]/g, "").replace(/\s+/g, " ").trim().replace(/ /g, "+");
  return encodeURIComponent(cleaned).replace(/%2B/g, "+");
}

function httpsOnly(value: unknown) {
  return typeof value === "string" && value.startsWith("https://") ? value : null;
}

async function readPage(url: string, seen: Map<string, { blocked: boolean; html: string; status: number }>) {
  const cached = seen.get(url);
  if (cached) return cached;
  const blocked = { blocked: true, html: "", status: 0 };
  if (!claimValueSourceAllowed(url)) {
    seen.set(url, blocked);
    return blocked;
  }
  if (process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() === "off") {
    seen.set(url, blocked);
    return blocked;
  }
  if (process.env.NODE_ENV === "test" && !fetcher) {
    seen.set(url, blocked);
    return blocked;
  }
  const run = fetcher ?? fetch;
  try {
    const response = await run(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
      const result = { blocked: true, html: "", status: response.status };
      seen.set(url, result);
      return result;
    }
    const html = await response.text();
    if (!response.ok || /captcha|access denied|just a moment/i.test(html.slice(0, 800))) {
      const result = { blocked: true, html: "", status: response.status };
      seen.set(url, result);
      return result;
    }
    const result = { blocked: false, html, status: response.status };
    seen.set(url, result);
    return result;
  } catch {
    seen.set(url, blocked);
    return blocked;
  }
}

function emptyPedigree(blocked: boolean): ParsedPedigree {
  return { ...parsePedigreeQuery(""), blocked };
}

/** HTML for one PedigreeQuery slug. The request stays on the existing allowlisted reader. */
export async function readPedigreeQuerySlug(slug: string): Promise<string | null> {
  if (!/^[a-z0-9+]{1,80}$/.test(slug)) return null;
  const seen = new Map<string, { blocked: boolean; html: string; status: number }>();
  const page = await readPage(`${PQ}/${slug}`, seen);
  if (page.blocked || !page.html) return null;
  return page.html;
}

/** One PedigreeQuery horse or dam page. The caller decides whether a dam page is still needed. */
export async function fetchPedigreePage(name: string): Promise<{ blocked: boolean; ambiguous: boolean; pedigree: ParsedPedigree; status: number }> {
  const cleaned = name.trim();
  if (!cleaned) return { blocked: true, ambiguous: false, pedigree: emptyPedigree(true), status: 0 };
  const seen = new Map<string, { blocked: boolean; html: string; status: number }>();
  const page = await readPage(`${PQ}/${pqSlug(cleaned)}`, seen);
  if (page.blocked) return { blocked: true, ambiguous: false, pedigree: emptyPedigree(true), status: page.status };
  const pedigree = parsePedigreeQuery(page.html);
  return { blocked: pedigree.blocked, ambiguous: pedigree.ambiguous, pedigree, status: page.status };
}

function vetList() {
  return { checked: false, on_list: null, status_note: VET_NOTE, sources: [] as string[] };
}

function tierFor(price: number, given: unknown) {
  const name = typeof given === "string" ? given : "";
  if (name === "$50k+" || name === "$25k-$49k" || name === "$10k-$24k" || name === "Under $10k") return name;
  return valueTierFor(price);
}

async function stayblzFor(name: string, trainer: string | null) {
  const id = formfavShareId({ code: "gallops", name });
  const path = `/h/${id}?promptFollow=1`;
  const source = `https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=${encodeURIComponent(name)}`;
  const base = {
    profile_url: `https://stayblz-app.com${path}`,
    profile_path: path,
    source,
    stayblz_name: name,
    stayblz_trainer: null as string | null,
    matched_trainer: null as boolean | null,
    trainer_match_type: null as string | null,
    has_stayblz_race_data: false,
    stayblz_starts_window: null as string | null,
    stayblz_starts_in_window: null as number | null,
    profile_has_value_logic: true,
    profile_data_gap_note: "The public horse card can still have a blank pedigree. This saved claim value is what the horse profile shows.",
    last_checked_mt: null as string | null,
    racedWithin30d: false,
  };
  try {
    const card = await publicRaceByName("gallops", name);
    if (!card) return base;
    const cardTrainer = card.trainer?.trim() || null;
    const window = card.statsWindow === "30-day" ? "30-day" : card.statsWindow === "career" && (card.starts ?? 0) > 0 ? "career" : null;
    const starts = window === "30-day" ? card.recentRaces : window === "career" ? card.starts : null;
    const match = cardTrainer && trainer ? fold(cardTrainer) === fold(trainer) : null;
    return {
      ...base,
      stayblz_trainer: cardTrainer,
      matched_trainer: match,
      trainer_match_type: match == null ? null : match ? "exact" : "mismatch",
      has_stayblz_race_data: window != null,
      stayblz_starts_window: window,
      stayblz_starts_in_window: starts,
      racedWithin30d: window === "30-day" && (starts ?? 0) > 0,
    };
  } catch {
    return base;
  }
}

function layoffFor(input: { date: string; lastStart: string | null; line: string | null; source: string | null; racedWithin30d: boolean; stayblzSource: string }) {
  const days = input.lastStart ? daysBetween(input.date, input.lastStart) : null;
  if (input.lastStart && days != null && days >= 0) {
    return {
      checked: true,
      method: "HRN horse profile past performances",
      threshold_days: LAYOFF_DAYS,
      last_start_date: input.lastStart,
      days_since_last_start: days,
      is_long_layoff: days >= LAYOFF_DAYS,
      last_start_line: input.line,
      stayblz_raced_within_30d: input.racedWithin30d,
      sources: input.source ? [input.source] : [],
      days_since_last_start_for_entry: days,
      is_long_layoff_for_entry: days >= LAYOFF_DAYS,
    };
  }
  if (input.racedWithin30d) {
    return {
      checked: true,
      method: "Stayblz public share 30-day window (at least 1 start in last 30 days; exact date not shown)",
      threshold_days: LAYOFF_DAYS,
      last_start_date: null,
      days_since_last_start: null,
      is_long_layoff: false,
      last_start_line: null,
      stayblz_raced_within_30d: true,
      sources: [input.stayblzSource],
      days_since_last_start_for_entry: null,
      is_long_layoff_for_entry: false,
    };
  }
  return {
    checked: false,
    method: "not_checked",
    threshold_days: LAYOFF_DAYS,
    last_start_date: null,
    days_since_last_start: null,
    is_long_layoff: null,
    last_start_line: null,
    stayblz_raced_within_30d: false,
    sources: [] as string[],
    days_since_last_start_for_entry: null,
    is_long_layoff_for_entry: null,
  };
}

function flagsFor(runner: { scratched: boolean; alsoEligible: boolean; mainTrackOnly: boolean; optional: boolean }) {
  return [
    runner.scratched ? "SCRATCHED (shown as scratched on the Horse Racing Nation entries page)" : "",
    runner.alsoEligible ? "ALSO-ELIGIBLE" : "",
    runner.mainTrackOnly ? "Main Track only (per entries page)" : "",
    runner.optional ? "OPTIONAL CLAIMING: Confirm claim eligibility (entries do not show whether this horse is entered for the tag)" : "",
  ].filter(Boolean);
}

function pedigreeLine(sire: string | null, dam: string | null, damSire: string | null) {
  if (!sire || !dam) return null;
  return `${sire} x ${dam}${damSire ? `, by ${damSire}` : ""}`;
}

export function cardsFromBody(body: unknown): { slug: string; date: string; track?: string }[] | { error: string; code: string } {
  const record = asObject(body);
  if (!Array.isArray(record.cards) || !record.cards.length) return { error: "Name the track cards to read.", code: "cards_required" };
  if (record.cards.length > CARD_LIMIT) return { error: `Send up to ${CARD_LIMIT} track cards.`, code: "cards_invalid" };
  const cards: { slug: string; date: string; track?: string }[] = [];
  for (const item of record.cards) {
    const card = asObject(item);
    const slug = String(card.slug ?? "").trim().toLowerCase();
    const date = String(card.date ?? "").trim();
    const track = String(card.track ?? "").trim();
    if (!SLUG.test(slug) || !DAY.test(date)) return { error: "Each card needs a track slug and a date.", code: "cards_invalid" };
    cards.push({ slug, date, track: track || undefined });
  }
  return cards;
}

function savedFacts(row: Row | null) {
  if (!row) return null;
  const dam = asObject(row.first_dam);
  const sales = asObject(row.sales_history);
  return {
    sire: typeof row.sire === "string" ? row.sire : null,
    dam: typeof row.dam === "string" ? row.dam : null,
    damSire: typeof row.dam_sire === "string" ? row.dam_sire : null,
    pedigreeStatus: typeof row.pedigree_status === "string" ? row.pedigree_status : null,
    pedigreeSource: httpsOnly(row.pedigree_source),
    ownText: typeof row.own_black_type_text === "string" ? row.own_black_type_text : null,
    ownConfirmed: row.own_black_type_confirmed === true,
    ownSource: httpsOnly(row.own_black_type_source),
    earnings: whole(row.earnings_usd),
    record: typeof row.record_text === "string" ? row.record_text : null,
    saleText: typeof sales.sales_pq === "string" ? sales.sales_pq : null,
    saleAmount: whole(sales.max_sale_price_usd),
    firstDam: dam,
    age: whole(row.age),
  };
}

function firstDamFrom(input: { name: string | null; page: ParsedPedigree | null; url: string | null; saved: Row | null; blocked: boolean }) {
  const saved = input.saved ?? {};
  const savedText = typeof saved.dam_black_type_text === "string" ? saved.dam_black_type_text : null;
  const savedRecord = typeof saved.dam_record === "string" ? saved.dam_record : null;
  const freshText = input.page?.ownBlackType ?? null;
  const freshRecord = input.page?.record ?? null;
  const useFresh = !!input.page && !input.page.blocked && !input.page.ambiguous && (!!freshText || !!freshRecord);
  if (!useFresh && (savedText || savedRecord)) {
    return { ...saved, dam_name: saved.dam_name ?? input.name, checked: saved.checked === true || !!savedText || !!savedRecord };
  }
  if (useFresh && input.page) {
    const none = !freshText && input.page.sawRecord ? "No black type listed on PedigreeQuery" : null;
    return {
      dam_name: input.name,
      dam_pq_url: input.url,
      dam_year: input.page.foalYear ? String(input.page.foalYear) : null,
      dam_record: freshRecord,
      dam_earnings_usd: input.page.earningsUsd,
      dam_black_type_confirmed: !!freshText,
      dam_black_type_text: freshText ?? none,
      checked: true,
      sources: input.url ? [input.url] : [],
    };
  }
  return {
    dam_name: input.name,
    dam_pq_url: input.blocked ? null : input.url,
    dam_black_type_confirmed: false,
    dam_black_type_text: null,
    dam_record: null,
    checked: false,
    sources: [] as string[],
  };
}

/** One saved cache record becomes the same inventory rows the value report stores. */
export function itemsFromCacheRecord(record: unknown) {
  const row = asObject(record);
  const identity = asObject(row.identity);
  const horse = typeof identity.horse === "string" ? identity.horse.trim() : "";
  if (!horse || !Array.isArray(row.entries_snapshot)) return [];
  const pedigree = asObject(row.pedigree);
  const sex = asObject(row.sex);
  const evidence = asObject(row.value_evidence);
  const own = asObject(evidence.own_black_type);
  const dam = asObject(evidence.first_dam);
  const career = asObject(evidence.record_and_earnings);
  const sales = asObject(evidence.sales_history);
  const risk = asObject(row.risk_flags);
  const layoff = asObject(risk.layoff);
  const stay = asObject(row.stayblz);
  const items: Row[] = [];
  for (const entry of row.entries_snapshot) {
    const start = asObject(entry);
    const price = whole(start.claiming_price);
    const date = typeof start.date === "string" && DAY.test(start.date) ? start.date : null;
    const track = typeof start.track === "string" ? start.track.trim() : "";
    if (!price || price <= 0 || !date || !track) continue;
    const tier = tierFor(price, start.tier);
    const lastStart = typeof layoff.last_start_date === "string" && DAY.test(layoff.last_start_date) ? layoff.last_start_date : null;
    const days = lastStart ? daysBetween(date, lastStart) : null;
    const longLayoff = days != null && days >= 0 ? days >= LAYOFF_DAYS : null;
    const earnings = whole(career.earnings_usd);
    const sale = whole(sales.max_sale_price_usd);
    const ownText = typeof own.text === "string" ? own.text : null;
    const damText = typeof dam.dam_black_type_text === "string" ? dam.dam_black_type_text : null;
    const profile = httpsOnly(stay.profile_url) ?? `https://stayblz-app.com/h/${formfavShareId({ code: "gallops", name: horse })}?promptFollow=1`;
    items.push({
      horse,
      why_value: whyValue({ own: own.confirmed === true && !!ownText, dam: dam.dam_black_type_confirmed === true && !!damText, earnings, sale, tag: price }),
      age_2026: whole(identity.age_2026),
      is_mto: start.is_mto === true || /main track|\bmto\b/i.test(String(start.scratch_note ?? "")) || (Array.isArray(start.flags) && start.flags.some((flag) => /main track|\bmto\b/i.test(String(flag)))),
      equibase_status: "not verified",
      hrn_url: httpsOnly(identity.hrn_url),
      entry: { ...start, claiming_price: price, tier, date, track },
      sex,
      pedigree,
      stayblz: { ...stay, profile_url: profile, profile_has_value_logic: true },
      value_evidence: evidence,
      value_score: null,
      layoff: lastStart && days != null && days >= 0
        ? { ...layoff, checked: true, days_since_last_start: days, is_long_layoff: longLayoff, days_since_last_start_for_entry: days, is_long_layoff_for_entry: longLayoff }
        : { ...layoff, checked: layoff.checked === true && layoff.method !== "not_checked", is_long_layoff: layoff.is_long_layoff === true ? true : layoff.is_long_layoff === false ? false : null },
      vets_list: vetList(),
    });
  }
  return items;
}

function reportBody(title: string, inventory: Record<string, Row[]>, counts: Row) {
  return {
    meta: {
      title,
      generated: new Date().toISOString(),
      source_used: "Horse Racing Nation entries, PedigreeQuery, and Horse Racing Nation horse pages. Equibase was not requested.",
      vets_list_note: VET_NOTE,
      layoff_threshold_days: LAYOFF_DAYS,
    },
    counts,
    standouts_by_tier: {},
    inventory,
  };
}

function grouped(items: Row[]) {
  const inventory: Record<string, Row[]> = { "$50k+": [], "$25k-$49k": [], "$10k-$24k": [], "Under $10k": [] };
  for (const item of items) {
    const tier = tierFor(whole(asObject(item.entry).claiming_price) ?? 0, asObject(item.entry).tier);
    inventory[tier].push(item);
  }
  return inventory;
}

async function saveGather(userId: string, title: string, items: Row[], extra: Row) {
  const saved = await importValueReport(userId, reportBody(title, grouped(items), { claiming_races: items.length }));
  if ("error" in saved && saved.error) return saved;
  return {
    ...saved,
    ...extra,
    notChecked: ["vet's list", "equibase"],
    equibase: "not requested",
    sources: {
      entries: ENTRIES,
      pedigree: PQ,
      horse: HORSE,
      stayblz: "https://api.stayblz-app.com/api/public/racing-horses/share",
      equibase: "not requested",
      vetsList: "Not checked",
    },
  };
}

export async function gatherClaimValues(userId: string, body: unknown) {
  const record = asObject(body);
  const hasCards = Array.isArray(record.cards);
  const hasRecords = Array.isArray(record.records);
  if (hasCards && hasRecords) return { error: "Send track cards or saved horse records, not both.", code: "gather_invalid" };
  if (hasRecords) return saveCache(userId, record.records);
  if (!hasCards) return { error: "Name the track cards to read, or send saved horse records.", code: "cards_required" };
  if (process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() === "off") {
    return { error: "Claim value gather is turned off.", code: "gather_off" };
  }
  const cards = cardsFromBody(body);
  if ("error" in cards) return cards;
  const seen = new Map<string, { blocked: boolean; html: string; status: number }>();
  const blocked: string[] = [];
  const runners: Array<ParsedRunner & { slug: string; date: string; track: string; entriesSource: string }> = [];
  for (const card of cards) {
    const url = `${ENTRIES}/entries-results/${card.slug}/${card.date}`;
    const page = await readPage(url, seen);
    if (page.blocked) {
      blocked.push(url);
      continue;
    }
    const track = card.track || titleTrack(card.slug);
    for (const runner of parseHrnClaimCard(page.html)) {
      if (runners.length >= HORSE_LIMIT) break;
      runners.push({ ...runner, slug: card.slug, date: card.date, track, entriesSource: url });
    }
  }
  if (!runners.length) return { error: "No claiming horses could be read from those cards.", code: "entries_unreadable", blocked, equibase: "not requested" };
  const items: Row[] = [];
  let reused = 0;
  for (const runner of runners) {
    const savedRow = await storedClaimRow(runner.horse);
    const saved = savedFacts(savedRow);
    const horsePage = runner.hrnUrl ? await readPage(runner.hrnUrl, seen) : { blocked: true, html: "", status: 0 };
    if (horsePage.blocked && runner.hrnUrl) blocked.push(runner.hrnUrl);
    const hrn = horsePage.blocked ? { blocked: true, sex: null, lastStartDate: null, lastStartLine: null } : parseHrnHorse(horsePage.html);
    const storedPq = saved?.pedigreeSource && claimValueSourceAllowed(saved.pedigreeSource) ? saved.pedigreeSource : null;
    const pqUrl = storedPq ?? `${PQ}/${pqSlug(runner.horse)}`;
    const pqPage = await readPage(pqUrl, seen);
    if (pqPage.blocked) blocked.push(pqUrl);
    const pq = pqPage.blocked ? emptyPedigree(true) : parsePedigreeQuery(pqPage.html);
    const pedigreeBlocked = pq.blocked || pq.ambiguous;
    const sire = !pedigreeBlocked && pq.sire ? pq.sire : saved?.sire ?? runner.sireOnEntry;
    const dam = !pedigreeBlocked && pq.dam ? pq.dam : saved?.dam ?? null;
    const damSire = !pedigreeBlocked && pq.damSire ? pq.damSire : saved?.damSire ?? null;
    if (pedigreeBlocked && saved?.sire && saved.dam) reused += 1;
    const age = runner.age ?? (!pedigreeBlocked && pq.foalYear ? Number(runner.date.slice(0, 4)) - pq.foalYear : saved?.age ?? null);
    const freshSex = sexFrom(pedigreeBlocked ? null : pq.sexLetter, hrn.blocked ? null : hrn.sex, age, /fillies/i.test(runner.restrictions ?? "") && !/colts/i.test(runner.restrictions ?? ""));
    const sex = chooseSex(freshSex, savedRow);
    const earnings = !pedigreeBlocked && pq.earningsUsd != null ? pq.earningsUsd : saved?.earnings ?? null;
    const recordText = !pedigreeBlocked && pq.record ? pq.record : saved?.record ?? null;
    const saleAmount = !pedigreeBlocked && pq.maxSaleUsd != null ? Math.max(pq.maxSaleUsd, saved?.saleAmount ?? 0) : saved?.saleAmount ?? null;
    const saleText = !pedigreeBlocked && pq.salesPq ? pq.salesPq : saved?.saleText ?? null;
    const ownText = !pedigreeBlocked && pq.ownBlackType
      ? pq.ownBlackType
      : saved?.ownText
        ? saved.ownText
        : !pedigreeBlocked && pq.sawRecord
          ? "No black type listed on PedigreeQuery"
          : null;
    const ownConfirmed = !pedigreeBlocked && !!pq.ownBlackType ? true : ownText != null && saved?.ownConfirmed === true && ownText === saved.ownText;
    const damUrl = httpsOnly(saved?.firstDam?.dam_pq_url) && claimValueSourceAllowed(String(saved?.firstDam?.dam_pq_url))
      ? String(saved?.firstDam?.dam_pq_url)
      : dam
        ? `${PQ}/${pqSlug(dam)}`
        : null;
    const savedDamText = typeof saved?.firstDam?.dam_black_type_text === "string" ? saved.firstDam.dam_black_type_text : null;
    const savedDamRecord = typeof saved?.firstDam?.dam_record === "string" ? saved.firstDam.dam_record : null;
    let damPage: ParsedPedigree | null = null;
    let damBlocked = false;
    if (damUrl && !savedDamText && !savedDamRecord) {
      const loaded = await readPage(damUrl, seen);
      damBlocked = loaded.blocked;
      if (loaded.blocked) blocked.push(damUrl);
      else damPage = parsePedigreeQuery(loaded.html);
    }
    const firstDam = firstDamFrom({ name: dam, page: damPage, url: damUrl, saved: savedDamText || savedDamRecord ? saved?.firstDam ?? null : null, blocked: damBlocked });
    const stay = await stayblzFor(runner.horse, runner.trainer);
    const tier = tierFor(runner.claimingPrice, null);
    const damConfirmed = firstDam.dam_black_type_confirmed === true && typeof firstDam.dam_black_type_text === "string" && !/^no black type listed/i.test(firstDam.dam_black_type_text);
    items.push({
      horse: runner.horse,
      why_value: whyValue({
        own: ownConfirmed && !!ownText && !/^no black type listed/i.test(ownText),
        dam: damConfirmed,
        earnings,
        sale: saleAmount,
        tag: runner.claimingPrice,
      }),
      age_2026: age,
      is_mto: runner.mainTrackOnly,
      equibase_status: "not verified",
      hrn_url: runner.hrnUrl,
      entry: {
        track: runner.track,
        track_slug: runner.slug,
        date: runner.date,
        race: runner.race,
        program: runner.program,
        post_mt: runner.postMt,
        distance_surface: runner.distance,
        race_conditions: runner.conditions,
        restrictions: runner.restrictions,
        claiming_price: runner.claimingPrice,
        tier,
        purse: runner.purse,
        optional_claiming: runner.optional,
        also_eligible: runner.alsoEligible,
        scratched_on_entries: runner.scratched,
        scratch_note: runner.scratchNote,
        trainer: runner.trainer,
        jockey: runner.jockey,
        flags: flagsFor(runner),
        entries_source: runner.entriesSource,
      },
      sex,
      pedigree: {
        sire,
        dam,
        dam_sire: damSire,
        pedigree_line: pedigreeLine(sire, dam, damSire),
        pedigree_status: !pedigreeBlocked && pq.sire && pq.dam
          ? "verified (PedigreeQuery)"
          : pedigreeBlocked && saved?.sire && saved.dam
            ? saved.pedigreeStatus ?? "verified (saved pedigree)"
            : pq.ambiguous
              ? "Not checked (PedigreeQuery did not name one horse)"
              : "Not checked",
        pedigree_source: !pedigreeBlocked && pq.sire ? pqUrl : saved?.pedigreeSource ?? null,
      },
      stayblz: stay,
      value_evidence: {
        own_black_type: { confirmed: ownConfirmed && !!ownText && !/^no black type listed/i.test(ownText), text: ownText, source: !pedigreeBlocked ? pqUrl : saved?.ownSource ?? null },
        first_dam: firstDam,
        record_and_earnings: { record: recordText, earnings_usd: earnings, source: !pedigreeBlocked ? pqUrl : saved?.pedigreeSource ?? null },
        sales_history: { sales_pq: saleText, catalog_sales: null, max_sale_price_usd: saleAmount, sources: saleText && !pedigreeBlocked ? [pqUrl] : [] },
      },
      layoff: layoffFor({
        date: runner.date,
        lastStart: hrn.blocked ? null : hrn.lastStartDate,
        line: hrn.blocked ? null : hrn.lastStartLine,
        source: runner.hrnUrl,
        racedWithin30d: stay.racedWithin30d,
        stayblzSource: stay.source,
      }),
      vets_list: vetList(),
    });
  }
  return saveGather(userId, "Stayblz Claim Game value gather", items, {
    reused,
    blocked: [...new Set(blocked)],
    truncated: runners.length >= HORSE_LIMIT,
  });
}

async function saveCache(userId: string, records: unknown[]) {
  if (!records.length) return { error: "Send at least one saved horse record.", code: "records_required" };
  if (records.length > RECORD_LIMIT) return { error: `Send up to ${RECORD_LIMIT} saved horse records.`, code: "records_invalid" };
  const items = records.flatMap((record) => itemsFromCacheRecord(record));
  if (items.length > RECORD_LIMIT) return { error: `A gather can save up to ${RECORD_LIMIT} horses.`, code: "records_invalid" };
  if (!items.length) return { error: "Those saved records have no claiming horses with a price, a date, and a track.", code: "records_invalid" };
  return saveGather(userId, "Stayblz Claim Game value cache", items, { reused: items.length, blocked: [], truncated: false, fromCache: true });
}
