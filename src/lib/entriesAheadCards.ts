/**
 * Cached upcoming entries-ahead cards. History and claim-value share one short
 * read so a horse page does not scan hundreds of cards on the request path.
 */
import { supabase } from "./supabase";
import { remember } from "./freshCache";
import { schemaMissing } from "./schemaGap";

type Row = Record<string, unknown>;

const ENTRIES_AHEAD_CACHE = { ttlMs: 60_000, staleMs: 5 * 60_000, timeoutMs: 4_000, keepLast: true };
export const ENTRIES_AHEAD_LIMIT = 80;

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function quietCards(): Promise<Row[]> {
  const today = nyToday();
  const until = new Date(Date.parse(`${today}T12:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
  try {
    const { data, error } = await supabase
      .from("entries_ahead_cards")
      .select("race_date,code,track_slug,track_name,races")
      .gte("race_date", today)
      .lte("race_date", until)
      .limit(ENTRIES_AHEAD_LIMIT);
    if (error) {
      if (!schemaMissing(error)) return [];
      return [];
    }
    return (data ?? []) as Row[];
  } catch {
    return [];
  }
}

export async function loadEntriesAheadCards(): Promise<Row[]> {
  const today = nyToday();
  const cards = await remember(`entries-ahead-cards:${today}`, ENTRIES_AHEAD_CACHE, quietCards);
  return cards ?? [];
}

export function foldHorseName(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

type IndexedStart = {
  raceDate: string;
  trackName: string;
  trackSlug: string;
  raceNumber: number | null;
  claimingPrice: number | null;
  postTime: string | null;
  code: string | null;
};

let indexCache: { at: number; byName: Map<string, IndexedStart[]> } | null = null;
const INDEX_TTL_MS = 60_000;

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function money(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function buildIndex(cards: Row[]): Map<string, IndexedStart[]> {
  const byName = new Map<string, IndexedStart[]>();
  for (const card of cards) {
    const raceDate = String(card.race_date ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raceDate)) continue;
    const races = Array.isArray(card.races) ? card.races : [];
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const row = race as Row;
      const runners = Array.isArray(row.runners) ? row.runners : [];
      for (const runner of runners) {
        if (!runner || typeof runner !== "object") continue;
        const horse = runner as Row;
        if (horse.scratched === true) continue;
        const name = foldHorseName(String(horse.name ?? ""));
        if (!name) continue;
        const price = money(horse.claimingPrice) ?? money(horse.claiming_price) ?? money(row.claimingPrice) ?? money(row.claiming_price);
        const start: IndexedStart = {
          raceDate,
          trackName: String(card.track_name ?? card.track_slug ?? ""),
          trackSlug: String(card.track_slug ?? ""),
          raceNumber: int(row.number) ?? int(row.raceNumber),
          claimingPrice: price,
          postTime: typeof row.startTime === "string" ? row.startTime : typeof row.start_time === "string" ? row.start_time : null,
          code: typeof card.code === "string" ? card.code : null,
        };
        const list = byName.get(name) ?? [];
        list.push(start);
        byName.set(name, list);
      }
    }
  }
  return byName;
}

/** Upcoming entries-ahead starts for one horse, from the shared cached cards. */
export async function entriesAheadStartsFor(name: string): Promise<IndexedStart[]> {
  const now = Date.now();
  if (!indexCache || now - indexCache.at >= INDEX_TTL_MS) {
    const cards = await loadEntriesAheadCards();
    indexCache = { at: now, byName: buildIndex(cards) };
  }
  return indexCache.byName.get(foldHorseName(name)) ?? [];
}

export function clearEntriesAheadIndex() {
  indexCache = null;
}
