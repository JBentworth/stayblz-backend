import { shownTrackName } from "./trackNames";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

/** Turn a stored slug such as `los-alamitos` into `Los Alamitos`. Named tracks stay as sent. */
export function historyTrackName(track: unknown, slug?: unknown): string | null {
  const raw = typeof track === "string" ? track.replace(/\s+/g, " ").trim() : "";
  const slugText = typeof slug === "string" ? slug.trim() : "";
  if (raw && !SLUG.test(raw)) return shownTrackName(raw, slugText) ?? raw;
  const fromSlug = shownTrackName(raw || slugText, slugText || raw);
  if (fromSlug) return fromSlug;
  if (raw) {
    return raw
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return null;
}

export function peakFigureFromAbout(about: unknown): number | null {
  if (typeof about !== "string" || !about.trim()) return null;
  const match = about.match(/\b(?:peak|best|top)\s+(?:speed\s+)?figure(?:\s+of)?\s+(\d{2,3})\b/i)
    ?? about.match(/\bfigure(?:\s+of)?\s+(\d{2,3})\b/i);
  if (!match) return null;
  const figure = Number(match[1]);
  return Number.isInteger(figure) && figure >= 1 && figure <= 200 ? figure : null;
}
