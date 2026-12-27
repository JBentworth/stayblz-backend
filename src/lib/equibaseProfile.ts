/**
 * Equibase horse profiles, read only during a background fill.
 * The page request reads the stored row and does not call Equibase.
 * Direct Equibase pages answer a bot check from this server, so the read goes
 * through the public reader at r.jina.ai. A field the page did not publish stays null.
 */
import { namesAgree } from "./pedigreeQueryHorse";

export type EquibaseWorkout = {
  date: string | null;
  track: string | null;
  distance: string | null;
  surface: string | null;
  time: string | null;
  note: string | null;
  rank: string | null;
};

/** Equibase registry: T for Thoroughbred, Q for Quarter Horse. */
export type EquibaseRegistry = "T" | "Q";

export function equibaseRegistry(value: unknown): EquibaseRegistry | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().toUpperCase();
  return raw === "T" || raw === "Q" ? raw : null;
}

export type EquibaseProfile = {
  refno: string;
  registry?: EquibaseRegistry;
  name: string;
  breeder: string | null;
  stateBred: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sireRefno: string | null;
  damRefno: string | null;
  damSireRefno: string | null;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  earnings: number | null;
  sales: string | null;
  workouts: EquibaseWorkout[];
};

export type EquibaseFetch = (url: string, init?: RequestInit) => Promise<Response>;

const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";
const READER_CACHE_MS = 30 * 60_000;
const READER_CONCURRENCY = 2;
const readerCache = new Map<string, { body: string; at: number }>();
const readerWait: Array<() => void> = [];
let readerActive = 0;
let fetcher: EquibaseFetch | null = null;

async function withReaderSlot<T>(work: () => Promise<T>): Promise<T> {
  while (readerActive >= READER_CONCURRENCY) {
    await new Promise<void>((resolve) => readerWait.push(resolve));
  }
  readerActive += 1;
  try {
    return await work();
  } finally {
    readerActive -= 1;
    readerWait.shift()?.();
  }
}

export function setEquibaseFetch(fn: EquibaseFetch | null) {
  fetcher = fn;
  readerCache.clear();
}

export function equibaseHorseUrl(refno: string, registry: EquibaseRegistry = "T"): string | null {
  if (!/^\d{1,12}$/.test(refno)) return null;
  const wanted = equibaseRegistry(registry);
  if (!wanted) return null;
  const url = new URL("https://www.equibase.com/profiles/Results.cfm");
  url.searchParams.set("type", "Horse");
  url.searchParams.set("refno", refno);
  url.searchParams.set("registry", wanted);
  if (url.protocol !== "https:" || url.hostname !== "www.equibase.com" || url.pathname !== "/profiles/Results.cfm") return null;
  if (url.searchParams.get("refno") !== refno) return null;
  return url.toString();
}

export function equibaseSearchUrl(name: string): string | null {
  const cleaned = name.trim().replace(/\s+/g, " ");
  if (!/^[A-Za-z0-9][A-Za-z0-9 .'-]{0,78}$/.test(cleaned)) return null;
  const url = new URL("https://www.equibase.com/profiles/Results.cfm");
  url.searchParams.set("type", "Horse");
  url.searchParams.set("searchType", "Horse");
  url.searchParams.set("searchValue", cleaned);
  if (url.hostname !== "www.equibase.com") return null;
  return url.toString();
}

export function jinaReaderUrl(target: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "www.equibase.com" || parsed.pathname !== "/profiles/Results.cfm") return null;
  const reader = new URL(`https://r.jina.ai/${parsed.toString()}`);
  if (reader.protocol !== "https:" || reader.hostname !== "r.jina.ai") return null;
  return reader.toString();
}

export function equibaseRefFromText(text: string): string | null {
  return equibaseRefMatchFromText(text)?.refno ?? null;
}

/** First Equibase horse link in the text, with its registry when the link names one. */
export function equibaseRefMatchFromText(text: string): { refno: string; registry: EquibaseRegistry | null } | null {
  const match = text.match(/equibase\.com\/profiles\/Results\.cfm\?([^"'<\s]*)/i);
  if (!match) return null;
  const query = match[1].replace(/&amp;/gi, "&");
  const refno = query.match(/(?:^|&)refno=(\d{1,12})/i)?.[1];
  if (!refno) return null;
  return { refno, registry: equibaseRegistry(query.match(/(?:^|&)registry=([TQ])\b/i)?.[1] ?? null) };
}

function unwrapMarkdown(html: string) {
  return html.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1");
}

function plain(html: string) {
  return unwrapMarkdown(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/[|#*_`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function money(value: string | undefined) {
  if (!value) return null;
  const n = Number(value.replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function int(value: string | undefined) {
  if (!value || !/^\d{1,4}$/.test(value)) return null;
  return Number(value);
}

function usDate(value: string) {
  const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  return `${match[3]}-${match[1].padStart(2, "0")}-${match[2].padStart(2, "0")}`;
}

function horseName(value: string | undefined) {
  const name = value?.replace(/\s+/g, " ").trim() ?? "";
  return name && /^[A-Za-z0-9][A-Za-z0-9 .'-]{0,78}$/.test(name) ? name : null;
}

function breedingFrom(html: string) {
  const linked = html.match(
    /\(\s*\[([^\]]+)\]\(([^)]*refno=(\d{1,12})[^)]*)\)\s*-\s*\[([^\]]+)\]\(([^)]*refno=(\d{1,12})[^)]*)\)\s*,\s*by\s*\[([^\]]+)\]\(([^)]*refno=(\d{1,12})[^)]*)\)\s*\)/i,
  );
  if (linked) {
    return {
      sire: horseName(linked[1]),
      dam: horseName(linked[4]),
      damSire: horseName(linked[7]),
      sireRefno: linked[3] ?? null,
      damRefno: linked[6] ?? null,
      damSireRefno: linked[9] ?? null,
    };
  }
  const text = plain(html);
  const breeding = text.match(/\(\s*([^()]+?)\s+-\s+([^()]+?),\s+by\s+([^()]+?)\s*\)/);
  return {
    sire: horseName(breeding?.[1]),
    dam: horseName(breeding?.[2]),
    damSire: horseName(breeding?.[3]),
    sireRefno: null,
    damRefno: null,
    damSireRefno: null,
  };
}

function workoutsFrom(html: string): EquibaseWorkout[] {
  const workouts: EquibaseWorkout[] = [];
  const table = /\|\s*(?:\[([^\]]+)\]\([^)]+\)|([A-Za-z0-9 .'-]{3,40}))\s*\|\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*\|\s*(Dirt|Turf|Synthetic|All Weather|Sand)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(?:\[(\d+\/\d+)\]\([^)]+\)|(\d+\/\d+))\s*\|/gi;
  for (const match of html.matchAll(table)) {
    workouts.push({
      track: (match[1] ?? match[2] ?? "").trim() || null,
      date: usDate(match[3]),
      surface: match[4],
      distance: match[5].trim(),
      time: match[6].trim(),
      note: match[7].trim(),
      rank: match[8] ?? match[9] ?? null,
    });
  }
  if (workouts.length) return workouts;
  const text = plain(html);
  const workPattern =
    /([A-Za-z .'-]{3,40})\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+(Dirt|Turf|Synthetic|All Weather|Sand)\s+(\d(?:\.\d)?F|\d+F|\d{2,4}\s*(?:Y|Yds?|Yards?))\s+(\d{1,2}:\d{2}(?:\.\d{1,2})?|\d{2}\.\d{2})\s+(Breezing|Handily|Driving|[A-Za-z]+)\s+(\d+\/\d+)/gi;
  for (const match of text.matchAll(workPattern)) {
    workouts.push({
      track: match[1].trim(),
      date: usDate(match[2]),
      surface: match[3],
      distance: match[4],
      time: match[5],
      note: match[6],
      rank: match[7],
    });
  }
  return workouts;
}

export function readerPageUseful(body: string) {
  if (!body || /authenticationrequired|pardon our interruption|captcha|just a moment/i.test(body.slice(0, 400))) return false;
  return /Career Statistics|Breeder:|Workout History|has not been sold via public auction/i.test(body);
}

export function parseEquibaseProfile(html: string, expectedName: string, refno: string): EquibaseProfile | null {
  const text = plain(html);
  if (!text || /pardon our interruption|captcha|just a moment/i.test(text.slice(0, 400))) return null;
  const titled = text.match(/Horse Profile for ([A-Za-z0-9 .'-]+)/i)?.[1] ?? text.match(/\b([A-Z][A-Za-z0-9 .'-]{1,60}) \(KY\)/)?.[1] ?? null;
  if (titled && !namesAgree(titled, expectedName) && !text.toLowerCase().includes(expectedName.toLowerCase())) return null;
  if (!text.toLowerCase().includes(expectedName.toLowerCase())) return null;
  const career = text.match(/Career Statistics\*?[\s\S]{0,180}?(\d{1,4})\s+(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s+\$([\d,]+)/i);
  const breeding = breedingFrom(html);
  const sales = /has not been sold via public auction/i.test(text)
    ? "not sold via public auction"
    : text.match(/\b(?:sold|Sale)\b[^.]{0,80}\$[\d,]+/i)?.[0] ?? null;
  return {
    refno,
    name: expectedName,
    breeder: text.match(/Breeder:\s*(.+?)(?=\s+(?:\d{4} Statistics|Career Statistics)|$)/i)?.[1]?.trim().slice(0, 120) ?? null,
    stateBred: text.match(/\(([A-Z]{2})\)/)?.[1] ?? null,
    sire: breeding.sire,
    dam: breeding.dam,
    damSire: breeding.damSire,
    sireRefno: breeding.sireRefno,
    damRefno: breeding.damRefno,
    damSireRefno: breeding.damSireRefno,
    starts: int(career?.[1]),
    wins: int(career?.[2]),
    places: int(career?.[3]),
    shows: int(career?.[4]),
    earnings: money(career?.[5]),
    sales,
    workouts: workoutsFrom(html).slice(0, 20),
  };
}

async function readReaderOnce(url: string): Promise<string | null> {
  const run = fetcher ?? fetch;
  try {
    const response = await run(url, {
      headers: {
        Accept: "text/plain",
        "User-Agent": UA,
        "X-No-Cache": "true",
        "X-Return-Format": "markdown",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return null;
    const body = await response.text();
    if (!body || /authenticationrequired|pardon our interruption/i.test(body.slice(0, 300))) return null;
    return body;
  } catch {
    return null;
  }
}

async function readReader(target: string): Promise<string | null> {
  const url = jinaReaderUrl(target);
  if (!url) return null;
  const cached = readerCache.get(url);
  if (cached && Date.now() - cached.at < READER_CACHE_MS) return cached.body;
  let body = await withReaderSlot(() => readReaderOnce(url));
  if (body && !readerPageUseful(body)) {
    const retry = await withReaderSlot(() => readReaderOnce(url));
    if (retry && (readerPageUseful(retry) || retry.length > body.length)) body = retry;
  }
  if (!body) return null;
  if (readerPageUseful(body) || body.length > 2_000) readerCache.set(url, { body, at: Date.now() });
  return body;
}

export async function lookupEquibaseProfile(
  name: string,
  refnoHint?: string | null,
  registryHint?: EquibaseRegistry | null,
): Promise<EquibaseProfile | null> {
  if (process.env.NODE_ENV === "test" && !fetcher) return null;
  let refno = refnoHint && /^\d{1,12}$/.test(refnoHint) ? refnoHint : null;
  let found: EquibaseRegistry | null = null;
  if (!refno) {
    const search = equibaseSearchUrl(name);
    const page = search ? await readReader(search) : null;
    const match = page ? equibaseRefMatchFromText(page) : null;
    refno = match?.refno ?? null;
    found = match?.registry ?? null;
  }
  if (!refno) return null;
  const hint = equibaseRegistry(registryHint);
  // A registry named on the search link wins; otherwise the caller's hint; otherwise Thoroughbred.
  const order: EquibaseRegistry[] = found ? [found] : hint === "Q" ? ["Q", "T"] : hint === "T" ? ["T"] : ["T", "Q"];
  for (const registry of order) {
    const profileUrl = equibaseHorseUrl(refno, registry);
    if (!profileUrl) return null;
    const html = await readReader(profileUrl);
    if (!html) continue;
    const profile = parseEquibaseProfile(html, name, refno);
    if (profile) return { ...profile, registry };
  }
  return null;
}
