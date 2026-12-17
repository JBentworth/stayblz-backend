/**
 * After each A–Z index refresh, copy today's card (and the days beside it) into the FormFav archive.
 * The index already re-reads unfinished results. This adds the race form, predictions and track bias
 * the index never asked for, plus one results pass so a day still gets a raw body after a restart.
 *
 * One pass at a time. A race already stored from an earlier day is not fetched again. Yesterday through
 * two days ahead are fetched once per New York day so scratches and results replace the morning card
 * in the snapshot archive. FORMFAV_CAPTURE=off skips the schedule. Failures are counted and skipped.
 */
import { archiveEnabled } from "./formFavArchive";
import { FormFavError, fetchJson } from "./formFav";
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

export function captureCards(): Promise<CaptureResult> {
  if (running) return running;
  running = run().finally(() => {
    running = null;
  });
  return running;
}

async function heldCards(): Promise<Set<string> | null> {
  const { data, error } = await supabase
    .from("formfav_cards")
    .select("code,race_date,slug,race_number")
    .gte("race_date", idx.windowStart())
    .limit(20000);
  if (error) return null;
  return new Set((data ?? []).map((row: { code: string; race_date: string; slug: string; race_number: number }) =>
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
  if (seenDay !== today) {
    seen.clear();
    seenDay = today;
  }
  const yesterday = idx.shiftDay(today, -1);
  const ahead = idx.shiftDay(today, 2);
  const held = await heldCards();
  const jobs: Job[] = [];
  const biasQueued = new Set<string>();
  for (let date = idx.windowStart(); date <= ahead; date = idx.shiftDay(date, 1)) {
    const meetings = idx.indexedMeetings(date);
    if (!meetings) continue;
    const fresh = date >= yesterday && date <= ahead;
    for (const meeting of meetings) {
      if (!meeting.slug || (meeting.country !== "us" && meeting.country !== "ca")) continue;
      const params = { date, track: meeting.slug, country: meeting.country, race_code: meeting.code, timezone: "America/New_York" };
      const stored = held ? meetingStored(held, meeting.code, date, meeting.slug) : false;
      if ((fresh || !stored) && !seen.has(`results|${meeting.code}|${date}|${meeting.slug}`)) {
        jobs.push({ key: `results|${meeting.code}|${date}|${meeting.slug}`, path: "/results/meeting", params });
      }
      const biasKey = `bias|${meeting.code}|${meeting.slug}|${meeting.country}`;
      if (fresh && !seen.has(biasKey) && !biasQueued.has(biasKey)) {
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
        if (!fresh && held?.has(cardKey)) continue;
        const raceParams = { ...params, race: race.number };
        if (!seen.has(`form|${cardKey}`)) jobs.push({ key: `form|${cardKey}`, path: "/form", params: raceParams });
        if (!seen.has(`pred|${cardKey}`)) jobs.push({ key: `pred|${cardKey}`, path: "/predictions", params: raceParams });
      }
    }
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        if (seen.has(job.key)) continue;
        try {
          await fetchJson(job.path, job.params);
          seen.add(job.key);
          if (job.path === "/form") result.races += 1;
        } catch (error) {
          result.failed += 1;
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
