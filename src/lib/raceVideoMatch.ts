/**
 * Match an official track YouTube upload to a race.
 * A match is stored only when the title, description, upload date, or chapters
 * name the track, race day, and race. Timestamps are never guessed from post times.
 */
import { raceDayOf } from "./youtubeFeed";
import { clipWindow, paradeWindow, parseParadeChapters, parseRaceChapters } from "./youtubeRaceChapters";
import {
  canonicalTrackKey,
  raceVideoChannel,
  trackNamedInText,
  tracksForRaceChannel,
  type RaceVideoChannel,
} from "./raceVideoChannels";

export type RaceVideoSourceType = "per_race_replay" | "broadcast_timestamp";

export type ChannelUpload = {
  videoId: string;
  channelId: string;
  title: string;
  description: string;
  publishedAt: string;
  durationSec?: number | null;
  actualStartTime?: string | null;
  actualEndTime?: string | null;
  embeddable?: boolean | null;
};

export type ParsedRaceVideo = {
  videoId: string;
  channelId: string;
  title: string;
  track: string;
  trackKey: string;
  raceDate: string;
  raceNumber: number | null;
  stakesName: string | null;
  sourceType: RaceVideoSourceType;
  startSec: number | null;
  endSec: number | null;
  paradeStartSec: number | null;
  paradeEndSec: number | null;
  segments: { type: "parade" | "race"; startSec: number | null; endSec: number | null }[];
  confidence: number;
  matchReason: string;
  publishedAt: string;
  durationSec: number | null;
  session?: "" | "day" | "night";
};

const SKIP =
  /\b(preview|handicapping|talking horses|oaklawn today|fair grounds today|workout|work of the day|draw|interview|podcast|highlight reel|drone footage|qualifier|seminar|giveaway|replay show|brad thomas)\b/i;
const FULL_DAY =
  /full\s*card|live\s*stream|\blive racing\b|day at the races|america'?s day at the races|\breplays?\b|second delay|lone star live|kentucky downs racing live|nighttime|daytime meet|winter meet|winter daytime|winter thoroughbred/i;
const RACE_NUMBER =
  /\brace\s*(?:number\s*)?#?\s*(\d{1,2})\b|\bR(?:ACE)?\s*0?(\d{1,2})\b|\bR0?(\d{1,2})\b|PL#\d+_RACE\s*(\d{1,2})\b/i;
const PROGRAM_DATE = /\b(?:program\s+)?(\d{1,2})\s+(\d{1,2})\s+(20\d{2})\b/;
const STAKES = /\b((?:the\s+)?(?:\d+(?:st|nd|rd|th)\s+running of\s+)?[A-Z0-9][A-Za-z0-9'’.\- ]{3,60}(?:stakes|handicap|futurity|derby|oaks|mile|cup|classic))\b/i;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function isoDay(year: number, month: number, date: number): string | null {
  const d = new Date(Date.UTC(year, month, date));
  return d.getUTCMonth() === month && d.getUTCDate() === date ? d.toISOString().slice(0, 10) : null;
}

/** Racing day of an upload, using Eastern time so a late West Coast post stays on its card. */
export function publishRaceDay(publishedAt: string): string | null {
  const t = Date.parse(publishedAt);
  if (!Number.isFinite(t)) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(t));
}

function parts(day: string): { year: number; month: number; date: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), date: Number(m[3]) };
}

function programDate(text: string): string | null {
  const m = PROGRAM_DATE.exec(text);
  if (!m) return null;
  return isoDay(Number(m[3]), Number(m[1]) - 1, Number(m[2]));
}

function isoDateIn(text: string): string | null {
  const m = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(text);
  if (!m) return null;
  return isoDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/**
 * Race day for an upload. When the title names a month and day that match the
 * upload day but the year is wrong, the upload year wins. Gulfstream and Tampa
 * Bay Downs posted "January 1, 2026" videos on January 1, 2027.
 */
export function resolveRaceDate(title: string, description: string, publishedAt: string, nearbyShowDays: string[] = []): { date: string; reason: string } | null {
  const published = publishRaceDay(publishedAt);
  const titled = isoDateIn(title) ?? raceDayOf(title, publishedAt) ?? programDate(title) ?? isoDateIn(description) ?? raceDayOf(description, publishedAt) ?? programDate(description);
  if (titled && published) {
    const titleParts = parts(titled);
    const pubParts = parts(published);
    if (titleParts && pubParts && titleParts.month === pubParts.month && titleParts.date === pubParts.date && titleParts.year !== pubParts.year) {
      return { date: published, reason: "title month and day match the upload day; upload year used because the title year is wrong" };
    }
  }
  if (titled) {
    const titleParts = parts(titled);
    const show = nearbyShowDays.find((day) => {
      const showParts = parts(day);
      return !!titleParts && !!showParts && titleParts.month === showParts.month && titleParts.date === showParts.date;
    });
    if (show && show !== titled) {
      return { date: show, reason: "title month and day match a nearby Replay Show date" };
    }
    return { date: titled, reason: "date named in the title or description" };
  }
  if (published && (RACE_NUMBER.test(title) || FULL_DAY.test(title))) {
    return { date: published, reason: "no date in the title; upload day used for a race upload" };
  }
  return null;
}

export function raceNumberOf(title: string, description = ""): number | null {
  const text = `${title}\n${description}`;
  const program = /\brace\s*(?:number\s*)?#?\s*(\d{1,2})\s+program\b/i.exec(title);
  if (program) return Number(program[1]);
  const named = RACE_NUMBER.exec(title) ?? RACE_NUMBER.exec(description);
  if (!named) return null;
  const n = Number(named[1] ?? named[2] ?? named[3] ?? named[4]);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

function stakesNameOf(title: string): string | null {
  if (raceNumberOf(title)) return null;
  const m = STAKES.exec(title);
  if (!m) return null;
  return m[1].replace(/^the\s+/i, "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function isSkipped(title: string): boolean {
  if (SKIP.test(title)) return true;
  if (/\bpreview\b/i.test(title)) return true;
  return false;
}

function isFullDay(title: string, durationSec: number | null | undefined): boolean {
  if (FULL_DAY.test(title) && !raceNumberOf(title)) return true;
  if ((durationSec ?? 0) >= 3600 && !raceNumberOf(title)) return true;
  return false;
}

/** Nearby Replay Show titles, used to correct a wrong year on per-race uploads. */
export function replayShowDays(uploads: ChannelUpload[]): string[] {
  const days: string[] = [];
  for (const upload of uploads) {
    if (!/replay show/i.test(upload.title)) continue;
    const resolved = resolveRaceDate(upload.title, upload.description, upload.publishedAt);
    if (resolved) days.push(resolved.date);
  }
  return days;
}

function channelOf(upload: ChannelUpload, channels?: RaceVideoChannel[]): RaceVideoChannel | undefined {
  if (channels) return channels.find((channel) => channel.id === upload.channelId);
  return raceVideoChannel(upload.channelId);
}

/**
 * Parse one upload into zero or more race references.
 * Per-race videos win. A full-day broadcast yields a row only for a chapter that names the race.
 */
export function parseRaceUpload(upload: ChannelUpload, opts: { channels?: RaceVideoChannel[]; nearbyShowDays?: string[] } = {}): ParsedRaceVideo[] {
  if (!/^[A-Za-z0-9_-]{11}$/.test(upload.videoId)) return [];
  const channel = channelOf(upload, opts.channels);
  if (!channel) return [];
  if (isSkipped(upload.title)) return [];

  const date = resolveRaceDate(upload.title, upload.description, upload.publishedAt, opts.nearbyShowDays ?? []);
  if (!date) return [];
  const track = trackNamedInText(channel, `${upload.title} ${upload.description}`);
  if (!track) return [];
  const trackKey = canonicalTrackKey(track);
  if (!trackKey) return [];

  const durationSec = upload.durationSec ?? null;
  const raceNumber = raceNumberOf(upload.title, upload.description);
  const chapters = parseRaceChapters(`${upload.title}\n${upload.description}`);
  const paradeChapters = parseParadeChapters(`${upload.title}\n${upload.description}`);

  if (raceNumber && !isFullDay(upload.title, durationSec)) {
    const yearFixed = date.reason.includes("upload year");
    return [
      {
        videoId: upload.videoId,
        channelId: upload.channelId,
        title: upload.title.slice(0, 200),
        track,
        trackKey,
        raceDate: date.date,
        raceNumber,
        stakesName: null,
        sourceType: "per_race_replay",
        startSec: null,
        endSec: null,
        paradeStartSec: null,
        paradeEndSec: null,
        segments: [{ type: "race", startSec: null, endSec: null }],
        confidence: yearFixed ? 0.9 : 0.95,
        matchReason: `per-race replay; track ${track}; race ${raceNumber}; ${date.reason}`,
        publishedAt: upload.publishedAt,
        durationSec,
        session: "",
      },
    ];
  }

  if (chapters.length && (isFullDay(upload.title, durationSec) || chapters.length >= 2)) {
    const namedTracks = tracksForRaceChannel(channel);
    if (namedTracks.length > 1 && !trackNamedInText(channel, upload.title) && channel.track.includes("·")) {
      // A shared-channel broadcast must name the track, or every NYRA track would share one timestamp.
      if (!namedTracks.some((name) => upload.title.toLowerCase().includes(name.toLowerCase().split(" ")[0]))) return [];
    }
    const out: ParsedRaceVideo[] = [];
    for (const chapter of chapters) {
      const window = clipWindow(chapters, chapter.raceNumber);
      if (!window) continue;
      const parade = paradeWindow(paradeChapters, chapter.raceNumber, window.startSeconds);
      const segments: ParsedRaceVideo["segments"] = [];
      if (parade) segments.push({ type: "parade", startSec: parade.startSeconds, endSec: parade.endSeconds });
      segments.push({ type: "race", startSec: window.startSeconds, endSec: window.endSeconds });
      out.push({
        videoId: upload.videoId,
        channelId: upload.channelId,
        title: upload.title.slice(0, 200),
        track,
        trackKey,
        raceDate: date.date,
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
          ? `broadcast chapter "${chapter.label}" with post parade; ${date.reason}`
          : `broadcast chapter "${chapter.label}"; ${date.reason}`,
        publishedAt: upload.publishedAt,
        durationSec,
        session: /\bnight/i.test(upload.title) ? "night" : /\b(daytime|day card|winter meet|closing day)\b/i.test(upload.title) ? "day" : "",
      });
    }
    return out;
  }

  const stakes = isFullDay(upload.title, durationSec) || /\blive\s*stream\b/i.test(upload.title) ? null : stakesNameOf(upload.title);
  if (stakes) {
    return [
      {
        videoId: upload.videoId,
        channelId: upload.channelId,
        title: upload.title.slice(0, 200),
        track,
        trackKey,
        raceDate: date.date,
        raceNumber: null,
        stakesName: stakes,
        sourceType: "per_race_replay",
        startSec: null,
        endSec: null,
        paradeStartSec: null,
        paradeEndSec: null,
        segments: [{ type: "race", startSec: null, endSec: null }],
        confidence: 0.82,
        matchReason: `stakes replay "${stakes}"; ${date.reason}`,
        publishedAt: upload.publishedAt,
        durationSec,
        session: "",
      },
    ];
  }

  return [];
}

export function parseRaceUploads(uploads: ChannelUpload[], channels?: RaceVideoChannel[]): ParsedRaceVideo[] {
  const byChannel = new Map<string, ChannelUpload[]>();
  for (const upload of uploads) {
    const list = byChannel.get(upload.channelId) ?? [];
    list.push(upload);
    byChannel.set(upload.channelId, list);
  }
  const out: ParsedRaceVideo[] = [];
  for (const list of byChannel.values()) {
    const nearbyShowDays = replayShowDays(list);
    for (const upload of list) out.push(...parseRaceUpload(upload, { channels, nearbyShowDays }));
  }
  return out;
}

export function preferMatch(a: ParsedRaceVideo, b: ParsedRaceVideo): ParsedRaceVideo {
  if (a.sourceType !== b.sourceType) return a.sourceType === "per_race_replay" ? a : b;
  if (a.confidence !== b.confidence) return a.confidence > b.confidence ? a : b;
  return a.publishedAt >= b.publishedAt ? a : b;
}

export function foldStakes(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|running|of|stakes|handicap)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export { MONTHS };
