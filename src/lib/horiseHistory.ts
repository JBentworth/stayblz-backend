/**
 * Public Horise horse pages. Used only to notice a start that Sporting Life's
 * profile omitted, then to look that start up on Sporting Life. Horise prize
 * money is not stored as horse earnings. Equibase is never requested.
 */
const ORIGIN = "https://www.horise.com";
const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";
const FETCH_MS = 8_000;
const MONTHS: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
  jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
};

export type HoriseFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type HoriseStart = {
  date: string;
  track: string;
  finishPosition: number | null;
  fieldSize: number | null;
  jockey: string | null;
};

let fetcher: HoriseFetch | null = null;

export function setHoriseFetch(fn: HoriseFetch | null) {
  fetcher = fn;
}

function horiseSlug(name: string) {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return /^[a-z0-9-]{1,80}$/.test(slug) ? slug : null;
}

/** Build the request URL from a fixed origin and a slug that cannot change the host or path. */
function horiseRequestUrl(slug: string) {
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return null;
  const url = new URL(`/horse/${slug}/`, ORIGIN);
  if (url.protocol !== "https:" || url.hostname !== "www.horise.com") return null;
  if (url.pathname !== `/horse/${slug}/` || url.search || url.hash || url.username || url.password) return null;
  return url;
}

export function horiseHorseUrl(name: string) {
  const slug = horiseSlug(name);
  return slug ? horiseRequestUrl(slug)?.href ?? null : null;
}

/** Only a constructed Horise horse page on www.horise.com may be requested. */
export function horiseUrlAllowed(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const slug = parsed.pathname.match(/^\/horse\/([a-z0-9-]{1,80})\/$/)?.[1];
  return !!slug && horiseRequestUrl(slug)?.href === parsed.href;
}

function horiseDay(raw: string): string | null {
  const match = raw.trim().match(/^(\d{2})-([A-Za-z]{3})-(\d{2})$/);
  if (!match) return null;
  const month = MONTHS[match[2].toLowerCase()];
  if (!month) return null;
  return `20${match[3]}-${month}-${match[1]}`;
}

function textOf(html: string) {
  return html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
}

export function parseHoriseStarts(html: string): HoriseStart[] {
  const starts: HoriseStart[] = [];
  const rows = html.split(/<tr\b/i).slice(1);
  for (const row of rows) {
    const track = row.match(/<span class="font-bold text-gray-900">([^<]+)<\/span>/i)?.[1]?.trim();
    const dateRaw = row.match(/\b(\d{2}-[A-Za-z]{3}-\d{2})\b/)?.[1];
    const date = dateRaw ? horiseDay(dateRaw) : null;
    if (!track || !date) continue;
    const finish = textOf(row).match(/\b(\d{1,2})\s*\((\d{1,2})\)\s*$/);
    const jockey = row.match(/\/jockey\/[^"]+"[^>]*>\s*<span[^>]*>([^<]+)<\/span>/i)?.[1]?.trim() ?? null;
    starts.push({
      date,
      track: track.replace(/\s+/g, " "),
      finishPosition: finish ? Number(finish[1]) : null,
      fieldSize: finish ? Number(finish[2]) : null,
      jockey,
    });
  }
  return starts;
}

export async function loadHoriseStarts(name: string): Promise<HoriseStart[]> {
  const slug = horiseSlug(name);
  const url = slug ? horiseRequestUrl(slug) : null;
  if (!url || url.hostname !== "www.horise.com") return [];
  if (process.env.NODE_ENV === "test" && !fetcher) return [];
  const get = fetcher ?? fetch;
  try {
    const response = await get(url.href, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (!response.ok) return [];
    const html = await response.text();
    if (/captcha|access denied|just a moment/i.test(html.slice(0, 800))) return [];
    return parseHoriseStarts(html);
  } catch {
    return [];
  }
}

export function shiftDay(date: string, days: number) {
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}
