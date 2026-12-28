/**
 * Attach a stored Stayblz race result to a past stake.
 * Match only when track, date window, and stakes name all agree on one stored race
 * that already has a winner. Ambiguous or missing rows stay null. Never scrape.
 */
import { supabase } from "./supabase";
import { calendarDay } from "./nominationSeason";
import { stakeNamesMatch, trackNamesMatch } from "./nominationStakeStatus";

export type StakeResult = {
  raceDate: string;
  trackName: string;
  raceName: string;
  winner: string;
  runnerUp: string | null;
  third: string | null;
  chartUrl: string | null;
  source: "formfav" | "racing" | "results_archive";
  summary: string;
};

export type StakeMatchNeed = {
  raceId: string;
  raceName: string;
  trackName: string;
  trackSlug: string;
  dateStart: string | null;
  dateEnd: string | null;
  raceOn: string | null;
};

type StoredFinish = { finish: number; name: string };

type StoredRace = {
  raceDate: string;
  trackName: string;
  trackSlug: string;
  raceName: string;
  chartUrl: string | null;
  source: StakeResult["source"];
  finishes: StoredFinish[];
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function httpsUrl(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim() : "";
  return text.startsWith("https://") ? text : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function day(value: unknown): string | null {
  return calendarDay(value);
}

function inWindow(raceDate: string, need: StakeMatchNeed): boolean {
  if (!DATE.test(raceDate)) return false;
  const start = need.dateStart ?? need.raceOn;
  const end = need.dateEnd ?? need.raceOn ?? need.dateStart;
  if (!start && !end) return false;
  if (start && raceDate < start) return false;
  if (end && raceDate > end) return false;
  if (need.raceOn && !need.dateStart && !need.dateEnd) return raceDate === need.raceOn;
  return true;
}

function trackHit(need: StakeMatchNeed, stored: StoredRace): boolean {
  if (need.trackSlug && stored.trackSlug && need.trackSlug === stored.trackSlug) return true;
  return trackNamesMatch(need.trackName, stored.trackName) || trackNamesMatch(need.trackName, stored.trackSlug.replace(/-/g, " "));
}

function nameHit(need: StakeMatchNeed, stored: StoredRace): boolean {
  return stakeNamesMatch(need.raceName, stored.raceName);
}

function placed(finishes: StoredFinish[], n: number): string | null {
  const row = finishes.find((item) => item.finish === n);
  return row?.name || null;
}

function toResult(stored: StoredRace): StakeResult | null {
  const winner = placed(stored.finishes, 1);
  if (!winner) return null;
  const runnerUp = placed(stored.finishes, 2);
  const third = placed(stored.finishes, 3);
  const parts = [winner, runnerUp, third].filter(Boolean);
  return {
    raceDate: stored.raceDate,
    trackName: stored.trackName,
    raceName: stored.raceName,
    winner,
    runnerUp,
    third,
    chartUrl: stored.chartUrl,
    source: stored.source,
    summary: parts.join(", "),
  };
}

function dateSpan(needs: StakeMatchNeed[]): { from: string; to: string } | null {
  const days = needs.flatMap((need) => [need.dateStart, need.dateEnd, need.raceOn]).filter((value): value is string => !!value && DATE.test(value)).sort();
  if (!days.length) return null;
  return { from: days[0], to: days[days.length - 1] };
}

async function loadFormfav(from: string, to: string): Promise<StoredRace[]> {
  try {
    const races = await supabase
      .from("formfav_races")
      .select("id,race_date,slug,track,race_name,race_class")
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(2000);
    if (races.error || !races.data?.length) return [];
    const ids = races.data.map((row) => row.id).filter((id) => id != null);
    if (!ids.length) return [];
    const starts = await supabase.from("formfav_starts").select("race_id,horse_id,position").in("race_id", ids).limit(8000);
    if (starts.error) return [];
    const horseIds = [...new Set((starts.data ?? []).map((row) => row.horse_id).filter((id) => id != null))];
    const horses = horseIds.length
      ? await supabase.from("formfav_horses").select("id,horse_name").in("id", horseIds).limit(8000)
      : { data: [] as { id: number; horse_name: string }[], error: null };
    if (horses.error) return [];
    const horseName = new Map((horses.data ?? []).map((row) => [row.id, text(row.horse_name)]));
    const byRace = new Map<number, StoredFinish[]>();
    for (const row of starts.data ?? []) {
      const finish = Number(row.position);
      const name = horseName.get(row.horse_id) ?? "";
      if (!Number.isInteger(finish) || finish < 1 || !name) continue;
      const list = byRace.get(row.race_id) ?? [];
      list.push({ finish, name });
      byRace.set(row.race_id, list);
    }
    return (races.data as Record<string, unknown>[]).flatMap((row) => {
      const raceDate = day(row.race_date);
      const raceName = text(row.race_name) || text(row.race_class);
      if (!raceDate || !raceName) return [];
      return [{
        raceDate,
        trackName: text(row.track) || text(row.slug),
        trackSlug: text(row.slug),
        raceName,
        chartUrl: null,
        source: "formfav" as const,
        finishes: byRace.get(Number(row.id)) ?? [],
      }];
    });
  } catch {
    return [];
  }
}

async function loadArchive(from: string, to: string): Promise<StoredRace[]> {
  try {
    const races = await supabase
      .from("results_archive_races")
      .select("race_date,track_slug,track_name,race_class,chart_url,finishing_order")
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(2000);
    if (races.error || !races.data?.length) return [];
    return (races.data as Record<string, unknown>[]).flatMap((row) => {
      const raceDate = day(row.race_date);
      const raceName = text(row.race_class);
      if (!raceDate || !raceName) return [];
      const order = Array.isArray(row.finishing_order) ? row.finishing_order : [];
      const finishes: StoredFinish[] = [];
      for (const item of order) {
        if (!item || typeof item !== "object") continue;
        const finish = Number((item as { finish?: unknown }).finish);
        const name = text((item as { name?: unknown }).name);
        if (!Number.isInteger(finish) || finish < 1 || !name) continue;
        finishes.push({ finish, name });
      }
      return [{
        raceDate,
        trackName: text(row.track_name) || text(row.track_slug),
        trackSlug: text(row.track_slug),
        raceName,
        chartUrl: httpsUrl(row.chart_url),
        source: "results_archive" as const,
        finishes,
      }];
    });
  } catch {
    return [];
  }
}

async function loadRacing(from: string, to: string): Promise<StoredRace[]> {
  try {
    const days = await supabase
      .from("racing_days")
      .select("id,track_id,race_date,status")
      .eq("status", "published")
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(500);
    if (days.error || !days.data?.length) return [];
    const dayIds = days.data.map((row) => row.id);
    const trackIds = [...new Set(days.data.map((row) => row.track_id).filter(Boolean))];
    const [races, tracks] = await Promise.all([
      supabase.from("racing_races").select("id,day_id,name,race_type,status").in("day_id", dayIds).eq("status", "official").limit(2000),
      trackIds.length
        ? supabase.from("racing_tracks").select("id,name,code").in("id", trackIds).limit(200)
        : Promise.resolve({ data: [] as { id: string; name: string; code: string }[], error: null }),
    ]);
    if (races.error || tracks.error || !races.data?.length) return [];
    const raceIds = races.data.map((row) => row.id);
    const runners = await supabase
      .from("racing_runners")
      .select("race_id,horse_id,finish_position,scratched")
      .in("race_id", raceIds)
      .limit(8000);
    if (runners.error) return [];
    const horseIds = [...new Set((runners.data ?? []).map((row) => row.horse_id).filter(Boolean))];
    const horses = horseIds.length
      ? await supabase.from("racing_horses").select("id,name").in("id", horseIds).limit(8000)
      : { data: [] as { id: string; name: string }[], error: null };
    if (horses.error) return [];
    const horseName = new Map((horses.data ?? []).map((row) => [row.id, text(row.name)]));
    const dayById = new Map(days.data.map((row) => [row.id, row]));
    const trackById = new Map((tracks.data ?? []).map((row) => [row.id, row]));
    const byRace = new Map<string, StoredFinish[]>();
    for (const row of runners.data ?? []) {
      if (row.scratched) continue;
      const finish = Number(row.finish_position);
      const name = horseName.get(row.horse_id) ?? "";
      if (!Number.isInteger(finish) || finish < 1 || !name) continue;
      const list = byRace.get(row.race_id) ?? [];
      list.push({ finish, name });
      byRace.set(row.race_id, list);
    }
    return (races.data as Record<string, unknown>[]).flatMap((row) => {
      const dayRow = dayById.get(row.day_id as string);
      const raceDate = day(dayRow?.race_date);
      const raceName = text(row.name);
      if (!raceDate || !raceName) return [];
      const track = dayRow ? trackById.get(dayRow.track_id as string) : undefined;
      return [{
        raceDate,
        trackName: text(track?.name),
        trackSlug: "",
        raceName,
        chartUrl: null,
        source: "racing" as const,
        finishes: byRace.get(String(row.id)) ?? [],
      }];
    });
  } catch {
    return [];
  }
}

function pickMatch(need: StakeMatchNeed, stored: StoredRace[]): StakeResult | null {
  const hits = stored.filter((row) => inWindow(row.raceDate, need) && trackHit(need, row) && nameHit(need, row) && placed(row.finishes, 1));
  if (!hits.length) return null;
  const winners = new Set(hits.map((row) => placed(row.finishes, 1)));
  if (winners.size !== 1) return null;
  const ranked = [...hits].sort((a, b) => b.finishes.length - a.finishes.length || Number(!!b.chartUrl) - Number(!!a.chartUrl));
  return toResult(ranked[0]);
}

/** One verified stored result per past stake, or null when Stayblz has no unique match. */
export async function matchStakeResults(needs: StakeMatchNeed[]): Promise<Map<string, StakeResult | null>> {
  const out = new Map<string, StakeResult | null>();
  for (const need of needs) out.set(need.raceId, null);
  const span = dateSpan(needs);
  if (!span || !needs.length) return out;
  const [formfav, archive, racing] = await Promise.all([
    loadFormfav(span.from, span.to),
    loadArchive(span.from, span.to),
    loadRacing(span.from, span.to),
  ]);
  const stored = [...formfav, ...archive, ...racing];
  for (const need of needs) out.set(need.raceId, pickMatch(need, stored));
  return out;
}
