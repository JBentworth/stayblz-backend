import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { utahToday } from "./appTime";
import { loadOfficialFinish } from "./stayblzAiRaceGrounding";
import { yieldLoop } from "./yieldLoop";

/**
 * Records a race briefing projection and scores it after official results.
 * A missing table is a no-op. Calibration uses only scored rows.
 */

type Row = Record<string, any>;

export type ProjectedPick = {
  rank: number;
  programNumber: string | null;
  horseName: string;
};

export type ModelTrackRecord = {
  gradedRaces: number;
  topPickWinPct: number;
  topPickItmPct: number;
  exactaHitPct: number;
  byTrack: { trackName: string; gradedRaces: number; topPickWinPct: number }[];
  bySurface: { surface: string; gradedRaces: number; topPickWinPct: number }[];
  byClass: { classText: string; gradedRaces: number; topPickWinPct: number }[];
  summary: string;
};

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function pct(part: number, whole: number) {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 10;
}

function missing(error: { code?: string; message?: string } | null) {
  return !!error && schemaMissing(error);
}

export async function recordBriefingOutcome(input: {
  userId: string;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  surface: string | null;
  distance: string | null;
  classText: string | null;
  projectedOrder: ProjectedPick[];
  keyAngles: string[];
}) {
  const top = input.projectedOrder[0] ?? null;
  const { error } = await supabase.from("stayblz_ai_race_briefing_outcomes").insert({
    user_id: input.userId,
    track_name: input.trackName.slice(0, 80),
    race_date: input.raceDate,
    race_number: input.raceNumber,
    surface: input.surface,
    distance: input.distance,
    class_text: input.classText,
    projected_order: input.projectedOrder,
    top_pick_name: top?.horseName ?? null,
    top_pick_program: top?.programNumber ?? null,
    key_angles: input.keyAngles.slice(0, 8),
  });
  if (error && !missing(error)) warnOnce("stayblz-ai-briefing-save", "[stayblz-ai] a race briefing projection could not be saved.");
}

function sameHorse(a: string | null | undefined, b: string | null | undefined) {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

type Placed = { horseName: string | null; programNumber: string | null };
/** The same horse by name, or by program number when both have one (two missing numbers are not a match). */
export function samePick(finished: Placed | null | undefined, picked: Placed | null | undefined) {
  if (!finished || !picked) return false;
  return sameHorse(finished.horseName, picked.horseName) || (!!picked.programNumber && finished.programNumber === picked.programNumber);
}

/** Results arrive within days. Older unscored races would otherwise fill every batch and hold back newer ones. */
const SCORE_WINDOW_DAYS = 21;

export async function scorePendingBriefings(limit = 40) {
  const pending = await supabase
    .from("stayblz_ai_race_briefing_outcomes")
    .select("id,track_name,race_date,race_number,projected_order,top_pick_name,top_pick_program")
    .is("scored_at", null)
    .gte("race_date", utahToday(new Date(Date.now() - SCORE_WINDOW_DAYS * 86_400_000)))
    .lte("race_date", utahToday())
    .order("created_at", { ascending: true })
    .limit(limit);
  if (pending.error) {
    if (!missing(pending.error)) warnOnce("stayblz-ai-briefing-pending", "[stayblz-ai] unscored race briefings could not be read.");
    return 0;
  }
  let scored = 0;
  for (const row of (pending.data ?? []) as Row[]) {
    const official = await loadOfficialFinish(String(row.track_name), String(row.race_date).slice(0, 10), Number(row.race_number));
    if (!official?.finish.length) continue;
    const winner = official.finish.find((item) => item.finish === 1) ?? null;
    const second = official.finish.find((item) => item.finish === 2) ?? null;
    const projected = Array.isArray(row.projected_order) ? (row.projected_order as ProjectedPick[]) : [];
    const top = projected[0];
    const next = projected[1];
    const topFinish = official.finish.find((item) => samePick(item, top));
    const topPickWon = samePick(winner, top);
    const topPickItm = !!(topFinish && topFinish.finish >= 1 && topFinish.finish <= 3);
    const exactaHit = samePick(winner, top) && samePick(second, next);
    const saved = await supabase
      .from("stayblz_ai_race_briefing_outcomes")
      .update({
        official_order: official.finish,
        top_pick_won: topPickWon,
        top_pick_itm: topPickItm,
        exacta_hit: exactaHit,
        scored_at: new Date().toISOString(),
        surface: official.surface,
        class_text: official.conditions,
      })
      .eq("id", row.id);
    if (!saved.error) scored += 1;
    await yieldLoop();
  }
  return scored;
}

function slice(rows: Row[], key: "track_name" | "surface" | "class_text", label: string) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const name = text(row[key], 80);
    if (!name) continue;
    const list = groups.get(name) ?? [];
    list.push(row);
    groups.set(name, list);
  }
  return [...groups.entries()]
    .map(([name, list]) => ({
      [label]: name,
      gradedRaces: list.length,
      topPickWinPct: pct(list.filter((row) => row.top_pick_won === true).length, list.length),
    }))
    .sort((a, b) => b.gradedRaces - a.gradedRaces)
    .slice(0, 6);
}

export async function loadModelTrackRecord(): Promise<ModelTrackRecord | null> {
  const found = await supabase
    .from("stayblz_ai_race_briefing_outcomes")
    .select("track_name,surface,class_text,top_pick_won,top_pick_itm,exacta_hit,scored_at")
    .order("created_at", { ascending: false })
    .limit(400);
  if (found.error) {
    if (!missing(found.error)) warnOnce("stayblz-ai-briefing-record", "[stayblz-ai] scored race briefings could not be read.");
    return null;
  }
  const rows = ((found.data ?? []) as Row[]).filter((row) => row.scored_at);
  if (!rows.length) return null;
  const wins = rows.filter((row) => row.top_pick_won === true).length;
  const itm = rows.filter((row) => row.top_pick_itm === true).length;
  const exacta = rows.filter((row) => row.exacta_hit === true).length;
  const summary = `From ${rows.length} graded Stayblz AI race briefings: top pick won ${pct(wins, rows.length)}%, top pick finished in the top three ${pct(itm, rows.length)}%, exacta order hit ${pct(exacta, rows.length)}%.`;
  return {
    gradedRaces: rows.length,
    topPickWinPct: pct(wins, rows.length),
    topPickItmPct: pct(itm, rows.length),
    exactaHitPct: pct(exacta, rows.length),
    byTrack: slice(rows, "track_name", "trackName") as ModelTrackRecord["byTrack"],
    bySurface: slice(rows, "surface", "surface") as ModelTrackRecord["bySurface"],
    byClass: slice(rows, "class_text", "classText") as ModelTrackRecord["byClass"],
    summary,
  };
}

let scoring = false;

export function startRaceBriefingScoring() {
  if (process.env.NODE_ENV === "test") return false;
  if (scoring) return true;
  scoring = true;
  const tick = () => {
    void import("./bootQueue.js")
      .then(({ enqueueWarmJob }) =>
        enqueueWarmJob("briefing-score", () =>
          scorePendingBriefings().then(() => undefined).catch(() => warnOnce("stayblz-ai-briefing-score", "[stayblz-ai] race briefing scoring did not finish.")),
        ),
      )
      .catch(() => undefined);
  };
  tick();
  setInterval(tick, 10 * 60_000).unref();
  return true;
}
