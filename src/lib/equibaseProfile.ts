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

export type EquibaseProfile = {
  refno: string;
  name: string;
  breeder: string | null;
  stateBred: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  earnings: number | null;
  sales: string | null;
  workouts: EquibaseWorkout[];
};

const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";

export function equibaseHorseUrl(refno: string): string | null {
  if (!/^\d{1,12}$/.test(refno)) return null;
  const url = new URL("https://www.equibase.com/profiles/Results.cfm");
  url.searchParams.set("type", "Horse");
  url.searchParams.set("refno", refno);
  url.searchParams.set("registry", "T");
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
  const match = text.match(/equibase\.com\/profiles\/Results\.cfm\?[^"'<\s]*refno=(\d{1,12})/i);
  return match?.[1] ?? null;
}

function plain(html: string) {
  return html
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

export function parseEquibaseProfile(html: string, expectedName: string, refno: string): EquibaseProfile | null {
  const text = plain(html);
  if (!text || /pardon our interruption|captcha|just a moment/i.test(text.slice(0, 400))) return null;
  const titled = text.match(/Horse Profile for ([A-Za-z0-9 .'-]+)/i)?.[1] ?? text.match(/\b([A-Z][A-Za-z0-9 .'-]{1,60}) \(KY\)/)?.[1] ?? null;
  if (titled && !namesAgree(titled, expectedName) && !text.toLowerCase().includes(expectedName.toLowerCase())) return null;
  if (!text.toLowerCase().includes(expectedName.toLowerCase())) return null;
  const career = text.match(/Career Statistics\*?[\s\S]{0,180}?(\d{1,4})\s+(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s+\$([\d,]+)/i);
  const breeding = text.match(/\(\s*([^()]+?)\s+-\s+([^()]+?),\s+by\s+([^()]+?)\s*\)/);
  const workouts: EquibaseWorkout[] = [];
  const workPattern = /([A-Za-z .'-]{3,40})\s+(\d{1,2}\/\d{1,2}\/\d{4})\s+(Dirt|Turf|Synthetic|All Weather)\s+(\d(?:\.\d)?F|\d+F)\s+(\d{1,2}:\d{2}(?:\.\d{1,2})?|\d{2}\.\d{2})\s+(Breezing|Handily|Driving|[A-Za-z]+)\s+(\d+\/\d+)/gi;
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
  const sales = /has not been sold via public auction/i.test(text)
    ? "not sold via public auction"
    : text.match(/\b(?:sold|Sale)\b[^.]{0,80}\$[\d,]+/i)?.[0] ?? null;
  return {
    refno,
    name: expectedName,
    breeder: text.match(/Breeder:\s*(.+?)(?=\s+(?:\d{4} Statistics|Career Statistics)|$)/i)?.[1]?.trim().slice(0, 120) ?? null,
    stateBred: text.match(/\(([A-Z]{2})\)/)?.[1] ?? null,
    sire: breeding?.[1]?.trim() ?? null,
    dam: breeding?.[2]?.trim() ?? null,
    damSire: breeding?.[3]?.trim() ?? null,
    starts: int(career?.[1]),
    wins: int(career?.[2]),
    places: int(career?.[3]),
    shows: int(career?.[4]),
    earnings: money(career?.[5]),
    sales,
    workouts: workouts.slice(0, 20),
  };
}

async function readReader(target: string): Promise<string | null> {
  const url = jinaReaderUrl(target);
  if (!url) return null;
  try {
    const response = await fetch(url, {
      headers: { Accept: "text/plain", "User-Agent": UA },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const body = await response.text();
    if (!body || /authenticationrequired|pardon our interruption/i.test(body.slice(0, 300))) return null;
    return body;
  } catch {
    return null;
  }
}

export async function lookupEquibaseProfile(name: string, refnoHint?: string | null): Promise<EquibaseProfile | null> {
  if (process.env.NODE_ENV === "test") return null;
  let refno = refnoHint && /^\d{1,12}$/.test(refnoHint) ? refnoHint : null;
  if (!refno) {
    const search = equibaseSearchUrl(name);
    const page = search ? await readReader(search) : null;
    refno = page ? equibaseRefFromText(page) : null;
  }
  if (!refno) return null;
  const profileUrl = equibaseHorseUrl(refno);
  if (!profileUrl) return null;
  const html = await readReader(profileUrl);
  if (!html) return null;
  return parseEquibaseProfile(html, name, refno);
}
