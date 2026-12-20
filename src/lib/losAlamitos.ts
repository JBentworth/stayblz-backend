/** Los Alamitos morning-work video pages. Stayblz credits the track and does not claim the footage. */
import { cleanHorseLabel } from "./workoutIndexPlan";

export const LA_USER_AGENT = "StayblzWorkoutBot/1.0 (+https://stayblz-app.com; workout catalog)";
export const LA_CREDIT = "Video: Los Alamitos Race Course";
export const LA_ORIGIN = "https://www.losalamitos.com";
export const LA_BACKFILL_DAYS = 90;
export const LA_DAILY_LOOKBACK_DAYS = 45;

/** Daily lookback after the 90-day backfill. Unset or invalid keeps 45 days. */
export function laDailyLookbackDays(value = process.env.WORKOUTS_LOSALAMITOS_LOOKBACK_DAYS) {
  const n = Number(String(value ?? "").trim());
  if (Number.isInteger(n) && n >= 1) return Math.min(n, LA_BACKFILL_DAYS);
  return LA_DAILY_LOOKBACK_DAYS;
}

export type GateSide = "inside" | "outside" | null;

export type LaHorse = {
  name: string;
  gate: GateSide;
  time: string;
  breeding: string;
  sire: string;
  dam: string;
  trainer: string;
  owner: string;
  breed: string | null;
};

export type LaClip = {
  setNumber: number;
  workDate: string;
  movUrl: string;
  wmvUrl: string | null;
  pageUrl: string;
  horses: LaHorse[];
};

const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();

/** 10/10/2026, YYYY-MM-DD, or a wdate query → YYYY-MM-DD. */
export function laWorkDate(html: string, pageUrl: string) {
  const text = html.replace(/<[^>]+>/g, " ");
  const fromPage = /Workout Videos:\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(text);
  const fromUrl = /[?&]wdate=(\d{1,2})%2F(\d{1,2})%2F(\d{4})/i.exec(pageUrl) ?? /[?&]wdate=(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(pageUrl);
  const iso = /[?&]wdate=(\d{4})-(\d{2})-(\d{2})/i.exec(pageUrl);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const parts = fromPage ?? fromUrl;
  if (!parts) return "";
  const month = parts[1].padStart(2, "0");
  const day = parts[2].padStart(2, "0");
  return `${parts[3]}-${month}-${day}`;
}

function horseCell(raw: string): Omit<LaHorse, "breeding" | "sire" | "dam" | "trainer" | "owner"> | null {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const gateMatch = /\(\s*(inside|outside)\s*\)/i.exec(text);
  const timeMatch = /:\s*\d+(?:\.\d+)?/.exec(text);
  const cleaned = cleanHorseLabel(text);
  if (!cleaned.name) return null;
  return {
    name: cleaned.name,
    gate: gateMatch ? (gateMatch[1].toLowerCase() as GateSide) : null,
    time: (timeMatch?.[0] ?? "").replace(/\s+/g, ""),
    breed: cleaned.breed,
  };
}

function breedingParts(raw: string) {
  const breeding = raw.replace(/\s+/g, " ").trim();
  const cross = /^(.+?)\s+x\s+(.+)$/i.exec(breeding);
  return { breeding, sire: cross?.[1]?.trim() ?? "", dam: cross?.[2]?.trim() ?? "" };
}

function people(raw: string) {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return { trainer: "", owner: "" };
  const parts = text.split(/\s+\/\s+/);
  if (parts.length >= 2) return { trainer: parts[0].trim(), owner: parts.slice(1).join(" / ").trim() };
  return { trainer: text, owner: "" };
}

/**
 * One WorkVideos.aspx page → clips. A set with two horses shares one file and keeps each gate side.
 * The horse's name is the Horse column ("Seperate Foosie (inside) :13.2"). The file name is only
 * YYYYMMDD-set, so a row with a video and a blank Horse cell has no name.
 */
export function parseLosAlamitosVideos(html: string, pageUrl: string): LaClip[] {
  const workDate = laWorkDate(html, pageUrl);
  const blocks = html.split(/bgcolor="#E17546"/i);
  const clips: LaClip[] = [];
  for (const block of blocks) {
    const mov = /href="(https:\/\/larc\.biz\/workouts\/\d{8}-\d+\.mov)"/i.exec(block)?.[1] ?? "";
    const wmv = /href="(https:\/\/larc\.biz\/workouts\/\d{8}-\d+\.wmv)"/i.exec(block)?.[1] ?? null;
    if (!mov && !wmv) continue;
    const setNumber = Number(/>\s*(\d+)\s*<\/td>/i.exec(block)?.[1] ?? "0");
    const cells = [...block.matchAll(/<td style="font-family: Arial; font-size: \.85em">([\s\S]*?)<\/td>/gi)].map((m) => textOf(m[1]));
    const horses: LaHorse[] = [];
    for (let i = 0; i + 2 < cells.length; i += 3) {
      const horse = horseCell(cells[i]);
      if (!horse) continue;
      const bred = breedingParts(cells[i + 1] ?? "");
      const who = people(cells[i + 2] ?? "");
      horses.push({ ...horse, ...bred, ...who });
    }
    if (!horses.length || !setNumber) continue;
    clips.push({
      setNumber,
      workDate,
      movUrl: mov || (wmv ?? ""),
      wmvUrl: mov ? wmv : null,
      pageUrl,
      horses,
    });
  }
  return clips;
}

/** Last `days` calendar dates, newest first, as M/D/YYYY for the wdate query. */
export function recentWorkDates(days: number, now = new Date()) {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    out.push(`${day.getUTCMonth() + 1}/${day.getUTCDate()}/${day.getUTCFullYear()}`);
  }
  return out;
}

export function workVideosUrl(wdate: string) {
  return `${LA_ORIGIN}/WorkVideos.aspx?wdate=${encodeURIComponent(wdate)}`;
}

/** Missing robots.txt allows the crawl. A Disallow of / or the video path stops it. */
export function robotsAllowsWorkouts(body: string | null, status: number) {
  if (status === 404 || body == null) return true;
  if (status >= 400) return false;
  const lines = body.split(/\r?\n/).map((line) => line.trim());
  let applies = false;
  for (const line of lines) {
    const agent = /^user-agent:\s*(.+)$/i.exec(line);
    if (agent) {
      const name = agent[1].trim().toLowerCase();
      applies = name === "*" || name.includes("stayblz");
      continue;
    }
    if (!applies) continue;
    const disallow = /^disallow:\s*(.*)$/i.exec(line);
    if (!disallow) continue;
    const path = disallow[1].trim();
    if (path === "/" || path.toLowerCase().startsWith("/workvideos") || path.toLowerCase().startsWith("/workouts")) return false;
  }
  return true;
}
