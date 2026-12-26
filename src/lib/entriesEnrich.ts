/**
 * Optional runner details from Turf Archive's public entries pages and stored Stayblz rows.
 * A miss leaves the Horse Racing Nation or FormFav runner unchanged. Equibase is never requested.
 * Past-performance, chart, and live paths on Turf Archive are not fetched.
 */
import { htmlRows } from "./htmlScan";
import { supabase } from "./supabase";
import { yieldEvery } from "./yieldLoop";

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
  owner: string | null;
  breeder: string | null;
  scratched: boolean;
  changes: string | null;
  dam: string | null;
  damSire: string | null;
  sire: string | null;
  sex: string | null;
  age: number | null;
  claimingPrice: number | null;
  jockeyStats: PersonStats | null;
  trainerStats: PersonStats | null;
  recentFigures: number[] | null;
}

/**
 * Black type from a stored source line. A stakes win or a stakes placing counts.
 * A race name alone, or a line that only says the horse was entered, does not.
 * The returned text is the source line, trimmed, never a generated label.
 */
const GRADED_OR_LISTED = /\[(?:G[123]|L R?|L)\]|\b(?:G|Grade|Group)\s*[1-3]\b|\bListed\b|\b(?:G1|G2|G3)\b/i;
const EXCLUDED_BLACK_TYPE = /\b(?:maiden|mdn|claiming|optional claiming|starter|novice|nursery|seller|selling|virtual|awc)\b/i;
const HANDICAP_RACE = /\bhandicap\b|\bH\.(?:\s|$|\[)/i;
const STAKES_NAME = /\bstakes\b|\bS\.(?:\s|$|\[)/i;
const NORTH_AMERICA = /^(?:us|usa|ca|can|united states|canada)$/i;

function raceText(raceName: unknown, raceClass: unknown) {
  return `${typeof raceName === "string" ? raceName : ""} ${typeof raceClass === "string" ? raceClass : ""}`.replace(/\s+/g, " ").trim();
}

function northAmerica(country: unknown, track: unknown) {
  const place = `${typeof country === "string" ? country : ""} ${typeof track === "string" ? track : ""}`.trim();
  if (!place) return null;
  if (NORTH_AMERICA.test(String(country ?? "").trim())) return true;
  if (/\b(?:US|USA|CAN|Canada|United States)\b/i.test(place)) return true;
  if (typeof country === "string" && country.trim() && !NORTH_AMERICA.test(country.trim())) return false;
  if (/\b(?:wolverhampton|lingfield|kempton|southwell|newcastle|dundalk|leopardstown|curragh|fairyhouse|newmarket|ascot|york|doncaster|goodwood|haydock|sandown|cheltenham|aintree|wol|awc)\b/i.test(place)) return false;
  if (/\((?:AW|IRE|GB)\)/i.test(place)) return false;
  return null;
}

/**
 * Whether a stored race is black type under cataloguing rules.
 * Graded, Group, and Listed races count. In North America a qualifying open
 * stakes also counts. Starter, novice, maiden, claiming, optional claiming,
 * non-listed handicaps and nurseries, and virtual races do not.
 * Outside North America only Group or Listed counts. A race the stored
 * fields cannot classify stays unknown.
 */
export function blackTypeRace(input: {
  raceName?: unknown;
  raceClass?: unknown;
  country?: unknown;
  track?: unknown;
}): "yes" | "no" | "unknown" {
  const text = raceText(input.raceName, input.raceClass);
  if (!text) return "unknown";
  if (/\b(?:virtual|awc)\b/i.test(text)) return "no";
  const graded = GRADED_OR_LISTED.test(text);
  if (graded) return "yes";
  if (EXCLUDED_BLACK_TYPE.test(text)) return "no";
  if (HANDICAP_RACE.test(text)) return "no";
  const region = northAmerica(input.country, input.track);
  if (region === false) return "no";
  if (STAKES_NAME.test(text) && region === true) return "yes";
  if (STAKES_NAME.test(text) && region == null) return "unknown";
  return "no";
}

export function blackTypeCredential(value: unknown): string | null {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text || /^no black type listed/i.test(text)) return null;
  if (/\b(entered|entry only|nominated)\b/i.test(text) && !/\b(1st|2nd|3rd|won|winner|placed)\b/i.test(text)) return null;
  const placed = /\b(2nd|3rd|second|third|placed)\b/i.test(text);
  const won = /\b(1st|won|wins|winner)\b/i.test(text);
  const graded = GRADED_OR_LISTED.test(text);
  const catalogStakes = /\bS\.(?:\s|$|\[)/.test(text);
  const stakesWord = /\b(?:stakes|handicap)\b|\bS\.|\bH\.|\bG[1-3]\b|\bListed\b/i.test(text);
  if (!((placed || won) && (stakesWord || graded || catalogStakes)) && !(graded || catalogStakes)) return null;
  if (blackTypeRace({ raceName: text, raceClass: text }) === "no") return null;
  return text.slice(0, 400);
}

/** Winner and placed are separate. A catalog stakes line with no placing word is a win. */
export function blackTypeKind(value: unknown): { text: string; winner: boolean; placed: boolean } | null {
  const text = blackTypeCredential(value);
  if (!text) return null;
  const placed = /\b(2nd|3rd|second|third|placed)\b/i.test(text);
  const won = /\b(1st|won|wins|winner)\b/i.test(text) || (!placed && (/\[(?:G[123]|L\d?)\]/i.test(text) || /\bS\.(?:\s|$|\[)/.test(text)));
  return { text, winner: won, placed };
}

export interface StoredRunnerFacts {
  sex: string | null;
  age: number | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  breeder: string | null;
  ownBlackType: boolean;
  ownBlackTypeText: string | null;
  damBlackType: boolean;
  damBlackTypeText: string | null;
}

const RUNNER_SEXES = new Set(["filly", "mare", "colt", "horse", "gelding", "ridgling"]);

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

const COUNTRY_SUFFIXES = ["LA", "KY", "NY", "PA", "MD", "FL", "CA", "ON", "IRE", "GB", "FR", "AUS", "NZ", "JPN", "ARG", "BRZ", "CHI", "SAF", "GER", "ITY"];

/**
 * Drop trailing parenthetical sire or country tags so
 * `Be My Candy (Candy Ride (ARG))` and `Countess Martine (IRE)` match the bare mare name.
 */
export function stripHorseNameSuffixes(name: string) {
  let current = name.trim().replace(/\s+/g, " ");
  for (let step = 0; step < 6; step += 1) {
    const next = current.replace(/\s*\((?:[^()]|\([^()]*\))*\)\s*$/u, "").trim();
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

/** Stable lookup key for a horse or dam, ignoring case, punctuation, and trailing suffixes. */
export function horseNameKey(name: string) {
  return stripHorseNameSuffixes(name)
    .replace(/['’.]/g, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Compact names used on the first stored-history lookup: the printed name and the stripped name. */
export function horseNameVariants(name: string) {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const stripped = stripHorseNameSuffixes(trimmed);
  const found = new Set<string>();
  if (trimmed) found.add(trimmed);
  if (stripped) found.add(stripped);
  return [...found];
}

/** Fallback lookups when stored history kept a trailing country suffix such as (LA). */
export function horseNameSuffixLookups(name: string) {
  const found = new Set(horseNameVariants(name));
  const stripped = stripHorseNameSuffixes(name.trim().replace(/\s+/g, " "));
  if (stripped) {
    for (const suffix of COUNTRY_SUFFIXES) found.add(`${stripped} (${suffix})`);
  }
  return [...found];
}

function compactLookupNames(names: string[]) {
  return [...new Set(names.flatMap((name) => horseNameVariants(name)).filter(Boolean))];
}

function suffixLookupNames(names: string[]) {
  return [...new Set(names.flatMap((name) => horseNameSuffixLookups(name)).filter(Boolean))];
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

/** Stored sex labels Claim Game already understands. Short codes are accepted only when they are the whole value. */
export function normalizeRunnerSex(raw: unknown): string | null {
  if (raw == null) return null;
  const value = String(raw).trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!value) return null;
  if (RUNNER_SEXES.has(value)) return value;
  if (value === "f") return "filly";
  if (value === "m") return "mare";
  if (value === "c") return "colt";
  if (value === "g") return "gelding";
  if (value === "h") return "horse";
  if (value === "r" || value === "rig") return "ridgling";
  const word = value.match(/\b(filly|mare|colt|gelding|ridgling|horse)\b/);
  return word && RUNNER_SEXES.has(word[1]) ? word[1] : null;
}

/**
 * Fillies and mares only, when the race restriction says so.
 * An open race does not invent a sex. Age 5 and up in a Fillies & Mares race is a mare.
 */
export function sexFromRaceConditions(conditions: unknown, age?: number | null): string | null {
  const text = String(conditions ?? "");
  if (!text.trim()) return null;
  const fillies = /\bfillies\b/i.test(text);
  const maresWord = /\bmares\b/i.test(text);
  const filliesAndMares = /\bf\s*&\s*m\b/i.test(text) || /\bf\s*\/\s*m\b/i.test(text) || /\bf&m\b/i.test(text);
  if ((fillies && (maresWord || filliesAndMares)) || filliesAndMares) return age != null && age >= 5 ? "mare" : "filly";
  if (fillies) return "filly";
  if (maresWord && !/\b(?:colts?|geldings?|horses)\b/i.test(text)) return "mare";
  return null;
}

function sexFromKit(kit: string) {
  return normalizeRunnerSex(kit.match(/\b(filly|mare|colt|gelding|ridgling|horse)\b/i)?.[1] ?? null);
}

function ageFromKit(kit: string) {
  const match = kit.match(/\b([2-9]|1[0-2])\s*(?:yo|y\.o\.)\b/i);
  return match ? Number(match[1]) : null;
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
    for (const row of htmlRows(slice)) {
      const name = decodeHtml(row.match(/<div class="h-name">([\s\S]*?)<\/div>/i)?.[1] ?? "");
      if (!name) continue;
      const kitHtml = row.match(/<div class="h-kit">([\s\S]*?)<\/div>/i)?.[1] ?? "";
      const kit = decodeHtml(kitHtml);
      const pedigreeBits = pedigree(row.match(/<div class="h-sub">([\s\S]*?)<\/div>/i)?.[1] ?? "");
      const weight = kit.match(/\b(\d{2,3})\s*lb\b/i)?.[0]?.replace(/\s+/g, " ") ?? null;
      const medication = kitHtml.match(/<abbr\b[^>]*title="([^"]*Lasix[^"]*)"[^>]*>([\s\S]*?)<\/abbr>/i)?.[2]
        ?? kit.match(/\b(L1?)\b/)?.[1]
        ?? null;
      const equipmentAbbr = kitHtml.match(/<abbr\b([^>]*)title="([^"]*)"([^>]*)>([\s\S]*?)<\/abbr>/gi) ?? [];
      const equipmentParts: string[] = [];
      const changeParts: string[] = [];
      for (const abbr of equipmentAbbr) {
        const title = abbr.match(/title="([^"]*)"/i)?.[1] ?? "";
        const body = decodeHtml(abbr.match(/>([\s\S]*?)<\/abbr>/i)?.[1] ?? "");
        if (!body || /lasix|bute|medication/i.test(title)) continue;
        if (/equipment|blink|visor|tongue|band|change/i.test(title) || /^(?:b|blk|v|to|f|h|c)(?:-[a-z]+)?$/i.test(body)) {
          equipmentParts.push(body);
          if (/change/i.test(title)) changeParts.push(title.replace(/\s+as listed by DRF/i, "").trim());
        }
      }
      const equipment = equipmentParts.join(", ") || null;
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
        owner: decodeHtml(row.match(/class="h-owner">([\s\S]*?)<\/div>/i)?.[1] ?? row.match(/data-owner="([^"]*)"/i)?.[1] ?? "") || null,
        breeder: decodeHtml(row.match(/class="h-breeder">([\s\S]*?)<\/div>/i)?.[1] ?? "") || null,
        scratched: /scratched|\bscr\b/i.test(decodeHtml(row)),
        changes: changeParts.join("; ") || null,
        dam: pedigreeBits.dam,
        damSire: pedigreeBits.damSire,
        sire: pedigreeBits.sire,
        sex: sexFromKit(kit),
        age: ageFromKit(kit),
        claimingPrice: claimingFrom(kit),
        jockeyStats: statsFrom(jockeyStatsTitle || jockeyTitle, jockeyLine),
        trainerStats: statsFrom(trainerStatsTitle || trainerTitle, trainerLine),
        recentFigures: figures,
      });
    }
  }
  const seen = new Set(out.map((row) => `${row.raceNumber}|${fold(row.name)}`));
  const scratchBlock = html.match(/<dt>\s*Scratched\s*<\/dt>([\s\S]*?)<\/dd>/i)?.[1] ?? "";
  for (const match of scratchBlock.matchAll(/<a\b[^>]*href="#race-(\d+)"[^>]*>[\s\S]*?<\/a>\s*([^·<]+)/gi)) {
    const raceNumber = Number(match[1]);
    const name = decodeHtml(match[2]);
    if (!name || !Number.isInteger(raceNumber)) continue;
    const key = `${raceNumber}|${fold(name)}`;
    const existing = out.find((row) => `${row.raceNumber}|${fold(row.name)}` === key);
    if (existing) {
      existing.scratched = true;
      existing.changes = existing.changes ? `${existing.changes}; Scratched` : "Scratched";
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      raceNumber,
      name,
      weight: null,
      medication: null,
      equipment: null,
      owner: null,
      breeder: null,
      scratched: true,
      changes: "Scratched",
      dam: null,
      damSire: null,
      sire: null,
      sex: null,
      age: null,
      claimingPrice: null,
      jockeyStats: null,
      trainerStats: null,
      recentFigures: null,
    });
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
    owner: fill(runner.owner as string | null, extra.owner),
    breeder: fill(runner.breeder as string | null, extra.breeder),
    changes: fill(runner.changes as string | null, extra.changes),
    scratched: runner.scratched === true || extra.scratched === true,
    dam: fill(runner.dam as string | null, extra.dam),
    damSire: fill(runner.damSire as string | null, extra.damSire),
    sire: fill(runner.sire as string | null, extra.sire),
    sex: fill(runner.sex as string | null, extra.sex),
    age: fill(runner.age as number | null, extra.age),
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

function textOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nameKey(name: string) {
  return horseNameKey(name);
}

function parentsAgree(
  runner: { sire?: string | null; dam?: string | null },
  row: { sire?: string | null; dam?: string | null },
) {
  if (runner.sire && row.sire && nameKey(runner.sire) !== nameKey(row.sire)) return false;
  if (runner.dam && row.dam && nameKey(runner.dam) !== nameKey(row.dam)) return false;
  return true;
}

function emptyFacts(): StoredRunnerFacts {
  return {
    sex: null,
    age: null,
    sire: null,
    dam: null,
    damSire: null,
    breeder: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
  };
}

function mergeFacts(current: StoredRunnerFacts, next: Partial<StoredRunnerFacts>): StoredRunnerFacts {
  return {
    sex: current.sex ?? next.sex ?? null,
    age: current.age ?? next.age ?? null,
    sire: current.sire ?? next.sire ?? null,
    dam: current.dam ?? next.dam ?? null,
    damSire: current.damSire ?? next.damSire ?? null,
    breeder: current.breeder ?? next.breeder ?? null,
    ownBlackType: current.ownBlackType || next.ownBlackType === true,
    ownBlackTypeText: current.ownBlackTypeText ?? next.ownBlackTypeText ?? null,
    damBlackType: current.damBlackType || next.damBlackType === true,
    damBlackTypeText: current.damBlackTypeText ?? next.damBlackTypeText ?? null,
  };
}

function familyBlackTypeText(value: unknown) {
  const rows = Array.isArray(value) ? value : [];
  const parts = rows
    .map((item) => {
      if (typeof item === "string") return blackTypeCredential(item);
      if (!item || typeof item !== "object") return null;
      const row = item as { horse?: unknown; stakes?: unknown };
      const horse = textOrNull(row.horse) ?? "";
      const stakes = Array.isArray(row.stakes)
        ? row.stakes.map((stake) => blackTypeCredential(stake)).filter(Boolean).join(", ")
        : blackTypeCredential(row.stakes);
      if (!stakes) return null;
      return [horse, stakes].filter(Boolean).join(": ");
    })
    .filter((item): item is string => !!item);
  return parts.length ? parts.join("; ").slice(0, 400) : null;
}

function produceBlackType(value: unknown, horseName: string, damName: string | null) {
  if (!value || typeof value !== "object") return { own: null as string | null, dam: null as string | null };
  const row = value as { progeny?: unknown; name?: unknown };
  const progeny = Array.isArray(row.progeny) ? row.progeny : [];
  let own: string | null = null;
  let dam: string | null = null;
  for (const item of progeny) {
    if (!item || typeof item !== "object") continue;
    const foal = item as { horse?: unknown; name?: unknown; stakes?: unknown };
    const name = textOrNull(foal.horse) ?? textOrNull(foal.name);
    const stakes = Array.isArray(foal.stakes)
      ? foal.stakes.map((stake) => blackTypeCredential(stake)).filter(Boolean).join(", ")
      : blackTypeCredential(foal.stakes);
    if (!name || !stakes) continue;
    if (fold(name) === fold(horseName)) own = stakes.slice(0, 400);
    if (damName && fold(name) === fold(damName)) dam = stakes.slice(0, 400);
  }
  return { own, dam };
}

type StoredCandidate = {
  name: string;
  sire: string | null;
  dam: string | null;
  facts: StoredRunnerFacts;
};

function pickCandidate(runner: { name: string; sire?: string | null; dam?: string | null }, rows: StoredCandidate[]) {
  const named = rows.filter((row) => fold(row.name) === fold(runner.name) || nameKey(row.name) === nameKey(runner.name));
  const agreed = named.filter((row) => parentsAgree(runner, row));
  if (runner.sire || runner.dam) return agreed[0] ?? null;
  return named.length === 1 ? named[0] : null;
}

/** Keep PostgREST `IN (...)` lists short enough for URL and query-string limits. */
export const FACT_IN_CHUNK = 100;
const FACT_CHUNK = FACT_IN_CHUNK;
const FACT_CONCURRENCY = 3;

function pastDeadline(deadline?: number) {
  return deadline != null && Date.now() >= deadline;
}

async function selectInChunks(table: string, column: string, values: string[], fields: string, deadline?: number) {
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const rows: Array<Record<string, unknown>> = [];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += FACT_CHUNK) chunks.push(unique.slice(index, index + FACT_CHUNK));
  for (let index = 0; index < chunks.length; index += FACT_CONCURRENCY) {
    if (pastDeadline(deadline)) break;
    const group = chunks.slice(index, index + FACT_CONCURRENCY);
    const pages = await Promise.all(group.map(async (chunk) => {
      try {
        const result = await supabase.from(table).select(fields).in(column, chunk).limit(1000);
        if (result.error) return [] as Array<Record<string, unknown>>;
        return (result.data ?? []) as unknown as Array<Record<string, unknown>>;
      } catch {
        return [] as Array<Record<string, unknown>>;
      }
    }));
    for (const page of pages) rows.push(...page);
  }
  return rows;
}

/** PostgREST returns at most 1000 rows. Page until a short page. */
async function selectAllIn(table: string, column: string, values: Array<string | number>, fields: string, order = column, deadline?: number) {
  const unique = [...new Set(values.filter((value) => value !== "" && value != null))];
  const rows: Array<Record<string, unknown>> = [];
  const chunks: Array<Array<string | number>> = [];
  for (let index = 0; index < unique.length; index += FACT_CHUNK) chunks.push(unique.slice(index, index + FACT_CHUNK));
  for (let index = 0; index < chunks.length; index += FACT_CONCURRENCY) {
    if (pastDeadline(deadline)) break;
    const group = chunks.slice(index, index + FACT_CONCURRENCY);
    const pages = await Promise.all(group.map(async (chunk) => {
      const chunkRows: Array<Record<string, unknown>> = [];
      try {
        for (let from = 0; from < 20_000; from += 1000) {
          if (pastDeadline(deadline)) break;
          let query = supabase.from(table).select(fields).in(column, chunk).order(order);
          if (fields.split(",").includes("race_id") && order !== "race_id") query = query.order("race_id");
          const result = await query.range(from, from + 999);
          if (result.error) break;
          const page = (result.data ?? []) as unknown as Array<Record<string, unknown>>;
          chunkRows.push(...page);
          if (page.length < 1000) break;
        }
      } catch {
        // One failed chunk leaves the rest of the lookup intact.
      }
      return chunkRows;
    }));
    for (const page of pages) rows.push(...page);
  }
  return rows;
}

function finishWord(position: number) {
  if (position === 1) return "1st";
  if (position === 2) return "2nd";
  if (position === 3) return "3rd";
  return null;
}

export function stakesFinishFromStart(position: unknown, raceClass: unknown, raceName: unknown, country?: unknown, track?: unknown) {
  return stakesFinishText(position, raceClass, raceName, country, track);
}

function stakesFinishText(position: unknown, raceClass: unknown, raceName: unknown, country?: unknown, track?: unknown) {
  const place = Number(position);
  const word = Number.isInteger(place) ? finishWord(place) : null;
  if (!word) return null;
  if (blackTypeRace({ raceName, raceClass, country, track }) !== "yes") return null;
  const named = textOrNull(raceName);
  const klass = textOrNull(raceClass);
  const candidates = [
    named ? `${word} ${named}` : null,
    named && klass ? `${word} ${named} ${klass}` : null,
    klass ? `${word} ${klass}` : null,
  ];
  for (const line of candidates) {
    const text = blackTypeCredential(line);
    if (text) return text;
  }
  return named ? `${word} ${named}`.slice(0, 400) : null;
}

type RaceBlackType = { text: string; winner: boolean; placed: boolean };

function finishKind(text: string | null) {
  if (!text) return null;
  const placed = /^3rd\b|^2nd\b/i.test(text);
  const won = /^1st\b/i.test(text);
  if (!placed && !won) return blackTypeKind(text);
  return { text, winner: won, placed };
}

function rememberRaceBlack(map: Map<string, RaceBlackType>, name: string, text: string | null) {
  const kind = finishKind(text);
  if (!kind) return;
  const keys = [...new Set([fold(name), nameKey(name)].filter(Boolean))];
  for (const key of keys) {
    const prev = map.get(key);
    if (!prev) {
      map.set(key, kind);
      continue;
    }
    map.set(key, {
      text: prev.text.includes(kind.text) ? prev.text : `${prev.text}; ${kind.text}`.slice(0, 400),
      winner: prev.winner || kind.winner,
      placed: prev.placed || kind.placed,
    });
  }
}

export function raceBlackTypeFor(map: Map<string, RaceBlackType>, name: string) {
  return map.get(nameKey(name)) ?? map.get(fold(name)) ?? null;
}

function unmatchedNames(names: string[], foundNames: Iterable<string>) {
  const matched = new Set([...foundNames].map((name) => nameKey(name)).filter(Boolean));
  return [...new Set(names.map((name) => name.trim()).filter((name) => name && !matched.has(nameKey(name))))];
}

const NAME_INDEX_TTL_MS = 5 * 60_000;
const SUFFIX_FALLBACK_LIMIT = 20;
type NameIndexSlot = { at: number; rows: Array<Record<string, unknown>> };
const nameIndexCache = new Map<string, NameIndexSlot>();
const nameIndexInflight = new Map<string, Promise<Array<Record<string, unknown>>>>();

async function pageTable(table: string, fields: string, order: string) {
  const rows: Array<Record<string, unknown>> = [];
  const first = await supabase.from(table).select(fields).order(order).range(0, 999);
  if (first.error) throw first.error;
  const firstPage = (first.data ?? []) as unknown as Array<Record<string, unknown>>;
  rows.push(...firstPage);
  if (firstPage.length < 1000) return rows;
  for (let from = 1000; from < 50_000; from += 3000) {
    const starts = [from, from + 1000, from + 2000].filter((start) => start < 50_000);
    const pages = await Promise.all(starts.map(async (start) => {
      const result = await supabase.from(table).select(fields).order(order).range(start, start + 999);
      if (result.error) throw result.error;
      return (result.data ?? []) as unknown as Array<Record<string, unknown>>;
    }));
    let done = false;
    for (const page of pages) {
      rows.push(...page);
      if (page.length < 1000) done = true;
    }
    if (done) break;
  }
  return rows;
}

async function cachedNameIndex(table: string, fields: string, order: string) {
  const key = `${table}|${fields}`;
  if (factsCacheOn()) {
    const hit = nameIndexCache.get(key);
    if (hit && Date.now() - hit.at <= NAME_INDEX_TTL_MS) return hit.rows;
    const running = nameIndexInflight.get(key);
    if (running) return running;
  }
  const job = pageTable(table, fields, order).then((rows) => {
    if (factsCacheOn()) nameIndexCache.set(key, { at: Date.now(), rows });
    return rows;
  }).finally(() => {
    if (nameIndexInflight.get(key) === job) nameIndexInflight.delete(key);
  });
  if (factsCacheOn()) nameIndexInflight.set(key, job);
  return job;
}

function rowsForNameKeys(rows: Array<Record<string, unknown>>, field: string, names: string[]) {
  const wanted = new Set(names.map((name) => nameKey(name)).filter(Boolean));
  return rows.filter((row) => wanted.has(nameKey(textOrNull(row[field]) ?? "")));
}

function formfavKeysForNames(names: string[]) {
  return [...new Set(names.flatMap((name) => {
    const folded = fold(name);
    return folded ? [`gallops|${folded}`, `harness|${folded}`] : [];
  }))];
}

async function loadFormfavHorsesByNames(names: string[], deadline?: number) {
  if (!names.length) return [] as Array<Record<string, unknown>>;
  const keys = formfavKeysForNames(names);
  const [byKey, byName] = await Promise.all([
    selectAllIn("formfav_horses", "horse_key", keys, "id,horse_key,horse_name", "horse_key", deadline),
    selectInChunks("formfav_horses", "horse_name", names, "id,horse_key,horse_name", deadline),
  ]);
  const seen = new Set<number>();
  const rows: Array<Record<string, unknown>> = [];
  for (const row of [...byKey, ...byName]) {
    const id = Number(row.id);
    if (!Number.isInteger(id) || seen.has(id)) continue;
    seen.add(id);
    rows.push(row);
  }
  return rows;
}

async function readFormfavRaceBlack(names: string[], found: Map<string, RaceBlackType>, deadline?: number) {
  const horses = await loadFormfavHorsesByNames(names, deadline);
  const idToName = new Map<number, string>();
  for (const row of horses) {
    const id = Number(row.id);
    const name = textOrNull(row.horse_name);
    if (Number.isInteger(id) && name) idToName.set(id, name);
  }
  const starts = idToName.size
    ? await selectAllIn("formfav_starts", "horse_id", [...idToName.keys()], "race_id,horse_id,position", "horse_id", deadline)
    : [];
  const raceIds = [...new Set(starts.map((row) => Number(row.race_id)).filter((id) => Number.isInteger(id)))];
  const races = raceIds.length
    ? await selectAllIn("formfav_races", "id", raceIds, "id,race_class,race_name,country,track", "id", deadline)
    : [];
  const raceById = new Map(races.map((row) => [Number(row.id), row]));
  for (const start of starts) {
    const name = idToName.get(Number(start.horse_id));
    const race = raceById.get(Number(start.race_id));
    if (!name || !race) continue;
    rememberRaceBlack(found, name, stakesFinishText(start.position, race.race_class, race.race_name, race.country, race.track));
  }
  return horses.map((row) => textOrNull(row.horse_name)).filter((name): name is string => !!name);
}

async function readRacingRaceBlack(names: string[], found: Map<string, RaceBlackType>, deadline?: number) {
  const horses = names.length ? await selectInChunks("racing_horses", "name", names, "id,name", deadline) : [];
  const idToName = new Map<string, string>();
  for (const row of horses) {
    const id = textOrNull(row.id);
    const name = textOrNull(row.name);
    if (id && name) idToName.set(id, name);
  }
  const history = idToName.size
    ? await selectAllIn("racing_horse_history", "horse_id", [...idToName.keys()], "horse_id,finish_position,race_name,race_type,track_name", "horse_id", deadline)
    : [];
  for (const row of history) {
    const name = idToName.get(String(row.horse_id ?? ""));
    if (!name) continue;
    rememberRaceBlack(found, name, stakesFinishText(row.finish_position, row.race_type, row.race_name, null, row.track_name));
  }
  return horses.map((row) => textOrNull(row.name)).filter((name): name is string => !!name);
}

/** Own black type already stored as a finished stakes win or placing. A stakes entry alone does not count. */
export async function storedRaceBlackType(names: string[], options?: { deadline?: number }) {
  const found = new Map<string, RaceBlackType>();
  const requested = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (!requested.length) return found;
  const deadline = options?.deadline;
  const compact = compactLookupNames(requested);
  const seenNames: string[] = [];
  try {
    seenNames.push(...await readFormfavRaceBlack(compact, found, deadline));
  } catch {
    // FormFav history is optional.
  }
  try {
    seenNames.push(...await readRacingRaceBlack(compact, found, deadline));
  } catch {
    // Racing history is optional.
  }
  const missing = unmatchedNames(requested, seenNames);
  // Suffix variants stay on chunked IN lookups. A full horse-table scan saturates
  // PostgREST and must not run on the Claim Game rebuild.
  if (missing.length && !pastDeadline(deadline)) {
    const fallback = suffixLookupNames(missing);
    try {
      await readFormfavRaceBlack(fallback, found, deadline);
    } catch {
      // FormFav history is optional.
    }
    try {
      await readRacingRaceBlack(fallback, found, deadline);
    } catch {
      // Racing history is optional.
    }
  }
  return found;
}

type DamCatalogFact = { damBlackType: boolean; damBlackTypeText: string | null; damSire: string | null };

function noteDamFact(map: Map<string, DamCatalogFact>, name: string | null, fact: DamCatalogFact) {
  const key = name ? nameKey(name) : "";
  if (!key) return;
  const current = map.get(key) ?? { damBlackType: false, damBlackTypeText: null, damSire: null };
  map.set(key, {
    damBlackType: current.damBlackType || fact.damBlackType,
    damBlackTypeText: current.damBlackTypeText ?? fact.damBlackTypeText,
    damSire: current.damSire ?? fact.damSire,
  });
}

function stakesMarked(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return row.stakes === true || row.black_type === true || row.blackType === true || row.stakes_winner === true;
}

/**
 * Sex, pedigree, and black type already stored for this horse.
 * A row is used only when the name matches and the sire or dam does not disagree.
 * First-dam black type also comes from catalog hips filed under the dam's name.
 * A miss leaves the runner unchanged.
 */
const FACTS_TTL_MS = 60_000;
type FactsCacheSlot = { at: number; value: Map<string, StoredRunnerFacts> };
const factsCache = new Map<string, FactsCacheSlot>();
const factsInflight = new Map<string, Promise<Map<string, StoredRunnerFacts>>>();

function factsCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.CLAIM_BOARD_CACHE === "on";
}

function factsCacheKey(
  runners: Array<{ name: string; sire?: string | null; dam?: string | null }>,
  raceDate?: string,
  options?: StoredRunnerFactsOptions,
) {
  const parts = runners.map((runner) => `${fold(runner.name)}:${fold(runner.sire ?? "")}:${fold(runner.dam ?? "")}`);
  parts.sort();
  let hash = 2166136261;
  for (const line of parts) {
    for (let index = 0; index < line.length; index += 1) {
      hash ^= line.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 124;
    hash = Math.imul(hash, 16777619);
  }
  return `${raceDate ?? ""}|${options?.compact === true ? "c" : "f"}|${options?.skipRaceBlack === true ? "s" : "r"}|${runners.length}|${hash >>> 0}`;
}

export function forgetStoredRunnerFacts() {
  factsCache.clear();
  factsInflight.clear();
  nameIndexCache.clear();
  nameIndexInflight.clear();
}

export type StoredRunnerFactsOptions = {
  /** Large Claim Game boards skip full-table name scans and race-history fills. */
  compact?: boolean;
  skipRaceBlack?: boolean;
};

async function loadStoredRunnerFacts(
  runners: Array<{ name: string; sire?: string | null; dam?: string | null }>,
  raceDate?: string,
  options?: StoredRunnerFactsOptions,
) {
  const requested = [...new Set(runners.map((runner) => runner.name.trim()).filter(Boolean))];
  let wanted = compactLookupNames(requested);
  const found = new Map<string, StoredRunnerFacts>();
  if (!wanted.length) return found;
  const candidates: StoredCandidate[] = [];
  const damFacts = new Map<string, DamCatalogFact>();
  const year = raceDate && /^\d{4}/.test(raceDate) ? Number(raceDate.slice(0, 4)) : null;
  const seenHorseNames: string[] = [];

  const readHorses = async (names: string[]) => {
    try {
      const horses = await selectInChunks("racing_horses", "name", names, "name,sire,dam,dam_sire,sex,foaled_year,breeder");
      for (const row of horses) {
        const name = textOrNull(row.name);
        if (!name) continue;
        seenHorseNames.push(name);
        const foaled = Number(row.foaled_year);
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            age: year && Number.isInteger(foaled) && year - foaled >= 1 && year - foaled <= 30 ? year - foaled : null,
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam),
            damSire: textOrNull(row.dam_sire),
            breeder: textOrNull(row.breeder),
          },
        });
      }
    } catch {
      // Stored pedigree is optional.
    }
  };

  const readProfiles = async (names: string[]) => {
    try {
      const profiles = await selectInChunks("formfav_horse_profiles", "horse_name", names, "horse_name,sire,dam,sex");
      for (const row of profiles) {
        const name = textOrNull(row.horse_name);
        if (!name) continue;
        seenHorseNames.push(name);
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam),
          },
        });
      }
    } catch {
      // Same as racing horses.
    }
  };

  const readValues = async (names: string[]) => {
    try {
      const values = await selectInChunks(
        "claim_game_value_entries",
        "horse_name",
        names,
        "horse_name,sire,dam,dam_sire,sex,age,own_black_type_confirmed,own_black_type_text,first_dam",
      );
      for (const row of values) {
        const name = textOrNull(row.horse_name);
        if (!name) continue;
        seenHorseNames.push(name);
        const dam = row.first_dam && typeof row.first_dam === "object" ? (row.first_dam as Record<string, unknown>) : {};
        const ownText = blackTypeCredential(row.own_black_type_text);
        const damText = blackTypeCredential(dam.dam_black_type_text);
        const age = Number(row.age);
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            age: Number.isInteger(age) && age >= 1 && age <= 30 ? age : null,
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam) ?? textOrNull(dam.dam_name),
            damSire: textOrNull(row.dam_sire),
            ownBlackType: !!ownText || (row.own_black_type_confirmed === true && !textOrNull(row.own_black_type_text)),
            ownBlackTypeText: ownText,
            damBlackType: !!damText || (dam.dam_black_type_confirmed === true && !textOrNull(dam.dam_black_type_text)),
            damBlackTypeText: damText,
          },
        });
      }
    } catch {
      // Value rows are optional.
    }
  };

  await Promise.all([readHorses(wanted), readProfiles(wanted), readValues(wanted)]);
  const missing = unmatchedNames(requested, seenHorseNames);
  const compact = options?.compact === true;
  if (missing.length && (missing.length <= SUFFIX_FALLBACK_LIMIT || compact)) {
    wanted = [...new Set([...wanted, ...suffixLookupNames(missing)])];
    await Promise.all([readHorses(suffixLookupNames(missing)), readProfiles(suffixLookupNames(missing)), readValues(suffixLookupNames(missing))]);
  } else if (missing.length) {
    try {
      const horses = rowsForNameKeys(
        await cachedNameIndex("racing_horses", "name,sire,dam,dam_sire,sex,foaled_year,breeder", "id"),
        "name",
        missing,
      );
      for (const row of horses) {
        const name = textOrNull(row.name);
        if (!name) continue;
        seenHorseNames.push(name);
        const foaled = Number(row.foaled_year);
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            age: year && Number.isInteger(foaled) && year - foaled >= 1 && year - foaled <= 30 ? year - foaled : null,
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam),
            damSire: textOrNull(row.dam_sire),
            breeder: textOrNull(row.breeder),
          },
        });
      }
    } catch {
      // Stored pedigree is optional.
    }
    try {
      const profiles = rowsForNameKeys(
        await cachedNameIndex("formfav_horse_profiles", "horse_name,sire,dam,sex", "horse_key"),
        "horse_name",
        missing,
      );
      for (const row of profiles) {
        const name = textOrNull(row.horse_name);
        if (!name) continue;
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam),
          },
        });
      }
    } catch {
      // Same as racing horses.
    }
    try {
      const values = rowsForNameKeys(
        await cachedNameIndex(
          "claim_game_value_entries",
          "horse_name,sire,dam,dam_sire,sex,age,own_black_type_confirmed,own_black_type_text,first_dam",
          "id",
        ),
        "horse_name",
        missing,
      );
      for (const row of values) {
        const name = textOrNull(row.horse_name);
        if (!name) continue;
        const dam = row.first_dam && typeof row.first_dam === "object" ? (row.first_dam as Record<string, unknown>) : {};
        const ownText = blackTypeCredential(row.own_black_type_text);
        const damText = blackTypeCredential(dam.dam_black_type_text);
        const age = Number(row.age);
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            age: Number.isInteger(age) && age >= 1 && age <= 30 ? age : null,
            sire: textOrNull(row.sire),
            dam: textOrNull(row.dam) ?? textOrNull(dam.dam_name),
            damSire: textOrNull(row.dam_sire),
            ownBlackType: !!ownText || (row.own_black_type_confirmed === true && !textOrNull(row.own_black_type_text)),
            ownBlackTypeText: ownText,
            damBlackType: !!damText || (dam.dam_black_type_confirmed === true && !textOrNull(dam.dam_black_type_text)),
            damBlackTypeText: damText,
          },
        });
      }
    } catch {
      // Value rows are optional.
    }
    wanted = [...new Set([...wanted, ...missing])];
  }

  try {
    const horseKeySet = new Set(wanted.map((name) => nameKey(name)).filter(Boolean));
    const horseKeys = [...horseKeySet];
    const damNames = [...new Set(runners.flatMap((runner) => horseNameVariants(runner.dam ?? "")).filter(Boolean))];
    const damKeys = [...new Set(runners.map((runner) => nameKey(runner.dam ?? "")).filter(Boolean))];
    const hipFields = "horse_name,sire,dam,damsire,sex,family_black_type,dam_produce,name_key,dam_key";
    const [byHorse, byDamName, byDamKey, byDamCatalogKey] = await Promise.all([
      horseKeys.length ? selectInChunks("auction_hips", "name_key", horseKeys, hipFields) : Promise.resolve([]),
      damNames.length ? selectInChunks("auction_hips", "dam", damNames, hipFields) : Promise.resolve([]),
      damKeys.length ? selectInChunks("auction_hips", "name_key", damKeys, hipFields) : Promise.resolve([]),
      damKeys.length ? selectInChunks("auction_hips", "dam_key", damKeys, hipFields) : Promise.resolve([]),
    ]);
    const hips = [...byHorse, ...byDamName, ...byDamKey, ...byDamCatalogKey];
    const seenHip = new Set<string>();
    for (const row of hips) {
      const name = textOrNull(row.horse_name);
      const dam = textOrNull(row.dam);
      const marker = `${nameKey(name ?? "")}|${nameKey(dam ?? "")}|${String(row.name_key ?? "")}|${String(row.dam_key ?? "")}`;
      if (seenHip.has(marker)) continue;
      seenHip.add(marker);
      const family = familyBlackTypeText(row.family_black_type);
      const produce = name ? produceBlackType(row.dam_produce, name, dam) : { own: null, dam: null };
      const flagged = stakesMarked(row.dam_produce) || stakesMarked(row.family_black_type);
      if (name && horseKeySet.has(nameKey(name))) {
        candidates.push({
          name,
          sire: textOrNull(row.sire),
          dam,
          facts: {
            ...emptyFacts(),
            sex: normalizeRunnerSex(row.sex),
            sire: textOrNull(row.sire),
            dam,
            damSire: textOrNull(row.damsire),
            ownBlackType: !!produce.own,
            ownBlackTypeText: produce.own,
            damBlackType: !!family || !!produce.dam || flagged,
            damBlackTypeText: family ?? produce.dam,
          },
        });
      }
      const damBlack = !!family || !!produce.dam || flagged;
      if (dam) noteDamFact(damFacts, dam, { damBlackType: damBlack, damBlackTypeText: family ?? produce.dam, damSire: textOrNull(row.damsire) });
      if (row.dam_key) noteDamFact(damFacts, String(row.dam_key), { damBlackType: damBlack, damBlackTypeText: family ?? produce.dam, damSire: textOrNull(row.damsire) });
      const mareText = produce.own ?? family;
      if (name && (mareText || flagged)) {
        noteDamFact(damFacts, name, { damBlackType: true, damBlackTypeText: mareText, damSire: textOrNull(row.sire) });
      }
    }
  } catch {
    // Catalog rows are optional.
  }

  const damNames = [
    ...runners.map((runner) => (runner.dam ?? "").trim()).filter(Boolean),
    ...candidates.map((row) => (row.dam ?? "").trim()).filter(Boolean),
  ];
  let raceBlack = new Map<string, RaceBlackType>();
  if (options?.skipRaceBlack !== true) {
    try {
      raceBlack = await storedRaceBlackType([...requested, ...damNames]);
    } catch {
      // Stored race results are optional.
    }
  }

  const byFold = new Map<string, StoredCandidate[]>();
  const byNameKey = new Map<string, StoredCandidate[]>();
  let indexed = 0;
  for (const row of candidates) {
    await yieldEvery(++indexed);
    const folded = fold(row.name);
    const compact = nameKey(row.name);
    if (folded) {
      const list = byFold.get(folded) ?? [];
      list.push(row);
      byFold.set(folded, list);
    }
    if (compact) {
      const list = byNameKey.get(compact) ?? [];
      list.push(row);
      byNameKey.set(compact, list);
    }
  }

  let matchedCount = 0;
  for (const runner of runners) {
    await yieldEvery(++matchedCount);
    const key = fold(runner.name);
    if (!key || found.has(key)) continue;
    const runnerKey = nameKey(runner.name);
    const seen = new Set<StoredCandidate>();
    const matched: StoredCandidate[] = [];
    for (const row of [...(byFold.get(key) ?? []), ...(runnerKey ? byNameKey.get(runnerKey) ?? [] : [])]) {
      if (seen.has(row)) continue;
      seen.add(row);
      matched.push(row);
    }
    const chosen = pickCandidate(runner, matched);
    let facts = emptyFacts();
    if (chosen) {
      for (const row of matched) {
        if (!parentsAgree(runner, row)) continue;
        facts = mergeFacts(facts, row.facts);
      }
    }
    const damName = (runner.dam ?? facts.dam ?? "").trim();
    const damFact = damName ? damFacts.get(nameKey(damName)) : undefined;
    if (damFact?.damBlackType || damFact?.damSire) {
      facts = mergeFacts(facts, {
        damBlackType: damFact.damBlackType,
        damBlackTypeText: damFact.damBlackTypeText,
        damSire: facts.damSire ?? damFact.damSire,
      });
    }
    const ownRace = raceBlackTypeFor(raceBlack, runner.name);
    if (ownRace) {
      facts = mergeFacts(facts, { ownBlackType: true, ownBlackTypeText: ownRace.text });
    }
    const damRace = damName ? raceBlackTypeFor(raceBlack, damName) : undefined;
    if (damRace) {
      facts = mergeFacts(facts, { damBlackType: true, damBlackTypeText: damRace.text, dam: facts.dam ?? damName });
    }
    if (!facts.sex && !facts.dam && !facts.damSire && !facts.breeder && !facts.ownBlackType && !facts.damBlackType && !facts.sire) continue;
    found.set(key, facts);
    const compact = horseNameKey(runner.name);
    if (compact && compact !== key) found.set(compact, facts);
  }
  return found;
}

export async function storedRunnerFacts(
  runners: Array<{ name: string; sire?: string | null; dam?: string | null }>,
  raceDate?: string,
  options?: StoredRunnerFactsOptions,
) {
  if (!factsCacheOn()) return loadStoredRunnerFacts(runners, raceDate, options);
  const key = factsCacheKey(runners, raceDate, options);
  const hit = factsCache.get(key);
  if (hit && Date.now() - hit.at <= FACTS_TTL_MS) return hit.value;
  const running = factsInflight.get(key);
  if (running) return running;
  const job = loadStoredRunnerFacts(runners, raceDate, options).then((value) => {
    factsCache.set(key, { at: Date.now(), value });
    if (factsCache.size > 20) {
      const oldest = factsCache.keys().next().value;
      if (oldest) factsCache.delete(oldest);
    }
    return value;
  }).finally(() => {
    if (factsInflight.get(key) === job) factsInflight.delete(key);
  });
  factsInflight.set(key, job);
  return job;
}

/** Dam and dam sire already stored on a Stayblz horse. A miss leaves the runner unchanged. */
export async function storedPedigree(names: string[]) {
  const facts = await storedRunnerFacts(names.map((name) => ({ name })));
  const found = new Map<string, { dam: string | null; damSire: string | null; sire: string | null }>();
  for (const [name, row] of facts) found.set(name, { dam: row.dam, damSire: row.damSire, sire: row.sire });
  return found;
}

export function foldHorse(name: string) {
  return fold(name);
}
