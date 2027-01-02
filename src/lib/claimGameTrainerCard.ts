/**
 * Claim Game trainer cards and inline trainer metadata.
 * Stats come from stored finishes only. Stayblz matches use public profile
 * fields. Nothing here calls FormFav or any other live racing site.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { utahToday } from "./appTime";
import { canonicalTrack, shownTrackName } from "./trackNames";
import { parseTrainerName, trainerNamesCompatible } from "./trainerNameMerge";
import { memberProfilePath } from "./clientInvites";
import { formfavShareId } from "./horseShare";
import { PRODUCTION_SITE } from "./site";
import { addDays, loadPicksBoard, type BoardEntry } from "./claimGame";
import { runAsBackground } from "./dbGate";

type Row = Record<string, unknown>;

export type TrainerStatBlock = {
  starts: number;
  wins: number;
  places: number;
  winPct: number | null;
  itmPct: number | null;
  claimingStarts: number;
  claimingWins: number;
  classDropStarts: number;
};

export type StayblzTrainerMatch = {
  matched: boolean;
  userId: string | null;
  profileId: string | null;
  displayName: string | null;
  handle: null;
  profilePath: string | null;
  messagePath: string | null;
  chatStartPath: string | null;
  canMessage: boolean;
};

export type TrainerInlineMeta = {
  trainerTrackStats: TrainerStatBlock | null;
  trainerStayblzMatched: boolean;
  trainerStayblz: StayblzTrainerMatch | null;
};

export type TrainerPoolHorse = {
  id: string;
  horseKey: string;
  horseName: string;
  track: string | null;
  raceNumber: number | null;
  raceDate: string;
  claimingPrice: number | null;
  horseLink: string | null;
  profilePath: string | null;
};

export type TrainerCardPayload = {
  trainer: string;
  requestedTrainer: string;
  track: string | null;
  matchedTrack: string | null;
  trackStats: TrainerStatBlock;
  overallStats: TrainerStatBlock;
  poolHorses: TrainerPoolHorse[];
  stayblz: StayblzTrainerMatch;
  updatedAt: string;
};

type Finish = {
  key: string;
  trainer: string;
  track: string | null;
  slug: string | null;
  position: number;
  claiming: boolean;
  classDrop: boolean;
};

type AccountRow = {
  id: string;
  first_name: string;
  last_name: string;
  racing_role: string;
  community_roles: string[] | null;
  status: string;
};

const PAGE = 1000;
const CACHE_MS = 60_000;
const CLASS_DROP = new Set(["allowance", "starter", "stakes", "handicap"]);
const CLAIMING_TYPES = new Set(["claiming", "maiden_claiming", "optional_claiming"]);

const finishCache = new Map<string, { at: number; finishes: Finish[] }>();
let accountCache: { at: number; rows: AccountRow[] } | null = null;

export function forgetClaimTrainerCache() {
  finishCache.clear();
  accountCache = null;
}

export function emptyTrainerStats(): TrainerStatBlock {
  return {
    starts: 0,
    wins: 0,
    places: 0,
    winPct: null,
    itmPct: null,
    claimingStarts: 0,
    claimingWins: 0,
    classDropStarts: 0,
  };
}

export function unmatchedStayblz(): StayblzTrainerMatch {
  return {
    matched: false,
    userId: null,
    profileId: null,
    displayName: null,
    handle: null,
    profilePath: null,
    messagePath: null,
    chatStartPath: null,
    canMessage: false,
  };
}

function text(value: unknown, max = 160) {
  const line = String(value ?? "").replace(/\s+/g, " ").trim();
  return line ? line.slice(0, max) : "";
}

function pct(part: number, whole: number) {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

function trainerLabel(value: unknown) {
  const name = text(value, 160);
  return name.length >= 2 ? name : "";
}

function foldTrack(value: string | null | undefined) {
  return canonicalTrack(value)?.key ?? text(value, 120).toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

export function tracksMatchTrainer(left: string | null | undefined, right: string | null | undefined) {
  const a = foldTrack(left);
  const b = foldTrack(right);
  return !!a && !!b && a === b;
}

export function trainersMatch(left: string, right: string) {
  const a = trainerLabel(left);
  const b = trainerLabel(right);
  if (!a || !b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;
  const parsedLeft = parseTrainerName(a);
  const parsedRight = parseTrainerName(b);
  if (!trainerNamesCompatible(parsedLeft, parsedRight)) return false;
  const leftFirst = parsedLeft.given[0] ?? "";
  const rightFirst = parsedRight.given[0] ?? "";
  if (leftFirst.length > 1 && rightFirst.length > 1 && leftFirst !== rightFirst) return false;
  return true;
}

function cacheKey(name: string) {
  return trainerLabel(name).toLowerCase();
}

function surnameNeedle(name: string) {
  const parsed = parseTrainerName(name);
  const surname = parsed.surname[parsed.surname.length - 1] ?? "";
  if (surname.length >= 2) return surname.replace(/[%_,]/g, "");
  const fallback = trainerLabel(name).replace(/[%_,]/g, "");
  return fallback.length >= 2 ? fallback : "";
}

function statsFrom(finishes: Finish[]): TrainerStatBlock {
  if (!finishes.length) return emptyTrainerStats();
  const wins = finishes.filter((row) => row.position === 1).length;
  const places = finishes.filter((row) => row.position >= 1 && row.position <= 3).length;
  const claiming = finishes.filter((row) => row.claiming);
  return {
    starts: finishes.length,
    wins,
    places,
    winPct: pct(wins, finishes.length),
    itmPct: pct(places, finishes.length),
    claimingStarts: claiming.length,
    claimingWins: claiming.filter((row) => row.position === 1).length,
    classDropStarts: finishes.filter((row) => row.classDrop).length,
  };
}

function trackFinishes(finishes: Finish[], track: string | null) {
  if (!track) return [];
  return finishes.filter((row) => tracksMatchTrainer(row.track, track) || tracksMatchTrainer(row.slug, track));
}

async function pageRows(
  label: string,
  run: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>,
) {
  const out: Row[] = [];
  try {
    for (let from = 0; from < 20_000; from += PAGE) {
      const result = await run(from, from + PAGE - 1);
      if (result.error) {
        if (!schemaMissing(result.error)) warnOnce(label, `[claim-game] ${label} could not be read.`);
        return out;
      }
      const rows = result.data ?? [];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
  } catch {
    warnOnce(label, `[claim-game] ${label} could not be read.`);
  }
  return out;
}

function applyNeedles<T extends { or: (value: string) => T; ilike: (column: string, value: string) => T }>(
  query: T,
  column: string,
  needles: string[],
) {
  if (needles.length === 1) return query.ilike(column, `%${needles[0]}%`);
  return query.or(needles.map((needle) => `${column}.ilike.%${needle}%`).join(","));
}

function uniqueNeedles(names: string[]) {
  return [...new Set(names.map(surnameNeedle).filter((needle) => needle.length >= 2))];
}

function addFinish(into: Map<string, Finish>, finish: Finish) {
  if (!into.has(finish.key)) into.set(finish.key, finish);
}

function finishKey(date: string, track: string | null, slug: string | null, race: unknown, horse: string) {
  return `${date}|${foldTrack(track) || foldTrack(slug)}|${race ?? ""}|${horse.toLowerCase()}`;
}

async function cardsByRace(rows: Row[]) {
  const slugs = [...new Set(rows.map((row) => text(row.slug, 100)).filter(Boolean))];
  const cards = new Map<string, Row>();
  for (let i = 0; i < slugs.length; i += 50) {
    const chunk = slugs.slice(i, i + 50);
    const found = await pageRows("claim-trainer-cards", (from, to) =>
      supabase.from("formfav_cards").select("code,race_date,slug,race_number,track,race_class,claiming").in("slug", chunk).order("id").range(from, to),
    );
    for (const card of found) {
      cards.set(`${card.code}|${String(card.race_date).slice(0, 10)}|${card.slug}|${card.race_number}`, card);
    }
  }
  return cards;
}

function claimingFromCard(card: Row | undefined, claim: unknown) {
  const amount = Number(claim);
  if (Number.isFinite(amount) && amount > 0) return true;
  const blob = `${card?.claiming ?? ""} ${card?.race_class ?? ""}`;
  return /\bclaim/i.test(blob);
}

function classDropFrom(raceType: unknown, raceClass: unknown) {
  const type = text(raceType, 40).toLowerCase();
  if (CLASS_DROP.has(type)) return true;
  return /\b(allowance|starter|stakes|handicap)\b/i.test(text(raceClass, 120));
}

async function finishesFromEntries(names: string[], into: Map<string, Finish[]>) {
  const needles = uniqueNeedles(names);
  if (!needles.length) return;
  const rows: Row[] = [];
  for (let i = 0; i < needles.length; i += 12) {
    const chunk = needles.slice(i, i + 12);
    const found = await pageRows("claim-trainer-entries", (from, to) =>
      applyNeedles(
        supabase
          .from("formfav_entries")
          .select("code,race_date,slug,race_number,horse_name,trainer_name,scratched,position,claim"),
        "trainer_name",
        chunk,
      )
        .order("id")
        .range(from, to),
    );
    rows.push(...found);
  }
  const cards = await cardsByRace(rows);
  for (const row of rows) {
    if (row.scratched === true) continue;
    const position = Number(row.position);
    const trainer = trainerLabel(row.trainer_name);
    const horse = text(row.horse_name, 120);
    const date = String(row.race_date ?? "").slice(0, 10);
    if (!trainer || !horse || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(position) || position < 1) continue;
    const card = cards.get(`${row.code}|${date}|${row.slug}|${row.race_number}`);
    const track = text(card?.track, 120) || text(row.slug, 100) || null;
    const finish: Finish = {
      key: finishKey(date, track, text(row.slug, 100) || null, row.race_number, horse),
      trainer,
      track,
      slug: text(row.slug, 100) || null,
      position,
      claiming: claimingFromCard(card, row.claim),
      classDrop: classDropFrom(null, card?.race_class),
    };
    for (const name of names) {
      if (!trainersMatch(name, trainer)) continue;
      const list = into.get(cacheKey(name)) ?? [];
      const seen = new Map(list.map((item) => [item.key, item]));
      addFinish(seen, finish);
      into.set(cacheKey(name), [...seen.values()]);
    }
  }
}

async function finishesFromHistory(names: string[], into: Map<string, Finish[]>) {
  const needles = uniqueNeedles(names);
  if (!needles.length) return;
  const people: Row[] = [];
  for (let i = 0; i < needles.length; i += 12) {
    const chunk = needles.slice(i, i + 12);
    const found = await pageRows("claim-trainer-people", (from, to) =>
      applyNeedles(supabase.from("formfav_people").select("id,kind,name").eq("kind", "trainer"), "name", chunk).order("id").range(from, to),
    );
    people.push(...found);
  }
  const matched = people.filter((row) => names.some((name) => trainersMatch(name, trainerLabel(row.name))));
  const ids = [...new Set(matched.map((row) => row.id).filter((id) => id != null))];
  if (!ids.length) return;
  const starts: Row[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const found = await pageRows("claim-trainer-starts", (from, to) =>
      supabase.from("formfav_starts").select("race_id,horse_id,position,trainer_id,claiming_price").in("trainer_id", chunk).order("race_id").range(from, to),
    );
    starts.push(...found);
  }
  if (!starts.length) return;
  const raceIds = [...new Set(starts.map((row) => row.race_id).filter((id) => id != null))];
  const horseIds = [...new Set(starts.map((row) => row.horse_id).filter((id) => id != null))];
  const races = new Map<string, Row>();
  const horses = new Map<string, Row>();
  for (let i = 0; i < raceIds.length; i += 50) {
    const found = await pageRows("claim-trainer-races", (from, to) =>
      supabase.from("formfav_races").select("id,race_date,slug,track,race_number,race_class,claiming_price").in("id", raceIds.slice(i, i + 50)).order("id").range(from, to),
    );
    for (const race of found) races.set(String(race.id), race);
  }
  for (let i = 0; i < horseIds.length; i += 50) {
    const found = await pageRows("claim-trainer-horses", (from, to) =>
      supabase.from("formfav_horses").select("id,horse_name").in("id", horseIds.slice(i, i + 50)).order("id").range(from, to),
    );
    for (const horse of found) horses.set(String(horse.id), horse);
  }
  const nameById = new Map(matched.map((row) => [String(row.id), trainerLabel(row.name)]));
  for (const row of starts) {
    const position = Number(row.position);
    const trainer = nameById.get(String(row.trainer_id ?? ""));
    const race = races.get(String(row.race_id ?? ""));
    const horse = text(horses.get(String(row.horse_id ?? ""))?.horse_name, 120);
    const date = String(race?.race_date ?? "").slice(0, 10);
    if (!trainer || !horse || !race || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(position) || position < 1) continue;
    const track = text(race.track, 120) || text(race.slug, 100) || null;
    const claimingPrice = Number(row.claiming_price ?? race.claiming_price);
    const finish: Finish = {
      key: finishKey(date, track, text(race.slug, 100) || null, race.race_number, horse),
      trainer,
      track,
      slug: text(race.slug, 100) || null,
      position,
      claiming: (Number.isFinite(claimingPrice) && claimingPrice > 0) || /\bclaim/i.test(text(race.race_class, 120)),
      classDrop: classDropFrom(null, race.race_class),
    };
    for (const name of names) {
      if (!trainersMatch(name, trainer)) continue;
      const list = into.get(cacheKey(name)) ?? [];
      const seen = new Map(list.map((item) => [item.key, item]));
      addFinish(seen, finish);
      into.set(cacheKey(name), [...seen.values()]);
    }
  }
}

async function finishesFromRacing(names: string[], into: Map<string, Finish[]>) {
  const needles = uniqueNeedles(names);
  if (!needles.length) return;
  const people: Row[] = [];
  for (let i = 0; i < needles.length; i += 12) {
    const chunk = needles.slice(i, i + 12);
    const found = await pageRows("claim-trainer-racing-people", (from, to) =>
      applyNeedles(supabase.from("racing_people").select("id,kind,name").eq("kind", "trainer"), "name", chunk).order("id").range(from, to),
    );
    people.push(...found);
  }
  const matched = people.filter((row) => names.some((name) => trainersMatch(name, trainerLabel(row.name))));
  const ids = [...new Set(matched.map((row) => String(row.id)).filter(Boolean))];
  if (!ids.length) return;
  const runners: Row[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const found = await pageRows("claim-trainer-racing-runners", (from, to) =>
      supabase.from("racing_runners").select("race_id,horse_id,trainer_id,finish_position,scratched,claiming_price").in("trainer_id", ids.slice(i, i + 50)).order("id").range(from, to),
    );
    runners.push(...found);
  }
  if (!runners.length) return;
  const raceIds = [...new Set(runners.map((row) => String(row.race_id)).filter(Boolean))];
  const horseIds = [...new Set(runners.map((row) => String(row.horse_id)).filter(Boolean))];
  const races = new Map<string, Row>();
  for (let i = 0; i < raceIds.length; i += 50) {
    const found = await pageRows("claim-trainer-racing-races", (from, to) =>
      supabase.from("racing_races").select("id,day_id,race_number,race_type,claiming_price,status").in("id", raceIds.slice(i, i + 50)).order("id").range(from, to),
    );
    for (const race of found) races.set(String(race.id), race);
  }
  const dayIds = [...new Set([...races.values()].map((row) => String(row.day_id)).filter(Boolean))];
  const days = new Map<string, Row>();
  for (let i = 0; i < dayIds.length; i += 50) {
    const found = await pageRows("claim-trainer-racing-days", (from, to) =>
      supabase.from("racing_days").select("id,track_id,race_date,status").in("id", dayIds.slice(i, i + 50)).eq("status", "published").order("id").range(from, to),
    );
    for (const day of found) days.set(String(day.id), day);
  }
  const trackIds = [...new Set([...days.values()].map((row) => String(row.track_id)).filter(Boolean))];
  const tracks = new Map<string, Row>();
  for (let i = 0; i < trackIds.length; i += 50) {
    const found = await pageRows("claim-trainer-racing-tracks", (from, to) =>
      supabase.from("racing_tracks").select("id,name,code").in("id", trackIds.slice(i, i + 50)).order("id").range(from, to),
    );
    for (const track of found) tracks.set(String(track.id), track);
  }
  const horses = new Map<string, Row>();
  for (let i = 0; i < horseIds.length; i += 50) {
    const found = await pageRows("claim-trainer-racing-horses", (from, to) =>
      supabase.from("racing_horses").select("id,name").in("id", horseIds.slice(i, i + 50)).order("id").range(from, to),
    );
    for (const horse of found) horses.set(String(horse.id), horse);
  }
  const nameById = new Map(matched.map((row) => [String(row.id), trainerLabel(row.name)]));
  for (const row of runners) {
    if (row.scratched === true) continue;
    const position = Number(row.finish_position);
    const trainer = nameById.get(String(row.trainer_id ?? ""));
    const race = races.get(String(row.race_id ?? ""));
    const day = race ? days.get(String(race.day_id ?? "")) : null;
    const horse = text(horses.get(String(row.horse_id ?? ""))?.name, 120);
    const date = String(day?.race_date ?? "").slice(0, 10);
    if (!trainer || !race || !day || !horse || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(position) || position < 1) continue;
    if (race.status && race.status !== "official") continue;
    const trackRow = tracks.get(String(day.track_id ?? ""));
    const track = text(trackRow?.name, 120) || text(trackRow?.code, 12) || null;
    const claimingPrice = Number(row.claiming_price ?? race.claiming_price);
    const raceType = text(race.race_type, 40).toLowerCase();
    const finish: Finish = {
      key: finishKey(date, track, text(trackRow?.code, 12) || null, race.race_number, horse),
      trainer,
      track,
      slug: text(trackRow?.code, 12) || null,
      position,
      claiming: (Number.isFinite(claimingPrice) && claimingPrice > 0) || CLAIMING_TYPES.has(raceType),
      classDrop: CLASS_DROP.has(raceType),
    };
    for (const name of names) {
      if (!trainersMatch(name, trainer)) continue;
      const list = into.get(cacheKey(name)) ?? [];
      const seen = new Map(list.map((item) => [item.key, item]));
      addFinish(seen, finish);
      into.set(cacheKey(name), [...seen.values()]);
    }
  }
}

export async function loadTrainerFinishes(names: string[]) {
  const wanted = [...new Set(names.map(trainerLabel).filter(Boolean))];
  const into = new Map<string, Finish[]>();
  const missing: string[] = [];
  const now = Date.now();
  for (const name of wanted) {
    const key = cacheKey(name);
    const cached = finishCache.get(key);
    if (cached && now - cached.at <= CACHE_MS) into.set(key, cached.finishes);
    else missing.push(name);
  }
  if (missing.length) {
    const fresh = new Map<string, Finish[]>();
    for (const name of missing) fresh.set(cacheKey(name), []);
    await Promise.all([
      finishesFromEntries(missing, fresh),
      finishesFromHistory(missing, fresh),
      finishesFromRacing(missing, fresh),
    ]);
    for (const name of missing) {
      const key = cacheKey(name);
      const finishes = fresh.get(key) ?? [];
      finishCache.set(key, { at: Date.now(), finishes });
      into.set(key, finishes);
    }
  }
  return into;
}

function trainerAccount(row: AccountRow) {
  if (row.racing_role === "trainer" || row.racing_role === "assistant_trainer") return true;
  const roles = Array.isArray(row.community_roles) ? row.community_roles : [];
  return roles.includes("trainer") || roles.includes("assistant_trainer");
}

function accountName(row: AccountRow) {
  return `${row.first_name ?? ""} ${row.last_name ?? ""}`.replace(/\s+/g, " ").trim();
}

async function loadStayblzAccounts() {
  if (accountCache && Date.now() - accountCache.at <= CACHE_MS) return accountCache.rows;
  const rows = await pageRows("claim-trainer-accounts", (from, to) =>
    supabase
      .from("accounts")
      .select("id,first_name,last_name,racing_role,community_roles,status")
      .eq("status", "active")
      .order("id")
      .range(from, to),
  );
  const accounts = rows.flatMap((row) => {
    const id = text(row.id, 40);
    if (!id) return [];
    return [{
      id,
      first_name: text(row.first_name, 60),
      last_name: text(row.last_name, 60),
      racing_role: text(row.racing_role, 40),
      community_roles: Array.isArray(row.community_roles) ? row.community_roles.map((role) => String(role)) : [],
      status: text(row.status, 20),
    }];
  });
  accountCache = { at: Date.now(), rows: accounts };
  return accounts;
}

function matchFromAccount(row: AccountRow): StayblzTrainerMatch {
  const displayName = accountName(row) || "Stayblz member";
  const profilePath = memberProfilePath(row.id);
  return {
    matched: true,
    userId: row.id,
    profileId: row.id,
    displayName,
    handle: null,
    profilePath,
    messagePath: profilePath,
    chatStartPath: `/api/messages/people/${row.id}/chat`,
    canMessage: true,
  };
}

export async function matchStayblzTrainer(name: string): Promise<StayblzTrainerMatch> {
  const matches = await matchStayblzTrainers([name]);
  return matches.get(cacheKey(name)) ?? unmatchedStayblz();
}

export async function matchStayblzTrainers(names: string[]) {
  const wanted = [...new Set(names.map(trainerLabel).filter(Boolean))];
  const out = new Map<string, StayblzTrainerMatch>();
  for (const name of wanted) out.set(cacheKey(name), unmatchedStayblz());
  if (!wanted.length) return out;
  const accounts = await loadStayblzAccounts();
  for (const name of wanted) {
    const trainerHits = accounts.filter((row) => trainerAccount(row) && trainersMatch(name, accountName(row)));
    const hits = trainerHits.length ? trainerHits : accounts.filter((row) => trainersMatch(name, accountName(row)));
    const unique = [...new Map(hits.map((row) => [row.id, row])).values()];
    if (unique.length === 1) out.set(cacheKey(name), matchFromAccount(unique[0]!));
  }
  return out;
}

function horseLink(entry: BoardEntry) {
  if (entry.stayblzProfileUrl && /^https:\/\//i.test(entry.stayblzProfileUrl)) {
    try {
      const url = new URL(entry.stayblzProfileUrl);
      return { horseLink: url.toString(), profilePath: `${url.pathname}${url.search}` };
    } catch {
      // Fall through to the race-data horse id.
    }
  }
  const code = entry.formfavCode === "harness" ? "harness" : "gallops";
  const id = formfavShareId({ code, name: entry.horseName, trainer: entry.trainer ?? undefined });
  const profilePath = `/h/${encodeURIComponent(id)}`;
  return { horseLink: `${PRODUCTION_SITE}${profilePath}`, profilePath };
}

function poolHorse(entry: BoardEntry): TrainerPoolHorse {
  const links = horseLink(entry);
  return {
    id: entry.horseKey,
    horseKey: entry.horseKey,
    horseName: entry.horseName,
    track: shownTrackName(entry.trackName, entry.trackSlug) ?? entry.trackName,
    raceNumber: entry.raceNumber,
    raceDate: entry.raceDate,
    claimingPrice: entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : null,
    horseLink: links.horseLink,
    profilePath: links.profilePath,
  };
}

function claimingPrice(entry: BoardEntry) {
  if (entry.claimingPrice != null && entry.claimingPrice > 0) return entry.claimingPrice;
  const fromValue = entry.value?.race.claimingPrice;
  return fromValue != null && fromValue > 0 ? fromValue : null;
}

export async function loadTrainerPoolHorses(userId: string, trainer: string) {
  const board = await loadPicksBoard(userId);
  const today = board.today || utahToday();
  const weekEnd = addDays(today, 6);
  const fallbackEnd = addDays(today, 13);
  const claiming = board.entries.filter((entry) => claimingPrice(entry) != null && entry.raceDate >= today);
  const week = claiming.filter((entry) => entry.raceDate <= weekEnd);
  const pool = week.length ? week : claiming.filter((entry) => entry.raceDate <= fallbackEnd);
  return pool
    .filter((entry) => entry.trainer && trainersMatch(trainer, entry.trainer))
    .sort((a, b) => a.raceDate.localeCompare(b.raceDate) || String(a.trackName).localeCompare(String(b.trackName)) || (a.raceNumber ?? 0) - (b.raceNumber ?? 0) || a.horseName.localeCompare(b.horseName))
    .map(poolHorse);
}

export async function loadTrainerCard(userId: string, trainer: string, track: string): Promise<TrainerCardPayload> {
  const requestedTrainer = trainerLabel(trainer);
  const requestedTrack = text(track, 120) || null;
  const matchedTrack = requestedTrack ? (shownTrackName(requestedTrack) ?? requestedTrack) : null;
  const finishes = (await loadTrainerFinishes([requestedTrainer])).get(cacheKey(requestedTrainer)) ?? [];
  const display = finishes[0]?.trainer && trainersMatch(requestedTrainer, finishes[0].trainer) ? finishes[0].trainer : requestedTrainer;
  const [stayblz, poolHorses] = await Promise.all([
    matchStayblzTrainer(requestedTrainer),
    loadTrainerPoolHorses(userId, requestedTrainer),
  ]);
  return {
    trainer: display,
    requestedTrainer,
    track: requestedTrack,
    matchedTrack,
    trackStats: statsFrom(trackFinishes(finishes, matchedTrack ?? requestedTrack)),
    overallStats: statsFrom(finishes),
    poolHorses,
    stayblz,
    updatedAt: new Date().toISOString(),
  };
}

const TRAINER_META_MS = process.env.NODE_ENV === "test" ? 2_000 : 1_500;
let trainerMetaHold: Promise<void> | null = null;

/** Tests: hold trainer-finish reads so a board or track list can prove it still answers. */
export function holdTrainerMeta(hold: Promise<void> | null) {
  trainerMetaHold = hold;
}

async function settleTrainerMeta<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  void work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), TRAINER_META_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function inlineTrainerMeta(pairs: { trainer: string | null; track: string | null }[]) {
  if (trainerMetaHold) await trainerMetaHold;
  const names = [...new Set(pairs.map((pair) => trainerLabel(pair.trainer)).filter(Boolean))];
  const [finishes, matches] = await Promise.all([loadTrainerFinishes(names), matchStayblzTrainers(names)]);
  return (trainer: string | null, track: string | null): TrainerInlineMeta => {
    const name = trainerLabel(trainer);
    if (!name) return { trainerTrackStats: null, trainerStayblzMatched: false, trainerStayblz: null };
    const rows = finishes.get(cacheKey(name)) ?? [];
    const stayblz = matches.get(cacheKey(name)) ?? unmatchedStayblz();
    return {
      trainerTrackStats: statsFrom(trackFinishes(rows, track)),
      trainerStayblzMatched: stayblz.matched,
      trainerStayblz: stayblz.matched ? stayblz : unmatchedStayblz(),
    };
  };
}

export async function enrichPicksTrainerMeta<T extends { trainer: string | null; trackName: string | null }>(body: {
  picks: T[];
  nearMisses: T[];
}) {
  try {
    const lookup = await inlineTrainerMeta([...body.picks, ...body.nearMisses].map((pick) => ({ trainer: pick.trainer, track: pick.trackName })));
    const attach = (pick: T) => ({ ...pick, ...lookup(pick.trainer, pick.trackName) });
    return { ...body, picks: body.picks.map(attach), nearMisses: body.nearMisses.map(attach) };
  } catch {
    warnOnce("claim-trainer-picks", "[claim-game] trainer pick metadata could not be read.");
    return body;
  }
}

function enrichEntries<T extends { trainer?: string | null; trackName?: string | null }>(
  entries: T[] | undefined,
  lookup: (trainer: string | null, track: string | null) => TrainerInlineMeta,
) {
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry) => ({ ...entry, ...lookup(entry.trainer ?? null, entry.trackName ?? null) }));
}

export async function enrichBoardTrainerMeta<T extends {
  entries?: { trainer?: string | null; trackName?: string | null }[];
  standouts?: { trainer?: string | null; trackName?: string | null }[];
  tiers?: { entries?: { trainer?: string | null; trackName?: string | null }[] }[];
  valueTiers?: { entries?: { trainer?: string | null; trackName?: string | null }[] }[];
}>(board: T) {
  try {
    const listed = [
      ...(board.entries ?? []),
      ...(board.standouts ?? []),
      ...(board.tiers ?? []).flatMap((tier) => tier.entries ?? []),
      ...(board.valueTiers ?? []).flatMap((tier) => tier.entries ?? []),
    ];
    const pending = inlineTrainerMeta(listed.map((entry) => ({ trainer: entry.trainer ?? null, track: entry.trackName ?? null })));
    const lookup = await settleTrainerMeta(pending, null);
    if (!lookup) {
      void runAsBackground(() => pending).catch(() => undefined);
      return board;
    }
    return {
      ...board,
      entries: enrichEntries(board.entries, lookup),
      standouts: enrichEntries(board.standouts, lookup),
      tiers: Array.isArray(board.tiers) ? board.tiers.map((tier) => ({ ...tier, entries: enrichEntries(tier.entries, lookup) })) : board.tiers,
      valueTiers: Array.isArray(board.valueTiers) ? board.valueTiers.map((tier) => ({ ...tier, entries: enrichEntries(tier.entries, lookup) })) : board.valueTiers,
    };
  } catch {
    warnOnce("claim-trainer-board", "[claim-game] trainer board metadata could not be read.");
    return board;
  }
}

function statRank(stats: TrainerStatBlock) {
  return [
    stats.claimingStarts,
    stats.claimingWins,
    stats.winPct ?? -1,
    stats.itmPct ?? -1,
    stats.starts,
  ];
}

function compareTrackTrainerRows(
  left: { name: string; stayblzMatched: boolean; trackStats: TrainerStatBlock },
  right: { name: string; stayblzMatched: boolean; trackStats: TrainerStatBlock },
) {
  if (left.stayblzMatched !== right.stayblzMatched) return left.stayblzMatched ? -1 : 1;
  const leftRank = statRank(left.trackStats);
  const rightRank = statRank(right.trackStats);
  for (let i = 0; i < leftRank.length; i++) {
    if (leftRank[i] !== rightRank[i]) return rightRank[i]! - leftRank[i]!;
  }
  return left.name.localeCompare(right.name);
}

export async function withStayblzTrainerMatches<T extends { track: string; matchedTrack: string | null; trainers: { name: string }[] }>(payload: T) {
  const track = payload.matchedTrack || payload.track;
  try {
    const names = payload.trainers.map((row) => row.name);
    const pending = Promise.all([matchStayblzTrainers(names), loadTrainerFinishes(names)]);
    const loaded = await settleTrainerMeta(pending, null);
    if (!loaded) {
      void runAsBackground(() => pending).catch(() => undefined);
      return {
        ...payload,
        stayblzActiveCount: 0,
        trainers: payload.trainers.map((row) => ({
          ...row,
          stayblzMatched: false,
          stayblzActive: false,
          messageable: false,
          stayblz: unmatchedStayblz(),
          trackStats: emptyTrainerStats(),
        })),
      };
    }
    const [matches, finishes] = loaded;
    const trainers = payload.trainers.map((row) => {
      const stayblz = matches.get(cacheKey(row.name)) ?? unmatchedStayblz();
      const trackStats = statsFrom(trackFinishes(finishes.get(cacheKey(row.name)) ?? [], track));
      return {
        ...row,
        stayblzMatched: stayblz.matched,
        stayblzActive: stayblz.matched,
        messageable: stayblz.canMessage,
        stayblz: stayblz.matched ? stayblz : unmatchedStayblz(),
        trackStats,
      };
    }).sort(compareTrackTrainerRows);
    return {
      ...payload,
      stayblzActiveCount: trainers.filter((row) => row.stayblzMatched).length,
      trainers,
    };
  } catch {
    warnOnce("claim-trainer-track-list", "[claim-game] Stayblz trainer matches could not be read.");
    return {
      ...payload,
      stayblzActiveCount: 0,
      trainers: payload.trainers.map((row) => ({
        ...row,
        stayblzMatched: false,
        stayblzActive: false,
        messageable: false,
        stayblz: unmatchedStayblz(),
        trackStats: emptyTrainerStats(),
      })),
    };
  }
}
