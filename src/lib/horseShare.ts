/**
 * Public horse card for a shared link. Stable horses (owner_horses visible to every member),
 * published racing horses, and Virtual Stable race-data horses (formfav key `code|name`,
 * a virtual horse id, or a racing horse id).
 *
 * Private care notes, vet and billing records, locations, and owner contact stay off the card.
 * A race-data horse with no photo still returns the public fields. An unknown id is null.
 */
import { breedFor } from "./formFavLink";
import { getHorse, horseKey, INDEX_CODES, type IndexCode } from "./formFavIndex";
import { statsFromRaces, type RaceStatRow } from "./earningsRecord";
import { siteOrigin, PRODUCTION_SITE } from "./site";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import { searchUpcomingEntries1223On } from "./features";
import { ensureStayblzHorse } from "./searchUpcomingEntries";
import { visibleCommunityHorseId } from "./communityHorses";

const STATUS: Record<string, string> = {
  racing: "Racing",
  training: "Training",
  resting: "Resting",
  injured: "Injured",
  retired: "Retired",
  for_sale: "For sale",
  breeding: "Breeding",
};

const BREED: Record<string, string> = {
  thoroughbred: "Thoroughbred",
  tb: "Thoroughbred",
  quarter_horse: "Quarter Horse",
  qh: "Quarter Horse",
  harness: "Standardbred",
  standardbred: "Standardbred",
};

export const SHARE_NETWORKS = ["facebook", "instagram", "x", "tiktok", "threads", "linkedin", "whatsapp", "copy", "other"] as const;

export interface HorseCard {
  /** The id this request used: a uuid or a race-data key (`gallops|name`). */
  id: string;
  /** Stable key for the share counter, so a uuid and a race-data key of the same horse count together. */
  horseKey: string;
  source: "stable" | "racing" | "race_data";
  name: string;
  photoUrl: string | null;
  breed: string;
  sex: string;
  age: number | null;
  foalYear: number | null;
  color: string;
  status: string | null;
  sire: string;
  dam: string;
  damSire: string;
  /** Race data and published racing pages. Omitted from a stable horse (that trainer field is private). */
  trainer: string | null;
  starts: number | null;
  wins: number | null;
  /** Top-three finishes. Race data uses the 30-day window when the index has the horse, otherwise the race log. */
  top3: number | null;
  shows?: number | null;
  winRate?: number | null;
  inTheMoneyPct?: number | null;
  about?: string | null;
  earnings: number | null;
  recentRaces: number;
  /** `30-day` when the figures are the race-data window; `career` when they come from the saved log or racing results. */
  statsWindow: "30-day" | "career" | "none";
  formfavKey: string | null;
  formfavCode: string | null;
  /** Where a signed-in member should open this horse. */
  profilePath: string;
  sharedBy: { name: string } | null;
}

const blank = {
  photoUrl: null as string | null,
  breed: "",
  sex: "",
  age: null as number | null,
  foalYear: null as number | null,
  color: "",
  status: null as string | null,
  sire: "",
  dam: "",
  damSire: "",
  trainer: null as string | null,
  starts: 0,
  wins: 0,
  top3: 0,
  earnings: null as number | null,
  recentRaces: 0,
  statsWindow: "none" as const,
  formfavKey: null as string | null,
  formfavCode: null as string | null,
  profilePath: "",
};

export function ageFrom(year: unknown, now = new Date()): number | null {
  const y = typeof year === "number" ? year : Number(year);
  if (!Number.isInteger(y) || y < 1980 || y > 2100) return null;
  const age = now.getUTCFullYear() - y;
  return age >= 0 && age <= 40 ? age : null;
}

export function breedLabel(value: unknown, code?: string | null): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw) return BREED[raw.toLowerCase()] ?? raw;
  if (code === "harness") return breedFor(code);
  return "";
}

function statusLabel(value: unknown): string | null {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return STATUS[raw] ?? null;
}

function text(value: unknown, max = 80): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** `gallops|sea biscuit` or `harness|name`. Also accepts `code~name` with hyphens as spaces. */
export function parseRaceKey(raw: string): { code: IndexCode; name: string; key: string } | null {
  const decoded = decodeURIComponentSafe(raw).trim();
  const bar = decoded.match(/^(gallops|harness)\|(.+)$/i);
  const tilde = decoded.match(/^(gallops|harness)~(.+)$/i);
  const hit = bar ?? tilde;
  if (!hit) return null;
  const code = hit[1].toLowerCase() as IndexCode;
  if (!(INDEX_CODES as readonly string[]).includes(code)) return null;
  const name = (tilde ? hit[2].replace(/-/g, " ") : hit[2]).trim().replace(/\s+/g, " ");
  if (name.length < 1 || name.length > 100) return null;
  return { code, name, key: horseKey(name, code) };
}

function decodeURIComponentSafe(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function toB64Url(text: string) {
  return Buffer.from(text, "utf8").toString("base64url");
}

function fromB64Url(value: string): string | null {
  try {
    const pad = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
    return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64").toString("utf8");
  } catch {
    return null;
  }
}

type RaceToken = { code?: string; name?: string; breed?: string; trainer?: string; sire?: string; dam?: string; damSire?: string; starts?: number | null; wins?: number | null; places?: number | null; log?: number | null };
type ManualToken = { name?: string; breed?: string; trainer?: string; sire?: string; dam?: string };

function readToken<T>(value: string): T | null {
  const text = fromB64Url(value);
  if (!text || text.length > 2000) return null;
  try {
    const parsed = JSON.parse(text) as T;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Same id the website puts on /h/ for a race-data horse: ff_ plus base64url JSON. */
export function formfavShareId(input: { code: "gallops" | "harness"; name: string; breed?: string; trainer?: string; starts?: number | null; wins?: number | null; places?: number | null; log?: number | null }) {
  return `ff_${toB64Url(JSON.stringify({
    code: input.code,
    name: input.name.trim().slice(0, 80),
    breed: (input.breed ?? "").trim().slice(0, 40),
    trainer: (input.trainer ?? "").trim().slice(0, 80),
    starts: input.starts ?? null,
    wins: input.wins ?? null,
    places: input.places ?? null,
    log: input.log ?? null,
  }))}`;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function horseShareUrl(id: string, ref?: string | null, source?: string | null) {
  const url = new URL(`${PRODUCTION_SITE}/h/${encodeURIComponent(id)}`);
  if (ref && isUuid(ref)) url.searchParams.set("ref", ref);
  if (source && /^(facebook|instagram|x|tiktok|threads|linkedin|whatsapp|copy|other)$/.test(source)) url.searchParams.set("utm_source", source);
  url.searchParams.set("utm_medium", "referral");
  url.searchParams.set("utm_campaign", "horse_share");
  return url.toString();
}

async function sharedBy(ref: string | null | undefined): Promise<{ name: string } | null> {
  if (!isUuid(ref)) return null;
  const { data, error } = await supabase.from("accounts").select("first_name,last_name,status").eq("id", ref).maybeSingle();
  if (error || !data || data.status !== "active") return null;
  const name = `${data.first_name ?? ""} ${data.last_name ?? ""}`.replace(/\s+/g, " ").trim();
  return { name: name || "Stayblz member" };
}

async function membersVisible(horse: { visibility?: string; owner_id?: string }): Promise<boolean> {
  const visibility = horse.visibility ?? "inherit";
  if (visibility === "private" || visibility === "followers") return false;
  if (visibility === "members") return true;
  const { data } = await supabase.from("community_profiles").select("inventory_visibility").eq("user_id", horse.owner_id).maybeSingle();
  const level = data?.inventory_visibility ?? "members";
  return level === "members";
}

function photoUrl(id: string, coverId: string | null, kind: string | null): string | null {
  if (!coverId || kind === "video") return null;
  return `${siteOrigin()}/api/public/horses/${id}/photo`;
}

async function coverKind(coverId: string | null): Promise<string | null> {
  if (!coverId) return null;
  const { data } = await supabase.from("owner_horse_images").select("kind").eq("id", coverId).maybeSingle();
  return data?.kind ?? "photo";
}

async function stableStats(horseId: string, showEarnings: boolean) {
  const { data } = await supabase
    .from("owner_horse_records")
    .select("race_name,finish,earnings_cents,race_date")
    .eq("horse_id", horseId)
    .limit(500);
  const rows = (data ?? []) as RaceStatRow[];
  const stats = statsFromRaces(rows);
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const recent = rows.filter((row) => {
    const day = row.race_date ? String(row.race_date).slice(0, 10) : "";
    return day >= since && !/^(?:life[\s-]*time|career|total|overall)\s*earnings$|^earnings$/i.test(String(row.race_name ?? "").trim());
  }).length;
  return {
    starts: stats.starts,
    wins: stats.wins,
    top3: stats.wins + stats.places + stats.shows,
    earnings: showEarnings ? Math.round(stats.earnings_cents / 100) : null,
    recentRaces: recent,
    statsWindow: stats.starts ? ("career" as const) : ("none" as const),
  };
}

async function showEarnings(ownerId: string) {
  const { data } = await supabase.from("community_profiles").select("show_earnings").eq("user_id", ownerId).maybeSingle();
  return data?.show_earnings !== false;
}

async function stableCard(row: Record<string, unknown>, id: string, by: { name: string } | null): Promise<HorseCard | null> {
  if (!(await membersVisible(row as { visibility?: string; owner_id?: string }))) return null;
  const ownerId = String(row.owner_id ?? "");
  const { data: owner } = await supabase.from("accounts").select("status").eq("id", ownerId).maybeSingle();
  if (!owner || owner.status !== "active") return null;
  const kind = await coverKind((row.cover_image_id as string | null) ?? null);
  const stats = await stableStats(id, await showEarnings(ownerId));
  const year = row.foaled_year as number | null;
  return {
    ...blank,
    id,
    horseKey: `stable:${id}`,
    source: "stable",
    name: text(row.name),
    photoUrl: photoUrl(id, (row.cover_image_id as string | null) ?? null, kind),
    breed: breedLabel(row.breed),
    sex: text(row.sex, 20),
    age: ageFrom(year),
    foalYear: Number.isInteger(year) ? (year as number) : null,
    color: text(row.color, 40),
    status: statusLabel(row.status),
    sire: text(row.sire),
    dam: text(row.dam),
    damSire: text(row.dam_sire),
    trainer: null,
    ...stats,
    formfavKey: text(row.formfav_key, 120) || null,
    formfavCode: text(row.formfav_code, 20) || null,
    profilePath: `/community/horses/${id}?promptFollow=1`,
    sharedBy: by,
  };
}

async function racingPublic(id: string) {
  const { data, error } = await supabase.rpc("racing_horse_public", { p_id: id });
  if (error) return false;
  return data === true;
}

async function racingStats(id: string) {
  const { data: runners } = await supabase
    .from("racing_runners")
    .select("race_id,scratched,finish_position,earnings")
    .eq("horse_id", id)
    .limit(300);
  const rows = (runners ?? []) as { race_id: string; scratched: boolean; finish_position: number | null; earnings: number | null }[];
  if (!rows.length) return { starts: 0, wins: 0, top3: 0, earnings: null as number | null, recentRaces: 0, statsWindow: "none" as const };
  const raceIds = [...new Set(rows.map((row) => row.race_id))];
  const { data: races } = await supabase.from("racing_races").select("id,day_id,status").in("id", raceIds).limit(300);
  const raceRows = (races ?? []) as { id: string; day_id: string; status: string }[];
  const dayIds = [...new Set(raceRows.map((race) => race.day_id))];
  const { data: days } = dayIds.length
    ? await supabase.from("racing_days").select("id,status,published_at,race_date").in("id", dayIds).limit(300)
    : { data: [] };
  const publicDays = new Set(
    ((days ?? []) as { id: string; status: string; published_at: string | null }[])
      .filter((day) => day.status === "published" && day.published_at && Date.parse(day.published_at) <= Date.now())
      .map((day) => day.id),
  );
  const official = new Set(raceRows.filter((race) => race.status === "official" && publicDays.has(race.day_id)).map((race) => race.id));
  const ran = rows.filter((row) => !row.scratched && official.has(row.race_id) && row.finish_position);
  const earningsKnown = ran.filter((row) => typeof row.earnings === "number");
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const dayDate = new Map(((days ?? []) as { id: string; race_date: string }[]).map((day) => [day.id, String(day.race_date).slice(0, 10)]));
  const raceDay = new Map(raceRows.map((race) => [race.id, dayDate.get(race.day_id) ?? ""]));
  return {
    starts: ran.length,
    wins: ran.filter((row) => row.finish_position === 1).length,
    top3: ran.filter((row) => (row.finish_position ?? 99) <= 3).length,
    earnings: earningsKnown.length ? earningsKnown.reduce((sum, row) => sum + (row.earnings ?? 0), 0) : null,
    recentRaces: ran.filter((row) => (raceDay.get(row.race_id) ?? "") >= since).length,
    statsWindow: ran.length ? ("career" as const) : ("none" as const),
  };
}

async function racingCard(id: string, by: { name: string } | null): Promise<HorseCard | null> {
  if (!(await racingPublic(id))) return null;
  const { data, error } = await supabase.from("racing_horses").select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire").eq("id", id).maybeSingle();
  if (error || !data) return null;
  const stats = await racingStats(id);
  const year = data.foaled_year as number | null;
  return {
    ...blank,
    id,
    horseKey: `racing:${id}`,
    source: "racing",
    name: text(data.name, 40),
    photoUrl: null,
    breed: breedLabel(data.breed),
    sex: text(data.sex, 20),
    age: ageFrom(year),
    foalYear: Number.isInteger(year) ? year : null,
    color: text(data.color, 30),
    status: "Racing",
    sire: text(data.sire, 40),
    dam: text(data.dam, 40),
    damSire: text(data.dam_sire, 40),
    trainer: null,
    ...stats,
    profilePath: `/racing/horses/${id}?promptFollow=1`,
    sharedBy: by,
  };
}

async function raceLogStats(virtualIds: string[]) {
  if (!virtualIds.length) return { starts: 0, wins: 0, top3: 0, recentRaces: 0 };
  const { data } = await supabase
    .from("virtual_horse_entries")
    .select("finish,entry_date,kind,formfav_ref")
    .in("virtual_horse_id", virtualIds)
    .eq("kind", "race")
    .limit(500);
  const rows = ((data ?? []) as { finish: number | null; entry_date: string; formfav_ref: string | null }[]).filter((row) => row.formfav_ref);
  const ran = rows.filter((row) => row.finish);
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  return {
    starts: ran.length,
    wins: ran.filter((row) => row.finish === 1).length,
    top3: ran.filter((row) => (row.finish ?? 99) <= 3).length,
    recentRaces: ran.filter((row) => String(row.entry_date).slice(0, 10) >= since).length,
  };
}

async function raceDataCard(code: IndexCode, name: string, key: string, by: { name: string } | null, address: string, viewer?: string | null): Promise<HorseCard | null> {
  const live = getHorse(name, code);
  const { data: tracked } = await supabase
    .from("virtual_horses")
    .select("id,name,breed,sex,foaled_year,color,sire,dam,trainer,formfav_name,formfav_code")
    .eq("formfav_key", key)
    .limit(20);
  const rows = (tracked ?? []) as Record<string, unknown>[];
  if (!live && !rows.length) {
    const { data: owned } = await supabase
      .from("owner_horses")
      .select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,formfav_name")
      .eq("formfav_key", key)
      .limit(1);
    if (!owned?.length) return null;
  }
  const sample = rows[0];
  const indexStarts = live?.starts ?? 0;
  const useWindow = !!live && indexStarts > 0;
  // The race log only fills the card when the 30-day index has no starts, so skip that read otherwise.
  const log = useWindow
    ? { starts: 0, wins: 0, top3: 0, recentRaces: 0 }
    : await raceLogStats(rows.map((row) => String(row.id)));
  const year = (sample?.foaled_year as number | null) ?? null;
  const display = live?.name || text(sample?.formfav_name) || text(sample?.name) || name;
  const communityId = await visibleCommunityHorseId(viewer, code, display).catch(() => null);
  return {
    ...blank,
    id: address,
    horseKey: `race:${key}`.slice(0, 160),
    source: "race_data",
    name: display,
    photoUrl: null,
    breed: breedLabel(sample?.breed, code),
    sex: text(sample?.sex, 20),
    age: ageFrom(year),
    foalYear: Number.isInteger(year) ? year : null,
    color: text(sample?.color, 40),
    status: "Racing",
    sire: text(sample?.sire),
    dam: text(sample?.dam),
    damSire: "",
    trainer: text(live?.trainer) || text(sample?.trainer) || null,
    starts: useWindow ? indexStarts : log.starts,
    wins: useWindow ? (live?.wins ?? 0) : log.wins,
    top3: useWindow ? (live?.places ?? 0) : log.top3,
    earnings: null,
    recentRaces: useWindow ? indexStarts : log.recentRaces,
    statsWindow: useWindow ? "30-day" : log.starts ? "career" : "none",
    formfavKey: key,
    formfavCode: code,
    profilePath: communityId ? `/community/horses/${communityId}?promptFollow=1` : `/h/${encodeURIComponent(address)}?promptFollow=1`,
    sharedBy: by,
  };
}

async function virtualCard(id: string, by: { name: string } | null, viewer?: string | null): Promise<HorseCard | null> {
  const { data, error } = await supabase
    .from("virtual_horses")
    .select("id,source,name,breed,sex,foaled_year,color,sire,dam,trainer,community_horse_id,racing_horse_id,formfav_name,formfav_code,formfav_key")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  if (data.formfav_key && data.formfav_name && data.formfav_code) {
    const parsed = parseRaceKey(`${data.formfav_code}|${data.formfav_name}`);
    if (parsed) return raceDataCard(parsed.code, parsed.name, String(data.formfav_key), by, id, viewer);
  }
  if (isUuid(data.racing_horse_id)) {
    const racing = await racingCard(data.racing_horse_id, by);
    if (racing) return { ...racing, id };
  }
  if (isUuid(data.community_horse_id)) {
    const { data: horse } = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,visibility,cover_image_id,formfav_key,formfav_code")
      .eq("id", data.community_horse_id)
      .maybeSingle();
    if (horse && (await membersVisible(horse))) {
      const card = await stableCard(horse, horse.id, by);
      if (card) return { ...card, id };
    }
  }
  // A hand-typed Virtual Stable horse, or a private source horse the member already copied.
  // The copy's name and pedigree are what they are sharing. Notes, location and owner contact stay off.
  const year = data.foaled_year as number | null;
  const log = await raceLogStats([id]);
  return {
    ...blank,
    id,
    horseKey: `virtual:${id}`,
    source: data.source === "formfav" || data.formfav_key ? "race_data" : data.racing_horse_id ? "racing" : "stable",
    name: text(data.name),
    breed: breedLabel(data.breed, data.formfav_code),
    sex: text(data.sex, 20),
    age: ageFrom(year),
    foalYear: Number.isInteger(year) ? year : null,
    color: text(data.color, 40),
    status: data.formfav_key || data.racing_horse_id ? "Racing" : null,
    sire: text(data.sire),
    dam: text(data.dam),
    trainer: data.formfav_key ? text(data.trainer) || null : null,
    starts: log.starts,
    wins: log.wins,
    top3: log.top3,
    recentRaces: log.recentRaces,
    statsWindow: log.starts ? "career" : "none",
    formfavKey: text(data.formfav_key, 120) || null,
    formfavCode: text(data.formfav_code, 20) || null,
    profilePath: data.racing_horse_id && isUuid(data.racing_horse_id)
      ? `/racing/horses/${data.racing_horse_id}?promptFollow=1`
      : `/h/${encodeURIComponent(id)}?promptFollow=1`,
    sharedBy: by,
  };
}

function tokenCard(address: string, body: RaceToken, by: { name: string } | null, code: IndexCode, key: string, communityId?: string | null): HorseCard {
  const starts = numOrNull(body.starts);
  const wins = numOrNull(body.wins);
  const places = numOrNull(body.places);
  const log = numOrNull(body.log);
  return {
    ...blank,
    id: address,
    horseKey: `race:${key}`.slice(0, 160),
    source: "race_data",
    name: text(body.name) || key.split("|")[1] || "Horse",
    breed: breedLabel(body.breed, code),
    status: "Racing",
    trainer: text(body.trainer) || null,
    starts: starts ?? 0,
    wins: wins ?? 0,
    top3: places ?? 0,
    recentRaces: log ?? starts ?? 0,
    statsWindow: starts ? "30-day" : "none",
    formfavKey: key,
    formfavCode: code,
    profilePath: communityId ? `/community/horses/${communityId}?promptFollow=1` : `/h/${encodeURIComponent(address)}?promptFollow=1`,
    sharedBy: by,
  };
}

/** A race-data horse by FormFav code and name. A real card when Stayblz has the horse; otherwise the name and code only. */
export async function publicRaceByName(code: string, name: string, ref?: string | null, viewer?: string | null): Promise<HorseCard | null> {
  const parsed = parseRaceKey(`${code}|${name}`);
  if (!parsed) return null;
  if (searchUpcomingEntries1223On()) {
    void ensureStayblzHorse({ horseName: parsed.name, code: parsed.code, source: "horse_page" }).catch(() => undefined);
  }
  const by = await sharedBy(ref);
  const found = await raceDataCard(parsed.code, parsed.name, parsed.key, by, formfavShareId({ code: parsed.code, name: name.trim() }), viewer);
  if (found) return { ...found, name: name.trim() || found.name };
  const communityId = await visibleCommunityHorseId(viewer, parsed.code, name.trim()).catch(() => null);
  return tokenCard(formfavShareId({ code: parsed.code, name: name.trim() }), { code: parsed.code, name: name.trim() }, by, parsed.code, parsed.key, communityId);
}

export type PublicHorseTokenFacts = { breed: string | null; sire: string | null; dam: string | null; damSire: string | null };

/** Pedigree and breed the website put in an ff_ link. Only used to fill a field that stored data left empty. */
export function publicHorseTokenFacts(id: string): PublicHorseTokenFacts | null {
  const raw = decodeURIComponentSafe(id).trim();
  if (!raw.startsWith("ff_")) return null;
  const body = readToken<RaceToken>(raw.slice(3));
  if (!body) return null;
  const facts = {
    breed: text(body.breed, 40) || null,
    sire: text(body.sire, 80) || null,
    dam: text(body.dam, 80) || null,
    damSire: text(body.damSire, 80) || null,
  };
  return facts.breed || facts.sire || facts.dam || facts.damSire ? facts : null;
}

/** The horse name on a public profile id, when the id itself carries one. */
export function publicHorseName(id: string): string | null {
  const raw = decodeURIComponentSafe(id).trim();
  if (raw.startsWith("ff_")) return text(readToken<RaceToken>(raw.slice(3))?.name, 100) || null;
  if (raw.startsWith("mn_")) return text(readToken<ManualToken>(raw.slice(3))?.name) || null;
  return parseRaceKey(raw)?.name ?? null;
}

/** Race-data code and name from a public id, when the id itself carries them. */
export function publicHorseRaceRef(id: string): { code: "gallops" | "harness"; name: string } | null {
  const raw = decodeURIComponentSafe(id).trim();
  if (raw.startsWith("ff_")) {
    const body = readToken<RaceToken>(raw.slice(3));
    const name = text(body?.name, 100);
    if (!body || !name) return null;
    return { code: body.code === "harness" ? "harness" : "gallops", name };
  }
  const race = parseRaceKey(raw);
  return race ? { code: race.code, name: race.name } : null;
}

/** The public card, or null when this id is not a horse Stayblz can show. */
export async function publicHorse(id: string, ref?: string | null, viewer?: string | null): Promise<HorseCard | null> {
  const by = await sharedBy(ref);
  const raw = decodeURIComponentSafe(id).trim();
  if (raw.startsWith("ff_")) {
    const body = readToken<RaceToken>(raw.slice(3));
    const name = text(body?.name, 100);
    if (!body || !name) return null;
    const code: IndexCode = body.code === "harness" ? "harness" : "gallops";
    const key = horseKey(name, code);
    const found = await raceDataCard(code, name, key, by, raw, viewer);
    if (found) return found;
    const communityId = await visibleCommunityHorseId(viewer, code, name).catch(() => null);
    return tokenCard(raw, { ...body, name }, by, code, key, communityId);
  }
  if (raw.startsWith("mn_")) {
    const body = readToken<ManualToken>(raw.slice(3));
    const name = text(body?.name);
    if (!body || !name) return null;
    return {
      ...blank,
      id: raw,
      horseKey: `manual:${name.toLowerCase()}`.slice(0, 160),
      source: "stable",
      name,
      breed: breedLabel(body.breed),
      sire: text(body.sire),
      dam: text(body.dam),
      trainer: text(body.trainer) || null,
      profilePath: `/h/${encodeURIComponent(raw)}?promptFollow=1`,
      sharedBy: by,
    };
  }
  const race = parseRaceKey(raw);
  if (race) {
    const found = await raceDataCard(race.code, race.name, race.key, by, race.key, viewer);
    if (found) return found;
    const communityId = await visibleCommunityHorseId(viewer, race.code, race.name).catch(() => null);
    return tokenCard(formfavShareId({ code: race.code, name: race.name }), { code: race.code, name: race.name }, by, race.code, race.key, communityId);
  }
  if (!isUuid(id)) return null;
  const { data: stable } = await supabase
    .from("owner_horses")
    .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,visibility,cover_image_id,formfav_key,formfav_code")
    .eq("id", id)
    .maybeSingle();
  if (stable) {
    const card = await stableCard(stable, id, by);
    if (card) return card;
    // A private stable horse is not public under its own id. A Virtual Stable copy uses the virtual id.
    return null;
  }
  const racing = await racingCard(id, by);
  if (racing) return racing;
  return virtualCard(id, by, viewer);
}

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function horseCardDescription(card: HorseCard) {
  const bits = [card.breed, card.status, card.sex].filter(Boolean);
  const parents = [card.sire ? `by ${card.sire}` : "", card.dam ? `out of ${card.dam}` : ""].filter(Boolean).join(", ");
  if (parents) bits.push(parents);
  if (card.trainer) bits.push(`trainer ${card.trainer}`);
  if (card.starts) {
    const window = card.statsWindow === "30-day" ? " in the last 30 days" : "";
    bits.push(`${card.starts} start${card.starts === 1 ? "" : "s"}, ${card.wins ?? 0} win${card.wins === 1 ? "" : "s"}, ${card.top3 ?? 0} top 3${window}`);
  }
  if (card.earnings !== null && card.earnings > 0) bits.push(`$${(card.earnings).toLocaleString("en-US")} earnings`);
  bits.push("Stayblz");
  return bits.join(" · ").slice(0, 300);
}

export function horseCardHtml(card: HorseCard, pageUrl: string) {
  const title = `${card.name} on Stayblz`;
  const description = horseCardDescription(card);
  const image = card.photoUrl ?? `${siteOrigin()}/api/public/brand.png`;
  const open = card.profilePath.startsWith("http") ? card.profilePath : `${PRODUCTION_SITE}${card.profilePath || pageUrl}`;
  const e = escapeHtml;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${e(title)}</title>
<meta name="description" content="${e(description)}">
<meta property="og:title" content="${e(card.name)}">
<meta property="og:description" content="${e(description)}">
<meta property="og:image" content="${e(image)}">
<meta property="og:url" content="${e(pageUrl)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Stayblz">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${e(card.name)}">
<meta name="twitter:description" content="${e(description)}">
<meta name="twitter:image" content="${e(image)}">
<meta http-equiv="refresh" content="0;url=${e(open)}">
</head>
<body>
<p><a href="${e(open)}">${e(card.name)}</a> on Stayblz</p>
</body>
</html>`;
}
