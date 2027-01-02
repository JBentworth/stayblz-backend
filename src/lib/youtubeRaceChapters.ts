/**
 * Race-day chapter markers from a YouTube title or description.
 * A clip is used only when a chapter names that race number. Nothing is guessed.
 */

export type RaceChapter = {
  raceNumber: number;
  startSeconds: number;
  label: string;
};

export type StoredClipMeta = {
  description: string;
  chapters: RaceChapter[];
};

const META_PREFIX = "ytmeta:";
const RACE_IN_LABEL = /\b(?:race|r)\s*#?\s*(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i;
const WORD_RACE: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

function raceNumberFromLabel(label: string): number | null {
  const race = RACE_IN_LABEL.exec(label);
  if (!race) return null;
  const raw = race[1].toLowerCase();
  const raceNumber = WORD_RACE[raw] ?? Number(raw);
  return Number.isInteger(raceNumber) && raceNumber >= 1 && raceNumber <= 20 ? raceNumber : null;
}
const TIME = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/;

function secondsOf(stamp: string): number | null {
  const match = TIME.exec(stamp);
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (![hours, minutes, seconds].every((n) => Number.isInteger(n) && n >= 0)) return null;
  if (minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

/** Chapters whose label names a race number, earliest first. */
export function parseRaceChapters(text: string): RaceChapter[] {
  if (!text) return [];
  const found = new Map<number, RaceChapter>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const timeFirst = /^((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[-–:]?\s*(.+)$/.exec(line);
    const timeLast = /^(.+?)\s+((?:\d{1,2}:)?\d{1,2}:\d{2})$/.exec(line);
    const stamp = timeFirst?.[1] ?? timeLast?.[2] ?? null;
    const label = (timeFirst?.[2] ?? timeLast?.[1] ?? "").trim();
    if (!stamp || !label) continue;
    if (/\b(post\s+)?parade\b/i.test(label)) continue;
    const raceNumber = raceNumberFromLabel(label);
    const startSeconds = secondsOf(stamp);
    if (raceNumber == null || startSeconds == null) continue;
    if (!found.has(raceNumber)) found.set(raceNumber, { raceNumber, startSeconds, label: label.slice(0, 120) });
  }
  return [...found.values()].sort((a, b) => a.startSeconds - b.startSeconds || a.raceNumber - b.raceNumber);
}

const PARADE_IN_LABEL = /\b(?:post\s+)?parade\b/i;

export type ParadeChapter = {
  raceNumber: number;
  startSeconds: number;
  label: string;
};

/** Chapters whose label names a race and says post parade. Nothing is inferred from a race chapter alone. */
export function parseParadeChapters(text: string): ParadeChapter[] {
  if (!text) return [];
  const found = new Map<number, ParadeChapter>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const timeFirst = /^((?:\d{1,2}:)?\d{1,2}:\d{2})\s*[-–:]?\s*(.+)$/.exec(line);
    const timeLast = /^(.+?)\s+((?:\d{1,2}:)?\d{1,2}:\d{2})$/.exec(line);
    const stamp = timeFirst?.[1] ?? timeLast?.[2] ?? null;
    const label = (timeFirst?.[2] ?? timeLast?.[1] ?? "").trim();
    if (!stamp || !label || !PARADE_IN_LABEL.test(label)) continue;
    const raceNumber = raceNumberFromLabel(label);
    const startSeconds = secondsOf(stamp);
    if (raceNumber == null || startSeconds == null) continue;
    if (!found.has(raceNumber)) found.set(raceNumber, { raceNumber, startSeconds, label: label.slice(0, 120) });
  }
  return [...found.values()].sort((a, b) => a.startSeconds - b.startSeconds || a.raceNumber - b.raceNumber);
}

/** Parade window only when a parade chapter and a later race chapter both exist. */
export function paradeWindow(paradeChapters: ParadeChapter[], raceNumber: number, raceStartSeconds: number | null): { startSeconds: number; endSeconds: number } | null {
  if (raceStartSeconds == null) return null;
  const parade = paradeChapters.find((chapter) => chapter.raceNumber === raceNumber);
  if (!parade || parade.startSeconds >= raceStartSeconds) return null;
  return { startSeconds: parade.startSeconds, endSeconds: raceStartSeconds };
}

export function encodeClipMeta(description: string, chapters = parseRaceChapters(description)): string {
  const payload: StoredClipMeta = {
    description: description.replace(/\s+/g, " ").trim().slice(0, 4000),
    chapters,
  };
  if (!payload.description && !payload.chapters.length) return "";
  return META_PREFIX + JSON.stringify(payload);
}

export function decodeClipMeta(ownerName: string | null | undefined, title = ""): StoredClipMeta {
  const raw = typeof ownerName === "string" ? ownerName : "";
  if (raw.startsWith(META_PREFIX)) {
    try {
      const parsed = JSON.parse(raw.slice(META_PREFIX.length)) as Partial<StoredClipMeta>;
      const description = typeof parsed.description === "string" ? parsed.description : "";
      const chapters = Array.isArray(parsed.chapters)
        ? parsed.chapters.filter((chapter): chapter is RaceChapter =>
            !!chapter && Number.isInteger(chapter.raceNumber) && Number.isInteger(chapter.startSeconds),
          )
        : parseRaceChapters(description);
      return { description, chapters: chapters.length ? chapters : parseRaceChapters(`${title}\n${description}`) };
    } catch {
      return { description: "", chapters: parseRaceChapters(title) };
    }
  }
  return { description: "", chapters: parseRaceChapters(`${title}\n${raw}`) };
}

/** Start of this race, and the next race start or a 4-minute cap. */
export function clipWindow(chapters: RaceChapter[], raceNumber: number): { startSeconds: number; endSeconds: number } | null {
  const ordered = [...chapters].sort((a, b) => a.startSeconds - b.startSeconds);
  const index = ordered.findIndex((chapter) => chapter.raceNumber === raceNumber);
  if (index < 0) return null;
  const startSeconds = ordered[index].startSeconds;
  const next = ordered[index + 1];
  const cap = startSeconds + 240;
  const endSeconds = next && next.startSeconds > startSeconds ? Math.min(next.startSeconds, cap) : cap;
  if (endSeconds <= startSeconds) return null;
  return { startSeconds, endSeconds };
}

export function raceClipEmbedUrl(videoId: string, startSeconds: number, endSeconds: number) {
  return `https://www.youtube-nocookie.com/embed/${videoId}?start=${startSeconds}&end=${endSeconds}&rel=0`;
}
