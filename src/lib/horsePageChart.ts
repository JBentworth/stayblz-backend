/**
 * In-app race chart for a public horse page.
 * Used only while FEATURE_HORSE_PAGE_HISTORY_1223 is exactly on.
 * Stored Stayblz charts and cached FormFav results are read first. FormFav is
 * called only for that one race, and the trimmed chart is cached. No bulk preload.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { meetings as formFavMeetings, race as formFavRace } from "./formFav";
import { horseKey } from "./formFavIndex";
import { canonicalTrack } from "./trackNames";
import { trackTimezone } from "./trackTimezone";
import { normalizeTrackKey } from "./sportingLifeHistory";
import { horseNameKey } from "./entriesEnrich";

export type ChartRaceHint = {
  date: string;
  track: string | null;
  raceNumber: number | null;
  finishPosition: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
  condition: string | null;
  raceClass: string | null;
  raceType: string | null;
  jockey: string | null;
  trainer: string | null;
  purse: number | null;
  finalTime: string | null;
  winnerTime: string | null;
  odds: string | null;
  weight: string | null;
  postPosition: number | null;
  chartUrl: string | null;
  source: string | null;
};

export type ChartRunner = {
  finish: number | null;
  name: string;
  post: number | null;
  program: string | null;
  margin: string | null;
  odds: string | null;
  jockey: string | null;
  trainer: string | null;
  weight: string | null;
  time: string | null;
};

export type PublicRaceChart = {
  date: string;
  track: string | null;
  raceNumber: number | null;
  code: "gallops" | "harness";
  horseName: string;
  finishPosition: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
  condition: string | null;
  raceClass: string | null;
  purse: string | null;
  finalTime: string | null;
  winnerTime: string | null;
  fractions: string[];
  finishOrder: ChartRunner[];
  horse: ChartRunner | null;
  source: string;
  chartUrl: string | null;
};

type Row = Record<string, unknown>;

/** Race-level chart. Horse name, finish, and the horse line are filled per request. */
type RaceChartCache = Omit<PublicRaceChart, "horseName" | "finishPosition" | "horse">;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const memory = new Map<string, { at: number; chart: RaceChartCache }>();
const MEMORY_MS = 24 * 60 * 60_000;

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function sameHorseName(left: string, right: string) {
  const a = horseNameKey(left);
  const b = horseNameKey(right);
  return !!a && a === b;
}

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function day(value: unknown): string | null {
  const raw = String(value ?? "").slice(0, 10);
  return DAY.test(raw) ? raw : null;
}

function int(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) ? n : null;
}

function oddsText(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return text(value, 20);
}

function chartKey(code: string, date: string, track: string | null, raceNumber: number | null) {
  return `${code}|${date}|${normalizeTrackKey(track) || fold(track ?? "")}|${raceNumber ?? ""}`;
}

function trackSlug(track: string | null) {
  return canonicalTrack(track)?.key ?? (track ? fold(track).replace(/ /g, "-") : "");
}

function usableRaceNumber(raceNumber: number | null | undefined) {
  return typeof raceNumber === "number" && Number.isInteger(raceNumber) && raceNumber >= 1 ? raceNumber : null;
}

function fullFinishOrder(chart: { finishOrder: ChartRunner[]; fieldSize: number | null }) {
  if (chart.finishOrder.length > 1) return true;
  return chart.finishOrder.length === 1 && chart.fieldSize === 1;
}

function horseInOrder(order: unknown, horseName: string) {
  if (!Array.isArray(order)) return false;
  return order.some((item) => {
    if (!item || typeof item !== "object") return false;
    const name = text((item as Row).name ?? (item as Row).horse, 120);
    return !!name && sameHorseName(name, horseName);
  });
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (schemaMissing(error)) warnOnce("horse-race-charts", "horse_race_charts is not on this database yet.");
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function runnerFrom(row: Row, fallbackName = ""): ChartRunner | null {
  const name = text(row.name ?? row.horse, 120) ?? fallbackName;
  if (!name) return null;
  return {
    finish: int(row.finish) ?? int(row.position) ?? int(row.finishPosition),
    name,
    post: int(row.post) ?? int(row.barrier) ?? int(row.postPosition),
    program: text(row.program ?? row.number, 8),
    margin: text(row.margin ?? row.beatenLengths ?? row.beaten_lengths, 40),
    odds: oddsText(row.odds ?? row.startingPrice ?? row.starting_price),
    jockey: text(row.jockey ?? row.jockey_name),
    trainer: text(row.trainer ?? row.trainer_name),
    weight: text(row.weight, 20),
    time: text(row.time ?? row.runTime ?? row.finalTime, 40),
  };
}

function horseLine(order: ChartRunner[], horseName: string, race: ChartRaceHint | null): ChartRunner | null {
  const found = order.find((row) => sameHorseName(row.name, horseName));
  if (found) return found;
  if (!race) return null;
  return {
    finish: race.finishPosition,
    name: horseName,
    post: race.postPosition,
    program: race.postPosition != null ? String(race.postPosition) : null,
    margin: null,
    odds: race.odds,
    jockey: race.jockey,
    trainer: race.trainer,
    weight: race.weight,
    time: race.finalTime,
  };
}

function raceLevelChart(chart: PublicRaceChart | RaceChartCache | Row): RaceChartCache | null {
  const date = day(chart.date);
  if (!date) return null;
  const code = chart.code === "harness" ? "harness" : chart.code === "gallops" ? "gallops" : null;
  if (!code) return null;
  const order = Array.isArray(chart.finishOrder)
    ? chart.finishOrder
        .map((item) => (item && typeof item === "object" ? runnerFrom(item as Row) : null))
        .filter((item): item is ChartRunner => !!item)
    : [];
  return {
    date,
    track: text(chart.track),
    raceNumber: int(chart.raceNumber),
    code,
    fieldSize: int(chart.fieldSize),
    distance: text(chart.distance, 40),
    surface: text(chart.surface, 40),
    condition: text(chart.condition, 40),
    raceClass: text(chart.raceClass, 80),
    purse: text(chart.purse, 40),
    finalTime: text(chart.finalTime, 40),
    winnerTime: text(chart.winnerTime, 40),
    fractions: Array.isArray(chart.fractions) ? chart.fractions.map(String).filter(Boolean).slice(0, 12) : [],
    finishOrder: order,
    source: text(chart.source, 40) ?? "history",
    chartUrl: text(chart.chartUrl, 400),
  };
}

function personalizeChart(chart: RaceChartCache, horseName: string, race: ChartRaceHint | null): PublicRaceChart {
  const horse = horseLine(chart.finishOrder, horseName, race);
  return {
    ...chart,
    horseName,
    finishPosition: horse?.finish ?? race?.finishPosition ?? null,
    horse,
  };
}

function thinChart(code: "gallops" | "harness", horseName: string, race: ChartRaceHint): PublicRaceChart {
  const horse = horseLine([], horseName, race);
  return {
    date: race.date,
    track: race.track,
    raceNumber: race.raceNumber,
    code,
    horseName,
    finishPosition: race.finishPosition,
    fieldSize: race.fieldSize,
    distance: race.distance,
    surface: race.surface,
    condition: race.condition,
    raceClass: race.raceClass ?? race.raceType,
    purse: race.purse != null ? String(race.purse) : null,
    finalTime: race.finalTime,
    winnerTime: race.winnerTime,
    fractions: [],
    finishOrder: horse ? [horse] : [],
    horse,
    source: race.source ?? "history",
    chartUrl: race.chartUrl,
  };
}

function fromArchive(row: Row, code: "gallops" | "harness", horseName: string, race: ChartRaceHint | null): PublicRaceChart | null {
  const date = day(row.race_date);
  if (!date) return null;
  const order = (Array.isArray(row.finishing_order) ? row.finishing_order : [])
    .map((item) => (item && typeof item === "object" ? runnerFrom(item as Row) : null))
    .filter((item): item is ChartRunner => !!item)
    .sort((a, b) => (a.finish ?? 99) - (b.finish ?? 99));
  const horse = horseLine(order, horseName, race);
  return {
    date,
    track: text(row.track_name) ?? race?.track ?? null,
    raceNumber: int(row.race_number) ?? race?.raceNumber ?? null,
    code,
    horseName,
    finishPosition: horse?.finish ?? race?.finishPosition ?? null,
    fieldSize: int(row.starters) ?? race?.fieldSize ?? (order.length || null),
    distance: text(row.distance, 40) ?? race?.distance ?? null,
    surface: text(row.surface, 40) ?? race?.surface ?? null,
    condition: text(row.track_condition, 40) ?? race?.condition ?? null,
    raceClass: text(row.race_class, 80) ?? race?.raceClass ?? null,
    purse: text(row.purse, 40) ?? (race?.purse != null ? String(race.purse) : null),
    finalTime: text(row.final_time, 40) ?? race?.finalTime ?? null,
    winnerTime: race?.winnerTime ?? text(row.final_time, 40),
    fractions: Array.isArray(row.fractional_splits) ? row.fractional_splits.map(String).filter(Boolean).slice(0, 12) : [],
    finishOrder: order,
    horse,
    source: text(row.source, 40) ?? "results_archive",
    chartUrl: text(row.chart_url, 400) ?? race?.chartUrl ?? null,
  };
}

function fromFormFav(body: Awaited<ReturnType<typeof formFavRace>>, code: "gallops" | "harness", horseName: string, race: ChartRaceHint | null): PublicRaceChart | null {
  const packed = body as { results?: Row | null; form?: Row | null };
  const results = packed?.results ?? null;
  const form = packed?.form ?? null;
  const placings = Array.isArray(results?.placings) ? (results!.placings as Row[]) : [];
  const runners = Array.isArray(form?.runners) ? (form!.runners as Row[]) : [];
  const byName = new Map(runners.map((row) => [fold(String(row.name ?? "")), row]));
  const order = placings
    .map((row) => {
      const extra = byName.get(fold(String(row.name ?? ""))) ?? {};
      return runnerFrom({ ...extra, ...row });
    })
    .filter((item): item is ChartRunner => !!item)
    .sort((a, b) => (a.finish ?? 99) - (b.finish ?? 99));
  if (!order.length) return null;
  const horse = horseLine(order, horseName, race);
  const sectionals = results?.sectionals && typeof results.sectionals === "object" ? (results.sectionals as Row) : null;
  const fractions = Array.isArray(sectionals?.fractions)
    ? sectionals!.fractions.map(String)
    : Array.isArray(sectionals?.splits)
      ? (sectionals!.splits as unknown[]).map(String)
      : [];
  return {
    date: day(results?.date) ?? day(form?.date) ?? race?.date ?? "",
    track: text(results?.track) ?? text(form?.track) ?? race?.track ?? null,
    raceNumber: int(results?.raceNumber) ?? int(form?.raceNumber) ?? race?.raceNumber ?? null,
    code,
    horseName,
    finishPosition: horse?.finish ?? race?.finishPosition ?? null,
    fieldSize: int(results?.numberOfRunners) ?? int(form?.numberOfRunners) ?? race?.fieldSize ?? (order.length || null),
    distance: text(results?.distance, 40) ?? text(form?.distance, 40) ?? race?.distance ?? null,
    surface: race?.surface ?? null,
    condition: text(results?.condition, 40) ?? text(form?.condition, 40) ?? race?.condition ?? null,
    raceClass: text(results?.raceClass, 80) ?? text(form?.raceClass, 80) ?? race?.raceClass ?? null,
    purse: text(results?.prizeMoney, 40) ?? text(form?.prizeMoney, 40) ?? (race?.purse != null ? String(race.purse) : null),
    finalTime: text(sectionals?.officialTime, 40) ?? text(sectionals?.time, 40) ?? race?.finalTime ?? null,
    winnerTime: race?.winnerTime ?? text(sectionals?.officialTime, 40),
    fractions: fractions.filter(Boolean).slice(0, 12),
    finishOrder: order,
    horse,
    source: "formfav",
    chartUrl: race?.chartUrl ?? null,
  };
}

async function readCached(code: string, date: string, track: string | null, raceNumber: number | null): Promise<RaceChartCache | null> {
  const key = chartKey(code, date, track, raceNumber);
  const hit = memory.get(key);
  if (hit && Date.now() - hit.at < MEMORY_MS) return hit.chart;
  if (!raceNumber) return null;
  const trackNorm = normalizeTrackKey(track) || fold(track ?? "");
  if (!trackNorm) return null;
  const row = await quiet<Row>(() =>
    supabase
      .from("horse_race_charts")
      .select("payload,source,fetched_at")
      .eq("code", code)
      .eq("race_date", date)
      .eq("track_norm", trackNorm)
      .eq("race_number", raceNumber)
      .maybeSingle(),
  );
  const payload = row?.payload && typeof row.payload === "object" ? (row.payload as Row) : null;
  // Older rows stored the first horse's name and finish under this race key. Keep only race-level fields.
  const chart = payload ? raceLevelChart(payload) : null;
  if (!chart) return null;
  memory.set(key, { at: Date.now(), chart });
  return chart;
}

async function writeCached(chart: RaceChartCache) {
  const key = chartKey(chart.code, chart.date, chart.track, chart.raceNumber);
  memory.set(key, { at: Date.now(), chart });
  if (!chart.raceNumber) return;
  const trackNorm = normalizeTrackKey(chart.track) || fold(chart.track ?? "");
  if (!trackNorm) return;
  await quiet(() =>
    supabase.from("horse_race_charts").upsert(
      {
        code: chart.code,
        race_date: chart.date,
        track_norm: trackNorm,
        race_number: chart.raceNumber,
        track_name: chart.track,
        payload: chart,
        source: chart.source,
        fetched_at: new Date().toISOString(),
      },
      { onConflict: "code,race_date,track_norm,race_number" },
    ),
  );
}

function trackMatches(row: Row, track: string | null) {
  const slug = trackSlug(track);
  const wanted = normalizeTrackKey(track) || fold(track ?? "");
  const names = [row.track_slug, row.track_name, row.slug, row.track].map((value) => normalizeTrackKey(text(value)) || fold(String(value ?? "")));
  return names.includes(wanted) || (!!slug && names.includes(slug));
}

async function storedArchive(date: string, track: string | null, raceNumber: number | null, code: string, horseName: string): Promise<Row | null> {
  const slug = trackSlug(track);
  const query = supabase
    .from("results_archive_races")
    .select("race_date,track_slug,track_name,code,race_number,distance,surface,track_condition,race_class,purse,fractional_splits,final_time,starters,finishing_order,chart_url,source")
    .eq("race_date", date)
    .eq("code", code)
    .limit(40);
  const rows = await quiet<Row[]>(() => (raceNumber ? query.eq("race_number", raceNumber) : query));
  const matched = (rows ?? []).filter((row) => trackMatches(row, track) || (slug && trackMatches(row, slug)));
  if (raceNumber) return matched[0] ?? null;
  return matched.find((row) => horseInOrder(row.finishing_order, horseName)) ?? null;
}

async function storedFormFavRace(date: string, track: string | null, raceNumber: number | null, code: string, horseName: string) {
  const horse = await quiet<Row>(() =>
    supabase.from("formfav_horses").select("id").eq("horse_key", horseKey(horseName, code)).maybeSingle(),
  );
  if (!horse?.id) return null;
  const starts = await quiet<Row[]>(() =>
    supabase.from("formfav_starts").select("race_id,horse_id").eq("horse_id", horse.id).limit(80),
  );
  const raceIds = (starts ?? []).map((row) => row.race_id).filter(Boolean);
  if (!raceIds.length) return null;
  const races = await quiet<Row[]>(() =>
    supabase
      .from("formfav_races")
      .select("id,race_date,code,slug,track,country,race_number")
      .in("id", raceIds)
      .eq("race_date", date)
      .eq("code", code)
      .limit(40),
  );
  const matched = (races ?? []).filter((row) => trackMatches(row, track));
  const row = raceNumber ? matched.find((item) => int(item.race_number) === raceNumber) ?? matched[0] : matched[0];
  if (!row) return null;
  return { raceNumber: usableRaceNumber(int(row.race_number)), country: text(row.country, 8), slug: text(row.slug, 80) };
}

async function liveFormFav(
  code: "gallops" | "harness",
  date: string,
  track: string | null,
  raceNumber: number | null,
  horseName: string,
  countryHint: string | null,
) {
  const slug = trackSlug(track);
  if (!slug) return null;
  const timezone = trackTimezone(slug);
  let race = usableRaceNumber(raceNumber);
  const countries = [...new Set([countryHint, "us", "ca", "gb", "ire", "fr"].filter((value): value is string => !!value))];
  if (!race) {
    for (const zone of [timezone, "Europe/Paris", "Europe/Dublin", "America/New_York"]) {
      try {
        const dayCard = await formFavMeetings({ from: date, to: date, raceCodes: [code], countries, timezones: [zone] });
        const meeting = (dayCard.meetings ?? []).find((item) => trackMatches({ track: item.track, slug: item.slug }, track));
        if (!meeting) continue;
        const races = Array.isArray(meeting.races) ? meeting.races : [];
        for (const item of races.slice(0, 16)) {
          const number = usableRaceNumber(int((item as Row).number) ?? int((item as Row).raceNumber));
          if (!number) continue;
          try {
            const body = await formFavRace({
              date,
              track: text(meeting.slug, 80) || slug,
              race: number,
              raceCode: code,
              country: text(meeting.country, 8) || countries[0],
              timezone: zone,
            });
            const packed = body as { results?: Row | null; form?: Row | null };
            const names = [
              ...(Array.isArray(packed.results?.placings) ? packed.results!.placings : []),
              ...(Array.isArray(packed.form?.runners) ? packed.form!.runners : []),
            ];
            if (horseInOrder(names, horseName)) return body;
          } catch {
            /* Try the next race on this card. */
          }
        }
      } catch {
        /* Try the next timezone. */
      }
    }
    return null;
  }
  for (const country of countries) {
    try {
      return await formFavRace({ date, track: slug, race, raceCode: code, country, timezone });
    } catch {
      /* Try the next country FormFav may file this track under. */
    }
  }
  return null;
}

export function chartPath(code: string, name: string, race: Pick<ChartRaceHint, "date" | "track" | "raceNumber">) {
  const params = new URLSearchParams({ code, name, date: race.date });
  if (race.track) params.set("track", race.track);
  if (race.raceNumber != null) params.set("race", String(race.raceNumber));
  return `/api/public/racing-horses/history/chart?${params.toString()}`;
}

/** Compact chart already on the history row. Full finish order is loaded by the chart route. */
export function chartFromHistoryRace(code: "gallops" | "harness", horseName: string, race: ChartRaceHint): PublicRaceChart {
  return thinChart(code, horseName, race);
}

export async function loadPublicRaceChart(input: {
  code: string;
  name: string;
  date: string;
  track: string | null;
  raceNumber: number | null;
  race?: ChartRaceHint | null;
}): Promise<PublicRaceChart | null> {
  const code = input.code === "harness" ? "harness" : input.code === "gallops" ? "gallops" : null;
  const date = day(input.date);
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!code || !date || !name) return null;
  const race = input.race ?? null;
  let raceNumber = usableRaceNumber(input.raceNumber) ?? usableRaceNumber(race?.raceNumber ?? null);
  const archiveHit = await storedArchive(date, input.track, raceNumber, code, name);
  if (!raceNumber) raceNumber = usableRaceNumber(int(archiveHit?.race_number));
  const storedForm = await storedFormFavRace(date, input.track, raceNumber, code, name);
  if (!raceNumber) raceNumber = storedForm?.raceNumber ?? null;
  const cached = await readCached(code, date, input.track, raceNumber);
  if (cached && fullFinishOrder(cached)) return personalizeChart(cached, name, race);
  const archive = archiveHit ?? (await storedArchive(date, input.track, raceNumber, code, name));
  if (archive) {
    const chart = fromArchive(archive, code, name, race);
    const stored = chart ? raceLevelChart(chart) : null;
    if (chart && stored && fullFinishOrder(stored)) {
      await writeCached(stored);
      return personalizeChart(stored, name, race);
    }
  }
  const live = await liveFormFav(code, date, input.track, raceNumber, name, storedForm?.country ?? null);
  if (live) {
    const chart = fromFormFav(live, code, name, race);
    const stored = chart?.date ? raceLevelChart(chart) : null;
    if (chart && stored && fullFinishOrder(stored)) {
      await writeCached(stored);
      return personalizeChart(stored, name, race);
    }
  }
  return null;
}

export function clearHorsePageChartCache() {
  memory.clear();
}
