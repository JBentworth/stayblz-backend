/**
 * Background PedigreeQuery sex and black-type fill for upcoming claiming runners.
 * Horse pages and first-dam pages are cached separately, in memory, and written through
 * to existing claim rows when those rows are already there. A missing optional cache
 * table is ignored so a deploy does not need a new migration.
 * Equibase is never requested.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { utahToday } from "./appTime";
import { isClaimingRace } from "./raceMoney";
import { fetchPedigreePage, setClaimValueFetch, type ParsedPedigree } from "./claimValueGather";
import { blackTypeCredential, horseNameKey } from "./entriesEnrich";

const GAP_MS = process.env.NODE_ENV === "test" ? 0 : 1_100;
const MAX_HORSES = 24;
const MIN_GAP_MS = 2 * 60_000;
const DEBOUNCE_MS = 30_000;
const CACHE_LIMIT = 50_000;

export interface PedigreeFact {
  sex: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  ownBlackType: boolean;
  ownBlackTypeText: string | null;
  damBlackType: boolean;
  damBlackTypeText: string | null;
  ownChecked?: boolean;
  damChecked?: boolean;
}

interface DamFact {
  blackType: boolean;
  text: string | null;
  sire: string | null;
}

const horses = new Map<string, PedigreeFact>();
const dams = new Map<string, DamFact>();
let cacheLoaded = false;
let cacheLoad: Promise<void> | null = null;
let running = false;
let lastRun = 0;
let started = false;

function norm(name: string) {
  return horseNameKey(name);
}

function rememberDamAlias(name: string, fact: DamFact) {
  rememberDamPedigree(name, fact);
  const stripped = horseNameKey(name);
  if (stripped && stripped !== name) rememberDamPedigree(stripped, fact);
}

function textOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function blackText(value: string | null) {
  return blackTypeCredential(value);
}

function sexFromLetter(letter: string | null, year: number | null) {
  const age = year != null && year >= 1980 ? new Date().getUTCFullYear() - year : null;
  if (letter === "F") return age != null && age >= 5 ? "mare" : "filly";
  if (letter === "M") return "mare";
  if (letter === "C") return age != null && age >= 5 ? "horse" : "colt";
  if (letter === "G") return "gelding";
  if (letter === "H") return "horse";
  if (letter === "R") return "ridgling";
  return null;
}

function emptyFact(): PedigreeFact {
  return {
    sex: null,
    sire: null,
    dam: null,
    damSire: null,
    ownBlackType: false,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    ownChecked: false,
    damChecked: false,
  };
}

function mergeFact(current: PedigreeFact, next: Partial<PedigreeFact>): PedigreeFact {
  return {
    sex: current.sex ?? next.sex ?? null,
    sire: current.sire ?? next.sire ?? null,
    dam: current.dam ?? next.dam ?? null,
    damSire: current.damSire ?? next.damSire ?? null,
    ownBlackType: current.ownBlackType || next.ownBlackType === true,
    ownBlackTypeText: current.ownBlackTypeText ?? next.ownBlackTypeText ?? null,
    damBlackType: current.damBlackType || next.damBlackType === true,
    damBlackTypeText: current.damBlackTypeText ?? next.damBlackTypeText ?? null,
    ownChecked: current.ownChecked === true || next.ownChecked === true || current.ownBlackType || next.ownBlackType === true,
    damChecked: current.damChecked === true || next.damChecked === true || current.damBlackType || next.damBlackType === true,
  };
}

function useful(fact: PedigreeFact) {
  return !!(fact.sex || fact.sire || fact.dam || fact.damSire || fact.ownBlackType || fact.damBlackType || fact.ownChecked || fact.damChecked);
}

export function clearClaimPedigreeCache() {
  horses.clear();
  dams.clear();
  cacheLoaded = false;
  cacheLoad = null;
  lastRun = 0;
}

export function rememberDamPedigree(name: string, fact: DamFact) {
  const key = norm(name);
  if (!key) return;
  const current = dams.get(key) ?? { blackType: false, text: null, sire: null };
  dams.set(key, {
    blackType: current.blackType || fact.blackType,
    text: current.text ?? fact.text,
    sire: current.sire ?? fact.sire,
  });
}

export function rememberHorsePedigree(name: string, fact: PedigreeFact) {
  const key = norm(name);
  if (!key || !useful(fact)) return;
  horses.set(key, mergeFact(horses.get(key) ?? emptyFact(), fact));
  // A mare's own black type is first-dam black type for every foal on the board.
  if (fact.ownBlackType) {
    rememberDamAlias(name, { blackType: true, text: fact.ownBlackTypeText, sire: fact.sire });
  }
  if (fact.dam && (fact.damBlackType || fact.damSire)) {
    rememberDamAlias(fact.dam, { blackType: fact.damBlackType, text: fact.damBlackTypeText, sire: fact.damSire });
  }
}

/** Horse facts plus the dam cache, so one broodmare fill covers every foal on the board. */
export function pedigreeFactFor(name: string, dam?: string | null): PedigreeFact | null {
  const horse = horses.get(norm(name)) ?? null;
  const damFact = dam ? (dams.get(norm(dam)) ?? dams.get(horseNameKey(dam)) ?? null) : null;
  if (!horse && !damFact) return null;
  const fact = mergeFact(horse ?? emptyFact(), {
    damBlackType: damFact?.blackType === true,
    damBlackTypeText: damFact?.text ?? null,
    damSire: damFact?.sire ?? null,
  });
  return useful(fact) ? fact : null;
}

function factFromPage(page: ParsedPedigree, damPage: ParsedPedigree | null): PedigreeFact {
  const own = blackText(page.ownBlackType);
  const damBlack = blackText(damPage?.ownBlackType ?? null);
  return {
    sex: sexFromLetter(page.sexLetter, page.foalYear),
    sire: page.sire,
    dam: page.dam,
    damSire: page.damSire,
    ownBlackType: !!own,
    ownBlackTypeText: own,
    damBlackType: !!damBlack,
    damBlackTypeText: damBlack,
    ownChecked: page.sawRecord || !!own,
    damChecked: !!damPage && (damPage.sawRecord || !!damBlack),
  };
}

function addDays(iso: string, days: number) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function rememberRow(row: Record<string, unknown>) {
  const name = textOrNull(row.horse_name) ?? textOrNull(row.name);
  if (!name) return;
  const damObject = row.first_dam && typeof row.first_dam === "object" ? row.first_dam as Record<string, unknown> : {};
  const ownText = blackText(textOrNull(row.own_black_type_text));
  const damText = blackText(textOrNull(row.dam_black_type_text) ?? textOrNull(damObject.dam_black_type_text));
  rememberHorsePedigree(name, {
    sex: textOrNull(row.sex),
    sire: textOrNull(row.sire),
    dam: textOrNull(row.dam) ?? textOrNull(damObject.dam_name),
    damSire: textOrNull(row.dam_sire),
    ownBlackType: !!ownText || row.own_black_type === true || row.own_black_type_confirmed === true,
    ownBlackTypeText: ownText,
    damBlackType: !!damText || row.dam_black_type === true || damObject.dam_black_type_confirmed === true,
    damBlackTypeText: damText,
    ownChecked: row.own_checked === true || row.own_black_type === true || row.own_black_type === false || !!ownText,
    damChecked: row.dam_checked === true || row.dam_black_type === true || row.dam_black_type === false || !!damText,
  });
}

async function readPedigreeCachePages(columns: string) {
  const rows: Array<Record<string, unknown>> = [];
  const first = await supabase
    .from("claim_game_pedigree_cache")
    .select(columns)
    .order("name_key")
    .range(0, 999);
  if (first.error) return { rows, error: first.error };
  const firstPage = (first.data ?? []) as unknown as Array<Record<string, unknown>>;
  rows.push(...firstPage);
  if (firstPage.length < 1000) return { rows, error: null };
  for (let from = 1000; from < CACHE_LIMIT; from += 3000) {
    const starts = [from, from + 1000, from + 2000].filter((start) => start < CACHE_LIMIT);
    const pages = await Promise.all(starts.map(async (start) => {
      const result = await supabase
        .from("claim_game_pedigree_cache")
        .select(columns)
        .order("name_key")
        .range(start, Math.min(start + 999, CACHE_LIMIT - 1));
      if (result.error) return { error: result.error, page: [] as Array<Record<string, unknown>> };
      return { error: null, page: (result.data ?? []) as unknown as Array<Record<string, unknown>> };
    }));
    if (pages.some((item) => item.error)) return { rows, error: pages.find((item) => item.error)?.error ?? null };
    let done = false;
    for (const item of pages) {
      rows.push(...item.page);
      if (item.page.length < 1000) done = true;
    }
    if (done) break;
  }
  return { rows, error: null };
}

async function loadPedigreeCache() {
  try {
    const detailed = await readPedigreeCachePages(
      "horse_name,sex,sire,dam,dam_sire,own_black_type,own_black_type_text,dam_black_type,dam_black_type_text,own_checked,dam_checked,own_stakes_winner,own_stakes_placed",
    );
    const result = detailed.error
      ? await readPedigreeCachePages("horse_name,sex,sire,dam,dam_sire,own_black_type,own_black_type_text,dam_black_type,dam_black_type_text,own_checked,dam_checked")
      : detailed;
    if (result.error) {
      const fallback = await readPedigreeCachePages("horse_name,sex,sire,dam,dam_sire,own_black_type,own_black_type_text,dam_black_type,dam_black_type_text");
      if (fallback.error) return;
      for (const row of fallback.rows) rememberRow(row);
      return;
    }
    for (let index = 0; index < result.rows.length; index += 1) {
      rememberRow(result.rows[index]!);
      if (index > 0 && index % 400 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch {
    // The cache table is optional.
  }
}

export function pedigreeCacheIsLoaded() {
  return cacheLoaded;
}

/** Optional table. Missing on purpose until someone applies it; the board still runs. */
export async function ensurePedigreeCacheLoaded() {
  if (cacheLoaded) return;
  if (!cacheLoad) {
    cacheLoad = loadPedigreeCache().finally(() => {
      cacheLoaded = true;
    });
  }
  await cacheLoad;
}

async function persistFact(name: string, fact: PedigreeFact) {
  try {
    const existing = await supabase
      .from("claim_game_value_entries")
      .select("id,sex,sire,dam,dam_sire,own_black_type_confirmed,own_black_type_text,first_dam")
      .ilike("horse_name", name.replace(/[%_\\]/g, ""))
      .limit(20);
    if (!existing.error) {
      for (const row of existing.data ?? []) {
        const patch: Record<string, unknown> = {};
        if (!row.sex && fact.sex) patch.sex = fact.sex;
        if (!row.sire && fact.sire) patch.sire = fact.sire;
        if (!row.dam && fact.dam) patch.dam = fact.dam;
        if (!row.dam_sire && fact.damSire) patch.dam_sire = fact.damSire;
        if (row.own_black_type_confirmed !== true && fact.ownBlackType) {
          patch.own_black_type_confirmed = true;
          patch.own_black_type_text = fact.ownBlackTypeText;
        }
        const dam = row.first_dam && typeof row.first_dam === "object" ? { ...(row.first_dam as Record<string, unknown>) } : {};
        if (fact.damBlackType && dam.dam_black_type_confirmed !== true) {
          patch.first_dam = {
            ...dam,
            dam_name: dam.dam_name ?? fact.dam,
            dam_black_type_confirmed: true,
            dam_black_type_text: fact.damBlackTypeText,
          };
        }
        if (Object.keys(patch).length) {
          await supabase.from("claim_game_value_entries").update(patch).eq("id", row.id);
        }
      }
    }
  } catch {
    // Value rows are optional.
  }
  try {
    const saved = await supabase.from("claim_game_pedigree_cache").upsert({
      name_key: norm(name),
      horse_name: name,
      sex: fact.sex,
      sire: fact.sire,
      dam: fact.dam,
      dam_sire: fact.damSire,
      own_black_type: fact.ownChecked || fact.ownBlackType ? fact.ownBlackType : null,
      own_black_type_text: fact.ownBlackTypeText,
      dam_black_type: fact.damChecked || fact.damBlackType ? fact.damBlackType : null,
      dam_black_type_text: fact.damBlackTypeText,
      own_checked: fact.ownChecked === true || fact.ownBlackType === true,
      dam_checked: fact.damChecked === true || fact.damBlackType === true,
      source: "pedigreequery",
      updated_at: new Date().toISOString(),
    }, { onConflict: "name_key" });
    if (fact.dam && (fact.damChecked || fact.damBlackType)) {
      await supabase.from("claim_game_pedigree_cache").upsert({
        name_key: norm(fact.dam),
        horse_name: fact.dam,
        sex: null,
        sire: fact.damSire,
        dam: null,
        dam_sire: null,
        own_black_type: fact.damBlackType,
        own_black_type_text: fact.damBlackTypeText,
        dam_black_type: null,
        dam_black_type_text: null,
        own_checked: true,
        dam_checked: false,
        source: "pedigreequery",
        updated_at: new Date().toISOString(),
      }, { onConflict: "name_key" });
    }
    if (saved.error && !schemaMissing(saved.error)) return;
    try {
      const { blackTypeFromSources, writeHorseBlackType } = await import("./claimGameBlackType.js");
      await writeHorseBlackType([blackTypeFromSources({
        horseName: name,
        ownText: fact.ownBlackTypeText,
        damText: fact.damBlackTypeText,
        ownKnown: fact.ownChecked === true || fact.ownBlackType === true || !!fact.ownBlackTypeText,
        damKnown: fact.damChecked === true || fact.damBlackType === true || !!fact.damBlackTypeText,
        source: "claim_game_pedigree_cache",
      })]);
    } catch {
      // Optional until the black-type table is applied.
    }
  } catch {
    // Optional cache. A missing table does not stop the enricher.
  }
}

type Target = {
  name: string;
  sire: string | null;
  dam: string | null;
  sex: string | null;
  claiming: boolean;
  missingSex: boolean;
  missingOwn: boolean;
  missingDam: boolean;
  raceDate: string;
};

function needsFact(target: Target) {
  return target.missingSex || target.missingOwn || target.missingDam;
}

async function upcomingTargets(): Promise<Target[]> {
  const today = utahToday();
  const through = addDays(today, 14);
  const found = new Map<string, Target>();
  const put = (target: Target) => {
    const key = norm(target.name);
    if (!key) return;
    const cached = pedigreeFactFor(target.name, target.dam);
    const current = found.get(key) ?? {
      ...target,
      missingSex: !target.sex && !cached?.sex,
      missingOwn: cached?.ownChecked !== true && !cached?.ownBlackType,
      missingDam: cached?.damChecked !== true && !cached?.damBlackType,
    };
    if (target.raceDate && (!current.raceDate || target.raceDate < current.raceDate)) current.raceDate = target.raceDate;
    if (target.claiming) current.claiming = true;
    if (!current.sex && target.sex) {
      current.sex = target.sex;
      current.missingSex = false;
    }
    if (!current.dam && target.dam) current.dam = target.dam;
    if (!current.sire && target.sire) current.sire = target.sire;
    if (cached?.ownChecked || cached?.ownBlackType) current.missingOwn = false;
    if (cached?.damChecked || cached?.damBlackType) current.missingDam = false;
    if (cached?.sex) current.missingSex = false;
    found.set(key, current);
  };
  try {
    const ahead = await supabase
      .from("entries_ahead_cards")
      .select("race_date,races")
      .gte("race_date", today)
      .lte("race_date", through)
      .limit(500);
    if (!ahead.error) {
      for (const card of ahead.data ?? []) {
        const raceDate = String(card.race_date ?? "").slice(0, 10);
        const races = Array.isArray(card.races) ? card.races : [];
        for (const race of races) {
          if (!race || typeof race !== "object") continue;
          const row = race as Record<string, unknown>;
          const texts = [row.raceClass, row.race_class, row.name, row.conditions, row.restrictions].map((item) => textOrNull(item) ?? "");
          const runners = Array.isArray(row.runners) ? row.runners : [];
          for (const raw of runners) {
            if (!raw || typeof raw !== "object") continue;
            const runner = raw as Record<string, unknown>;
            if (runner.scratched === true) continue;
            const name = textOrNull(runner.name);
            if (!name) continue;
            const price = Number(runner.claimingPrice ?? runner.claiming_price ?? row.claimingPrice ?? row.claiming_price);
            const claiming = (Number.isFinite(price) && price > 0) || isClaimingRace(...texts);
            put({
              name,
              sire: textOrNull(runner.sire),
              dam: textOrNull(runner.dam),
              sex: textOrNull(runner.sex),
              claiming,
              missingSex: !textOrNull(runner.sex),
              missingOwn: runner.ownBlackType !== true && runner.own_black_type !== true && !textOrNull(runner.ownBlackTypeText),
              missingDam: runner.damBlackType !== true && runner.dam_black_type !== true && !textOrNull(runner.damBlackTypeText),
              raceDate,
            });
          }
        }
      }
    }
  } catch {
    // Entries ahead is optional.
  }
  try {
    const [formEntries, cards] = await Promise.all([
      supabase.from("formfav_entries").select("horse_name,sire,dam,sex,race_date,slug,race_number,scratched").gte("race_date", today).lte("race_date", through).limit(2000),
      supabase.from("formfav_cards").select("race_date,slug,race_number,race_class,race_name,conditions,claiming").gte("race_date", today).lte("race_date", through).limit(1000),
    ]);
    if (!formEntries.error && !cards.error) {
      const cardByRace = new Map<string, Record<string, unknown>>();
      for (const card of cards.data ?? []) {
        cardByRace.set(`${card.race_date}|${card.slug}|${card.race_number}`, card as Record<string, unknown>);
      }
      for (const row of formEntries.data ?? []) {
        if (row.scratched === true) continue;
        const name = textOrNull(row.horse_name);
        if (!name) continue;
        const card = cardByRace.get(`${row.race_date}|${row.slug}|${row.race_number}`);
        const texts = [card?.claiming, card?.race_class, card?.race_name, card?.conditions].map((item) => textOrNull(item) ?? "");
        put({
          name,
          sire: textOrNull(row.sire),
          dam: textOrNull(row.dam),
          sex: textOrNull(row.sex),
          claiming: isClaimingRace(...texts),
          missingSex: !textOrNull(row.sex),
          missingOwn: true,
          missingDam: true,
          raceDate: String(row.race_date ?? "").slice(0, 10),
        });
      }
    }
  } catch {
    // FormFav rows are optional.
  }
  return [...found.values()].filter(needsFact).sort((a, b) => {
    if (a.raceDate !== b.raceDate) return a.raceDate.localeCompare(b.raceDate);
    if (a.claiming !== b.claiming) return a.claiming ? -1 : 1;
    if (a.missingSex !== b.missingSex) return a.missingSex ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let loggedPedigreeStatus = false;

async function enrichOne(target: Target) {
  const horsePage = await fetchPedigreePage(target.name);
  if (!loggedPedigreeStatus) {
    loggedPedigreeStatus = true;
    console.log(`[claim-game] PedigreeQuery first status ${horsePage.status}${horsePage.blocked ? " blocked" : ""}`);
  }
  if (horsePage.blocked || horsePage.ambiguous) return false;
  const damName = horsePage.pedigree.dam ?? target.dam;
  let damPage: ParsedPedigree | null = null;
  if (damName) {
    const cachedDam = dams.get(norm(damName));
    if (!cachedDam?.blackType && !cachedDam?.text) {
      await wait(GAP_MS);
      const loaded = await fetchPedigreePage(damName);
      if (!loaded.blocked && !loaded.ambiguous) damPage = loaded.pedigree;
    }
  }
  const fact = factFromPage(horsePage.pedigree, damPage);
  if (damName && !fact.dam) fact.dam = damName;
  if (!fact.sire && target.sire) fact.sire = target.sire;
  if (!useful(fact) && !damPage) return false;
  rememberHorsePedigree(target.name, fact);
  if (damName && damPage) {
    const own = blackText(damPage.ownBlackType);
    rememberDamPedigree(damName, { blackType: !!own, text: own, sire: damPage.sire });
  }
  await persistFact(target.name, pedigreeFactFor(target.name, fact.dam) ?? fact);
  return true;
}

export async function runClaimPedigreeEnrich(options?: { force?: boolean; reason?: string }) {
  if (!options?.force && process.env.NODE_ENV === "test") return { fetched: 0 };
  if (process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() === "off") return { fetched: 0 };
  if (running) return { fetched: 0 };
  const now = Date.now();
  const eager = options?.force === true || options?.reason === "entries-ahead";
  if (!eager && now - lastRun < MIN_GAP_MS) return { fetched: 0 };
  if (eager && !options?.force && now - lastRun < DEBOUNCE_MS) return { fetched: 0 };
  running = true;
  lastRun = now;
  let fetched = 0;
  try {
    await ensurePedigreeCacheLoaded();
    const targets = (await upcomingTargets()).slice(0, MAX_HORSES);
    for (const target of targets) {
      if (fetched > 0) await wait(GAP_MS);
      const saved = await enrichOne(target);
      if (saved) fetched += 1;
    }
  } catch {
    // A blocked page leaves the runners already cached.
  } finally {
    running = false;
  }
  if (fetched > 0) {
    try {
      const { refreshClaimBoardCache } = await import("./claimGame.js");
      refreshClaimBoardCache();
    } catch {
      // The next board warm still picks up the stored facts.
    }
  }
  return { fetched };
}

/** Called after an entries-ahead refresh so new claiming runners are filled without a restart. */
export function noteEntriesAheadRefreshed() {
  if (process.env.NODE_ENV === "test") return;
  if (process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() === "off") return;
  void runClaimPedigreeEnrich({ reason: "entries-ahead" }).catch(() => undefined);
}

export function startClaimPedigreeEnrich() {
  if (started || process.env.NODE_ENV === "test") return false;
  if (process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() === "off") return false;
  started = true;
  const tick = () => {
    void import("./bootQueue.js")
      .then(({ enqueueWarmJob }) => enqueueWarmJob("claim-pedigree", () => runClaimPedigreeEnrich().then(() => undefined)))
      .catch(() => undefined);
  };
  const timer = setTimeout(tick, 30_000);
  const interval = setInterval(tick, 2 * 60_000);
  if (typeof timer.unref === "function") timer.unref();
  if (typeof interval.unref === "function") interval.unref();
  return true;
}

/** Test hook. Production uses setClaimValueFetch only through the gatherer. */
export { setClaimValueFetch };
