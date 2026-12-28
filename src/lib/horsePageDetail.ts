/**
 * Horse-page sex and FormFav career totals.
 * Used only while FEATURE_HORSE_PAGE_HISTORY_1223 is exactly on.
 * FormFav career totals are stored on the profile row. A page request returns
 * the stored copy and lets a live FormFav read finish in the background.
 * A field the source did not publish stays null.
 */
import { supabase } from "./supabase";
import { horseKey } from "./formFavIndex";
import { sexFrom } from "./formFavLink";
import { runner, search } from "./formFav";
import { dropFreshPrefix } from "./freshCache";

export type HorsePageSex = "colt" | "filly" | "gelding" | "mare" | "horse" | "stallion" | "ridgling";

export type FormFavCareer = {
  runnerId: number | null;
  sex: HorsePageSex | null;
  starts: number | null;
  wins: number | null;
  places: number | null;
  shows: number | null;
  sire: string | null;
  dam: string | null;
};

type Row = Record<string, unknown>;

const SEX_WORDS: Record<string, HorsePageSex> = {
  colt: "colt",
  c: "colt",
  filly: "filly",
  f: "filly",
  gelding: "gelding",
  g: "gelding",
  mare: "mare",
  m: "mare",
  horse: "horse",
  stallion: "stallion",
  h: "stallion",
  ridgling: "ridgling",
  rig: "ridgling",
  r: "ridgling",
};

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

/** Stayblz horse-page sex. FormFav "Horse" stays horse; stored stallion stays stallion. */
export function horsePageSex(value: unknown): HorsePageSex | null {
  const raw = text(value, 40);
  if (!raw) return null;
  const mapped = SEX_WORDS[raw.toLowerCase()];
  if (mapped) return mapped;
  const stored = sexFrom(raw);
  if (stored === "stallion" && raw.toLowerCase() === "horse") return "horse";
  return stored as HorsePageSex | null;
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

async function storedSex(code: string, name: string): Promise<HorsePageSex | null> {
  const key = horseKey(name, code);
  const profile = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("sex,horse_name").eq("horse_key", key).maybeSingle(),
  );
  const fromProfile = horsePageSex(profile?.sex);
  if (fromProfile) return fromProfile;
  const racing = await quiet<Row[]>(() => supabase.from("racing_horses").select("name,sex").ilike("name", name).limit(5));
  const racingMatch = (racing ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name));
  if (racingMatch.length === 1) {
    const sex = horsePageSex(racingMatch[0].sex);
    if (sex) return sex;
  }
  const tracked = await quiet<Row[]>(() =>
    supabase.from("virtual_horses").select("sex,formfav_name,name").eq("formfav_key", key).limit(5),
  );
  for (const row of tracked ?? []) {
    const sex = horsePageSex(row.sex);
    if (sex) return sex;
  }
  return null;
}

function careerFromStats(stats: Awaited<ReturnType<typeof runner>>): FormFavCareer {
  const identity = (stats.runner ?? {}) as Row;
  const career = (stats.career ?? {}) as Row;
  return {
    runnerId: int(identity.runnerId) ?? int(identity.id),
    sex: horsePageSex(identity.sex),
    starts: int(career.totalStarts) ?? int(career.starts),
    wins: int(career.wins),
    places: int(career.seconds) ?? int(career.places),
    shows: int(career.thirds) ?? int(career.shows),
    sire: text(identity.sire),
    dam: text(identity.dam),
  };
}

const CAREER_FRESH_MS = 6 * 60 * 60_000;
const CAREER_REFRESH_MS = 30 * 60_000;
const REQUEST_BUDGET_MS = 1_500;
const refreshing = new Map<string, Promise<FormFavCareer | null>>();

function careerFromDetails(details: unknown): { career: FormFavCareer; at: number } | null {
  if (!details || typeof details !== "object") return null;
  const raw = (details as Row).formfavCareer;
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Row;
  const at = typeof row.at === "string" ? Date.parse(row.at) : NaN;
  if (!Number.isFinite(at)) return null;
  return {
    at,
    career: {
      runnerId: int(row.runnerId),
      sex: horsePageSex(row.sex),
      starts: int(row.starts),
      wins: int(row.wins),
      places: int(row.places),
      shows: int(row.shows),
      sire: text(row.sire),
      dam: text(row.dam),
    },
  };
}

async function rememberProfile(code: string, name: string, career: FormFavCareer) {
  const key = horseKey(name, code);
  const existing = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("details").eq("horse_key", key).maybeSingle(),
  );
  const details = existing?.details && typeof existing.details === "object" ? { ...(existing.details as Row) } : {};
  details.formfavCareer = { ...career, at: new Date().toISOString() };
  const row: Row = {
    horse_key: key,
    code,
    horse_name: name.slice(0, 120),
    last_seen_at: new Date().toISOString(),
    details,
  };
  if (career.runnerId != null) row.runner_id = career.runnerId;
  if (career.sex) row.sex = career.sex;
  if (career.sire) row.sire = career.sire;
  if (career.dam) row.dam = career.dam;
  await quiet(() => supabase.from("formfav_horse_profiles").upsert(row, { onConflict: "horse_key" }));
  dropFreshPrefix(`horse-history:${code}:${name.trim().toLowerCase()}`);
}

async function fetchFormFavCareer(code: string, name: string): Promise<FormFavCareer | null> {
  const found = await search("runner", name, code === "harness" ? "harness" : "gallops");
  const hits = (found.results ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name) && row.id != null);
  const pick = hits.length === 1 ? hits[0] : hits.sort((a, b) => (b.totalStarts ?? 0) - (a.totalStarts ?? 0))[0];
  if (pick?.id == null) return null;
  const stats = await runner(pick.id);
  const formfavCareer = careerFromStats(stats);
  if (!formfavCareer.starts && pick.totalStarts != null) formfavCareer.starts = pick.totalStarts;
  await rememberProfile(code, name, formfavCareer);
  return formfavCareer;
}

function refreshFormFavCareer(code: string, name: string) {
  const key = horseKey(name, code);
  const running = refreshing.get(key);
  if (running) return running;
  const work = fetchFormFavCareer(code, name)
    .catch(() => null)
    .finally(() => {
      if (refreshing.get(key) === work) refreshing.delete(key);
    });
  refreshing.set(key, work);
  return work;
}

export function formFavCareerRefreshing(code: string, name: string) {
  return refreshing.has(horseKey(name, code));
}

/** Stored profile career first. A live FormFav read is capped and otherwise finishes in the background. */
export async function loadHorsePageDetail(
  code: string,
  name: string,
  budgetMs = REQUEST_BUDGET_MS,
): Promise<{ sex: HorsePageSex | null; formfavCareer: FormFavCareer | null }> {
  const key = horseKey(name, code);
  const profile = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("sex,horse_name,details,runner_id").eq("horse_key", key).maybeSingle(),
  );
  const storedCareer = careerFromDetails(profile?.details);
  const storedSexValue = horsePageSex(profile?.sex) ?? (await storedSex(code, name));
  if (storedCareer && Date.now() - storedCareer.at < CAREER_FRESH_MS) {
    if (Date.now() - storedCareer.at > CAREER_REFRESH_MS) refreshFormFavCareer(code, name);
    return { sex: storedSexValue ?? storedCareer.career.sex, formfavCareer: storedCareer.career };
  }
  let formfavCareer: FormFavCareer | null = storedCareer?.career ?? null;
  if (budgetMs <= 0) {
    void refreshFormFavCareer(code, name);
    return { sex: storedSexValue ?? formfavCareer?.sex ?? null, formfavCareer };
  }
  try {
    const live = await Promise.race([
      refreshFormFavCareer(code, name),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), budgetMs)),
    ]);
    if (live) formfavCareer = live;
  } catch {
    refreshFormFavCareer(code, name);
  }
  return { sex: storedSexValue ?? formfavCareer?.sex ?? null, formfavCareer };
}
