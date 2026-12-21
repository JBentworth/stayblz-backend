/**
 * Optional runner details from Turf Archive's public entries pages and stored Stayblz rows.
 * A miss leaves the Horse Racing Nation or FormFav runner unchanged. Equibase is never requested.
 * Past-performance, chart, and live paths on Turf Archive are not fetched.
 */
import { supabase } from "./supabase";

const ORIGIN = "https://turfarchive.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 8_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;

export interface PersonStats {
  starts: number;
  winPct: number;
  itmPct: number;
}

export interface RunnerEnrichment {
  raceNumber: number;
  name: string;
  weight: string | null;
  medication: string | null;
  equipment: string | null;
  dam: string | null;
  damSire: string | null;
  sire: string | null;
  claimingPrice: number | null;
  jockeyStats: PersonStats | null;
  trainerStats: PersonStats | null;
  recentFigures: number[] | null;
}

export function setEntriesEnrichFetch(fn: Fetcher | null) {
  fetcher = fn;
}

function decodeHtml(value: string) {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|amp|quot|apos|#39|#x27);/gi, (entity) => {
      switch (entity.toLowerCase()) {
        case "&nbsp;":
          return " ";
        case "&amp;":
          return "&";
        case "&quot;":
          return '"';
        default:
          return "'";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
}

function fold(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function pct(value: string | undefined) {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function statsFrom(title: string, line: string): PersonStats | null {
  const titled = title.match(/(\d+)\s+starts,\s+(\d+(?:\.\d+)?)%\s+wins,\s+(\d+(?:\.\d+)?)%\s+ITM/i);
  if (titled) {
    const starts = Number(titled[1]);
    const winPct = pct(titled[2]);
    const itmPct = pct(titled[3]);
    if (starts > 0 && winPct != null && itmPct != null) return { starts, winPct, itmPct };
  }
  const compact = line.match(/(\d+)\s*[·.]\s*(\d+(?:\.\d+)?)%\s*[·.]\s*(\d+(?:\.\d+)?)%\s*ITM/i);
  if (!compact) return null;
  const starts = Number(compact[1]);
  const winPct = pct(compact[2]);
  const itmPct = pct(compact[3]);
  if (!(starts > 0) || winPct == null || itmPct == null) return null;
  return { starts, winPct, itmPct };
}

function figuresFrom(html: string) {
  const text = decodeHtml(html).replace(/\bBeyer\b/i, "").replace(/[–-]/g, " ");
  const nums = [...text.matchAll(/\b(\d{1,3})\b/g)].map((item) => Number(item[1])).filter((n) => n > 0 && n < 200);
  return nums.length ? nums : null;
}

function pedigree(sub: string) {
  const text = decodeHtml(sub);
  const match = text.match(/^(.*?)\s+[—-]\s+(.*?)(?:\s+\(([^)]+)\))?$/);
  if (!match) return { sire: text || null, dam: null, damSire: null };
  return {
    sire: match[1]?.trim() || null,
    dam: match[2]?.trim() || null,
    damSire: match[3]?.trim() || null,
  };
}

function claimingFrom(kit: string) {
  const match = kit.match(/clm\s*\$?\s*([\d,.]+)\s*k?/i);
  if (!match) return null;
  const raw = match[1].replace(/,/g, "");
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return /k\b/i.test(match[0]) || n < 1000 ? Math.round(n * 1000) : Math.round(n);
}

/** Runners from one Turf Archive track entries page. */
export function parseTurfArchiveEntries(html: string): RunnerEnrichment[] {
  const marks = [...html.matchAll(/\bid="race-(\d+)"/gi)];
  const out: RunnerEnrichment[] = [];
  for (let i = 0; i < marks.length; i++) {
    const raceNumber = Number(marks[i][1]);
    if (!Number.isInteger(raceNumber) || raceNumber < 1 || raceNumber > 20) continue;
    const slice = html.slice(marks[i].index ?? 0, marks[i + 1]?.index ?? html.length);
    for (const row of slice.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
      const name = decodeHtml(row.match(/<div class="h-name">([\s\S]*?)<\/div>/i)?.[1] ?? "");
      if (!name) continue;
      const kitHtml = row.match(/<div class="h-kit">([\s\S]*?)<\/div>/i)?.[1] ?? "";
      const kit = decodeHtml(kitHtml);
      const pedigreeBits = pedigree(row.match(/<div class="h-sub">([\s\S]*?)<\/div>/i)?.[1] ?? "");
      const weight = kit.match(/\b(\d{2,3})\s*lb\b/i)?.[0]?.replace(/\s+/g, " ") ?? null;
      const medication = kitHtml.match(/<abbr\b[^>]*title="([^"]*Lasix[^"]*)"[^>]*>([\s\S]*?)<\/abbr>/i)?.[2]
        ?? kit.match(/\b(L1?)\b/)?.[1]
        ?? null;
      const equipment = decodeHtml(kitHtml.match(/<abbr\b[^>]*title="[^"]*Equipment[^"]*"[^>]*>([\s\S]*?)<\/abbr>/i)?.[1] ?? "") || null;
      const figures = figuresFrom(row.match(/<span class="beyer">([\s\S]*?)<\/span>/i)?.[1] ?? row.match(/<td\b[^>]*class="[^"]*\bbeyer\b[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "");
      const jockeyTitle = row.match(/\/jockeys\/[^"]+"[^>]*title="([^"]*)"/i)?.[1] ?? "";
      const trainerTitle = row.match(/\/trainers\/[^"]+"[^>]*title="([^"]*)"/i)?.[1] ?? "";
      const jockeyLine = decodeHtml(row.match(/\/jockeys\/[\s\S]*?<span class="line"[^>]*>([\s\S]*?)<\/span>/i)?.[1] ?? row.match(/class="jt-stat"[^>]*title="([^"]*)"/i)?.[1] ?? "");
      const trainerLine = decodeHtml([...row.matchAll(/<span class="line"[^>]*>([\s\S]*?)<\/span>/gi)][1]?.[1] ?? [...row.matchAll(/class="jt-stat"[^>]*title="([^"]*)"/gi)][1]?.[1] ?? "");
      const jockeyStatsTitle = row.match(/class="jt-stat"[^>]*title="([^"]*)"/i)?.[1] ?? "";
      const trainerStatsTitle = [...row.matchAll(/class="jt-stat"[^>]*title="([^"]*)"/gi)][1]?.[1] ?? "";
      out.push({
        raceNumber,
        name,
        weight,
        medication: medication ? decodeHtml(medication) : null,
        equipment,
        dam: pedigreeBits.dam,
        damSire: pedigreeBits.damSire,
        sire: pedigreeBits.sire,
        claimingPrice: claimingFrom(kit),
        jockeyStats: statsFrom(jockeyStatsTitle || jockeyTitle, jockeyLine),
        trainerStats: statsFrom(trainerStatsTitle || trainerTitle, trainerLine),
        recentFigures: figures,
      });
    }
  }
  return out;
}

function allowedUrl(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "equibase.com" || host.endsWith(".equibase.com")) return false;
  if (host !== "turfarchive.com" && host !== "www.turfarchive.com") return false;
  const path = parsed.pathname;
  if (path.startsWith("/pp/") || path.startsWith("/charts/") || path.startsWith("/live/") || path.startsWith("/wire/")) return false;
  return path.includes("/entries");
}

async function pull(url: string): Promise<string | null> {
  if (!allowedUrl(url)) return null;
  const read = fetcher ?? (process.env.NODE_ENV === "test" ? null : fetch);
  if (!read) return null;
  try {
    const res = await read(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
    if (res.status >= 300 && res.status < 400) return null;
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

export function turfArchiveEntriesUrl(slug: string, date: string) {
  return `${ORIGIN}/tracks/${slug}/${date}/entries/`;
}

/** Public Turf Archive entries for one track and day. Null when the page is missing or blocked. */
export async function fetchTurfArchiveEntries(slug: string, date: string) {
  if (!SLUG.test(slug) || !DAY.test(date)) return null;
  const html = await pull(turfArchiveEntriesUrl(slug, date));
  if (!html) return null;
  const rows = parseTurfArchiveEntries(html);
  return rows.length ? rows : null;
}

function fill<T>(current: T | null | undefined, next: T | null | undefined) {
  return current == null || current === "" ? next ?? current ?? null : current;
}

/** Copy published details onto a runner. Existing values stay. */
export function applyEnrichment<T extends Record<string, unknown>>(runner: T, extra: RunnerEnrichment | undefined): T {
  if (!extra) return runner;
  return {
    ...runner,
    weight: fill(runner.weight as string | number | null, extra.weight),
    medication: fill(runner.medication as string | null, extra.medication),
    equipment: fill(runner.equipment as string | null, extra.equipment),
    dam: fill(runner.dam as string | null, extra.dam),
    damSire: fill(runner.damSire as string | null, extra.damSire),
    sire: fill(runner.sire as string | null, extra.sire),
    claimingPrice: fill(runner.claimingPrice as number | null, extra.claimingPrice),
    jockeyStats: fill(runner.jockeyStats as PersonStats | null, extra.jockeyStats),
    trainerStats: fill(runner.trainerStats as PersonStats | null, extra.trainerStats),
    recentFigures: fill(runner.recentFigures as number[] | null, extra.recentFigures),
  };
}

export function enrichmentIndex(rows: RunnerEnrichment[]) {
  const map = new Map<string, RunnerEnrichment>();
  for (const row of rows) map.set(`${row.raceNumber}|${fold(row.name)}`, row);
  return map;
}

/** Dam and dam sire already stored on a Stayblz horse. A miss leaves the runner unchanged. */
export async function storedPedigree(names: string[]) {
  const wanted = [...new Set(names.map((name) => name.trim()).filter(Boolean))].slice(0, 80);
  const found = new Map<string, { dam: string | null; damSire: string | null; sire: string | null }>();
  if (!wanted.length) return found;
  try {
    const horses = await supabase.from("racing_horses").select("name,sire,dam,dam_sire").in("name", wanted).limit(80);
    for (const row of horses.data ?? []) {
      const name = fold(String(row.name ?? ""));
      if (!name || found.has(name)) continue;
      found.set(name, {
        sire: typeof row.sire === "string" && row.sire.trim() ? row.sire.trim() : null,
        dam: typeof row.dam === "string" && row.dam.trim() ? row.dam.trim() : null,
        damSire: typeof row.dam_sire === "string" && row.dam_sire.trim() ? row.dam_sire.trim() : null,
      });
    }
  } catch {
    // Stored pedigree is optional.
  }
  try {
    const profiles = await supabase.from("formfav_horse_profiles").select("horse_name,sire,dam").in("horse_name", wanted).limit(80);
    for (const row of profiles.data ?? []) {
      const name = fold(String(row.horse_name ?? ""));
      if (!name) continue;
      const current = found.get(name) ?? { sire: null, dam: null, damSire: null };
      found.set(name, {
        sire: current.sire ?? (typeof row.sire === "string" && row.sire.trim() ? row.sire.trim() : null),
        dam: current.dam ?? (typeof row.dam === "string" && row.dam.trim() ? row.dam.trim() : null),
        damSire: current.damSire,
      });
    }
  } catch {
    // Same as racing horses.
  }
  return found;
}

export function foldHorse(name: string) {
  return fold(name);
}
