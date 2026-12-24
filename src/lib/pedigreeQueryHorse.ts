/**
 * Public PedigreeQuery horse pages. Equibase is never requested.
 * A page is kept only when the published name matches and, when known, the
 * sire or dam agrees. A field the page did not publish stays null.
 */
const PQ = "https://www.pedigreequery.com";
const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";
const FETCH_MS = 8_000;

export type PedigreeQueryFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type PedigreeNode = {
  name: string;
  country: string | null;
  color: string | null;
  year: number | null;
};

export type PedigreeQueryHorse = {
  slug: string;
  url: string;
  name: string;
  country: string | null;
  color: string | null;
  sexLetter: string | null;
  foalYear: number | null;
  foaled: string | null;
  breeder: string | null;
  owner: string | null;
  stateBred: string | null;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  earnings: number | null;
  earningsText: string | null;
  recordText: string | null;
  blackType: string[];
  saleText: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  pedigree: PedigreeNode[];
  dosage: string | null;
  inbreeding: string | null;
  produceNote: string | null;
};

let fetcher: PedigreeQueryFetch | null = null;

export function setPedigreeQueryFetch(fn: PedigreeQueryFetch | null) {
  fetcher = fn;
}

function text(value: unknown, max = 200): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function fold(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9]+/g, "");
}

export function namesAgree(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  return fold(left) === fold(right);
}

export function pedigreeQuerySlug(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/['.',]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/ /g, "+");
}

function textOf(html: string) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function cells(html: string) {
  const stripped = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, " ");
  const parts = stripped.split(/<t[dh]\b[^>]*>/i).slice(1);
  return parts.map((part) => textOf(part.split(/<\/t[dh]>|<\/tr>/i)[0] ?? "")).filter(Boolean);
}

function money(raw: string | null) {
  if (!raw) return null;
  const match = raw.replace(/,/g, "").match(/\$?\s*(\d{2,9})/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

function ancestorName(cell: string) {
  const match = cell.match(/^([A-Z0-9][A-Z0-9'’. \-]{1,60}?)\s*(?:\(|$)/);
  if (!match) return null;
  const name = match[1].replace(/\s+/g, " ").trim();
  if (!name || /^(CLOSE|HORSE|GENS|REPORTS)$/i.test(name)) return null;
  return name;
}

function nodeFrom(cell: string): PedigreeNode | null {
  const name = ancestorName(cell);
  if (!name) return null;
  const country = cell.match(/\(([A-Z]{2,3})\)/)?.[1] ?? null;
  const color = cell.match(/\b(dkb\/br|b|ch|gr\/r|gr|blk|ro|br)\./i)?.[1] ?? null;
  const year = cell.match(/\b(19|20)\d{2}\b/)?.[0] ?? null;
  return { name, country, color, year: year ? Number(year) : null };
}

const MONTHS: Record<string, string> = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function foaledDate(raw: string) {
  const match = raw.match(/Foaled\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/i);
  if (!match) return null;
  const month = MONTHS[match[1].toLowerCase()];
  if (!month) return null;
  return `${match[3]}-${month}-${match[2].padStart(2, "0")}`;
}

function pedigreeFromHtml(html: string): PedigreeNode[] {
  const nodes: PedigreeNode[] = [];
  const marks = [...html.matchAll(/data-g=['"](\d+)['"][^>]*>\s*<a\b[^>]*class="horseName"[^>]*>([^<]+)<\/a>(?:\s*\(([^)]+)\))?(?:<br>\s*([^<]+))?/gi)];
  for (const mark of marks) {
    const gen = Number(mark[1]);
    if (!Number.isInteger(gen) || gen < 1 || gen > 4) continue;
    const name = text(mark[2], 80);
    if (!name) continue;
    const extra = mark[4] ?? "";
    nodes.push({
      name,
      country: text(mark[3], 8),
      color: extra.match(/\b(dkb\/br|b|ch|gr\/r|gr|blk|ro|br)\./i)?.[1] ?? null,
      year: extra.match(/\b(19|20)\d{2}\b/) ? Number(extra.match(/\b(19|20)\d{2}\b/)![0]) : null,
    });
  }
  return nodes;
}

export function parsePedigreeQueryHorse(html: string, slug: string): PedigreeQueryHorse | null {
  if (/captcha|access denied|just a moment/i.test(html) || textOf(html).length < 40) return null;
  const pageCells = cells(html);
  if (pageCells.filter((cell) => /fresh look/i.test(cell)).length > 1 || /horses found|matches for/i.test(textOf(html))) return null;
  const plain = textOf(html);
  const title = html.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "";
  const name =
    text(title.replace(/\s+Horse Pedigree.*$/i, ""), 120) ??
    text(plain.match(/\b([A-Z][A-Z0-9'’. \-]{1,60})\s+\1\b/)?.[1], 120);
  if (!name) return null;
  const subject = plain.match(/\(([A-Z]{2,3})\)\s+(dkb\/br|b|ch|gr\/r|gr|blk|ro|br)\.\s*([FCGHMR]),\s*((?:19|20)\d{2})/i);
  const record = plain.match(/(\d+)\s*Starts?,\s*(\d+)\s*Wins?,\s*(\d+)\s*Places?,\s*(\d+)\s*Shows?/i);
  const winRecord = plain.match(/(\d+)\s*Starts?:\s*(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/i);
  const earningsText = plain.match(/Career Earnings:\s*(\$?[\d,]+)/i)?.[1] ?? plain.match(/Winnings\s*:\s*[^$]*(\$[\d,]+)/i)?.[1] ?? null;
  const linked = pedigreeFromHtml(html);
  const pedigree = linked.length
    ? linked
    : pageCells.flatMap((cell) => {
        const node = nodeFrom(cell);
        return node && !namesAgree(node.name, name) && !node.name.toUpperCase().includes(name.toUpperCase()) ? [node] : [];
      }).slice(0, 14);
  const gens = [...html.matchAll(/data-g=['"](\d+)['"][^>]*>\s*<a\b[^>]*class="horseName"[^>]*>([^<]+)<\/a>/gi)].map((mark) => ({
    gen: Number(mark[1]),
    name: text(mark[2], 80),
  }));
  const firstGen = gens.filter((row) => row.gen === 1 && row.name);
  const sire = firstGen[0]?.name ?? pedigree[0]?.name ?? null;
  const dam = firstGen[1]?.name ?? pedigree[1]?.name ?? null;
  const damIndex = gens.findIndex((row) => row.gen === 1 && row.name && namesAgree(row.name, dam));
  const damSire = damIndex >= 0 ? gens.slice(damIndex + 1).find((row) => row.gen === 2)?.name ?? null : pedigree[4]?.name ?? null;
  const blackType = [...plain.matchAll(/\b(?:1st|2nd|3rd|4th):\s*[^.]{3,80}?(?:S\.|Stakes|Derby|G[1-3]|Listed)[^.]{0,40}/gi)].map((row) => row[0].slice(0, 240));
  const sale = plain.match(/\b(?:KEE|FTK|OBS|BAR|FTN|OBSMAR)[A-Z]*\s*'?\d{2,4}\s+\$[\d,]+/i)?.[0] ?? null;
  const dosage = plain.match(/DP\s*=\s*[\d\-]+(?:\s*\(\d+\))?/i)?.[0] ?? null;
  const di = plain.match(/DI\s*=\s*[\d.]+/i)?.[0] ?? null;
  const cd = plain.match(/CD\s*=\s*[\d.]+/i)?.[0] ?? null;
  const produce = plain.match(/dam of ([A-Za-z0-9'’. \-]{2,80})/i)?.[1] ?? null;
  return {
    slug,
    url: `${PQ}/${slug}`,
    name: name.replace(/\s+/g, " ").trim(),
    country: subject?.[1] ?? null,
    color: subject?.[2] ?? null,
    sexLetter: subject?.[3] ?? null,
    foalYear: subject?.[4] ? Number(subject[4]) : null,
    foaled: foaledDate(plain),
    breeder: text(plain.match(/Breeder\s*:\s*([^]+?)(?:State Bred|Winnings|Owner|Foaled|$)/i)?.[1], 160),
    owner: text(plain.match(/Owner\s*:\s*([^]+?)(?:Breeder|State Bred|Winnings|Foaled|$)/i)?.[1], 160),
    stateBred: text(plain.match(/State Bred\s*:\s*([A-Z]{2,3})/i)?.[1], 40),
    starts: record ? Number(record[1]) : winRecord ? Number(winRecord[1]) : null,
    wins: record ? Number(record[2]) : winRecord ? Number(winRecord[2]) : null,
    places: record ? Number(record[3]) : winRecord ? Number(winRecord[3]) : null,
    shows: record ? Number(record[4]) : winRecord ? Number(winRecord[4]) : null,
    earnings: money(earningsText),
    earningsText: earningsText && /\$|NZ\$|£/.test(earningsText) ? earningsText.slice(0, 40) : earningsText,
    recordText: record ? `${record[1]} starts, ${record[2]}-${record[3]}-${record[4]}` : winRecord ? `${winRecord[1]} starts, ${winRecord[2]}-${winRecord[3]}-${winRecord[4]}` : null,
    blackType,
    saleText: sale ? sale.slice(0, 120) : null,
    sire,
    dam,
    damSire,
    pedigree: pedigree.slice(0, 30),
    dosage,
    inbreeding: [di, cd].filter(Boolean).join(" · ") || null,
    produceNote: produce ? produce.replace(/\s+/g, " ").trim() : null,
  };
}

export function pedigreeQueryMatches(
  horse: PedigreeQueryHorse,
  hints: { name: string; sire?: string | null; dam?: string | null; foalYear?: number | null },
) {
  if (!namesAgree(horse.name, hints.name)) return false;
  if (hints.sire && horse.sire && !namesAgree(hints.sire, horse.sire)) return false;
  if (hints.dam && horse.dam && !namesAgree(hints.dam, horse.dam)) return false;
  if (hints.foalYear && horse.foalYear && hints.foalYear !== horse.foalYear) return false;
  if (hints.sire && horse.sire && namesAgree(hints.sire, horse.sire)) return true;
  if (hints.dam && horse.dam && namesAgree(hints.dam, horse.dam)) return true;
  if (hints.foalYear && horse.foalYear === hints.foalYear) return true;
  return !hints.sire && !hints.dam && !hints.foalYear;
}

function safePedigreeQueryUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "www.pedigreequery.com") return null;
  if (!/^\/[a-z0-9+]+$/.test(parsed.pathname) || parsed.search || parsed.hash) return null;
  return parsed.href;
}

async function fetchHtml(url: string) {
  if (process.env.NODE_ENV === "test" && !fetcher) return null;
  const safe = safePedigreeQueryUrl(url);
  if (!safe) return null;
  const get = fetcher ?? fetch;
  try {
    const response = await get(safe, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

export async function lookupPedigreeQueryHorse(hints: {
  name: string;
  sire?: string | null;
  dam?: string | null;
  foalYear?: number | null;
}): Promise<PedigreeQueryHorse | null> {
  const base = pedigreeQuerySlug(hints.name);
  if (!base) return null;
  const matches: PedigreeQueryHorse[] = [];
  for (let n = 0; n < 8; n += 1) {
    const slug = n === 0 ? base : `${base}${n + 1}`;
    const html = await fetchHtml(`${PQ}/${slug}`);
    if (!html) continue;
    const parsed = parsePedigreeQueryHorse(html, slug);
    if (parsed && pedigreeQueryMatches(parsed, hints)) matches.push(parsed);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 && (hints.sire || hints.dam || hints.foalYear)) {
    const tight = matches.filter((row) => pedigreeQueryMatches(row, hints));
    return tight.length === 1 ? tight[0] : null;
  }
  return matches.length === 1 ? matches[0] : null;
}
