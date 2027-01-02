/**
 * Timestamp matching inside an official full-day broadcast VOD.
 * Chapters and description timestamps win. Otherwise a race is placed only when
 * the VOD has an actual start time, a duration, and a stored race clock.
 * Nothing is stored when the computed window falls outside the VOD or race order
 * is inconsistent.
 */
import { clipWindow, paradeWindow, parseParadeChapters, parseRaceChapters } from "./youtubeRaceChapters";
import { canonicalTrackKey, trackNamedInText, tracksForRaceChannel, type RaceVideoChannel } from "./raceVideoChannels";
import { resolveRaceDate, type ChannelUpload, type ParsedRaceVideo } from "./raceVideoMatch";

export type BroadcastRace = {
  raceDate: string;
  track: string | null;
  raceNumber: number | null;
  startTime: string | null;
  offTime?: string | null;
  distance: string | null;
  code?: string | null;
};

export type CardSession = "" | "day" | "night";

const LEAD_SEC = 45;
const FULL_DAY =
  /full\s*card|live\s*stream|\blive racing\b|day at the races|america'?s day at the races|\breplays?\b|second delay|lone star live|kentucky downs racing live|nighttime|daytime meet|winter meet|winter daytime|winter thoroughbred/i;
const SKIP =
  /\b(preview|handicapping|talking horses|workout|interview|podcast|highlight reel|draw|sale)\b/i;

const TRACK_ZONES: Record<string, string> = {
  "los alamitos": "America/Los_Angeles",
  "santa anita": "America/Los_Angeles",
  "del mar": "America/Los_Angeles",
  "golden gate": "America/Los_Angeles",
  "turf paradise": "America/Phoenix",
  aqueduct: "America/New_York",
  belmont: "America/New_York",
  saratoga: "America/New_York",
  gulfstream: "America/New_York",
  "tampa bay downs": "America/New_York",
  laurel: "America/New_York",
  pimlico: "America/New_York",
  parx: "America/New_York",
  monmouth: "America/New_York",
  delaware: "America/New_York",
  "finger lakes": "America/New_York",
  churchill: "America/New_York",
  keeneland: "America/New_York",
  "kentucky downs": "America/Chicago",
  "lone star": "America/Chicago",
  remington: "America/Chicago",
  "sam houston": "America/Chicago",
  "prairie meadows": "America/Chicago",
  canterbury: "America/Chicago",
  oaklawn: "America/Chicago",
  "fair grounds": "America/Chicago",
  hawthorne: "America/Chicago",
  "ellis park": "America/Chicago",
  "horseshoe indianapolis": "America/New_York",
  turfway: "America/New_York",
  "charles town": "America/New_York",
  "emerald": "America/Los_Angeles",
  "wyoming downs": "America/Denver",
  "sweetwater downs": "America/Denver",
  "grants pass": "America/Los_Angeles",
  "energy downs": "America/Denver",
};

export function isFullDayBroadcast(title: string, durationSec?: number | null): boolean {
  if (SKIP.test(title)) return false;
  if (FULL_DAY.test(title) && !/\brace\s*#?\s*\d{1,2}\b/i.test(title)) return true;
  return (durationSec ?? 0) >= 3600 && !/\brace\s*#?\s*\d{1,2}\b/i.test(title);
}

export function cardSessionOfTitle(title: string): CardSession {
  if (/\bnight/i.test(title)) return "night";
  if (/\b(daytime|day card|winter meet|closing day|thoroughbred daytime)\b/i.test(title)) return "day";
  return "";
}

export function trackTimeZone(track: string | null | undefined): string | null {
  const key = canonicalTrackKey(track ?? "");
  return TRACK_ZONES[key] ?? null;
}

export function cardSessionOfRace(track: string | null | undefined, startTime: string | null | undefined): CardSession {
  if (!startTime) return "";
  const ms = Date.parse(startTime);
  if (!Number.isFinite(ms)) return "";
  const zone = trackTimeZone(track) ?? (canonicalTrackKey(track ?? "") === "los alamitos" ? "America/Los_Angeles" : null);
  if (!zone) return "";
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)),
  );
  if (!Number.isInteger(hour)) return "";
  if (canonicalTrackKey(track ?? "") !== "los alamitos") return "";
  return hour < 16 ? "day" : "night";
}

function metersOf(distance: string | null | undefined): number | null {
  if (!distance) return null;
  const text = distance.trim().toLowerCase();
  const meters = /^(\d+(?:\.\d+)?)\s*m$/.exec(text);
  if (meters) return Number(meters[1]);
  const yards = /^(\d+(?:\.\d+)?)\s*y(?:ards?)?$/.exec(text);
  if (yards) return Number(yards[1]) * 0.9144;
  const furlongs = /^(\d+(?:\.\d+)?)\s*f$/.exec(text);
  if (furlongs) return Number(furlongs[1]) * 201.168;
  const miles = /^(\d+(?:\.\d+)?)\s*m(?:iles?)?$/.exec(text);
  if (miles) return Number(miles[1]) * 1609.34;
  return null;
}

/** Seconds after the off that still belong to the race, from distance. */
export function raceRunSeconds(distance: string | null | undefined): number {
  const meters = metersOf(distance);
  if (meters == null) return 120;
  if (meters <= 450) return 75;
  if (meters <= 1000) return 100;
  if (meters <= 1400) return 130;
  return 160;
}

function clockOf(race: BroadcastRace): { iso: string; actual: boolean } | null {
  const off = race.offTime?.trim() || "";
  if (off && Number.isFinite(Date.parse(off))) return { iso: new Date(off).toISOString(), actual: true };
  const start = race.startTime?.trim() || "";
  if (!start || !Number.isFinite(Date.parse(start))) return null;
  const date = new Date(start);
  const actual = date.getUTCSeconds() !== 0;
  return { iso: date.toISOString(), actual };
}

function chapterMatches(upload: ChannelUpload, channel: RaceVideoChannel, track: string, raceDate: string, dateReason: string): ParsedRaceVideo[] {
  const chapters = parseRaceChapters(`${upload.title}\n${upload.description}`);
  if (!chapters.length) return [];
  const paradeChapters = parseParadeChapters(`${upload.title}\n${upload.description}`);
  const session = cardSessionOfTitle(upload.title);
  const out: ParsedRaceVideo[] = [];
  for (const chapter of chapters) {
    const window = clipWindow(chapters, chapter.raceNumber);
    if (!window) continue;
    if (upload.durationSec != null && (window.startSeconds < 0 || window.endSeconds > upload.durationSec)) continue;
    const parade = paradeWindow(paradeChapters, chapter.raceNumber, window.startSeconds);
    const segments: ParsedRaceVideo["segments"] = [];
    if (parade) segments.push({ type: "parade", startSec: parade.startSeconds, endSec: parade.endSeconds });
    segments.push({ type: "race", startSec: window.startSeconds, endSec: window.endSeconds });
    out.push({
      videoId: upload.videoId,
      channelId: upload.channelId,
      title: upload.title.slice(0, 200),
      track,
      trackKey: canonicalTrackKey(track),
      raceDate,
      raceNumber: chapter.raceNumber,
      stakesName: null,
      sourceType: "broadcast_timestamp",
      startSec: window.startSeconds,
      endSec: window.endSeconds,
      paradeStartSec: parade?.startSeconds ?? null,
      paradeEndSec: parade?.endSeconds ?? null,
      segments,
      confidence: 0.85,
      matchReason: parade
        ? `broadcast chapter "${chapter.label}" with post parade; ${dateReason}`
        : `broadcast chapter "${chapter.label}"; ${dateReason}`,
      publishedAt: upload.publishedAt,
      durationSec: upload.durationSec ?? null,
      session,
    });
  }
  return out;
}

function orderHolds(rows: { raceNumber: number; startSec: number }[]): boolean {
  const ordered = [...rows].sort((a, b) => a.raceNumber - b.raceNumber);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].startSec <= ordered[i - 1].startSec) return false;
  }
  return true;
}

/**
 * Match one full-day VOD to stored races.
 * Returns no rows when the channel is shared and the title does not name one track,
 * or when neither chapters nor an actual VOD start plus race clocks are present.
 */
export function matchBroadcastUpload(
  upload: ChannelUpload,
  channel: RaceVideoChannel,
  races: BroadcastRace[],
): ParsedRaceVideo[] {
  if (!isFullDayBroadcast(upload.title, upload.durationSec)) return [];
  const date = resolveRaceDate(upload.title, upload.description, upload.actualStartTime || upload.publishedAt);
  if (!date) return [];
  const namedTracks = tracksForRaceChannel(channel);
  let track = trackNamedInText(channel, `${upload.title} ${upload.description}`);
  if (!track && namedTracks.length === 1) track = namedTracks[0];
  if (!track) return [];
  if (namedTracks.length > 1 && !trackNamedInText(channel, upload.title) && channel.track.includes("·")) return [];

  const chapters = chapterMatches(upload, channel, track, date.date, date.reason);
  if (chapters.length) return chapters;

  const startMs = upload.actualStartTime ? Date.parse(upload.actualStartTime) : NaN;
  const duration = upload.durationSec ?? null;
  if (!Number.isFinite(startMs) || duration == null || duration <= 0) return [];

  const session = cardSessionOfTitle(upload.title);
  const trackKey = canonicalTrackKey(track);
  const dayRaces = races.filter((race) => {
    if (race.raceDate !== date.date || !race.raceNumber) return false;
    if (canonicalTrackKey(race.track ?? "") !== trackKey) return false;
    const raceSession = cardSessionOfRace(race.track, race.startTime);
    if (session && raceSession && session !== raceSession) return false;
    if (session && !raceSession && trackKey === "los alamitos") return false;
    return true;
  });

  const pending: { race: BroadcastRace; startSec: number; endSec: number; actual: boolean; clock: string }[] = [];
  for (const race of dayRaces) {
    const clock = clockOf(race);
    if (!clock) continue;
    const offMs = Date.parse(clock.iso);
    const startSec = Math.floor((offMs - startMs) / 1000) - LEAD_SEC;
    const endSec = Math.floor((offMs - startMs) / 1000) + raceRunSeconds(race.distance);
    if (startSec < 0 || endSec > duration || endSec <= startSec) continue;
    pending.push({ race, startSec, endSec, actual: clock.actual, clock: clock.iso });
  }
  if (!pending.length) return [];
  if (!orderHolds(pending.map((row) => ({ raceNumber: row.race.raceNumber!, startSec: row.startSec })))) return [];

  return pending.map((row) => ({
    videoId: upload.videoId,
    channelId: upload.channelId,
    title: upload.title.slice(0, 200),
    track,
    trackKey,
    raceDate: date.date,
    raceNumber: row.race.raceNumber,
    stakesName: null,
    sourceType: "broadcast_timestamp" as const,
    startSec: row.startSec,
    endSec: row.endSec,
    paradeStartSec: null,
    paradeEndSec: null,
    segments: [{ type: "race" as const, startSec: row.startSec, endSec: row.endSec }],
    confidence: row.actual ? 0.8 : 0.62,
    matchReason: row.actual
      ? `broadcast offset from actual off ${row.clock}; ${date.reason}`
      : `broadcast offset from scheduled post ${row.clock}; ${date.reason}`,
    publishedAt: upload.publishedAt,
    durationSec: duration,
    session: session || cardSessionOfRace(row.race.track, row.race.startTime),
  }));
}

export function matchBroadcastUploads(
  uploads: ChannelUpload[],
  channels: RaceVideoChannel[],
  races: BroadcastRace[],
): ParsedRaceVideo[] {
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  const out: ParsedRaceVideo[] = [];
  for (const upload of uploads) {
    const channel = byId.get(upload.channelId);
    if (!channel) continue;
    out.push(...matchBroadcastUpload(upload, channel, races));
  }
  return out;
}
