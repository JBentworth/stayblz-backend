/**
 * Manual Gemini fill for unknown first-dam black type.
 * Stored race history, catalog hips, and the pedigree cache are read first.
 * A dam already checked is never looked up again. Transient errors stay unchecked.
 * PedigreeQuery, FormFav, and cron are not used. Deploy does not run this fill.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { utahToday } from "./appTime";
import { isClaimingRace } from "./raceMoney";
import { blackTypeCredential, horseNameKey, raceBlackTypeFor, storedRaceBlackType, storedRunnerFacts } from "./entriesEnrich";
import { blackTypeFromSources, mergeBlackType, readHorseBlackType, writeHorseBlackType, type HorseBlackType } from "./claimGameBlackType";
import { ensurePedigreeCacheLoaded, pedigreeFactFor, rememberDamPedigree } from "./claimPedigreeEnrich";
import {
  lookupAllowed,
  lookupDamBlackType,
  reservedLookupUsd,
  setDamGeminiFetch,
  type DamGeminiFetch,
  type DamGeminiResult,
} from "./claimGameDamGemini";

const PAGE = 1000;
const DEFAULT_MAX_LOOKUPS = 50;
const DEFAULT_MAX_USD = 3;

export type DamFillTarget = {
  dam: string;
  damSire: string | null;
  foals: Array<{ name: string; sire: string | null }>;
  raceDate: string;
  claiming: boolean;
  northAmerica: boolean;
  runners: number;
};

export type DamFillResult = {
  dams: number;
  skippedKnown: number;
  lookedUp: number;
  savedTrue: number;
  savedFalse: number;
  leftUnknown: number;
  transient: number;
  dryRun: boolean;
  stopped: string | null;
  inputTokens: number;
  outputTokens: number;
  groundingQueries: number;
  estimatedUsd: number;
  planned: string[];
};

type CacheRow = {
  name: string;
  ownChecked: boolean;
  winner: boolean | null;
  placed: boolean | null;
  text: string | null;
};

function textOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function addDays(iso: string, days: number) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function damNameKey(name: string) {
  return horseNameKey(name);
}

function northAmerica(country: unknown, track: unknown) {
  const place = `${typeof country === "string" ? country : ""} ${typeof track === "string" ? track : ""}`.trim();
  if (!place) return true;
  if (/^(?:us|usa|ca|can|united states|canada)\b/i.test(String(country ?? "").trim())) return true;
  if (/\b(?:US|USA|CAN|Canada|United States)\b/i.test(place)) return true;
  if (typeof country === "string" && country.trim() && !/^(?:us|usa|ca|can)$/i.test(country.trim())) return false;
  return true;
}

async function readPages(table: string, columns: string, apply: (query: any) => any) {
  const rows: Array<Record<string, unknown>> = [];
  for (let from = 0; from < 20_000; from += PAGE) {
    const result = await apply(supabase.from(table).select(columns)).range(from, from + PAGE - 1);
    if (result.error) {
      if (schemaMissing(result.error)) return rows;
      throw result.error;
    }
    const page = (result.data ?? []) as Array<Record<string, unknown>>;
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

function putDam(
  found: Map<string, DamFillTarget>,
  dam: string,
  foal: { name: string; sire: string | null },
  damSire: string | null,
  raceDate: string,
  claiming: boolean,
  inNorthAmerica: boolean,
) {
  const key = damNameKey(dam);
  if (!key || !raceDate) return;
  const current = found.get(key);
  if (!current) {
    found.set(key, {
      dam,
      damSire,
      foals: [foal],
      raceDate,
      claiming,
      northAmerica: inNorthAmerica,
      runners: 1,
    });
    return;
  }
  if (dam.length < current.dam.length) current.dam = dam;
  if (raceDate < current.raceDate) current.raceDate = raceDate;
  if (claiming) current.claiming = true;
  if (inNorthAmerica) current.northAmerica = true;
  if (!current.damSire && damSire) current.damSire = damSire;
  if (!current.foals.some((row) => damNameKey(row.name) === damNameKey(foal.name))) {
    current.foals.push(foal);
    current.runners += 1;
  }
}

/** Unique upcoming dams, soonest North American claiming races first, then shared dams. */
export async function upcomingDamTargets(days = 14): Promise<DamFillTarget[]> {
  const today = utahToday();
  const through = addDays(today, days);
  const found = new Map<string, DamFillTarget>();

  const ahead = await readPages("entries_ahead_cards", "race_date,country,track_name,races", (query) =>
    query.gte("race_date", today).lte("race_date", through).order("race_date"),
  );
  for (const card of ahead) {
    const raceDate = String(card.race_date ?? "").slice(0, 10);
    const races = Array.isArray(card.races) ? card.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const row = race as Record<string, unknown>;
      const texts = [row.raceClass, row.race_class, row.name, row.conditions, row.restrictions].map((item) => textOrNull(item) ?? "");
      const price = Number(row.claimingPrice ?? row.claiming_price);
      const claiming = (Number.isFinite(price) && price > 0) || isClaimingRace(...texts);
      const runners = Array.isArray(row.runners) ? row.runners : [];
      for (const raw of runners) {
        if (!raw || typeof raw !== "object") continue;
        const runner = raw as Record<string, unknown>;
        if (runner.scratched === true) continue;
        const name = textOrNull(runner.name);
        const dam = textOrNull(runner.dam);
        if (!name || !dam) continue;
        putDam(
          found,
          dam,
          { name, sire: textOrNull(runner.sire) },
          textOrNull(runner.damSire ?? runner.dam_sire),
          raceDate,
          claiming,
          northAmerica(card.country, card.track_name),
        );
      }
    }
  }

  const [formEntries, cards] = await Promise.all([
    readPages("formfav_entries", "horse_name,sire,dam,race_date,slug,race_number,scratched", (query) =>
      query.gte("race_date", today).lte("race_date", through).order("race_date"),
    ),
    readPages("formfav_cards", "race_date,slug,race_number,race_class,race_name,conditions,claiming,country,track", (query) =>
      query.gte("race_date", today).lte("race_date", through),
    ),
  ]);
  const cardByRace = new Map<string, Record<string, unknown>>();
  for (const card of cards) cardByRace.set(`${card.race_date}|${card.slug}|${card.race_number}`, card);
  for (const row of formEntries) {
    if (row.scratched === true) continue;
    const name = textOrNull(row.horse_name);
    const dam = textOrNull(row.dam);
    const raceDate = String(row.race_date ?? "").slice(0, 10);
    if (!name || !dam || !raceDate) continue;
    const card = cardByRace.get(`${row.race_date}|${row.slug}|${row.race_number}`);
    const texts = [card?.claiming, card?.race_class, card?.race_name, card?.conditions].map((item) => textOrNull(item) ?? "");
    putDam(
      found,
      dam,
      { name, sire: textOrNull(row.sire) },
      null,
      raceDate,
      isClaimingRace(...texts),
      northAmerica(card?.country, card?.track),
    );
  }

  return [...found.values()].sort((left, right) => {
    if (left.northAmerica !== right.northAmerica) return left.northAmerica ? -1 : 1;
    if (left.claiming !== right.claiming) return left.claiming ? -1 : 1;
    if (left.raceDate !== right.raceDate) return left.raceDate.localeCompare(right.raceDate);
    if (left.runners !== right.runners) return right.runners - left.runners;
    return left.dam.localeCompare(right.dam);
  });
}

function mergeCacheRow(current: CacheRow | undefined, next: CacheRow): CacheRow {
  if (!current) return next;
  return {
    name: current.name.length <= next.name.length ? current.name : next.name,
    ownChecked: current.ownChecked || next.ownChecked,
    winner: current.winner === true || next.winner === true ? true : current.winner === false || next.winner === false ? false : null,
    placed: current.placed === true || next.placed === true ? true : current.placed === false || next.placed === false ? false : null,
    text: current.text ?? next.text,
  };
}

async function readDamCachePages(columns: string) {
  const rows: Array<Record<string, unknown>> = [];
  for (let from = 0; from < 5000; from += 1000) {
    const result = await supabase.from("claim_game_pedigree_cache").select(columns).order("name_key").range(from, from + 999);
    if (result.error) return { rows, error: result.error };
    const page = (result.data ?? []) as unknown as Array<Record<string, unknown>>;
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return { rows, error: null };
}

async function readDamCache(): Promise<Map<string, CacheRow>> {
  const found = new Map<string, CacheRow>();
  try {
    const detailed = await readDamCachePages("horse_name,own_black_type,own_black_type_text,own_checked,own_stakes_winner,own_stakes_placed,checked_at");
    const result = detailed.error
      ? await readDamCachePages("horse_name,own_black_type,own_black_type_text,own_checked")
      : detailed;
    if (result.error) return found;
    for (const row of result.rows) {
      const name = textOrNull(row.horse_name);
      if (!name) continue;
      const checked = row.own_checked === true || row.own_black_type === true || row.own_black_type === false;
      const key = damNameKey(name);
      found.set(key, mergeCacheRow(found.get(key), {
        name,
        ownChecked: checked,
        winner: row.own_stakes_winner === true ? true : row.own_stakes_winner === false ? false : row.own_black_type === true ? true : row.own_black_type === false ? false : null,
        placed: row.own_stakes_placed === true ? true : row.own_stakes_placed === false ? false : null,
        text: blackTypeCredential(row.own_black_type_text),
      }));
    }
  } catch {
    // Optional until the cache table is applied.
  }
  return found;
}

async function persistDam(target: DamFillTarget, result: DamGeminiResult, dryRun: boolean) {
  if (dryRun || result.transient) return;
  const checked = result.status === "true" || result.status === "false" || result.status === "unknown";
  if (!checked) return;
  const now = new Date().toISOString();
  const payload: Record<string, unknown> = {
    name_key: damNameKey(target.dam),
    horse_name: target.dam,
    sex: "mare",
    sire: target.damSire,
    own_black_type: result.status === "true" ? true : result.status === "false" ? false : null,
    own_black_type_text: result.text,
    own_checked: true,
    own_stakes_winner: result.winner,
    own_stakes_placed: result.placed,
    checked_at: now,
    source_urls: result.sourceUrls.join(" ").slice(0, 2000) || null,
    lookup_meta: {
      status: result.status,
      reason: result.reason,
      model: result.usage.model,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      groundingQueries: result.usage.groundingQueries,
      estimatedUsd: result.usage.estimatedUsd,
      races: result.races,
    },
    source: "gemini",
    last_status: result.usage.httpStatus,
    updated_at: now,
  };
  try {
    const saved = await supabase.from("claim_game_pedigree_cache").upsert(payload, { onConflict: "name_key" });
    if (saved.error && !schemaMissing(saved.error)) {
      const fallback = { ...payload };
      delete fallback.own_stakes_winner;
      delete fallback.own_stakes_placed;
      delete fallback.checked_at;
      delete fallback.source_urls;
      delete fallback.lookup_meta;
      await supabase.from("claim_game_pedigree_cache").upsert(fallback, { onConflict: "name_key" });
    }
  } catch {
    // Optional until the cache table is applied.
  }

  rememberDamPedigree(target.dam, {
    blackType: result.status === "true",
    text: result.text,
    sire: target.damSire,
  });

  const stored = await readHorseBlackType(target.foals.map((foal) => foal.name));
  const writes: HorseBlackType[] = [];
  for (const foal of target.foals) {
    const current = stored !== "missing" ? stored.get(foal.name.trim().replace(/\s+/g, " ").toLowerCase()) : undefined;
    const next = blackTypeFromSources({
      horseName: foal.name,
      ownText: current?.ownBlackTypeText,
      damText: result.text,
      ownKnown: current ? current.ownStakesWinner !== null || current.ownStakesPlaced !== null : false,
      damKnown: result.status === "true" || result.status === "false",
      source: "gemini",
    });
    writes.push(current ? mergeBlackType(current, next) : next);
  }
  if (writes.length) await writeHorseBlackType(writes);
}

function knownFromCache(row: CacheRow | undefined) {
  if (!row) return false;
  if (row.ownChecked) return true;
  if (row.winner === true || row.placed === true || row.text) return true;
  if (row.winner === false && row.placed === false) return true;
  return false;
}

export async function fillClaimGameDamBlackType(options?: {
  days?: number;
  maxLookups?: number;
  maxEstimatedCostUsd?: number;
  dryRun?: boolean;
  log?: (line: string) => void;
  fetch?: DamGeminiFetch | null;
}): Promise<DamFillResult> {
  const log = options?.log ?? (() => undefined);
  const dryRun = options?.dryRun === true;
  const maxLookups = Math.max(0, Math.min(500, options?.maxLookups ?? DEFAULT_MAX_LOOKUPS));
  const maxUsd = options?.maxEstimatedCostUsd ?? DEFAULT_MAX_USD;
  if (options?.fetch !== undefined) setDamGeminiFetch(options.fetch);

  await ensurePedigreeCacheLoaded();
  const targets = await upcomingDamTargets(options?.days ?? 14);
  const cache = await readDamCache();
  const raceBlack = await storedRaceBlackType(targets.map((row) => row.dam));
  const facts = await storedRunnerFacts(targets.flatMap((row) => row.foals.map((foal) => ({ name: foal.name, sire: foal.sire, dam: row.dam }))));

  const pending: DamFillTarget[] = [];
  let skippedKnown = 0;
  for (const target of targets) {
    const cached = cache.get(damNameKey(target.dam));
    const race = raceBlackTypeFor(raceBlack, target.dam);
    const catalogHit = target.foals.some((foal) => {
      const fact = facts.get(foal.name.trim().replace(/\s+/g, " ").toLowerCase()) ?? facts.get(damNameKey(foal.name));
      return !!(fact?.damBlackTypeText || fact?.damBlackType);
    });
    const memory = pedigreeFactFor(target.foals[0]?.name ?? target.dam, target.dam);
    if (knownFromCache(cached) || race || catalogHit || memory?.damBlackType || memory?.damChecked) {
      skippedKnown += 1;
      if (race && !dryRun) {
        rememberDamPedigree(target.dam, { blackType: true, text: race.text, sire: target.damSire });
      }
      continue;
    }
    pending.push(target);
  }

  const planned = pending.slice(0, maxLookups).map((row) => row.dam);
  log(`upcoming dams ${targets.length}; already known ${skippedKnown}; pending ${pending.length}; this run ${planned.length}`);

  let lookedUp = 0;
  let savedTrue = 0;
  let savedFalse = 0;
  let leftUnknown = 0;
  let transient = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let groundingQueries = 0;
  let estimatedUsd = 0;
  let stopped: string | null = null;

  if (!dryRun) {
    if (!lookupAllowed()) {
      stopped = "GEMINI_API_KEY is not set. Remaining dams stay unknown.";
    } else {
      for (const target of pending) {
        if (lookedUp >= maxLookups) {
          stopped = `Reached maxLookups ${maxLookups}.`;
          break;
        }
        if (estimatedUsd + reservedLookupUsd() > maxUsd) {
          stopped = `Next lookup would exceed maxEstimatedCostUsd $${maxUsd.toFixed(2)}.`;
          break;
        }
        const result = await lookupDamBlackType({ name: target.dam, sire: target.damSire });
        lookedUp += 1;
        inputTokens += result.usage.inputTokens;
        outputTokens += result.usage.outputTokens;
        groundingQueries += result.usage.groundingQueries;
        estimatedUsd = Math.round((estimatedUsd + result.usage.estimatedUsd) * 1_000_000) / 1_000_000;
        log(`${target.dam}: ${result.status}; queries ${result.usage.groundingQueries}; tokens ${result.usage.inputTokens}/${result.usage.outputTokens}; USD ${result.usage.estimatedUsd}`);
        if (result.transient) {
          transient += 1;
          continue;
        }
        await persistDam(target, result, false);
        if (result.status === "true") savedTrue += 1;
        else if (result.status === "false") savedFalse += 1;
        else leftUnknown += 1;
      }
    }
  }

  log(`gemini lookups ${lookedUp}; grounding queries ${groundingQueries}; input tokens ${inputTokens}; output tokens ${outputTokens}; estimated USD ${estimatedUsd.toFixed(4)}`);
  return {
    dams: targets.length,
    skippedKnown,
    lookedUp,
    savedTrue,
    savedFalse,
    leftUnknown,
    transient,
    dryRun,
    stopped,
    inputTokens,
    outputTokens,
    groundingQueries,
    estimatedUsd,
    planned,
  };
}

export { setDamGeminiFetch };
