import { postTimeUtc } from "./raceTime";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = "(january|february|march|april|may|june|july|august|september|october|november|december)";
const TITLE_RACE = new RegExp(`^(.+?)\\s+${MONTH}\\s+(\\d{1,2}),?\\s+(\\d{4})\\s+race\\s+(\\d{1,2})\\b`, "i");

export function compactName(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function tracksMatch(left: string, right: string) {
  const a = compactName(left);
  const b = compactName(right);
  return a.length > 2 && b.length > 2 && (a.includes(b) || b.includes(a));
}

/** "Gulfstream Park December 12, 2026 Race 11" or "Mohawk, Sbred, December 12, 2026 Race 8". */
export function titleRace(title: string): { track: string; date: string; raceNumber: number } | null {
  const found = TITLE_RACE.exec(title.trim());
  if (!found) return null;
  const month = MONTHS.indexOf(found[2].toLowerCase());
  if (month < 0) return null;
  const day = Number(found[3]);
  const date = `${found[4]}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const check = new Date(`${date}T12:00:00Z`);
  if (check.getUTCDate() !== day) return null;
  return { track: found[1].replace(/[, ]+$/g, "").trim(), date, raceNumber: Number(found[5]) };
}

export function fullCardTitle(title: string) {
  return /live stream|full card|nighttime meet|night card/i.test(title) && !titleRace(title);
}

/**
 * Where a race starts inside a full-card stream: three minutes before the posted time,
 * measured from the stream's actual start. Never before 0 and never at or past the end.
 */
export function postOffsetStart(input: {
  date: string;
  postTime: string;
  zone: string;
  streamStartedAt: string;
  durationSec: number | null;
}): { startSec: number; confidence: "medium"; method: "post_offset"; label: "Approx" } | null {
  const post = postTimeUtc(input.date, input.postTime, input.zone);
  const stream = Date.parse(input.streamStartedAt);
  if (!post || !Number.isFinite(stream)) return null;
  const raw = Math.round((Date.parse(post) - 3 * 60_000 - stream) / 1000);
  let startSec = Math.max(0, raw);
  if (input.durationSec !== null) {
    if (input.durationSec <= 0) return null;
    if (startSec >= input.durationSec) startSec = input.durationSec - 1;
  }
  return { startSec, confidence: "medium", method: "post_offset", label: "Approx" };
}

export interface SegmentVideo {
  id: string;
  title: string;
  track: string | null;
  kind: string;
  startedAt: string | null;
  durationSec: number | null;
}

export interface SegmentRace {
  id: string;
  date: string;
  track: string;
  number: number;
  postTime: string;
  zone: string;
}

export interface SegmentDraft {
  raceId: string;
  videoId: string;
  startSec: number | null;
  method: "title" | "post_offset";
  confidence: "high" | "medium";
}

/** Per-race titles win. A full-card stream is an approximate post-time offset. */
export function planSegments(races: SegmentRace[], videos: SegmentVideo[]): SegmentDraft[] {
  const drafts: SegmentDraft[] = [];
  const titled = new Set<string>();
  for (const video of videos) {
    const named = titleRace(video.title);
    if (!named) continue;
    const race = races.find((row) => row.date === named.date && row.number === named.raceNumber && tracksMatch(row.track, named.track));
    if (!race) continue;
    titled.add(`${race.id}:${video.id}`);
    drafts.push({ raceId: race.id, videoId: video.id, startSec: 0, method: "title", confidence: "high" });
  }
  for (const video of videos) {
    if (!fullCardTitle(video.title) || !video.startedAt) continue;
    for (const race of races) {
      if (titled.has(`${race.id}:${video.id}`)) continue;
      if (!tracksMatch(race.track, video.track || video.title) || !race.postTime || !race.zone) continue;
      const offset = postOffsetStart({
        date: race.date,
        postTime: race.postTime,
        zone: race.zone,
        streamStartedAt: video.startedAt,
        durationSec: video.durationSec,
      });
      if (!offset) continue;
      drafts.push({ raceId: race.id, videoId: video.id, startSec: offset.startSec, method: "post_offset", confidence: "medium" });
    }
  }
  return drafts;
}
