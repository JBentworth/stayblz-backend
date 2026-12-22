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

/** Board names and stored history names can differ by a trailing country suffix such as (LA). */
export function horseNameVariants(name: string) {
  const trimmed = name.trim().replace(/\s+/g, " ");
  const stripped = trimmed.replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "").trim();
  const found = new Set<string>();
  if (trimmed) found.add(trimmed);
  if (stripped) found.add(stripped);
  if (stripped) {
    for (const suffix of COUNTRY_SUFFIXES) found.add(`${stripped} (${suffix})`);
  }
  return [...found];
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
  const mares = /\bmares\b/i.test(text) || /\bf\s*&\s*m\b/i.test(text) || /\bf\s*\/\s*m\b/i.test(text);
  if (fillies && mares) return age != null && age >= 5 ? "mare" : "filly";
  if (fillies) return "filly";
  if (/\bmares\b/i.test(text) && !/\b(?:colts?|geldings?|horses)\b/i.test(text)) return "mare";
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
  return name
    .replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "")
    .replace(/['’.]/g, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function parentsAgree(
  runner: { sire?: string | null; dam?: string | null },
  row: { sire?: string | null; dam?: string | null },
) {
  if (runner.sire && row.sire && fold(runner.sire) !== fold(row.sire)) return false;
  if (runner.dam && row.dam && fold(runner.dam) !== fold(row.dam)) return false;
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

const FACT_CHUNK = 100;

async function selectInChunks(table: string, column: string, values: string[], fields: string) {
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const rows: Array<Record<string, unknown>> = [];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += FACT_CHUNK) chunks.push(unique.slice(index, index + FACT_CHUNK));
  for (let index = 0; index < chunks.length; index += 3) {
    const group = chunks.slice(index, index + 3);
    const pages = await Promise.all(group.map(async (chunk) => {
      const result = await supabase.from(table).select(fields).in(column, chunk).limit(1000);
      if (result.error) throw result.error;
      return (result.data ?? []) as unknown as Array<Record<string, unknown>>;
    }));
    for (const page of pages) rows.push(...page);
  }
  return rows;
}

/** PostgREST returns at most 1000 rows. Page until a short page. */
async function selectAllIn(table: string, column: string, values: Array<string | number>, fields: string, order = column) {
  const unique = [...new Set(values.filter((value) => value !== "" && value != null))];
  const rows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < unique.length; index += FACT_CHUNK) {
    const chunk = unique.slice(index, index + FACT_CHUNK);
    for (let from = 0; from < 20_000; from += 1000) {
      let query = supabase.from(table).select(fields).in(column, chunk).order(order);
      if (fields.split(",").includes("race_id") && order !== "race_id") query = query.order("race_id");
      const result = await query.range(from, from + 999);
      if (result.error) throw result.error;
      const page = (result.data ?? []) as unknown as Array<Record<string, unknown>>;
      rows.push(...page);
      if (page.length < 1000) break;
    }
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

/** Own black type already stored as a finished stakes win or placing. A stakes entry alone does not count. */
export async function storedRaceBlackType(names: string[]) {
  const found = new Map<string, RaceBlackType>();
  const wanted = [...new Set(names.flatMap((name) => horseNameVariants(name)).filter(Boolean))];
  if (!wanted.length) return found;
  const keys = wanted.flatMap((name) => [`gallops|${fold(name)}`, `harness|${fold(name)}`]);
  try {
    const horses = await selectAllIn("formfav_horses", "horse_key", keys, "id,horse_key,horse_name");
    const idToName = new Map<number, string>();
    for (const row of horses) {
      const id = Number(row.id);
      const name = textOrNull(row.horse_name);
      if (Number.isInteger(id) && name) idToName.set(id, name);
    }
    const starts = idToName.size
      ? await selectAllIn("formfav_starts", "horse_id", [...idToName.keys()], "race_id,horse_id,position", "horse_id")
      : [];
    const raceIds = [...new Set(starts.map((row) => Number(row.race_id)).filter((id) => Number.isInteger(id)))];
    const races = raceIds.length
      ? await selectAllIn("formfav_races", "id", raceIds, "id,race_class,race_name,country,track")
      : [];
    const raceById = new Map(races.map((row) => [Number(row.id), row]));
    for (const start of starts) {
      const name = idToName.get(Number(start.horse_id));
      const race = raceById.get(Number(start.race_id));
      if (!name || !race) continue;
      rememberRaceBlack(found, name, stakesFinishText(start.position, race.race_class, race.race_name, race.country, race.track));
    }
  } catch {
    // FormFav history is optional.
  }
  try {
    const horses = await selectInChunks("racing_horses", "name", wanted, "id,name");
    const idToName = new Map<string, string>();
    for (const row of horses) {
      const id = textOrNull(row.id);
      const name = textOrNull(row.name);
      if (id && name) idToName.set(id, name);
    }
    const history = idToName.size
      ? await selectAllIn("racing_horse_history", "horse_id", [...idToName.keys()], "horse_id,finish_position,race_name,race_type,track_name")
      : [];
    for (const row of history) {
      const name = idToName.get(String(row.horse_id ?? ""));
      if (!name) continue;
      rememberRaceBlack(found, name, stakesFinishText(row.finish_position, row.race_type, row.race_name, null, row.track_name));
    }
  } catch {
    // Racing history is optional.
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
export async function storedRunnerFacts(
  runners: Array<{ name: string; sire?: string | null; dam?: string | null }>,
  raceDate?: string,
) {
  const wanted = [...new Set(runners.flatMap((runner) => horseNameVariants(runner.name)).filter(Boolean))];
  const found = new Map<string, StoredRunnerFacts>();
  if (!wanted.length) return found;
  const candidates: StoredCandidate[] = [];
  const damFacts = new Map<string, DamCatalogFact>();
  const year = raceDate && /^\d{4}/.test(raceDate) ? Number(raceDate.slice(0, 4)) : null;

  try {
    const horses = await selectInChunks("racing_horses", "name", wanted, "name,sire,dam,dam_sire,sex,foaled_year,breeder");
    for (const row of horses) {
      const name = textOrNull(row.name);
      if (!name) continue;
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
    const profiles = await selectInChunks("formfav_horse_profiles", "horse_name", wanted, "horse_name,sire,dam,sex");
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
    const values = await selectInChunks(
      "claim_game_value_entries",
      "horse_name",
      wanted,
      "horse_name,sire,dam,dam_sire,sex,age,own_black_type_confirmed,own_black_type_text,first_dam",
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

  try {
    const horseKeys = [...new Set(wanted.map((name) => nameKey(name)).filter(Boolean))];
    const damNames = [...new Set(runners.map((runner) => (runner.dam ?? "").trim()).filter(Boolean))];
    const damKeys = [...new Set(damNames.map((name) => nameKey(name)).filter(Boolean))];
    const hipFields = "horse_name,sire,dam,damsire,sex,family_black_type,dam_produce,name_key,dam_key";
    const [byHorse, byDamName, byDamKey] = await Promise.all([
      horseKeys.length ? selectInChunks("auction_hips", "name_key", horseKeys, hipFields) : Promise.resolve([]),
      damNames.length ? selectInChunks("auction_hips", "dam", damNames, hipFields) : Promise.resolve([]),
      damKeys.length ? selectInChunks("auction_hips", "name_key", damKeys, hipFields) : Promise.resolve([]),
    ]);
    const hips = [...byHorse, ...byDamName, ...byDamKey];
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
      if (name && horseKeys.includes(nameKey(name))) {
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
  try {
    raceBlack = await storedRaceBlackType([...wanted, ...damNames]);
  } catch {
    // Stored race results are optional.
  }

  for (const runner of runners) {
    const key = fold(runner.name);
    if (!key || found.has(key)) continue;
    const matched = candidates.filter((row) => fold(row.name) === key || nameKey(row.name) === nameKey(runner.name));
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
  }
  return found;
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
