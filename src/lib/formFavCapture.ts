/**
 * After each A–Z index refresh, copy today's card (and the days beside it) into the FormFav archive.
 * The index already re-reads unfinished results. This adds the race form, predictions and track bias
 * the index never asked for, plus one results pass so a day still gets a raw body after a restart.
 *
 * One pass at a time. A race already stored is not fetched again, including after a restart.
 * FORMFAV_CAPTURE=off skips the schedule. Failures are counted and skipped.
 */
import { archiveEnabled, settleFormFavArchive } from "./formFavArchive";
import { FormFavError, backgroundFormFavPaused, fetchJson, pauseBackgroundFormFav } from "./formFav";
import { isDatabaseBusy } from "./dbBusy";
import { DatabaseBusyError, runAsBackground } from "./dbGate";
import * as idx from "./formFavIndex";
import { supabase } from "./supabase";

const PARALLEL = 3;
let seenDay = "";
const seen = new Set<string>();
let running: Promise<CaptureResult> | null = null;
let started = false;

export interface CaptureResult {
  races: number;
  failed: number;
}

/** For tests: forget which cards were fetched today. */
export function resetFormFavCapture() {
  seen.clear();
  seenDay = "";
  running = null;
}

async function invalidateClaimBoard() {
  try {
    const { refreshClaimBoardCache } = await import("./claimGame.js");
    refreshClaimBoardCache();
  } catch {
    // A capture pass still finishes when the board cache cannot be cleared.
  }
}

export function captureCards(): Promise<CaptureResult> {
  if (running) return running;
  running = runAsBackground(() => run())
    .then(async (result) => {
      if (result.races > 0) {
        try {
          await settleFormFavArchive();
        } catch {
          // The catalog write is best-effort. The board still rereads.
        }
        await invalidateClaimBoard();
      }
      return result;
    })
    .finally(() => {
      running = null;
    });
  return running;
}

async function heldCards(): Promise<Set<string> | null> {
  const { data, error } = await supabase
    .from("formfav_cards")
    .select("code,race_date,slug,race_number,condition,last_seen_at")
    .gte("race_date", idx.windowStart())
    .limit(20000);
  if (error) {
    if (isDatabaseBusy(error)) {
      pauseBackgroundFormFav();
      throw new DatabaseBusyError();
    }
    return null;
  }
  const today = idx.indexToday();
  const tomorrow = idx.shiftDay(today, 1);
  const refreshMs = 15 * 60_000;
  // The A–Z index writes a results card, including purse, before capture asks for form.
  // Today's and tomorrow's cards refresh after 15 minutes so a Dec 30 copy is not kept through New Year.
  return new Set((data ?? [])
    .filter((row: { condition?: string | null; race_date?: string; last_seen_at?: string | null }) => {
      if (!row.condition) return false;
      const date = String(row.race_date ?? "").slice(0, 10);
      if (date !== today && date !== tomorrow) return true;
      const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
      return Number.isFinite(seen) && Date.now() - seen <= refreshMs;
    })
    .map((row: { code: string; race_date: string; slug: string; race_number: number }) =>
      `${row.code}|${String(row.race_date).slice(0, 10)}|${row.slug}|${row.race_number}`));
}

function meetingStored(held: Set<string>, code: string, date: string, slug: string) {
  const prefix = `${code}|${date}|${slug}|`;
  for (const key of held) if (key.startsWith(prefix)) return true;
  return false;
}

interface Job {
  key: string;
  path: string;
  params: Record<string, string | number>;
}

async function run(): Promise<CaptureResult> {
  const result: CaptureResult = { races: 0, failed: 0 };
  if (!archiveEnabled()) return result;
  const today = idx.indexToday();
  if (seenDay !== today) seenDay = today;
  const ahead = idx.shiftDay(today, 2);
  if (backgroundFormFavPaused()) return result;
  let held: Set<string> | null;
  try {
    held = await heldCards();
  } catch (error) {
    if (error instanceof DatabaseBusyError || isDatabaseBusy(error)) {
      pauseBackgroundFormFav();
      return result;
    }
    throw error;
  }
  const jobs: Job[] = [];
  const biasQueued = new Set<string>();
  for (let date = idx.windowStart(); date <= ahead; date = idx.shiftDay(date, 1)) {
    const meetings = idx.indexedMeetings(date);
    if (!meetings) continue;
    for (const meeting of meetings) {
      if (!meeting.slug || (meeting.country !== "us" && meeting.country !== "ca")) continue;
      const params = { date, track: meeting.slug, country: meeting.country, race_code: meeting.code, timezone: "America/New_York" };
      const stored = held ? meetingStored(held, meeting.code, date, meeting.slug) : false;
      if (!stored && !seen.has(`results|${meeting.code}|${date}|${meeting.slug}`)) {
        jobs.push({ key: `results|${meeting.code}|${date}|${meeting.slug}`, path: "/results/meeting", params });
      }
      const biasKey = `bias|${meeting.code}|${meeting.slug}|${meeting.country}`;
      if (!stored && !seen.has(biasKey) && !biasQueued.has(biasKey)) {
        biasQueued.add(biasKey);
        jobs.push({
          key: biasKey,
          path: `/stats/track-bias/${encodeURIComponent(meeting.slug)}`,
          params: { race_code: meeting.code, country: meeting.country },
        });
      }
      for (const race of meeting.races) {
        if (!race.number) continue;
        const cardKey = `${meeting.code}|${date}|${meeting.slug}|${race.number}`;
        if (held?.has(cardKey)) continue;
        const liveDay = date === today || date === idx.shiftDay(today, 1);
        const raceParams = { ...params, race: race.number };
        if (liveDay || !seen.has(`form|${cardKey}`)) jobs.push({ key: `form|${cardKey}`, path: "/form", params: raceParams });
        if (liveDay || !seen.has(`pred|${cardKey}`)) jobs.push({ key: `pred|${cardKey}`, path: "/predictions", params: raceParams });
      }
    }
  }
  let next = 0;
  let stop = false;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (!stop && next < jobs.length) {
        if (backgroundFormFavPaused()) {
          stop = true;
          break;
        }
        const job = jobs[next++];
        const liveJob = job.key.includes(`|${today}|`) || job.key.includes(`|${idx.shiftDay(today, 1)}|`);
        if (!liveJob && seen.has(job.key)) continue;
        try {
          await fetchJson(job.path, job.params);
          seen.add(job.key);
          if (job.path === "/form") result.races += 1;
        } catch (error) {
          if (error instanceof DatabaseBusyError || isDatabaseBusy(error)) {
            pauseBackgroundFormFav();
            stop = true;
            break;
          }
          result.failed += 1;
          const detail = error instanceof FormFavError ? `formfav_${error.status}${error.reason ? ` ${error.reason}` : ""}` : "capture_failed";
          console.error(`[formfav-capture] ${job.path} ${job.key} failed: ${detail}`);
          if (error instanceof FormFavError && (error.status === 404 || error.status === 400)) seen.add(job.key);
        }
      }
    }),
  );
  return result;
}

/** Runs after every index refresh (index.ts, one pm2 process). */
export function startFormFavCapture() {
  if (started || process.env.FORMFAV_CAPTURE?.trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test" && process.env.FORMFAV_CAPTURE?.trim().toLowerCase() !== "on") return false;
  started = true;
  idx.onIndexRefreshed(() => void captureCards().catch(() => undefined));
  return true;
}
