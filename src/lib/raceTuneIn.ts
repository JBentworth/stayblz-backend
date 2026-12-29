/**
 * Tune-in alerts: 10 minutes before a followed horse's race, each follower gets one
 * notification. Off unless FEATURE_RACE_TUNE_IN is exactly "on".
 *
 * Post time is the race's stored startTime, accepted only when it names its own
 * offset (lib/raceTime instantUtc). A missing or unzoned time is skipped. A
 * scratched runner, an abandoned race, or a race that has already started is
 * skipped. The same follower never gets the same race twice (notify ref).
 *
 * Recipients come only from SQL race_tune_in_audience. Tests inject the clock,
 * the card, the audience, and the sender so nothing leaves the machine.
 */
import { supabase } from "./supabase";
import { notify, notifySettled } from "./notify";
import { instantUtc } from "./raceTime";
import { horseKey, indexedMeetings, type IndexCode } from "./formFavIndex";
import { youtubeStatus } from "./youtubeLive";
import { tvSettings } from "./tv";
import { raceTuneInOn } from "./features";

export { raceTuneInOn };

export const TUNE_IN_LEAD_MS = 10 * 60_000;
export const TUNE_IN_KIND = "race_tune_in" as const;

export type TuneInStart = {
  key: string;
  horse: string;
  code: IndexCode;
  date: string;
  track: string;
  slug: string;
  country: string;
  timezone: string;
  raceNumber: number;
  startTime: string;
  startUtc: string;
  scratched: boolean;
  abandoned: boolean;
};

export type LiveTrack = { id: string; track: string | null; name: string };

const GENERIC = new Set([
  "the", "race", "course", "racecourse", "racetrack", "track", "park", "club",
  "thoroughbred", "thoroughbreds", "quarter", "horse", "horses", "qh", "tb",
  "harness", "racing", "races",
]);

function canonicalTrack(name: string) {
  const words = name
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  while (words[0] === "the") words.shift();
  while (words.length > 1 && GENERIC.has(words[words.length - 1]!)) words.pop();
  return words.join(" ");
}

export function tracksMatch(a: string | null | undefined, b: string | null | undefined) {
  const left = canonicalTrack(a ?? "");
  const right = canonicalTrack(b ?? "");
  return !!left && left === right;
}

export function liveBroadcastFor(track: string, live: readonly LiveTrack[]) {
  return live.find((row) => tracksMatch(track, row.track) || tracksMatch(track, row.name)) ?? null;
}

export function tuneInHref(start: Pick<TuneInStart, "date" | "slug" | "raceNumber" | "horse" | "code" | "country" | "timezone" | "track">) {
  const params = new URLSearchParams();
  params.set("date", start.date);
  params.set("track", start.slug);
  params.set("race", String(start.raceNumber));
  params.set("horse", start.horse);
  params.set("code", start.code);
  params.set("country", start.country || "us");
  params.set("tz", start.timezone || "America/New_York");
  if (start.track) params.set("name", start.track);
  return `/my-racing/tune-in?${params.toString()}`;
}

export function dueWindow(startUtc: string, now: number) {
  const start = Date.parse(startUtc);
  if (!Number.isFinite(start)) return false;
  return now >= start - TUNE_IN_LEAD_MS && now < start;
}

function nyDate(now: number) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

function shiftDay(iso: string, n: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Upcoming, non-scratched runners on stored cards. Nothing is invented. */
export function startsFromIndex(now = Date.now()): TuneInStart[] {
  const today = nyDate(now);
  const dates = [shiftDay(today, -1), today, shiftDay(today, 1), shiftDay(today, 2)];
  const out: TuneInStart[] = [];
  for (const date of dates) {
    const meetings = indexedMeetings(date);
    if (!meetings) continue;
    for (const meeting of meetings) {
      if (!meeting.slug) continue;
      for (const race of meeting.races) {
        if (race.number == null || race.abandoned) continue;
        const startUtc = instantUtc(race.startTime);
        if (!startUtc) continue;
        for (const runner of race.runners) {
          if (!runner.name) continue;
          out.push({
            key: horseKey(runner.name, meeting.code),
            horse: runner.name,
            code: meeting.code,
            date,
            track: meeting.track ?? meeting.slug,
            slug: meeting.slug,
            country: meeting.country || "us",
            timezone: "America/New_York",
            raceNumber: race.number,
            startTime: race.startTime ?? "",
            startUtc,
            scratched: runner.scratched,
            abandoned: race.abandoned,
          });
        }
      }
    }
  }
  return out;
}

export async function followedKeys(): Promise<{ key: string; name: string; code: IndexCode }[]> {
  const seen = new Map<string, { key: string; name: string; code: IndexCode }>();
  const add = (key: string | null | undefined, name: string | null | undefined, code: string | null | undefined) => {
    if (!key || !name) return;
    const kind: IndexCode = code === "harness" ? "harness" : "gallops";
    if (!seen.has(key)) seen.set(key, { key, name, code: kind });
  };
  const [virtual, owned, follows] = await Promise.all([
    supabase.from("virtual_horses").select("formfav_key,formfav_name,formfav_code,name").not("formfav_key", "is", null).limit(5000),
    supabase.from("owner_horses").select("formfav_key,formfav_name,formfav_code,name").not("formfav_key", "is", null).limit(5000),
    supabase.from("racing_follows").select("horse_id,racing_horses(name)").eq("kind", "horse").limit(5000),
  ]);
  for (const row of virtual.data ?? []) add(row.formfav_key as string, (row.formfav_name as string) || (row.name as string), row.formfav_code as string);
  for (const row of owned.data ?? []) add(row.formfav_key as string, (row.formfav_name as string) || (row.name as string), row.formfav_code as string);
  for (const row of follows.data ?? []) {
    const horse = (row as { racing_horses?: { name?: string } | { name?: string }[] }).racing_horses;
    const name = Array.isArray(horse) ? horse[0]?.name : horse?.name;
    if (name) {
      add(horseKey(name, "gallops"), name, "gallops");
      add(horseKey(name, "harness"), name, "harness");
    }
  }
  return [...seen.values()];
}

export async function audienceFor(key: string, name: string): Promise<string[]> {
  const { data, error } = await supabase.rpc("race_tune_in_audience", { p_key: key, p_name: name });
  if (error || !Array.isArray(data)) return [];
  return data.filter((id): id is string => typeof id === "string");
}

async function liveTracks(): Promise<LiveTrack[]> {
  const featured = tvSettings();
  const yt = await youtubeStatus();
  const live: LiveTrack[] = yt.live.map((row) => ({ id: row.channelId, track: row.track, name: row.channelName }));
  if (featured.state === "live") live.unshift({ id: "featured", track: featured.title, name: featured.title || "Stayblz TV" });
  return live;
}

export type TuneInDeps = {
  now?: number;
  starts?: TuneInStart[];
  followed?: { key: string; name: string; code: IndexCode }[];
  audience?: (key: string, name: string) => Promise<string[]>;
  live?: LiveTrack[];
  send?: typeof notify;
};

export async function runRaceTuneIn(deps: TuneInDeps = {}) {
  if (!raceTuneInOn()) return { sent: 0, skipped: "off" as const };
  const now = deps.now ?? Date.now();
  const starts = deps.starts ?? startsFromIndex(now);
  const followed = deps.followed ?? (await followedKeys());
  const followSet = new Set(followed.map((row) => row.key));
  const live = deps.live ?? (await liveTracks());
  const audience = deps.audience ?? audienceFor;
  const send = deps.send ?? notify;
  const audienceCache = new Map<string, string[]>();
  const peopleFor = async (key: string, name: string) => {
    const cached = audienceCache.get(key);
    if (cached) return cached;
    const people = await audience(key, name);
    audienceCache.set(key, people);
    return people;
  };
  let sent = 0;
  for (const start of starts) {
    if (!followSet.has(start.key)) continue;
    if (start.scratched || start.abandoned) continue;
    if (!start.startUtc || !dueWindow(start.startUtc, now)) continue;
    const people = await peopleFor(start.key, start.horse);
    if (!people.length) continue;
    const watch = liveBroadcastFor(start.track, live) ?? liveBroadcastFor(start.slug.replace(/-/g, " "), live);
    const when = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Denver",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(start.startUtc));
    send({
      kind: TUNE_IN_KIND,
      to: people,
      title: `${start.horse} runs in 10 minutes`,
      body: `${start.track} Race ${start.raceNumber} · post ${when}. ${watch ? "Tap to watch." : "Tap for the entries."}`,
      link: tuneInHref(start),
      ref: `tunein:${start.date}:${start.code}:${start.slug}:${start.raceNumber}:${start.key}`,
    });
    sent++;
  }
  if (!deps.send) await notifySettled();
  return { sent, skipped: null };
}

/** Cards for one signed-in follower. Empty when the flag is off. */
export async function tuneInForUser(userId: string, deps: TuneInDeps = {}) {
  if (!raceTuneInOn()) return { enabled: false, items: [] as unknown[] };
  const now = deps.now ?? Date.now();
  const starts = deps.starts ?? startsFromIndex(now);
  const followed = deps.followed ?? (deps.starts ? null : await followedKeys());
  const followSet = followed ? new Set(followed.map((row) => row.key)) : null;
  const live = deps.live ?? (await liveTracks());
  const audience = deps.audience ?? audienceFor;
  const audienceCache = new Map<string, string[]>();
  const peopleFor = async (key: string, name: string) => {
    const cached = audienceCache.get(key);
    if (cached) return cached;
    const people = await audience(key, name);
    audienceCache.set(key, people);
    return people;
  };
  const items = [];
  for (const start of starts) {
    if (followSet && !followSet.has(start.key)) continue;
    if (start.scratched || start.abandoned || !start.startUtc) continue;
    const startMs = Date.parse(start.startUtc);
    if (!Number.isFinite(startMs) || startMs <= now) continue;
    const people = await peopleFor(start.key, start.horse);
    if (!people.includes(userId)) continue;
    const watch = liveBroadcastFor(start.track, live) ?? liveBroadcastFor(start.slug.replace(/-/g, " "), live);
    items.push({
      horse: start.horse,
      key: start.key,
      date: start.date,
      track: start.track,
      slug: start.slug,
      raceNumber: start.raceNumber,
      startTime: start.startTime,
      startUtc: start.startUtc,
      code: start.code,
      country: start.country,
      timezone: start.timezone,
      href: tuneInHref(start),
      watch: !!watch,
    });
  }
  items.sort((a, b) => a.startUtc.localeCompare(b.startUtc));
  return { enabled: true, items };
}

let timer: NodeJS.Timeout | null = null;

/** Every minute while the flag is exactly on. Tests call runRaceTuneIn themselves. */
export function startRaceTuneIn(): boolean {
  if (timer || process.env.NODE_ENV === "test" || !raceTuneInOn()) return false;
  const tick = () => void runRaceTuneIn().catch(() => undefined);
  const first = 60_000 - (Date.now() % 60_000) + 6_000;
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 60_000);
    timer.unref();
  }, first);
  timer.unref();
  return true;
}
