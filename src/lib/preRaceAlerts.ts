/**
 * 10-minute pre-race alerts. Off unless ALERT_PRE_RACE or ALERT_PRE_RACE_BROADCAST is exactly "on".
 * Reads today's and tomorrow's US/Canada cards from the FormFav index and entries_ahead_cards.
 * Personal alerts go to followers. Community broadcasts go to other active members, at most 3 a day.
 */
import { indexedMeetings, horseKey, bareHorseName, type IndexCode } from "./formFavIndex";
import { listAheadCards } from "./entriesAhead";
import { trackTimezone } from "./trackTimezone";
import { instantUtc, postTimeUtc } from "./raceTime";
import { notify, notifySettled } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

export const PRE_RACE_WINDOW_MIN = 8;
export const PRE_RACE_WINDOW_MAX = 11;
export const PRE_RACE_CHUNK = 40;
export const PRE_RACE_MAX_CHUNKS = 200;
export const PRE_RACE_DAY_CAP = 3;

const DAY_MS = 86_400_000;
const CANCELED = /abandon|cancel|called off|no race/i;
const STARTED = /final|interim|closed|running|off/i;

export interface PreRaceRunner {
  name: string;
  scratched: boolean;
}

export interface PreRaceCard {
  date: string;
  code: IndexCode;
  slug: string;
  track: string;
  country: "us" | "ca";
  raceNumber: number;
  startTime: string | null;
  status: string | null;
  abandoned: boolean;
  runners: PreRaceRunner[];
}

export interface FollowedHorse {
  userId: string;
  name: string;
  code: IndexCode | null;
  racingId: string | null;
  raceDate?: string | null;
  track?: string | null;
  raceNumber?: number | null;
  watchlist?: boolean;
}

type RaceLoader = (now: number) => Promise<PreRaceCard[]> | PreRaceCard[];

let raceLoader: RaceLoader | null = null;
let timer: NodeJS.Timeout | null = null;
let running = false;

export function setPreRaceRaceSource(loader: RaceLoader | null) {
  raceLoader = loader;
}

export function preRaceAlertsOn() {
  return (process.env.ALERT_PRE_RACE ?? "").trim().toLowerCase() === "on";
}

export function preRaceBroadcastOn() {
  return (process.env.ALERT_PRE_RACE_BROADCAST ?? "").trim().toLowerCase() === "on";
}

export function foldHorseName(name: string) {
  return bareHorseName(name);
}

export function raceRef(card: Pick<PreRaceCard, "code" | "slug" | "date" | "raceNumber">) {
  return `${card.code}|${card.slug}|${card.date}|${card.raceNumber}`.slice(0, 160);
}

export function personalRef(card: Pick<PreRaceCard, "code" | "slug" | "date" | "raceNumber">, horseName: string) {
  return `prerace:${raceRef(card)}:${foldHorseName(horseName)}`.slice(0, 160);
}

export function communityRef(card: Pick<PreRaceCard, "code" | "slug" | "date" | "raceNumber">) {
  return `prerace-community:${raceRef(card)}`.slice(0, 160);
}

export function raceDay(now: number) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function shiftDate(iso: string, days: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function scanDates(now: number) {
  const zones = ["America/New_York", "America/Los_Angeles", "America/Toronto", "UTC"];
  const dates = new Set<string>();
  for (const zone of zones) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    dates.add(today);
    dates.add(shiftDate(today, 1));
  }
  return [...dates].sort();
}

export function raceInstantMs(startTime: string | null, date: string, slug: string, country: "us" | "ca"): number | null {
  if (!startTime || !startTime.trim()) return null;
  const raw = startTime.trim();
  const exact = instantUtc(raw);
  if (exact) return Date.parse(exact);
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const at = Date.parse(raw);
    return Number.isNaN(at) ? null : at;
  }
  const local = postTimeUtc(date, raw, trackTimezone(slug, country));
  return local ? Date.parse(local) : null;
}

export function raceIsOpen(card: Pick<PreRaceCard, "abandoned" | "status">) {
  if (card.abandoned) return false;
  const status = String(card.status ?? "");
  if (CANCELED.test(status) || STARTED.test(status)) return false;
  return true;
}

export function minutesUntilPost(startMs: number, now: number) {
  return (startMs - now) / 60_000;
}

export function inPreRaceWindow(startMs: number, now: number) {
  if (!(startMs > now)) return false;
  const minutes = minutesUntilPost(startMs, now);
  return minutes >= PRE_RACE_WINDOW_MIN && minutes <= PRE_RACE_WINDOW_MAX;
}

export function formatFollowerLabel(
  firstName: string | null | undefined,
  lastName: string | null | undefined,
  discoverable = true,
) {
  if (discoverable === false) return "a Stayblz member";
  const first = String(firstName ?? "").replace(/\s+/g, " ").trim();
  const last = String(lastName ?? "").replace(/\s+/g, " ").trim();
  if (!first) return "a Stayblz member";
  const initial = last ? `${last[0]!.toUpperCase()}.` : "";
  return initial ? `${first} ${initial}` : first;
}

export function chunkIds(ids: string[], size = PRE_RACE_CHUNK) {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

function countryOf(value: string | null | undefined): "us" | "ca" {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "ca" || raw === "can" || raw === "canada" ? "ca" : "us";
}

function isUsAlertCountry(value: string | null | undefined) {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "" || raw === "us" || raw === "usa";
}

function asCode(value: unknown): IndexCode {
  return value === "harness" ? "harness" : "gallops";
}

function horseLink(name: string, code: IndexCode) {
  return `/h/${encodeURIComponent(horseKey(name, code))}`;
}

function raceLink(card: PreRaceCard) {
  const params = new URLSearchParams();
  params.set("track", card.slug);
  params.set("date", card.date);
  params.set("race", String(card.raceNumber));
  return `/stayblz-data?${params.toString()}`;
}

function idList(data: unknown): string[] {
  const raw = Array.isArray(data)
    ? data
    : typeof data === "string"
      ? data.replace(/^\{|\}$/g, "").split(",").map((part) => part.trim()).filter(Boolean)
      : [];
  return raw.filter((id): id is string => isUuid(id));
}

function pause() {
  return new Promise((resolve) => setImmediate(resolve));
}

function cardsFromIndex(dates: string[]): PreRaceCard[] {
  const out: PreRaceCard[] = [];
  for (const date of dates) {
    const meetings = indexedMeetings(date);
    if (!meetings) continue;
    for (const meeting of meetings) {
      if (!isUsAlertCountry(meeting.country)) continue;
      const country = countryOf(meeting.country);
      for (const race of meeting.races) {
        if (race.number == null) continue;
        out.push({
          date,
          code: meeting.code,
          slug: meeting.slug,
          track: meeting.track || meeting.slug,
          country,
          raceNumber: race.number,
          startTime: race.startTime,
          status: race.status,
          abandoned: !!race.abandoned,
          runners: race.runners.map((runner) => ({ name: runner.name, scratched: !!runner.scratched })),
        });
      }
    }
  }
  return out;
}

function cardsFromAhead(dates: string[]): PreRaceCard[] {
  if (!dates.length) return [];
  const from = dates[0]!;
  const to = dates[dates.length - 1]!;
  const wanted = new Set(dates);
  const out: PreRaceCard[] = [];
  for (const card of listAheadCards(from, to)) {
    if (!wanted.has(card.date)) continue;
    for (const race of card.races) {
      out.push({
        date: card.date,
        code: card.code,
        slug: card.slug,
        track: card.track || card.slug,
        country: card.country,
        raceNumber: race.number,
        startTime: race.startTime,
        status: null,
        abandoned: !!race.abandoned,
        runners: race.runners.map((runner) => ({ name: runner.name, scratched: !!runner.scratched })),
      });
    }
  }
  return out;
}

async function cardsFromStoredAhead(dates: string[]): Promise<PreRaceCard[]> {
  if (!dates.length) return [];
  const { data, error } = await supabase
    .from("entries_ahead_cards")
    .select("race_date,code,track_slug,country,track_name,races")
    .in("race_date", dates)
    .limit(800);
  if (error) {
    if (schemaMissing(error)) warnOnce("pre-race-ahead", "[pre-race] entries_ahead_cards skipped (table missing)");
    return [];
  }
  const out: PreRaceCard[] = [];
  for (const row of data ?? []) {
    const date = String(row.race_date ?? "").slice(0, 10);
    const code = asCode(row.code);
    const country = countryOf(row.country);
    const slug = String(row.track_slug ?? "");
    const races = Array.isArray(row.races) ? row.races : [];
    for (const race of races as Array<Record<string, unknown>>) {
      const number = Number(race.number);
      if (!Number.isInteger(number)) continue;
      const runners = Array.isArray(race.runners) ? race.runners as Array<Record<string, unknown>> : [];
      out.push({
        date,
        code,
        slug,
        track: String(row.track_name ?? slug),
        country,
        raceNumber: number,
        startTime: typeof race.startTime === "string" ? race.startTime : null,
        status: typeof race.status === "string" ? race.status : null,
        abandoned: race.abandoned === true,
        runners: runners
          .map((runner) => ({ name: String(runner.name ?? "").trim(), scratched: runner.scratched === true }))
          .filter((runner) => runner.name),
      });
    }
  }
  return out;
}

function dedupeCards(cards: PreRaceCard[]) {
  const seen = new Map<string, PreRaceCard>();
  for (const card of cards) {
    const key = raceRef(card);
    const have = seen.get(key);
    if (!have) {
      seen.set(key, card);
      continue;
    }
    if (!have.startTime && card.startTime) seen.set(key, card);
  }
  return [...seen.values()];
}

export async function loadPreRaceCards(now: number): Promise<PreRaceCard[]> {
  if (raceLoader) return raceLoader(now);
  const dates = scanDates(now);
  const stored = await cardsFromStoredAhead(dates);
  return dedupeCards([...cardsFromIndex(dates), ...cardsFromAhead(dates), ...stored]);
}

export function dueRaces(cards: PreRaceCard[], now: number) {
  const due: Array<PreRaceCard & { startMs: number }> = [];
  for (const card of cards) {
    if (!raceIsOpen(card)) continue;
    const startMs = raceInstantMs(card.startTime, card.date, card.slug, card.country);
    if (startMs == null) continue;
    if (!inPreRaceWindow(startMs, now)) continue;
    due.push({ ...card, startMs });
  }
  return due;
}

function activeRunners(card: PreRaceCard) {
  return card.runners.filter((runner) => runner.name && !runner.scratched);
}

function namesMatch(a: string, b: string) {
  return foldHorseName(a) === foldHorseName(b);
}

async function loadFollowedHorses(): Promise<FollowedHorse[]> {
  const out: FollowedHorse[] = [];
  const { data: follows } = await supabase.from("racing_follows").select("user_id,horse_id").eq("kind", "horse").limit(4000);
  const horseIds = [...new Set((follows ?? []).map((row: { horse_id: string }) => row.horse_id).filter(Boolean))];
  const racingById = new Map<string, { name: string; breed: string }>();
  for (let i = 0; i < horseIds.length; i += 200) {
    const { data: horses } = await supabase.from("racing_horses").select("id,name,breed").in("id", horseIds.slice(i, i + 200));
    for (const horse of horses ?? []) racingById.set(horse.id, { name: String(horse.name), breed: String(horse.breed ?? "") });
  }
  for (const follow of follows ?? []) {
    const horse = racingById.get(follow.horse_id);
    if (!horse?.name || !isUuid(follow.user_id)) continue;
    const code: IndexCode | null = horse.breed === "harness" ? "harness" : horse.breed === "thoroughbred" || horse.breed === "quarter_horse" ? "gallops" : null;
    out.push({ userId: follow.user_id, name: horse.name, code, racingId: follow.horse_id });
  }

  const { data: virtual } = await supabase
    .from("virtual_horses")
    .select("id,name,formfav_name,formfav_code,formfav_key,racing_horse_id")
    .limit(4000);
  const virtualIds = (virtual ?? []).map((row: { id: string }) => row.id);
  const followersByHorse = new Map<string, string[]>();
  for (let i = 0; i < virtualIds.length; i += 200) {
    const { data: followers } = await supabase.from("virtual_horse_followers").select("virtual_horse_id,user_id").in("virtual_horse_id", virtualIds.slice(i, i + 200));
    for (const row of followers ?? []) {
      if (!isUuid(row.user_id)) continue;
      const list = followersByHorse.get(row.virtual_horse_id) ?? [];
      list.push(row.user_id);
      followersByHorse.set(row.virtual_horse_id, list);
    }
  }
  for (const horse of virtual ?? []) {
    const name = String(horse.formfav_name || horse.name || "").trim();
    if (!name) continue;
    const code = horse.formfav_code === "harness" || horse.formfav_code === "gallops" ? horse.formfav_code : null;
    for (const userId of followersByHorse.get(horse.id) ?? []) {
      out.push({
        userId,
        name,
        code,
        racingId: isUuid(horse.racing_horse_id) ? horse.racing_horse_id : null,
      });
    }
  }
  out.push(...(await loadClaimWatchFollows()));
  return out;
}

function trackKey(value: string | null | undefined) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function watchMatchesCard(follow: FollowedHorse, card: PreRaceCard) {
  if (!follow.watchlist) return true;
  if (follow.raceDate && follow.raceDate !== card.date) return false;
  if (follow.raceNumber != null && follow.raceNumber !== card.raceNumber) return false;
  if (follow.track) {
    const wanted = trackKey(follow.track);
    const slug = trackKey(card.slug);
    const track = trackKey(card.track);
    if (wanted && wanted !== slug && wanted !== track && !track.includes(wanted) && !wanted.includes(slug)) return false;
  }
  return true;
}

function followersForRunner(follows: FollowedHorse[], runnerName: string, card: PreRaceCard) {
  const ids = new Set<string>();
  for (const follow of follows) {
    if (!namesMatch(follow.name, runnerName)) continue;
    if (follow.code && follow.code !== card.code) continue;
    if (!watchMatchesCard(follow, card)) continue;
    ids.add(follow.userId);
  }
  return [...ids];
}

async function loadClaimWatchFollows(): Promise<FollowedHorse[]> {
  try {
    const { data, error } = await supabase
      .from("claim_game_watchlist")
      .select("user_id,horse_name,race_date,track_name,race_number,alert_before_post")
      .eq("alert_before_post", true)
      .limit(4000);
    if (error) {
      if (!schemaMissing(error)) warnOnce("pre-race-claim-watch", "[pre-race] Claim Game watchlist alerts skipped");
      return [];
    }
    const out: FollowedHorse[] = [];
    for (const row of data ?? []) {
      const name = String(row.horse_name ?? "").trim();
      if (!name || !isUuid(row.user_id)) continue;
      const raceNumber = Number(row.race_number);
      const raceDate = row.race_date instanceof Date
        ? row.race_date.toISOString().slice(0, 10)
        : typeof row.race_date === "string"
          ? row.race_date.slice(0, 10)
          : null;
      out.push({
        userId: row.user_id,
        name,
        code: null,
        racingId: null,
        raceDate,
        track: row.track_name ? String(row.track_name) : null,
        raceNumber: Number.isInteger(raceNumber) && raceNumber > 0 ? raceNumber : null,
        watchlist: true,
      });
    }
    return out;
  } catch (error) {
    if (!schemaMissing(error as { code?: string; message?: string })) {
      warnOnce("pre-race-claim-watch", "[pre-race] Claim Game watchlist alerts skipped");
    }
    return [];
  }
}

async function followerLabels(userIds: string[]) {
  const labels = new Map<string, string>();
  if (!userIds.length) return labels;
  const [{ data: accounts }, { data: profiles }] = await Promise.all([
    supabase.from("accounts").select("id,first_name,last_name,status").in("id", userIds).limit(500),
    supabase.from("chat_profiles").select("user_id,discoverable").in("user_id", userIds).limit(500),
  ]);
  const hidden = new Set((profiles ?? []).filter((row: { discoverable?: boolean }) => row.discoverable === false).map((row: { user_id: string }) => row.user_id));
  for (const account of accounts ?? []) {
    if (account.status !== "active") continue;
    labels.set(account.id, formatFollowerLabel(account.first_name, account.last_name, !hidden.has(account.id)));
  }
  for (const id of userIds) if (!labels.has(id)) labels.set(id, "a Stayblz member");
  return labels;
}

async function sendPersonal(card: PreRaceCard, horseName: string, userIds: string[]) {
  if (!userIds.length) return 0;
  const title = `${horseName} races in 10 min`;
  const body = `${horseName} races in 10 min at ${card.track}, race ${card.raceNumber}.`;
  const link = horseLink(horseName, card.code) || raceLink(card);
  notify({
    kind: "pre_race_followed",
    to: userIds,
    actor: null,
    title,
    body,
    link,
    ref: personalRef(card, horseName),
  });
  await notifySettled();
  return userIds.length;
}

function dayOfRef(card: Pick<PreRaceCard, "code" | "slug" | "date" | "raceNumber">, horseName: string) {
  return `prerace-day:${raceRef(card)}:${foldHorseName(horseName)}`.slice(0, 160);
}

async function sendDayOf(card: PreRaceCard, horseName: string, userIds: string[]) {
  if (!userIds.length) return 0;
  const title = `${horseName} races today`;
  const body = `${horseName} races today at ${card.track}, race ${card.raceNumber}.`;
  const link = horseLink(horseName, card.code) || raceLink(card);
  notify({
    kind: "pre_race_followed",
    to: userIds,
    actor: null,
    title,
    body,
    link,
    ref: dayOfRef(card, horseName),
  });
  await notifySettled();
  return userIds.length;
}

function watchFollowersForRunner(follows: FollowedHorse[], runnerName: string, card: PreRaceCard) {
  const ids = new Set<string>();
  for (const follow of follows) {
    if (!follow.watchlist) continue;
    if (!namesMatch(follow.name, runnerName)) continue;
    if (!watchMatchesCard(follow, card)) continue;
    ids.add(follow.userId);
  }
  return [...ids];
}

async function sendCommunity(card: PreRaceCard, followerIds: string[], horseNames: string[], now: number) {
  if (!followerIds.length) return 0;
  const labels = await followerLabels(followerIds);
  const named = followerIds.map((id) => labels.get(id) ?? "a Stayblz member").sort()[0] ?? "a Stayblz member";
  const horses = [...new Set(horseNames)];
  const title = `A horse ${named} follows races in 10 min`;
  const body =
    horses.length > 1
      ? `A horse ${named} follows races in 10 min at ${card.track}, race ${card.raceNumber}: ${horses.slice(0, 3).join(", ")}.`
      : `A horse ${named} follows races in 10 min at ${card.track}, race ${card.raceNumber}.`;
  let claimed = 0;
  const day = raceDay(now);
  for (let n = 0; n < PRE_RACE_MAX_CHUNKS; n++) {
    const { data, error } = await supabase.rpc("pre_race_broadcast_claim", {
      p_race_ref: raceRef(card),
      p_day: day,
      p_exclude: followerIds,
      p_limit: PRE_RACE_CHUNK,
    });
    if (error) {
      if (schemaMissing(error)) warnOnce("pre-race-broadcast", "[pre-race] community broadcasts skipped (migration 202612300008 not applied)");
      else warnOnce("pre-race-broadcast-error", "[pre-race] community broadcasts skipped");
      return claimed;
    }
    const ids = idList(data);
    if (!ids.length) return claimed;
    claimed += ids.length;
    notify({
      kind: "pre_race_community",
      to: ids,
      actor: null,
      title,
      body,
      link: "/marketplace?tab=followed",
      ref: communityRef(card),
    });
    await notifySettled();
    await pause();
    if (ids.length < PRE_RACE_CHUNK) return claimed;
  }
  return claimed;
}

export async function runPreRaceAlerts(now = Date.now()) {
  const personalOn = preRaceAlertsOn();
  const broadcastOn = preRaceBroadcastOn();
  if (!personalOn && !broadcastOn) return 0;
  if (running) return 0;
  running = true;
  let sent = 0;
  try {
    const loaded = await loadPreRaceCards(now);
    const cards = dueRaces(loaded, now);
    const follows = await loadFollowedHorses();
    if (personalOn) {
      for (const card of loaded) {
        if (!raceIsOpen(card)) continue;
        const startMs = raceInstantMs(card.startTime, card.date, card.slug, card.country);
        if (startMs != null && startMs <= now) continue;
        if (card.date !== raceDay(now) && (startMs == null || startMs - now > DAY_MS)) continue;
        for (const runner of activeRunners(card)) {
          const watchers = watchFollowersForRunner(follows, runner.name, card);
          if (watchers.length) sent += await sendDayOf(card, runner.name, watchers);
        }
      }
    }
    if (!cards.length) return sent;
    for (const card of cards) {
      const matched: Array<{ name: string; followers: string[] }> = [];
      for (const runner of activeRunners(card)) {
        const followers = followersForRunner(follows, runner.name, card);
        if (!followers.length) continue;
        matched.push({ name: runner.name, followers });
        if (personalOn) sent += await sendPersonal(card, runner.name, followers);
      }
      if (broadcastOn && matched.length) {
        const followerIds = [...new Set(matched.flatMap((item) => item.followers))];
        sent += await sendCommunity(card, followerIds, matched.map((item) => item.name), now);
      }
    }
  } catch {
    warnOnce("pre-race-pass", "[pre-race] pass skipped");
  } finally {
    running = false;
  }
  return sent;
}

export function startPreRaceAlerts(): boolean {
  if (timer) return false;
  if (process.env.NODE_ENV === "test") return false;
  if (!preRaceAlertsOn() && !preRaceBroadcastOn()) return false;
  const tick = () => void runPreRaceAlerts().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, 20_000);
  timer.unref();
  return true;
}
