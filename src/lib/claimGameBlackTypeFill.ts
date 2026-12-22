/**
 * Fill Claim Game own and first-dam black type for upcoming entries.
 * Stored Stayblz rows are read first. PedigreeQuery is the only live page read,
 * one request at a time, soonest races first. FormFav is not called.
 * A missing finish stays unknown. A stakes entry with no finish is not black type.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { utahToday } from "./appTime";
import { blackTypeCredential, blackTypeKind, stakesFinishFromStart, storedRaceBlackType, storedRunnerFacts } from "./entriesEnrich";
import { blackTypeFromSources, mergeBlackType, writeHorseBlackType, type HorseBlackType } from "./claimGameBlackType";
import { fetchPedigreePage } from "./claimValueGather";
import {
  ensurePedigreeCacheLoaded,
  pedigreeFactFor,
  rememberDamPedigree,
  rememberHorsePedigree,
  type PedigreeFact,
} from "./claimPedigreeEnrich";

const GAP_MS = 1_100;
const PAGE = 1000;
const BLOCK_STOP = 3;

export type FillTarget = {
  name: string;
  sire: string | null;
  dam: string | null;
  raceDate: string;
};

export type FillResult = {
  targets: number;
  storedOwn: number;
  storedDam: number;
  fetched: number;
  blocked: number;
  unknownOwn: number;
  unknownDam: number;
  pedigreeStatus: number | null;
  stopped: string | null;
};

type Known = {
  ownText: string | null;
  damText: string | null;
  ownKnown: boolean;
  damKnown: boolean;
  source: string;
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

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/** Upcoming runners in the Claim Game window, soonest race first. */
export async function upcomingFillTargets(days = 14): Promise<FillTarget[]> {
  const today = utahToday();
  const through = addDays(today, days);
  const found = new Map<string, FillTarget>();
  const put = (name: string, sire: string | null, dam: string | null, raceDate: string) => {
    const key = nameKey(name);
    if (!key || !raceDate) return;
    const current = found.get(key);
    if (!current) {
      found.set(key, { name, sire, dam, raceDate });
      return;
    }
    if (raceDate < current.raceDate) current.raceDate = raceDate;
    if (!current.sire && sire) current.sire = sire;
    if (!current.dam && dam) current.dam = dam;
  };

  const ahead = await readPages("entries_ahead_cards", "race_date,races", (query) =>
    query.gte("race_date", today).lte("race_date", through).order("race_date"),
  );
  for (const card of ahead) {
    const raceDate = String(card.race_date ?? "").slice(0, 10);
    const races = Array.isArray(card.races) ? card.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const runners = Array.isArray((race as { runners?: unknown }).runners) ? (race as { runners: unknown[] }).runners : [];
      for (const raw of runners) {
        if (!raw || typeof raw !== "object") continue;
        const runner = raw as Record<string, unknown>;
        if (runner.scratched === true) continue;
        const name = textOrNull(runner.name);
        if (!name) continue;
        put(name, textOrNull(runner.sire), textOrNull(runner.dam), raceDate);
      }
    }
  }

  const formEntries = await readPages("formfav_entries", "horse_name,sire,dam,race_date,scratched", (query) =>
    query.gte("race_date", today).lte("race_date", through).order("race_date"),
  );
  for (const row of formEntries) {
    if (row.scratched === true) continue;
    const name = textOrNull(row.horse_name);
    const raceDate = String(row.race_date ?? "").slice(0, 10);
    if (!name || !raceDate) continue;
    put(name, textOrNull(row.sire), textOrNull(row.dam), raceDate);
  }

  return [...found.values()].sort((left, right) => left.raceDate.localeCompare(right.raceDate) || left.name.localeCompare(right.name));
}

function rememberKnown(map: Map<string, Known>, name: string, next: Partial<Known> & { source: string }) {
  const key = nameKey(name);
  if (!key) return;
  const current = map.get(key) ?? { ownText: null, damText: null, ownKnown: false, damKnown: false, source: next.source };
  map.set(key, {
    ownText: current.ownText ?? next.ownText ?? null,
    damText: current.damText ?? next.damText ?? null,
    ownKnown: current.ownKnown || next.ownKnown === true,
    damKnown: current.damKnown || next.damKnown === true,
    source: current.ownText || current.damText ? current.source : next.source,
  });
}

function runnersFromPayload(payload: unknown) {
  if (!payload || typeof payload !== "object") return [];
  const runners = (payload as { runners?: unknown }).runners;
  return Array.isArray(runners) ? runners : [];
}

/** Last starts already stored on a FormFav form body. No FormFav request is made. */
export async function storedFormRecentBlackType(names: string[]) {
  const wanted = new Set(names.map(nameKey).filter(Boolean));
  const found = new Map<string, { text: string; winner: boolean; placed: boolean }>();
  if (!wanted.size) return found;
  const tables: Array<{ table: string; endpoint: string; payload: string }> = [
    { table: "formfav_snapshots", endpoint: "source_endpoint", payload: "payload" },
    { table: "formfav_archive", endpoint: "endpoint", payload: "response" },
  ];
  for (const source of tables) {
    try {
      const rows = await readPages(source.table, `${source.payload}`, (query) => query.eq(source.endpoint, "/form"));
      for (const row of rows) {
        for (const raw of runnersFromPayload(row[source.payload])) {
          if (!raw || typeof raw !== "object") continue;
          const runner = raw as Record<string, unknown>;
          const name = textOrNull(runner.name);
          if (!name || !wanted.has(nameKey(name))) continue;
          const starts = Array.isArray(runner.recentStarts) ? runner.recentStarts : [];
          for (const start of starts) {
            if (!start || typeof start !== "object") continue;
            const item = start as Record<string, unknown>;
            const text = stakesFinishFromStart(item.position, item.raceClass, item.raceName, item.country ?? "us", item.track);
            const kind = blackTypeKind(text);
            if (!kind) continue;
            const key = nameKey(name);
            const prev = found.get(key);
            if (!prev) found.set(key, kind);
            else if (!prev.text.includes(kind.text)) {
              found.set(key, {
                text: `${prev.text}; ${kind.text}`.slice(0, 400),
                winner: prev.winner || kind.winner,
                placed: prev.placed || kind.placed,
              });
            }
          }
        }
      }
    } catch {
      // Stored FormFav copies are optional.
    }
  }
  return found;
}

async function persistCache(name: string, fact: PedigreeFact, checked: { own: boolean; dam: boolean }, source: string, status: number | null) {
  try {
    const saved = await supabase.from("claim_game_pedigree_cache").upsert({
      name_key: nameKey(name),
      horse_name: name,
      sex: fact.sex,
      sire: fact.sire,
      dam: fact.dam,
      dam_sire: fact.damSire,
      own_black_type: checked.own ? fact.ownBlackType : null,
      own_black_type_text: fact.ownBlackTypeText,
      dam_black_type: checked.dam ? fact.damBlackType : null,
      dam_black_type_text: fact.damBlackTypeText,
      own_checked: checked.own,
      dam_checked: checked.dam,
      source,
      last_status: status,
      updated_at: new Date().toISOString(),
    }, { onConflict: "name_key" });
    if (saved.error && !schemaMissing(saved.error)) return;
  } catch {
    // Optional until the cache table is applied.
  }
}

function rowFromKnown(name: string, known: Known): HorseBlackType {
  return blackTypeFromSources({
    horseName: name,
    ownText: known.ownText,
    damText: known.damText,
    ownKnown: known.ownKnown,
    damKnown: known.damKnown,
    source: known.source,
  });
}

/**
 * Fill stored black type, then PedigreeQuery for names still unknown.
 * `fetchPages` defaults to true for the manual workflow. Tests pass a fetch stub.
 */
export async function fillClaimGameBlackType(options?: {
  days?: number;
  fetchPages?: boolean;
  limit?: number;
  gapMs?: number;
  log?: (line: string) => void;
}): Promise<FillResult> {
  const log = options?.log ?? (() => undefined);
  const fetchPages = options?.fetchPages ?? process.env.NODE_ENV !== "test";
  const gapMs = options?.gapMs ?? GAP_MS;
  await ensurePedigreeCacheLoaded();
  const targets = await upcomingFillTargets(options?.days ?? 14);
  const limited = options?.limit != null ? targets.slice(0, options.limit) : targets;
  const names = limited.map((row) => row.name);
  const dams = limited.map((row) => row.dam).filter((name): name is string => !!name);
  const known = new Map<string, Known>();

  const facts = await storedRunnerFacts(limited.map((row) => ({ name: row.name, sire: row.sire, dam: row.dam })));
  for (const target of limited) {
    const fact = facts.get(nameKey(target.name));
    if (!fact) continue;
    rememberKnown(known, target.name, {
      ownText: fact.ownBlackTypeText,
      damText: fact.damBlackTypeText,
      ownKnown: fact.ownBlackType === true || !!fact.ownBlackTypeText,
      damKnown: fact.damBlackType === true || !!fact.damBlackTypeText,
      source: "stored_runner_facts",
    });
    if (fact.dam && (fact.damBlackType || fact.damSire)) {
      rememberDamPedigree(fact.dam, { blackType: fact.damBlackType, text: fact.damBlackTypeText, sire: fact.damSire });
    }
  }

  const raceBlack = await storedRaceBlackType([...names, ...dams]);
  const recentBlack = await storedFormRecentBlackType([...names, ...dams]);
  for (const target of limited) {
    const ownRace = raceBlack.get(nameKey(target.name)) ?? recentBlack.get(nameKey(target.name));
    if (ownRace) {
      rememberKnown(known, target.name, { ownText: ownRace.text, ownKnown: true, source: "stored_race_history" });
    }
    if (target.dam) {
      const damRace = raceBlack.get(nameKey(target.dam)) ?? recentBlack.get(nameKey(target.dam));
      if (damRace) {
        rememberKnown(known, target.name, { damText: damRace.text, damKnown: true, source: "stored_race_history" });
        rememberDamPedigree(target.dam, { blackType: true, text: damRace.text, sire: null });
      }
    }
    const cached = pedigreeFactFor(target.name, target.dam);
    if (cached?.ownBlackType) rememberKnown(known, target.name, { ownText: cached.ownBlackTypeText, ownKnown: true, source: "claim_game_pedigree_cache" });
    if (cached?.damBlackType) rememberKnown(known, target.name, { damText: cached.damBlackTypeText, damKnown: true, source: "claim_game_pedigree_cache" });
  }

  const writes: HorseBlackType[] = [];
  for (const target of limited) {
    const row = known.get(nameKey(target.name));
    if (!row) continue;
    writes.push(rowFromKnown(target.name, row));
    await persistCache(target.name, {
      sex: null,
      sire: target.sire,
      dam: target.dam,
      damSire: null,
      ownBlackType: !!row.ownText,
      ownBlackTypeText: row.ownText,
      damBlackType: !!row.damText,
      damBlackTypeText: row.damText,
    }, { own: row.ownKnown, dam: row.damKnown }, row.source, null);
  }
  if (writes.length) await writeHorseBlackType(writes);

  let fetched = 0;
  let blocked = 0;
  let consecutiveBlocks = 0;
  let pedigreeStatus: number | null = null;
  let stopped: string | null = null;

  if (fetchPages && process.env.CLAIM_VALUE_GATHER?.trim().toLowerCase() !== "off") {
    for (const target of limited) {
      const current = known.get(nameKey(target.name));
      const needOwn = current?.ownKnown !== true;
      const needDam = !!target.dam && current?.damKnown !== true;
      if (!needOwn && !needDam) continue;
      if (fetched > 0 || blocked > 0) await wait(gapMs);
      const horsePage = await fetchPedigreePage(target.name);
      if (pedigreeStatus == null) pedigreeStatus = horsePage.status;
      if (horsePage.blocked) {
        if (horsePage.status === 404) continue;
        blocked += 1;
        consecutiveBlocks += 1;
        log(`PedigreeQuery blocked for ${target.name} status ${horsePage.status}`);
        if (consecutiveBlocks >= BLOCK_STOP) {
          stopped = `PedigreeQuery blocked ${consecutiveBlocks} times in a row (HTTP ${horsePage.status}). Remaining names stay unknown.`;
          break;
        }
        continue;
      }
      consecutiveBlocks = 0;
      if (horsePage.ambiguous) continue;
      const damName = horsePage.pedigree.dam ?? target.dam;
      let damPage = null as Awaited<ReturnType<typeof fetchPedigreePage>>["pedigree"] | null;
      let damStatus: number | null = null;
      const cachedDam = damName ? pedigreeFactFor(damName, null) : null;
      if (damName && current?.damKnown !== true && !cachedDam?.ownBlackType) {
        await wait(gapMs);
        const loaded = await fetchPedigreePage(damName);
        damStatus = loaded.status;
        if (!loaded.blocked && !loaded.ambiguous) damPage = loaded.pedigree;
        else if (loaded.blocked && loaded.status !== 404) {
          blocked += 1;
          consecutiveBlocks += 1;
          if (consecutiveBlocks >= BLOCK_STOP) {
            stopped = `PedigreeQuery blocked ${consecutiveBlocks} times in a row (HTTP ${loaded.status}). Remaining names stay unknown.`;
            break;
          }
        }
      }
      const ownText = blackTypeCredential(horsePage.pedigree.ownBlackType);
      const damText = blackTypeCredential(damPage?.ownBlackType ?? cachedDam?.ownBlackTypeText ?? null);
      const ownChecked = horsePage.pedigree.sawRecord || !!ownText;
      const damChecked = !!damPage && (damPage.sawRecord || !!damText);
      const fact: PedigreeFact = {
        sex: null,
        sire: horsePage.pedigree.sire ?? target.sire,
        dam: damName,
        damSire: horsePage.pedigree.damSire,
        ownBlackType: !!ownText,
        ownBlackTypeText: ownText,
        damBlackType: !!damText,
        damBlackTypeText: damText,
      };
      rememberHorsePedigree(target.name, fact);
      if (damName && damPage) {
        rememberDamPedigree(damName, { blackType: !!damText, text: damText, sire: damPage.sire });
        await persistCache(damName, {
          sex: null,
          sire: damPage.sire,
          dam: damPage.dam,
          damSire: damPage.damSire,
          ownBlackType: !!damText,
          ownBlackTypeText: damText,
          damBlackType: false,
          damBlackTypeText: null,
        }, { own: damChecked, dam: false }, "pedigreequery", damStatus);
      }
      const merged = mergeBlackType(
        rowFromKnown(target.name, current ?? { ownText: null, damText: null, ownKnown: false, damKnown: false, source: "pedigreequery" }),
        blackTypeFromSources({
          horseName: target.name,
          ownText,
          damText,
          ownKnown: ownChecked,
          damKnown: damChecked || current?.damKnown === true,
          source: "pedigreequery",
        }),
      );
      await writeHorseBlackType([merged]);
      await persistCache(target.name, fact, { own: ownChecked || current?.ownKnown === true, dam: damChecked || current?.damKnown === true }, "pedigreequery", horsePage.status);
      rememberKnown(known, target.name, {
        ownText: merged.ownBlackTypeText,
        damText: merged.damBlackTypeText,
        ownKnown: merged.ownStakesWinner !== null || merged.ownStakesPlaced !== null,
        damKnown: merged.damStakesWinner !== null || merged.damStakesPlaced !== null,
        source: "pedigreequery",
      });
      fetched += 1;
    }
  }

  let storedOwn = 0;
  let storedDam = 0;
  let unknownOwn = 0;
  let unknownDam = 0;
  for (const target of limited) {
    const row = known.get(nameKey(target.name));
    if (row?.ownKnown) storedOwn += 1;
    else unknownOwn += 1;
    if (row?.damKnown) storedDam += 1;
    else unknownDam += 1;
  }
  log(`upcoming ${limited.length}; own known ${storedOwn}; dam known ${storedDam}; fetched ${fetched}; blocked ${blocked}`);
  return {
    targets: limited.length,
    storedOwn,
    storedDam,
    fetched,
    blocked,
    unknownOwn,
    unknownDam,
    pedigreeStatus,
    stopped,
  };
}
