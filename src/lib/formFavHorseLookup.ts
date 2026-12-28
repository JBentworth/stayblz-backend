/**
 * Stored fallback for GET /stayblz-data/formfav/horse.
 *
 * The A–Z index only covers FormFav's window (today−29 … today+2). Horses entered
 * further ahead live on entries-ahead cards and search, and 404ed here when they
 * had no finished Stayblz history. This reads those stored rows. It never invents
 * a start, finish, or earnings figure, and it never copies a race purse into
 * horse earnings.
 */
import { supabase } from "./supabase";
import * as idx from "./formFavIndex";
import * as hist from "./formFavHistory";
import { presentRaceMoney } from "./raceMoney";
import { trackTimezone } from "./trackTimezone";

type Row = Record<string, unknown>;

const fold = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function day(value: unknown): string | null {
  if (!value) return null;
  const raw = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return null;
    return data;
  } catch {
    return null;
  }
}

/** Same horse after case, spacing, and a trailing `(KY)` / `(IRE)` suffix. */
export function horseNamesAgree(asked: string, stored: string) {
  if (fold(asked) === fold(stored)) return true;
  const askedBare = idx.bareHorseName(asked);
  const storedBare = idx.bareHorseName(stored);
  if (!askedBare || askedBare !== storedBare) return false;
  return fold(asked) === askedBare || fold(stored) === storedBare;
}

function pickNamed<T extends Row>(rows: T[], name: string, field: string): T | null {
  const matched = rows.filter((row) => horseNamesAgree(name, String(row[field] ?? "")));
  if (!matched.length) return null;
  const exact = matched.filter((row) => fold(String(row[field] ?? "")) === fold(name));
  if (exact.length === 1) return exact[0];
  const bares = new Set(matched.map((row) => idx.bareHorseName(String(row[field] ?? ""))));
  if (bares.size === 1) return exact[0] ?? matched[0];
  return null;
}

function startKey(start: { date: string; slug?: string | null; track?: string | null; raceNumber: number | null }) {
  return `${start.date}|${fold(String(start.slug || start.track || ""))}|${start.raceNumber ?? ""}`;
}

function asStart(input: {
  date: string;
  code: idx.IndexCode;
  track: string | null;
  slug: string;
  country: string;
  raceNumber: number | null;
  raceName: string | null;
  distance: string | null;
  startTime: string | null;
  status: string;
  position: number | null;
  fieldSize: number | null;
  scratched: boolean;
  jockey: string | null;
  trainer: string | null;
  purse?: unknown;
  purseCurrency?: unknown;
  claimingPrice?: unknown;
  claimingPriceMin?: unknown;
  claimingPriceMax?: unknown;
}): idx.Start {
  const money = presentRaceMoney({
    purse: input.purse,
    purseCurrency: input.purseCurrency,
    claimingPrice: input.claimingPrice,
    claimingPriceMin: input.claimingPriceMin,
    claimingPriceMax: input.claimingPriceMax,
  });
  return {
    date: input.date,
    code: input.code,
    timezone: trackTimezone(input.slug || input.track || "", input.country === "ca" ? "ca" : "us"),
    track: input.track,
    slug: input.slug,
    country: input.country,
    raceNumber: input.raceNumber,
    raceName: input.raceName,
    distance: input.distance,
    startTime: input.startTime,
    status: input.status,
    position: input.position,
    fieldSize: input.fieldSize,
    scratched: input.scratched,
    jockey: input.jockey,
    trainer: input.trainer,
    purse: money.purse,
    purseCurrency: money.purseCurrency,
    purseFormatted: money.purseFormatted,
    claimingPrice: money.claimingPrice,
    claimingPriceMin: money.claimingPriceMin,
    claimingPriceMax: money.claimingPriceMax,
  };
}

function summarize(name: string, code: idx.IndexCode, starts: idx.Start[], today: string) {
  const history = [...starts].sort((a, b) => b.date.localeCompare(a.date) || (b.raceNumber ?? 0) - (a.raceNumber ?? 0));
  const finished = history.filter((s) => !s.scratched && s.status === "final" && s.position != null);
  const last = finished[0] ?? null;
  const next = [...history].reverse().find((s) => !s.scratched && s.date >= today && s.status !== "final") ?? null;
  const latest = history.find((s) => !s.scratched) ?? history[0] ?? null;
  return {
    name,
    code,
    countries: [...new Set(history.map((s) => s.country).filter(Boolean))].sort(),
    starts: finished.length,
    wins: finished.filter((s) => s.position === 1).length,
    places: finished.filter((s) => s.position !== null && s.position <= 3).length,
    lastStart: last && {
      date: last.date,
      track: last.track,
      slug: last.slug,
      position: last.position,
      raceNumber: last.raceNumber,
      code: last.code,
      country: last.country,
      timezone: last.timezone,
      fieldSize: last.fieldSize,
      purse: last.purse ?? null,
      purseCurrency: last.purseCurrency ?? null,
      purseFormatted: last.purseFormatted ?? null,
      claimingPrice: last.claimingPrice ?? null,
      claimingPriceMin: last.claimingPriceMin ?? null,
      claimingPriceMax: last.claimingPriceMax ?? null,
    },
    nextEntry: next && {
      date: next.date,
      track: next.track,
      slug: next.slug,
      country: next.country,
      code: next.code,
      timezone: next.timezone,
      raceNumber: next.raceNumber,
      startTime: next.startTime,
      purse: next.purse ?? null,
      purseCurrency: next.purseCurrency ?? null,
      purseFormatted: next.purseFormatted ?? null,
      claimingPrice: next.claimingPrice ?? null,
      claimingPriceMin: next.claimingPriceMin ?? null,
      claimingPriceMax: next.claimingPriceMax ?? null,
    },
    jockey: latest?.jockey ?? null,
    trainer: latest?.trainer ?? null,
    history,
    inWindow: false,
    archive: finished.length
      ? {
          since: hist.historySince(),
          starts: finished.length,
          wins: finished.filter((s) => s.position === 1).length,
          places: finished.filter((s) => s.position !== null && s.position <= 3).length,
        }
      : null,
  };
}

/** History row for this name, or for the one stored name that differs only by a country suffix. */
export async function historyHorseByName(name: string, code: idx.IndexCode, before: string | null) {
  const exact = await hist.historyHorse(idx.horseKey(name, code), before);
  if (exact?.starts.length) return exact;
  const bare = idx.bareHorseName(name);
  if (!bare) return exact;
  const rows = await quiet<Row[]>(() =>
    supabase.from("formfav_horses").select("horse_key,horse_name,code").eq("code", code).ilike("horse_name", `${bare.replace(/[%_]/g, "")}%`).limit(8),
  );
  const match = pickNamed(rows ?? [], name, "horse_name");
  const key = text(match?.horse_key, 160);
  if (!key || key === idx.horseKey(name, code)) return exact;
  return (await hist.historyHorse(key, before)) ?? exact;
}

async function entriesAheadStarts(name: string, code: idx.IndexCode, today: string): Promise<{ name: string | null; starts: idx.Start[] }> {
  const cards = await quiet<Row[]>(() =>
    supabase.from("entries_ahead_cards").select("race_date,code,track_slug,country,track_name,races").eq("code", code).limit(800),
  );
  const starts: idx.Start[] = [];
  let display: string | null = null;
  for (const card of cards ?? []) {
    const date = day(card.race_date);
    if (!date || date < today) continue;
    const races = Array.isArray(card.races) ? card.races : [];
    if (card.country === "ca" || card.country === "can") continue;
    const country = "us";
    const slug = text(card.track_slug, 80) ?? "";
    const track = text(card.track_name) ?? slug;
    for (const race of races) {
      if (!race || typeof race !== "object") continue;
      const raceRow = race as Row;
      const runners = (Array.isArray(raceRow.runners) ? raceRow.runners : []).filter((runner): runner is Row => !!runner && typeof runner === "object");
      const horse = pickNamed(runners, name, "name");
      if (!horse) continue;
      const storedName = text(horse.name);
      if (storedName && (!display || (fold(display) === idx.bareHorseName(display) && fold(storedName) !== idx.bareHorseName(storedName)))) {
        display = storedName;
      }
      const scratched = horse.scratched === true;
      starts.push(
        asStart({
          date,
          code,
          track,
          slug: slug || fold(track).replace(/\s+/g, "-"),
          country,
          raceNumber: int(raceRow.number) ?? int(raceRow.raceNumber),
          raceName: text(raceRow.name, 80) ?? text(raceRow.raceName, 80),
          distance: text(raceRow.distance, 40),
          startTime: text(raceRow.startTime, 40),
          status: scratched ? "scratched" : "pending",
          position: null,
          fieldSize: int(raceRow.fieldSize) ?? (runners.length || null),
          scratched,
          jockey: text(horse.jockey),
          trainer: text(horse.trainer),
          purse: raceRow.purse,
          purseCurrency: raceRow.purseCurrency,
          claimingPrice: raceRow.claimingPrice ?? horse.claimingPrice,
          claimingPriceMin: raceRow.claimingPriceMin,
          claimingPriceMax: raceRow.claimingPriceMax,
        }),
      );
    }
  }
  return { name: display, starts };
}

async function formfavEntryStarts(name: string, code: idx.IndexCode, today: string): Promise<idx.Start[]> {
  const keys = [...new Set([idx.horseKey(name, code), `${code}|${idx.bareHorseName(name)}`])];
  const keyed = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_key,horse_name,jockey_name,trainer_name,scratched,position,details")
      .in("horse_key", keys)
      .limit(400),
  );
  let named = (keyed ?? []).filter((entry) => !entry.horse_name || horseNamesAgree(name, String(entry.horse_name)));
  if (!named.length) {
    const byName = await quiet<Row[]>(() =>
      supabase
        .from("formfav_entries")
        .select("code,race_date,slug,race_number,horse_key,horse_name,jockey_name,trainer_name,scratched,position,details")
        .eq("code", code)
        .ilike("horse_name", `${idx.bareHorseName(name).replace(/[%_]/g, "")}%`)
        .limit(40),
    );
    named = (byName ?? []).filter((entry) => horseNamesAgree(name, String(entry.horse_name ?? "")));
  }
  if (!named.length) return [];
  const dates = [...new Set(named.map((entry) => day(entry.race_date)).filter((value): value is string => !!value))];
  const cards = dates.length
    ? await quiet<Row[]>(() =>
        supabase
          .from("formfav_cards")
          .select("code,race_date,slug,race_number,track,race_name,race_class,distance,field_size,prize_money,claiming,condition")
          .eq("code", code)
          .in("race_date", dates)
          .limit(800),
      )
    : [];
  const cardByRace = new Map((cards ?? []).map((card) => [`${day(card.race_date)}|${card.slug}|${card.race_number}`, card]));
  const starts: idx.Start[] = [];
  for (const entry of named) {
    if (entry.code && entry.code !== code) continue;
    const date = day(entry.race_date);
    if (!date) continue;
    const card = cardByRace.get(`${date}|${entry.slug}|${entry.race_number}`);
    const scratched = entry.scratched === true;
    const position = int(entry.position);
    const finished = !scratched && position != null && position > 0;
    if (!finished && date < today && !scratched) continue;
    starts.push(
      asStart({
        date,
        code,
        track: text(card?.track) ?? text(entry.slug),
        slug: text(entry.slug, 80) ?? "",
        country: "us",
        raceNumber: int(entry.race_number),
        raceName: text(card?.race_name, 80) ?? text(card?.race_class, 80),
        distance: text(card?.distance, 40),
        startTime: null,
        status: scratched ? "scratched" : finished ? "final" : "pending",
        position: finished ? position : null,
        fieldSize: int(card?.field_size),
        scratched,
        jockey: text(entry.jockey_name),
        trainer: text(entry.trainer_name),
        purse: card?.prize_money,
        claimingPrice: card?.claiming,
      }),
    );
  }
  return starts;
}

async function careerStarts(name: string, code: idx.IndexCode): Promise<idx.Start[]> {
  const keys = [...new Set([idx.horseKey(name, code), `${code}|${idx.bareHorseName(name)}`])];
  const keyed = await quiet<Row[]>(() =>
    supabase
      .from("horse_career_starts")
      .select("horse_key,horse_name,race_date,track_name,track_norm,race_number,race_type,distance,finish_position,field_size,jockey,trainer")
      .in("horse_key", keys)
      .limit(500),
  );
  let matched = (keyed ?? []).filter((row) => horseNamesAgree(name, String(row.horse_name ?? "")));
  if (!matched.length) {
    const byName = await quiet<Row[]>(() =>
      supabase
        .from("horse_career_starts")
        .select("horse_key,horse_name,race_date,track_name,track_norm,race_number,race_type,distance,finish_position,field_size,jockey,trainer")
        .ilike("horse_name", `${idx.bareHorseName(name).replace(/[%_]/g, "")}%`)
        .limit(80),
    );
    matched = (byName ?? []).filter((row) => horseNamesAgree(name, String(row.horse_name ?? "")));
  }
  return matched.flatMap((row) => {
    const date = day(row.race_date);
    if (!date) return [];
    const track = text(row.track_name) ?? text(row.track_norm);
    const slug = text(row.track_norm, 80) ?? fold(track ?? "").replace(/\s+/g, "-");
    return [
      asStart({
        date,
        code,
        track,
        slug,
        country: "us",
        raceNumber: int(row.race_number),
        raceName: text(row.race_type, 80),
        distance: text(row.distance, 40),
        startTime: null,
        status: "final",
        position: int(row.finish_position),
        fieldSize: int(row.field_size),
        scratched: false,
        jockey: text(row.jockey),
        trainer: text(row.trainer),
      }),
    ];
  });
}

async function storedHorseRow(name: string, code: idx.IndexCode) {
  const keys = [...new Set([idx.horseKey(name, code), `${code}|${idx.bareHorseName(name)}`])];
  const stayblz = await quiet<Row[]>(() =>
    supabase.from("stayblz_horses").select("horse_key,horse_name,code,trainer").eq("code", code).in("horse_key", keys).limit(4),
  );
  const stayblzMatch = pickNamed(stayblz ?? [], name, "horse_name");
  if (stayblzMatch) return stayblzMatch;
  const profile = await quiet<Row[]>(() =>
    supabase.from("formfav_horse_profiles").select("horse_key,horse_name,code").eq("code", code).in("horse_key", keys).limit(4),
  );
  return pickNamed(
    (profile ?? []).map((row) => ({ ...row, horse_name: row.horse_name ?? name })),
    name,
    "horse_name",
  );
}

function mergeStarts(groups: idx.Start[][]) {
  const seen = new Set<string>();
  const out: idx.Start[] = [];
  for (const group of groups) {
    for (const start of group) {
      const key = startKey(start);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(start);
    }
  }
  return out;
}

/**
 * Stored entries, career starts, and horse rows for a name the window missed.
 * Null when Stayblz has no record. Starts and finishes come only from stored rows.
 */
export async function storedFormFavHorse(name: string, code: idx.IndexCode) {
  const today = idx.indexToday();
  const ahead = await entriesAheadStarts(name, code, today);
  const [entries, career, profile] = await Promise.all([formfavEntryStarts(name, code, today), careerStarts(name, code), storedHorseRow(name, code)]);
  const starts = mergeStarts([ahead.starts, entries, career]);
  if (!starts.length && !profile) return null;
  const display = ahead.name ?? text(profile?.horse_name) ?? name;
  return summarize(display, code, starts, today);
}
