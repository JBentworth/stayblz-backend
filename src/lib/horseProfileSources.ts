/**
 * Reachable profile sources used when PedigreeQuery refuses the request.
 * FormFav supplies sire, dam, career records, and race-card workouts.
 * America's Best Racing horse pages can name a half-sibling in the published bio.
 * Equibase is read only by the background fill, through the public reader. Daily Racing Form and BloodHorse are not requested.
 */
import { race, runnerForKnownHorse, search } from "./formFav";
import { namesAgree } from "./pedigreeQueryHorse";
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";

type Row = Record<string, unknown>;

export type SourceWorkout = {
  date: string | null;
  track: string | null;
  distance: string | null;
  surface: string | null;
  time: string | null;
  note: string | null;
  rank: string | null;
};

export type PedigreeSourceNode = { name: string; country: string | null; year: number | null };

export type FamilySourceRecord = {
  name: string;
  record: string | null;
  earnings: number | null;
};

const UA = "Mozilla/5.0 (compatible; StayblzHorseHistory/1.0; +https://stayblz-app.com)";

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

/** US career prize only. A figure marked as another currency is not treated as dollars. */
export function usdCareerPrize(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw) return null;
  if (/(?:A\$|AU\$|C\$|CA\$|NZ\$|HK\$|S\$|£|€|¥|\bAUD\b|\bCAD\b|\bGBP\b|\bEUR\b)/i.test(raw)) return null;
  // One amount only. Stripping every non-digit used to glue "5 starts, $499,876" into 5499876.
  const match = raw.match(/\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/);
  if (!match || match.index == null) return null;
  const before = raw.slice(0, match.index);
  const after = raw.slice(match.index + match[0].length);
  if (/\d/.test(before) || /\d/.test(after)) return null;
  const n = Number(`${match[1].replace(/,/g, "")}${match[2] != null ? `.${match[2]}` : ""}`);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

export function abrHorseUrl(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9 .'-]{0,78}$/.test(name.trim())) return null;
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
  const url = new URL(`/horses/${slug}`, "https://www.americasbestracing.net");
  if (url.protocol !== "https:" || url.hostname !== "www.americasbestracing.net" || url.search || url.hash) return null;
  if (url.pathname !== `/horses/${slug}`) return null;
  return url.toString();
}

export function siblingsFromAbrBio(html: string, horseName: string): string[] {
  const textBody = html.replace(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  if (!namesAgree(horseName, textBody.match(/<title>([^|<]+)/i)?.[1] ?? horseName) && !textBody.toLowerCase().includes(horseName.toLowerCase())) {
    return [];
  }
  const found = new Set<string>();
  const pattern = /half-(?:sibling|brother|sister)s?\s+to\s+([^.]{1,120})/gi;
  for (const match of textBody.matchAll(pattern)) {
    const clause = match[1] ?? "";
    const named = clause.match(/(?:winner|winners)\s+([A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){0,3})\s*$/)
      ?? clause.match(/^([A-Z][A-Za-z'’.-]+(?:\s+[A-Z][A-Za-z'’.-]+){0,3})/);
    const name = named?.[1]?.replace(/\s+(?:and|who|the)$/i, "").trim();
    if (name && !namesAgree(name, horseName)) found.add(name);
  }
  return [...found].slice(0, 8);
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: unknown }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) return null;
    return data;
  } catch {
    return null;
  }
}

export async function lookupFormFavRunner(code: string, name: string, hints?: { sire?: string | null; dam?: string | null }) {
  if (process.env.NODE_ENV === "test") return null;
  const stored = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("runner_id,sire,dam").eq("horse_key", horseKey(name, code)).maybeSingle(),
  );
  const storedId = int(stored?.runner_id);
  if (storedId != null) {
    try {
      return await runnerForKnownHorse(storedId, name);
    } catch {
      // Fall through to a name search.
    }
  }
  const found = await search("runner", name, code === "harness" ? "harness" : "gallops");
  const hits = (found.results ?? []).filter((row) => namesAgree(String(row.name ?? ""), name) && row.id != null);
  const agreed = hits.filter((row) => {
    const sireOk = !hints?.sire || !row.sire || namesAgree(String(row.sire), hints.sire);
    const damOk = !hints?.dam || !row.dam || namesAgree(String(row.dam), hints.dam);
    if (!row.country && hints?.sire && hints?.dam) {
      return namesAgree(String(row.sire ?? ""), hints.sire) && namesAgree(String(row.dam ?? ""), hints.dam);
    }
    return sireOk && damOk;
  });
  const pool = agreed.length ? agreed : hits;
  const pick = pool.length === 1 ? pool[0] : [...pool].sort((a, b) => (b.totalStarts ?? 0) - (a.totalStarts ?? 0))[0];
  if (pick?.id == null) return null;
  return runnerForKnownHorse(pick.id, name);
}

function recordFromCareer(career: Row | null): string | null {
  if (!career) return null;
  const starts = int(career.totalStarts) ?? int(career.starts);
  const wins = int(career.wins);
  const places = int(career.seconds) ?? int(career.places);
  const shows = int(career.thirds) ?? int(career.shows);
  if (starts == null) return null;
  return `${starts} starts, ${wins ?? 0}-${places ?? 0}-${shows ?? 0}`;
}

export async function formFavFamilyRecord(code: string, name: string): Promise<FamilySourceRecord | null> {
  try {
    const stats = await lookupFormFavRunner(code, name);
    if (!stats) return null;
    const identity = (stats.runner ?? {}) as Row;
    return {
      name: text(identity.name) ?? name,
      record: recordFromCareer((stats.career ?? null) as Row | null),
      earnings: usdCareerPrize(identity.careerPrizeMoney) ?? usdCareerPrize((stats.career as Row | null)?.prize),
    };
  } catch {
    return null;
  }
}

async function parentsOf(code: string, name: string): Promise<{ sire: string | null; dam: string | null; year: number | null; country: string | null }> {
  try {
    const stats = await lookupFormFavRunner(code, name);
    const identity = (stats?.runner ?? {}) as Row;
    const age = int(identity.age);
    const year = age != null ? new Date().getUTCFullYear() - age : null;
    return {
      sire: text(identity.sire),
      dam: text(identity.dam),
      year,
      country: text(identity.country, 8),
    };
  } catch {
    return { sire: null, dam: null, year: null, country: null };
  }
}

/** Four generations of ancestors, parents first. A missing ancestor stops that branch. */
export async function formFavPedigreeTree(
  code: string,
  horse: { name: string; sire: string | null; dam: string | null },
): Promise<PedigreeSourceNode[]> {
  if (process.env.NODE_ENV === "test") return [];
  const nodes: PedigreeSourceNode[] = [];
  const seen = new Set<string>();
  const add = (name: string | null, country: string | null, year: number | null) => {
    if (!name) return;
    const key = name.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    nodes.push({ name, country, year });
  };
  let generation = [
    { name: horse.sire, side: "sire" },
    { name: horse.dam, side: "dam" },
  ].filter((row) => row.name);
  for (let depth = 0; depth < 4 && generation.length; depth += 1) {
    const next: Array<{ name: string | null; side: string }> = [];
    for (const person of generation) {
      if (!person.name) continue;
      const parents = await parentsOf(code, person.name);
      add(person.name, parents.country, parents.year);
      next.push({ name: parents.sire, side: `${person.side}-sire` }, { name: parents.dam, side: `${person.side}-dam` });
    }
    generation = next.filter((row) => row.name);
  }
  return nodes;
}

function workoutFrom(row: Row): SourceWorkout | null {
  const date = text(row.date, 10) ?? text(row.workDate, 10) ?? text(row.work_date, 10);
  const time = text(row.time, 20) ?? text(row.workTime, 20) ?? text(row.timeText, 20);
  if (!date && !time) return null;
  return {
    date,
    track: text(row.track, 80) ?? text(row.venue, 80),
    distance: text(row.distance, 40) ?? text(row.dist, 40),
    surface: text(row.surface, 40) ?? text(row.course, 40),
    time,
    note: text(row.note, 80) ?? text(row.type, 80) ?? text(row.workType, 80),
    rank: text(row.rank, 20),
  };
}

export async function workoutsFromLatestCard(code: string, name: string): Promise<{ workouts: SourceWorkout[]; careerPrize: string | null }> {
  if (process.env.NODE_ENV === "test") return { workouts: [], careerPrize: null };
  const key = horseKey(name, code);
  const entries = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("race_date,slug,race_number,horse_name,details")
      .eq("horse_key", key)
      .order("race_date", { ascending: false })
      .limit(4),
  );
  const entry = (entries ?? []).find((row) => text(row.slug, 80) && text(row.race_date, 10) && int(row.race_number) != null);
  if (!entry) return { workouts: [], careerPrize: null };
  const slug = text(entry.slug, 80);
  const date = text(entry.race_date, 10);
  const raceNumber = int(entry.race_number);
  if (!slug || !date || raceNumber == null || !/^[a-z0-9-]{1,80}$/.test(slug)) return { workouts: [], careerPrize: null };
  try {
    const card = await race({
      date,
      track: slug,
      race: raceNumber,
      raceCode: code === "harness" ? "harness" : "gallops",
      country: "us",
      timezone: "America/New_York",
    });
    const form = (card as { form?: { runners?: Row[] } }).form;
    const runners = Array.isArray(form?.runners) ? form.runners : [];
    const runner = runners.find((row) => namesAgree(String(row.name ?? ""), name));
    if (!runner) return { workouts: [], careerPrize: null };
    const lists = [runner.workouts, runner.trials].filter(Array.isArray) as Row[][];
    const workouts = lists.flatMap((list) => list.map((row) => workoutFrom(row)).filter((row): row is SourceWorkout => !!row));
    return { workouts, careerPrize: text(runner.careerPrizeMoney, 80) };
  } catch {
    return { workouts: [], careerPrize: null };
  }
}

export async function readAbrFamily(name: string, sire: string | null, dam: string | null): Promise<{ siblings: string[]; foaledPlace: string | null; equibaseRefno: string | null }> {
  if (process.env.NODE_ENV === "test") return { siblings: [], foaledPlace: null, equibaseRefno: null };
  const url = abrHorseUrl(name);
  if (!url) return { siblings: [], foaledPlace: null, equibaseRefno: null };
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return { siblings: [], foaledPlace: null, equibaseRefno: null };
    const html = await response.text();
    if (sire && !html.toLowerCase().includes(sire.toLowerCase())) return { siblings: [], foaledPlace: null, equibaseRefno: null };
    if (dam && !html.toLowerCase().includes(dam.toLowerCase())) return { siblings: [], foaledPlace: null, equibaseRefno: null };
    const place = html.match(/\bin\s+([A-Z]{2})\b/)?.[1] ?? null;
    const equibaseRefno = html.match(/equibase\.com\/profiles\/Results\.cfm\?[^"'<\s]*refno=(\d{1,12})/i)?.[1] ?? null;
    return { siblings: siblingsFromAbrBio(html, name), foaledPlace: place, equibaseRefno };
  } catch {
    return { siblings: [], foaledPlace: null, equibaseRefno: null };
  }
}

export async function storedBreeder(name: string): Promise<string | null> {
  const rows = await quiet<Row[]>(() => supabase.from("racing_horses").select("name,breeder,sire,dam").ilike("name", name).limit(5));
  const match = (rows ?? []).find((row) => namesAgree(String(row.name ?? ""), name));
  return text(match?.breeder, 120);
}
