/**
 * Horse and upcoming-entry lookup for the global assistant.
 * Reads stored Stayblz rows only. Missing tables are empty. Nothing here invents
 * a race date, track, race number, or post time.
 */
import { supabase } from "./supabase";
import { APP_ZONE, utahToday } from "./appTime";
import { storedFormFavHorse, horseNamesAgree } from "./formFavHorseLookup";
import { loadStoredRace, loadUpcomingEntries } from "./stayblzAiGrounding";
import { bareHorseName, horseKey, type IndexCode } from "./formFavIndex";
import { nameMatches, exactNameMatch } from "./searchUpcomingEntries";

type Row = Record<string, unknown>;

export type UpcomingHorseEntry = {
  track: string;
  slug: string | null;
  raceDate: string;
  raceNumber: number | null;
  postTime: string | null;
  postTimeLabel: string | null;
  raceCardPath: string;
};

export type HorseRaceLookup = {
  askedName: string;
  horseName: string;
  found: boolean;
  horseKey: string | null;
  code: IndexCode | null;
  profilePath: string | null;
  upcoming: UpcomingHorseEntry | null;
};

const CODES: IndexCode[] = ["gallops", "harness"];

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown): string | null {
  const raw = String(value ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function likeNeedle(name: string) {
  return `%${name.replace(/[%_]/g, "").trim()}%`;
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

function displayDate(raceDate: string) {
  return new Date(`${raceDate}T12:00:00Z`).toLocaleDateString("en-US", {
    timeZone: APP_ZONE,
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

export function formatRaceDate(raceDate: string) {
  return displayDate(raceDate);
}

export function formatPostTimeLabel(postTime: string | null) {
  if (!postTime) return null;
  const at = Date.parse(postTime);
  if (Number.isNaN(at)) return postTime;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: APP_ZONE,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(at));
}

function raceCardPath(slug: string | null, raceDate: string, raceNumber: number | null) {
  const params = new URLSearchParams();
  if (slug) params.set("track", slug);
  params.set("date", raceDate);
  if (raceNumber != null) params.set("race", String(raceNumber));
  return `/stayblz-data?${params.toString()}`;
}

function profilePathFor(name: string, code: IndexCode | null) {
  return `/h/${encodeURIComponent(horseKey(name, code ?? "gallops"))}`;
}

type NamedHorse = { name: string; code: IndexCode | null };

function pickHorse(asked: string, rows: NamedHorse[]): NamedHorse | null {
  const matched = rows.filter((row) => nameMatches(row.name, asked) || horseNamesAgree(asked, row.name) || exactNameMatch(row.name, asked));
  if (!matched.length) return null;
  const exact = matched.filter((row) => exactNameMatch(row.name, asked) || horseNamesAgree(asked, row.name));
  const pool = exact.length ? exact : matched;
  const names = [...new Set(pool.map((row) => fold(bareHorseName(row.name) || row.name)))];
  if (names.length !== 1) return exact.length === 1 ? exact[0] : null;
  return pool.find((row) => exactNameMatch(row.name, asked)) ?? pool[0] ?? null;
}

async function namedHorses(asked: string): Promise<NamedHorse[]> {
  const needle = likeNeedle(asked);
  const [stayblz, formfav, entries, owned, racing] = await Promise.all([
    quiet<Row[]>(() => supabase.from("stayblz_horses").select("horse_name,code").ilike("horse_name", needle).limit(20)),
    quiet<Row[]>(() => supabase.from("formfav_horses").select("horse_name,code").ilike("horse_name", needle).limit(20)),
    quiet<Row[]>(() => supabase.from("formfav_entries").select("horse_name,code").ilike("horse_name", needle).limit(40)),
    quiet<Row[]>(() => supabase.from("owner_horses").select("name").ilike("name", needle).limit(20)),
    quiet<Row[]>(() => supabase.from("racing_horses").select("name").ilike("name", needle).limit(20)),
  ]);
  const out: NamedHorse[] = [];
  for (const row of stayblz ?? []) {
    const name = text(row.horse_name);
    if (name) out.push({ name, code: row.code === "harness" ? "harness" : "gallops" });
  }
  for (const row of formfav ?? []) {
    const name = text(row.horse_name);
    if (name) out.push({ name, code: row.code === "harness" ? "harness" : "gallops" });
  }
  for (const row of entries ?? []) {
    const name = text(row.horse_name);
    if (name) out.push({ name, code: row.code === "harness" ? "harness" : "gallops" });
  }
  for (const row of owned ?? []) {
    const name = text(row.name);
    if (name) out.push({ name, code: null });
  }
  for (const row of racing ?? []) {
    const name = text(row.name);
    if (name) out.push({ name, code: null });
  }
  return out;
}

async function cardPostTime(code: IndexCode, raceDate: string, slug: string | null, track: string, raceNumber: number | null) {
  if (raceNumber == null) return null;
  if (slug) {
    const cards = await quiet<Row[]>(() =>
      supabase
        .from("formfav_cards")
        .select("start_time,slug,track")
        .eq("code", code)
        .eq("race_date", raceDate)
        .eq("race_number", raceNumber)
        .limit(20),
    );
    const match = (cards ?? []).find((card) => String(card.slug ?? "") === slug) ?? (cards ?? []).find((card) => fold(String(card.track ?? "")) === fold(track));
    const start = text(match?.start_time, 40);
    if (start) return start;
  }
  try {
    const stored = await loadStoredRace(track, raceDate, raceNumber);
    return stored?.postTime ?? null;
  } catch {
    return null;
  }
}

async function upcomingFromEntries(name: string, today: string): Promise<UpcomingHorseEntry | null> {
  const rows = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_name,scratched")
      .ilike("horse_name", likeNeedle(name))
      .gte("race_date", today)
      .limit(40),
  );
  const hits = (rows ?? [])
    .filter((row) => row.scratched !== true && (nameMatches(String(row.horse_name ?? ""), name) || horseNamesAgree(name, String(row.horse_name ?? ""))))
    .map((row) => ({
      code: (row.code === "harness" ? "harness" : "gallops") as IndexCode,
      raceDate: day(row.race_date),
      slug: text(row.slug, 80),
      raceNumber: int(row.race_number),
      horseName: text(row.horse_name) ?? name,
    }))
    .filter((row) => row.raceDate)
    .sort((a, b) => (a.raceDate ?? "").localeCompare(b.raceDate ?? "") || (a.raceNumber ?? 0) - (b.raceNumber ?? 0));
  const next = hits[0];
  if (!next?.raceDate) return null;
  const cards = next.slug
    ? await quiet<Row[]>(() =>
        supabase.from("formfav_cards").select("track,slug,start_time").eq("race_date", next.raceDate).eq("slug", next.slug).eq("race_number", next.raceNumber ?? -1).limit(4),
      )
    : [];
  const card = (cards ?? [])[0];
  const track = text(card?.track) ?? next.slug ?? "the track";
  const postTime = text(card?.start_time, 40) ?? (await cardPostTime(next.code, next.raceDate, next.slug, track, next.raceNumber));
  return {
    track,
    slug: next.slug,
    raceDate: next.raceDate,
    raceNumber: next.raceNumber,
    postTime,
    postTimeLabel: formatPostTimeLabel(postTime),
    raceCardPath: raceCardPath(next.slug, next.raceDate, next.raceNumber),
  };
}

async function upcomingFromStoredHorse(name: string, today: string): Promise<{ horseName: string; code: IndexCode; upcoming: UpcomingHorseEntry | null } | null> {
  for (const code of CODES) {
    const stored = await storedFormFavHorse(name, code);
    if (!stored) continue;
    const next = stored.nextEntry;
    if (!next?.date || next.date < today) {
      return { horseName: stored.name, code, upcoming: null };
    }
    const track = next.track ?? next.slug ?? "the track";
    const postTime = next.startTime ?? (await cardPostTime(code, next.date, next.slug, track, next.raceNumber));
    return {
      horseName: stored.name,
      code,
      upcoming: {
        track,
        slug: next.slug ?? null,
        raceDate: next.date,
        raceNumber: next.raceNumber,
        postTime,
        postTimeLabel: formatPostTimeLabel(postTime),
        raceCardPath: raceCardPath(next.slug ?? null, next.date, next.raceNumber),
      },
    };
  }
  return null;
}

async function upcomingFromPublished(name: string, today: string): Promise<UpcomingHorseEntry | null> {
  try {
    const entries = await loadUpcomingEntries([name]);
    const next = entries
      .filter((entry) => entry.raceDate >= today)
      .sort((a, b) => a.raceDate.localeCompare(b.raceDate) || (a.raceNumber ?? 0) - (b.raceNumber ?? 0))[0];
    if (!next) return null;
    const track = next.trackName ?? "the track";
    const postTime = next.raceNumber != null ? await cardPostTime("gallops", next.raceDate, null, track, next.raceNumber) : null;
    return {
      track,
      slug: null,
      raceDate: next.raceDate,
      raceNumber: next.raceNumber,
      postTime,
      postTimeLabel: formatPostTimeLabel(postTime),
      raceCardPath: raceCardPath(null, next.raceDate, next.raceNumber),
    };
  } catch {
    return null;
  }
}

/** Look up a horse and the next stored upcoming entry. Never invents a date. */
export async function lookupHorseRace(askedName: string): Promise<HorseRaceLookup> {
  const asked = askedName.trim().replace(/\s+/g, " ").slice(0, 80);
  const empty: HorseRaceLookup = {
    askedName: asked,
    horseName: asked,
    found: false,
    horseKey: null,
    code: null,
    profilePath: asked ? profilePathFor(asked, "gallops") : null,
    upcoming: null,
  };
  if (asked.length < 2) return empty;
  const today = utahToday();
  const named = await namedHorses(asked);
  const picked = pickHorse(asked, named);
  const stored = await upcomingFromStoredHorse(picked?.name ?? asked, today);
  const fromEntries = stored?.upcoming ? null : await upcomingFromEntries(picked?.name ?? asked, today);
  const fromPublished = stored?.upcoming || fromEntries ? null : await upcomingFromPublished(picked?.name ?? asked, today);
  const upcoming = stored?.upcoming ?? fromEntries ?? fromPublished;
  const horseName = stored?.horseName ?? picked?.name ?? asked;
  const code = stored?.code ?? picked?.code ?? null;
  const found = Boolean(picked || stored || upcoming);
  return {
    askedName: asked,
    horseName,
    found,
    horseKey: horseKey(horseName, code ?? "gallops"),
    code,
    profilePath: profilePathFor(horseName, code),
    upcoming,
  };
}
