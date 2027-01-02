/**
 * Purse and claiming price from Horse Racing Nation when FormFav left them empty.
 *
 * FormFav's US and Canada cards often omit prizeMoney and never send a claiming price.
 * HRN publishes both on the entries page: div.race-purse ("Purse: $25,000") and the class
 * at the end of div.race-distance ("$12,500 Maiden Claiming", "Maiden Special Weight").
 * A miss, a redirect, or a timeout leaves the FormFav answer unchanged.
 *
 * Thoroughbred pages only. Harness and greyhounds are not looked up, so a Woodbine
 * thoroughbred purse is never copied onto a Mohawk harness race.
 */
import { archiveEnabled, archiveHash, payloadHash } from "./formFavArchive";
import { claimingFromCondition, presentRaceMoney, purseFromFormFav, type RaceMoneyFields } from "./raceMoney";
import { supabase } from "./supabase";

const ORIGIN = "https://entries.horseracingnation.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const FETCH_MS = 6_000;
const BUDGET_MS = 6_000;
const FRESH_MS = 45 * 60_000;
const MISS_MS = 10 * 60_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]{2,80}$/;

/** Names whose kebab-case is not the HRN slug. Checked 2026-12-17 against entries.horseracingnation.com. */
const SLUGS: Record<string, string> = {
  "gulfstream park": "gulfstream-park",
  gulfstream: "gulfstream-park",
  woodbine: "woodbine",
  "woodbine racetrack": "woodbine",
  "belmont at the big a": "belmont-park",
  "belmont park": "belmont-park",
  aqueduct: "aqueduct",
  "churchill downs": "churchill-downs",
  churchill: "churchill-downs",
  "santa anita": "santa-anita",
  "santa anita park": "santa-anita",
  "santa-anita-park": "santa-anita",
  keeneland: "keeneland",
  saratoga: "saratoga",
  "saratoga race course": "saratoga",
  "oaklawn park": "oaklawn-park",
  oaklawn: "oaklawn-park",
  "fair grounds": "fair-grounds",
  "fair grounds race course": "fair-grounds",
  "turfway park": "turfway-park",
  turfway: "turfway-park",
  "parx racing": "parx-racing",
  parx: "parx-racing",
  prx: "parx-racing",
  "philadelphia park": "parx-racing",
  "laurel park": "laurel-park",
  laurel: "laurel-park",
  "charles town": "charles-town",
  "penn national": "penn-national",
  "hollywood casino at penn national": "penn-national",
  "delta downs": "delta-downs",
  "evangeline downs": "evangeline-downs",
  "remington park": "remington-park",
  "tampa bay downs": "tampa-bay-downs",
  "tampa bay": "tampa-bay-downs",
  "mahoning valley": "mahoning-valley",
  "mahoning valley race course": "mahoning-valley",
  "sunland park": "sunland-park",
  "los alamitos": "los-alamitos",
  "los alamitos race course": "los-alamitos",
  "golden gate": "golden-gate",
  "golden gate fields": "golden-gate",
  "fort erie": "fort-erie",
  hastings: "hastings-park",
  "hastings racecourse": "hastings-park",
  "hastings park": "hastings-park",
  "assiniboia downs": "assiniboia-downs",
  "century mile": "century-mile",
  gp: "gulfstream-park",
  sa: "santa-anita",
  cd: "churchill-downs",
  kee: "keeneland",
  sar: "saratoga",
  dmr: "del-mar",
  "del mar": "del-mar",
  op: "oaklawn-park",
  fg: "fair-grounds",
  tp: "turfway-park",
  tam: "tampa-bay-downs",
  mvr: "mahoning-valley",
  lrl: "laurel-park",
  pim: "pimlico",
  pen: "penn-national",
  "penn national race course": "penn-national",
  ct: "charles-town",
  "charles town races": "charles-town",
  "hollywood casino at charles town races": "charles-town",
  "hollywood casino at charles town": "charles-town",
  ded: "delta-downs",
  delta: "delta-downs",
  evd: "evangeline-downs",
  hou: "sam-houston",
  "sam houston": "sam-houston",
  "sam houston park": "sam-houston",
  "sam houston race park": "sam-houston",
  "sam-houston-park": "sam-houston",
  sun: "sunland-park",
  sunland: "sunland-park",
  tup: "turf-paradise",
  "turf paradise": "turf-paradise",
  aqu: "aqueduct",
  bel: "belmont-park",
  belmont: "belmont-park",
  wo: "woodbine",
  fe: "fort-erie",
  gg: "golden-gate",
  lrc: "los-alamitos",
  los: "los-alamitos",
  ls: "lone-star-park",
  "lone star": "lone-star-park",
  "lone star park": "lone-star-park",
  ind: "horseshoe-indianapolis",
  "indiana grand": "horseshoe-indianapolis",
  "horseshoe indianapolis": "horseshoe-indianapolis",
  kd: "kentucky-downs",
  "kentucky downs": "kentucky-downs",
  elp: "ellis-park",
  "ellis park": "ellis-park",
  cnl: "colonial-downs",
  "colonial downs": "colonial-downs",
  cby: "canterbury-park",
  canterbury: "canterbury-park",
  "canterbury park": "canterbury-park",
  emd: "emerald-downs",
  emerald: "emerald-downs",
  "emerald downs": "emerald-downs",
  fl: "finger-lakes",
  "finger lakes": "finger-lakes",
  "finger lakes racetrack": "finger-lakes",
  mnr: "mountaineer-park",
  mountaineer: "mountaineer-park",
  "mountaineer park": "mountaineer-park",
  mth: "monmouth-park",
  monmouth: "monmouth-park",
  "monmouth park": "monmouth-park",
  del: "delaware-park",
  delaware: "delaware-park",
  "delaware park": "delaware-park",
  pid: "presque-isle-downs",
  "presque isle": "presque-isle-downs",
  "presque isle downs": "presque-isle-downs",
  rp: "remington-park",
  remington: "remington-park",
  lad: "louisiana-downs",
  "louisiana downs": "louisiana-downs",
  haw: "hawthorne",
  hawthorne: "hawthorne",
  tdn: "thistledown",
  thistledown: "thistledown",
  "hollywood gaming at mahoning valley": "mahoning-valley",
  "hollywood gaming at mahoning valley race course": "mahoning-valley",
  "will rogers downs": "will-rogers-downs",
  "prairie meadows": "prairie-meadows",
};

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;

export interface HrnRace extends RaceMoneyFields {
  number: number;
  distance: string | null;
  purseText: string | null;
}

interface HrnDay {
  slug: string;
  date: string;
  country: string;
  races: HrnRace[];
  fetchedAt: string;
}

interface Mem {
  at: number;
  until: number;
  day: HrnDay | null;
}

const memory = new Map<string, Mem>();
const inflight = new Map<string, Promise<HrnDay | null>>();

/** Tests stand in for HRN. Clearing the stand-in drops the memory cache. */
export function setHrnFetch(fn: Fetcher | null) {
  fetcher = fn;
  clearHrnMemory();
}

export function clearHrnMemory() {
  memory.clear();
  inflight.clear();
  stamped.clear();
}

function enabled() {
  if (process.env.HRN_MONEY?.trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test" && !fetcher) return false;
  return true;
}

function foldName(name: string) {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** HRN slug for a FormFav track name or slug. Null when the name is blank. */
export function hrnSlug(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const folded = foldName(name);
  if (!folded) return null;
  const mapped = SLUGS[folded];
  if (mapped) return mapped;
  const kebab = folded.replace(/ /g, "-");
  return SLUG.test(kebab) ? kebab : null;
}

/** Alias-table slug only. An unknown name stays unmapped so the published label can be kept. */
export function mappedTrackSlug(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const folded = foldName(name);
  if (!folded) return null;
  return SLUGS[folded] ?? null;
}

/** Folded alias spellings from the Horse Racing Nation table, including short codes. */
export function mappedTrackAliasEntries(): Array<readonly [string, string]> {
  return Object.entries(SLUGS);
}

/** Published track name when FormFav uses a short alias. The slug stays the one FormFav already returned. */
const DISPLAY_NAMES: Record<string, string> = {
  "parx-racing": "Parx Racing",
};

export function canonicalTrackName(name: unknown): string | null {
  const slug = hrnSlug(name);
  if (!slug) return null;
  return DISPLAY_NAMES[slug] ?? null;
}

function decodeHtml(value: string) {
  // One pass, and &amp; is not decoded before the other entities, so a sequence like
  // &amp;amp; stays a single ampersand rather than being decoded twice.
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

function block(html: string, className: string) {
  const re = new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>([\\s\\S]*?)</div>`, "i");
  const found = html.match(re);
  return found ? decodeHtml(found[1]) : null;
}

/** Races from one HRN entries page. Country picks USD or CAD for an unlabelled dollar purse. */
export function parseHrnCard(html: string, country: string | null): HrnRace[] {
  const marks = [...html.matchAll(/<a\b[^>]*\bid="race-(\d+)"[^>]*>/gi)];
  const races: HrnRace[] = [];
  for (let i = 0; i < marks.length; i++) {
    const number = Number(marks[i][1]);
    if (!Number.isInteger(number) || number < 1 || number > 20) continue;
    const slice = html.slice(marks[i].index ?? 0, marks[i + 1]?.index ?? html.length);
    const distance = block(slice, "race-distance");
    const purseText = block(slice, "race-purse");
    const purseLabel = purseText?.match(/purse\s*:\s*([^<(]+)/i)?.[1] ?? null;
    const purse = purseFromFormFav(purseLabel, country);
    const claiming = claimingFromCondition(distance);
    races.push({
      number,
      distance,
      purseText,
      ...presentRaceMoney({
        purse: purse.amount,
        purseCurrency: purse.currency,
        claimingPrice: claiming?.price,
        claimingPriceMin: claiming?.min,
        claimingPriceMax: claiming?.max,
      }),
    });
  }
  return races;
}

function cacheKey(slug: string, date: string) {
  return `${slug}|${date}`;
}

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function isPast(date: string) {
  return date < nyToday();
}

function remember(slug: string, date: string, day: HrnDay | null) {
  const until = day && isPast(date) ? Number.POSITIVE_INFINITY : Date.now() + (day ? FRESH_MS : MISS_MS);
  memory.set(cacheKey(slug, date), { at: Date.now(), until, day });
  return day;
}

function asRaces(value: unknown): HrnRace[] | null {
  if (!Array.isArray(value)) return null;
  const races: HrnRace[] = [];
  for (const row of value) {
    if (!row || typeof row !== "object") return null;
    const item = row as HrnRace;
    const number = item.number;
    if (!Number.isInteger(number)) return null;
    const money = presentRaceMoney(item);
    races.push({ number, distance: item.distance ?? null, purseText: item.purseText ?? null, ...money });
  }
  return races;
}

async function readStored(slug: string, date: string): Promise<HrnDay | null> {
  try {
    const { data, error } = await supabase.rpc("hrn_money_load", { p_slug: slug, p_date: date });
    if (error || !data || typeof data !== "object") return null;
    const row = data as { fetchedAt?: string; races?: unknown; country?: string };
    const races = asRaces(row.races);
    const fetchedAt = typeof row.fetchedAt === "string" ? row.fetchedAt : "";
    const at = Date.parse(fetchedAt);
    if (!races || !Number.isFinite(at)) return null;
    if (!isPast(date) && Date.now() - at > FRESH_MS) return null;
    return { slug, date, country: typeof row.country === "string" ? row.country : "", races, fetchedAt };
  } catch {
    return null;
  }
}

function storedRaces(day: HrnDay) {
  return day.races.map((race) => ({
    number: race.number,
    distance: race.distance,
    purseText: race.purseText,
    purse: race.purse,
    purseAmount: race.purse != null ? String(race.purse) : null,
    purseCurrency: race.purseCurrency,
    purseFormatted: race.purseFormatted,
    claimingPrice: race.claimingPrice,
    claimingPriceMin: race.claimingPriceMin,
    claimingPriceMax: race.claimingPriceMax,
    claiming: race.claimingPrice != null ? String(race.claimingPrice) : null,
  }));
}

async function persist(day: HrnDay, formfavSlug: string | null) {
  const races = storedRaces(day);
  try {
    await supabase.rpc("hrn_money_save", {
      p_slug: day.slug,
      p_date: day.date,
      p_country: day.country,
      p_races: races,
      p_formfav_slug: formfavSlug,
    });
  } catch {
    // The cache table is applied by hand. A missing function does not change the answer.
  }
  if (!archiveEnabled()) return;
  const payload = { source: "horseracingnation", slug: day.slug, date: day.date, country: day.country, races };
  const entityKey = `${day.slug}|${day.date}`;
  try {
    await supabase.rpc("formfav_snapshot_touch", {
      p_endpoint: "hrn/entries-results",
      p_entity_key: entityKey,
      p_race_date: day.date,
      p_hash: payloadHash(payload),
      p_payload: payload,
    });
  } catch {
    // Snapshot storage is the FormFav archive migration. Skip it when that migration is not applied.
  }
  try {
    await supabase.from("formfav_archive").upsert(
      {
        endpoint: "hrn/entries-results",
        request_params: { track: day.slug, date: day.date, country: day.country },
        response: payload,
        status_code: 200,
        fetched_at: day.fetchedAt,
        entity_type: "hrn_card",
        entity_key: entityKey,
        race_date: day.date,
        track: day.slug,
        country: day.country || null,
        sha256: archiveHash("hrn/entries-results", { track: day.slug, date: day.date, country: day.country }, payload),
      },
      { onConflict: "sha256", ignoreDuplicates: true },
    );
  } catch {
    // The older archive table is optional.
  }
}

async function fetchCard(slug: string, date: string, country: string): Promise<HrnDay | null> {
  const url = `${ORIGIN}/entries-results/${slug}/${date}`;
  let res: Response;
  try {
    res = await (fetcher ?? fetch)(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch {
    return null;
  }
  if (res.status >= 300 && res.status < 400) return null;
  if (!res.ok) return null;
  let html = "";
  try {
    html = await res.text();
  } catch {
    return null;
  }
  const races = parseHrnCard(html, country);
  if (!races.length) return null;
  return { slug, date, country, races, fetchedAt: new Date().toISOString() };
}

async function loadDay(slug: string, date: string, country: string): Promise<HrnDay | null> {
  if (!SLUG.test(slug) || !DAY.test(date)) return null;
  const key = cacheKey(slug, date);
  const hit = memory.get(key);
  if (hit && Date.now() < hit.until) return hit.day;
  const running = inflight.get(key);
  if (running) return running;
  const job = (async () => {
    const stored = await readStored(slug, date);
    if (stored) return remember(slug, date, stored);
    const fresh = await fetchCard(slug, date, country);
    return remember(slug, date, fresh);
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

const stamped = new Set<string>();
const saving = new Set<Promise<void>>();

function trackSave(work: Promise<void>) {
  saving.add(work);
  void work.finally(() => saving.delete(work));
}

/** Tests wait until the cache write started by an enrichment has finished. */
export function settleHrnPersist() {
  return Promise.all([...saving]);
}

/** Write the card once per process, then once more so a FormFav catalog row that lands a moment later still receives the prices. */
function stampCards(day: HrnDay, formfavSlug: string) {
  const key = `${day.slug}|${day.date}|${formfavSlug}`;
  if (stamped.has(key)) return;
  stamped.add(key);
  trackSave(persist(day, formfavSlug));
  if (process.env.NODE_ENV === "test") return;
  const retry = setTimeout(() => trackSave(persist(day, formfavSlug)), 2000);
  retry.unref?.();
}

async function loadReady(jobs: Array<Promise<unknown>>, budgetMs = BUDGET_MS) {
  if (!jobs.length) return;
  await Promise.race([
    Promise.allSettled(jobs),
    new Promise((resolve) => setTimeout(resolve, budgetMs)),
  ]);
}

interface MeetingRace {
  number?: number | null;
  purse?: number | null;
  purseCurrency?: string | null;
  purseFormatted?: string | null;
  claimingPrice?: number | null;
  claimingPriceMin?: number | null;
  claimingPriceMax?: number | null;
}

interface MeetingRow {
  track: string | null;
  slug: string;
  country: string;
  raceCode: string;
  date: string;
  races: unknown[];
}

function asRace(race: unknown): MeetingRace | null {
  if (!race || typeof race !== "object") return null;
  return race as MeetingRace;
}

function needsMoney(race: MeetingRace) {
  const purseMissing = race.purse == null;
  const claimMissing = race.claimingPrice == null && race.claimingPriceMin == null && race.claimingPriceMax == null;
  return purseMissing || claimMissing;
}

function fillRace<T extends MeetingRace>(race: T, hrn: HrnRace | undefined): T {
  if (!hrn) return race;
  const next = { ...race };
  if (next.purse == null && hrn.purse != null) {
    next.purse = hrn.purse;
    next.purseCurrency = hrn.purseCurrency;
    next.purseFormatted = hrn.purseFormatted;
  }
  const claimMissing = next.claimingPrice == null && next.claimingPriceMin == null && next.claimingPriceMax == null;
  if (claimMissing && (hrn.claimingPrice != null || hrn.claimingPriceMin != null || hrn.claimingPriceMax != null)) {
    next.claimingPrice = hrn.claimingPrice;
    next.claimingPriceMin = hrn.claimingPriceMin;
    next.claimingPriceMax = hrn.claimingPriceMax;
  }
  return next;
}

function dayFromMemory(slug: string, date: string) {
  const hit = memory.get(cacheKey(slug, date));
  return hit && Date.now() < hit.until ? hit.day : null;
}

/** Fill null purse and claiming fields on a FormFav meetings answer. Copies the races; the FormFav cache stays as FormFav sent it. */
export async function applyHrnMeetings<T extends { meetings: MeetingRow[] }>(body: T): Promise<T> {
  if (!enabled()) return body;
  const wanted = body.meetings.filter(
    (meeting) =>
      meeting.raceCode === "gallops" &&
      (meeting.country === "us" || meeting.country === "ca") &&
      meeting.races.some((race) => {
        const row = asRace(race);
        return !!row && needsMoney(row);
      }),
  );
  const pending: Array<Promise<unknown>> = [];
  const groups = new Map<string, { slug: string; date: string; formfav: Set<string> }>();
  for (const meeting of wanted) {
    const slug = hrnSlug(meeting.track) ?? hrnSlug(meeting.slug);
    if (!slug || !DAY.test(meeting.date)) continue;
    const key = cacheKey(slug, meeting.date);
    let group = groups.get(key);
    if (!group) {
      group = { slug, date: meeting.date, formfav: new Set() };
      groups.set(key, group);
      pending.push(loadDay(slug, meeting.date, meeting.country));
    }
    group.formfav.add(meeting.slug);
  }
  await loadReady(pending);
  if (!groups.size) return body;
  for (const group of groups.values()) {
    const day = dayFromMemory(group.slug, group.date);
    if (!day) continue;
    for (const formfavSlug of group.formfav) stampCards(day, formfavSlug);
  }
  return {
    ...body,
    meetings: body.meetings.map((meeting) => {
      const slug = meeting.raceCode === "gallops" ? hrnSlug(meeting.track) ?? hrnSlug(meeting.slug) : null;
      const day = slug ? dayFromMemory(slug, meeting.date) : null;
      if (!day) return meeting;
      const byNumber = new Map(day.races.map((race) => [race.number, race]));
      return {
        ...meeting,
        races: meeting.races.map((race) => {
          const row = asRace(race);
          if (!row) return race;
          return fillRace(row, row.number == null ? undefined : byNumber.get(row.number));
        }),
      };
    }),
  };
}

interface RaceBody {
  track?: string | null;
  purse?: number | null;
  purseCurrency?: string | null;
  purseFormatted?: string | null;
  claimingPrice?: number | null;
  claimingPriceMin?: number | null;
  claimingPriceMax?: number | null;
}

/** Race-card opens keep a short HRN budget so a slow purse fill cannot hold TTFB. */
export const RACE_HRN_BUDGET_MS = 800;

/** Fill one FormFav race (form and results) from the same HRN card. */
export async function applyHrnRace<T extends { form: RaceBody; results: RaceBody | null }>(
  body: T,
  where: { date: string; track: string; race: number; raceCode: string; country: string },
  budgetMs = BUDGET_MS,
): Promise<T> {
  if (!enabled()) return body;
  if (where.raceCode !== "gallops" || (where.country !== "us" && where.country !== "ca")) return body;
  const formNeeds = needsMoney(body.form);
  const resultNeeds = body.results ? needsMoney(body.results) : false;
  if (!formNeeds && !resultNeeds) return body;
  const slug = hrnSlug(body.form.track) ?? hrnSlug(where.track);
  if (!slug) return body;
  await loadReady([loadDay(slug, where.date, where.country)], budgetMs);
  const day = dayFromMemory(slug, where.date);
  const hrn = day?.races.find((race) => race.number === where.race);
  if (!hrn || !day) return body;
  stampCards(day, where.track);
  return {
    ...body,
    form: fillRace(body.form, hrn),
    results: body.results ? fillRace(body.results, hrn) : body.results,
  };
}
