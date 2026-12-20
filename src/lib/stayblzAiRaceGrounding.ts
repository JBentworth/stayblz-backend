import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { foldHorseName, type GroundRace, type GroundRunner } from "./stayblzAiGrounding";
import { StayblzAiUnavailable } from "./stayblzAiEngine";

/**
 * Extra stored facts for a race briefing. A missing table is an empty list.
 * A percentage is counted only from stored final finishes. Nothing here invents a number.
 */

type Row = Record<string, any>;

export type HistoryFact = {
  label: string;
  value: string;
};

export type SaleFact = {
  saleName: string | null;
  saleDate: string | null;
  hip: string | null;
  status: string | null;
  price: number | null;
  buyer: string | null;
  horseName: string | null;
};

export type StartFact = {
  raceDate: string;
  trackName: string | null;
  raceNumber: number | null;
  finish: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
};

export type WorkoutFact = {
  workDate: string;
  trackName: string | null;
  distance: string | null;
  time: string | null;
  note: string | null;
};

export type Connections = {
  trainer: string | null;
  trainerWinPct: number | null;
  trainerItmPct: number | null;
  trainerSampleSize: number | null;
  trainerTrackWinPct: number | null;
  trainerTrackSampleSize: number | null;
  jockey: string | null;
  jockeyWinPct: number | null;
  jockeyItmPct: number | null;
  jockeySampleSize: number | null;
  jockeyTrackWinPct: number | null;
  jockeyTrackSampleSize: number | null;
  comboStarts: number | null;
  comboWins: number | null;
  comboNote: string | null;
  notes: string[];
};

export type RunnerHistory = {
  horseName: string;
  facts: HistoryFact[];
  sales: SaleFact[];
  starts: StartFact[];
  workouts: WorkoutFact[];
  sireStudFee: number | null;
  missing: string[];
};

function text(value: unknown, max: number) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const trimmed = String(value).replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function foldTrack(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function rows(build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build();
  if (result.error) {
    if (schemaMissing(result.error)) return [] as Row[];
    throw new StayblzAiUnavailable();
  }
  return (result.data ?? []) as Row[];
}

function pct(part: number, whole: number) {
  if (whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

function money(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function objectText(value: unknown, keys: string[], max: number) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Row;
  for (const key of keys) {
    const found = text(row[key], max);
    if (found) return found;
  }
  return null;
}

export async function loadClaimHistory(horseNames: string[]) {
  const names = [...new Set(horseNames.map((name) => name.trim()).filter(Boolean))];
  if (!names.length) return [] as Row[];
  const found: Row[] = [];
  for (const name of names.slice(0, 20)) {
    const part = await rows(() =>
      supabase
        .from("claim_game_value_entries")
        .select("horse_name,track_name,race_date,race_number,claiming_price,sire,dam,dam_sire,age,sex,record_text,earnings_usd,own_black_type_text,first_dam,sales_history,why_value,layoff,risk_flags")
        .ilike("horse_name", name)
        .order("race_date", { ascending: false })
        .limit(6),
    );
    found.push(...part);
  }
  return found;
}

export async function loadScoutBriefs(trackName: string, raceDate: string, raceNumber: number) {
  const found = await rows(() =>
    supabase
      .from("claim_game_scout_briefs")
      .select("horse_name,track_name,race_date,race_number,claiming_price,sire,dam,dam_sire,summary_notes,cross_notes,published")
      .eq("race_date", raceDate)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const want = foldTrack(trackName);
  return found.filter((row) => row.published !== false && (!row.track_name || foldTrack(String(row.track_name)) === want));
}

export async function loadSalesForNames(horseNames: string[], parentNames: string[]) {
  const names = [...new Set([...horseNames, ...parentNames].map((name) => name.trim()).filter((name) => name.length >= 2))];
  if (!names.length) return [] as SaleFact[];
  const hips: Row[] = [];
  for (const name of names.slice(0, 30)) {
    const asHorse = await rows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("horse_name", name).limit(8));
    const asSire = await rows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("sire", name).limit(6));
    const asDam = await rows(() => supabase.from("auction_hips").select("id,sale_id,hip,horse_name,sire,dam").ilike("dam", name).limit(6));
    hips.push(...asHorse, ...asSire, ...asDam);
  }
  const unique = new Map(hips.map((row) => [String(row.id), row]));
  const ids = [...unique.keys()];
  if (!ids.length) return [] as SaleFact[];
  const sales = await rows(() => supabase.from("sales_history").select("hip_id,sale_id,hip,status,price,buyer,sale_date").in("hip_id", ids).limit(80));
  const saleIds = [...new Set(sales.map((row) => String(row.sale_id)).filter(Boolean))];
  const saleRows = saleIds.length ? await rows(() => supabase.from("auction_sales").select("id,name").in("id", saleIds).limit(40)) : [];
  const saleName = new Map(saleRows.map((row) => [String(row.id), text(row.name, 120)]));
  return sales.map((row) => {
    const hip = unique.get(String(row.hip_id));
    return {
      saleName: saleName.get(String(row.sale_id)) ?? null,
      saleDate: text(row.sale_date, 10),
      hip: text(row.hip ?? hip?.hip, 12),
      status: text(row.status, 20),
      price: money(row.price),
      buyer: text(row.buyer, 80),
      horseName: text(hip?.horse_name, 80),
    };
  });
}

export async function loadSireFees(sireNames: string[]) {
  const names = [...new Set(sireNames.map((name) => name.trim()).filter(Boolean))];
  const fees = new Map<string, number>();
  if (!names.length) return fees;
  const found = await rows(() => supabase.from("stallions").select("name,fee_cents,status").eq("status", "published").limit(200));
  for (const row of found) {
    const name = text(row.name, 80);
    const cents = Number(row.fee_cents);
    if (!name || !Number.isFinite(cents) || cents < 0) continue;
    if (names.some((want) => foldHorseName(want) === foldHorseName(name))) fees.set(foldHorseName(name), cents / 100);
  }
  return fees;
}

async function startsForHorse(runner: GroundRunner): Promise<StartFact[]> {
  const starts: StartFact[] = [];
  if (runner.horseId) {
    const history = await rows(() =>
      supabase
        .from("racing_horse_history")
        .select("race_date,track_name,race_number,finish_position,field_size,distance_value,distance_unit,surface")
        .eq("horse_id", runner.horseId)
        .order("race_date", { ascending: false })
        .limit(8),
    );
    for (const row of history) {
      const raceDate = text(row.race_date, 10);
      if (!raceDate) continue;
      starts.push({
        raceDate,
        trackName: text(row.track_name, 80),
        raceNumber: Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null,
        finish: Number.isInteger(Number(row.finish_position)) ? Number(row.finish_position) : null,
        fieldSize: Number.isInteger(Number(row.field_size)) ? Number(row.field_size) : null,
        distance: row.distance_value == null ? null : `${row.distance_value} ${text(row.distance_unit, 12) ?? ""}`.trim(),
        surface: text(row.surface, 20),
      });
    }
    const runners = await rows(() =>
      supabase.from("racing_runners").select("race_id,finish_position,scratched").eq("horse_id", runner.horseId).limit(20),
    );
    const raceIds = [...new Set(runners.map((row) => String(row.race_id)).filter(Boolean))];
    if (raceIds.length) {
      const races = await rows(() => supabase.from("racing_races").select("id,day_id,race_number,status,distance_value,distance_unit,surface").in("id", raceIds).limit(20));
      const official = races.filter((row) => row.status === "official");
      const dayIds = [...new Set(official.map((row) => String(row.day_id)).filter(Boolean))];
      const days = dayIds.length ? await rows(() => supabase.from("racing_days").select("id,track_id,race_date,status").in("id", dayIds).eq("status", "published").limit(20)) : [];
      const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
      const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(20)) : [];
      const dayById = new Map(days.map((row) => [String(row.id), row]));
      const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
      const raceById = new Map(official.map((row) => [String(row.id), row]));
      for (const row of runners) {
        if (row.scratched === true) continue;
        const race = raceById.get(String(row.race_id));
        const day = race ? dayById.get(String(race.day_id)) : null;
        if (!race || !day) continue;
        const raceDate = text(day.race_date, 10);
        if (!raceDate) continue;
        if (starts.some((start) => start.raceDate === raceDate && start.raceNumber === Number(race.race_number))) continue;
        starts.push({
          raceDate,
          trackName: trackById.get(String(day.track_id)) ?? null,
          raceNumber: Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null,
          finish: Number.isInteger(Number(row.finish_position)) ? Number(row.finish_position) : null,
          fieldSize: null,
          distance: race.distance_value == null ? null : `${race.distance_value} ${text(race.distance_unit, 12) ?? ""}`.trim(),
          surface: text(race.surface, 20),
        });
      }
    }
  }
  const saved = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("race_date,slug,race_number,position,scratched")
      .ilike("horse_name", runner.horseName)
      .order("race_date", { ascending: false })
      .limit(8),
  );
  for (const row of saved) {
    if (row.scratched === true) continue;
    const raceDate = text(row.race_date, 10);
    if (!raceDate) continue;
    const raceNumber = Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null;
    if (starts.some((start) => start.raceDate === raceDate && start.raceNumber === raceNumber)) continue;
    starts.push({
      raceDate,
      trackName: text(String(row.slug ?? "").replace(/-/g, " "), 80),
      raceNumber,
      finish: Number.isInteger(Number(row.position)) ? Number(row.position) : null,
      fieldSize: null,
      distance: null,
      surface: null,
    });
  }
  return starts.sort((a, b) => b.raceDate.localeCompare(a.raceDate)).slice(0, 8);
}

async function workoutsForHorse(runner: GroundRunner): Promise<WorkoutFact[]> {
  const works: WorkoutFact[] = [];
  if (runner.horseId) {
    const stored = await rows(() =>
      supabase
        .from("racing_workouts")
        .select("work_date,track_id,distance_value,distance_unit,time_seconds,note,status")
        .eq("horse_id", runner.horseId)
        .eq("status", "published")
        .order("work_date", { ascending: false })
        .limit(6),
    );
    const trackIds = [...new Set(stored.map((row) => String(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(12)) : [];
    const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
    for (const row of stored) {
      const workDate = text(row.work_date, 10);
      if (!workDate) continue;
      works.push({
        workDate,
        trackName: trackById.get(String(row.track_id)) ?? null,
        distance: row.distance_value == null ? null : `${row.distance_value} ${text(row.distance_unit, 12) ?? ""}`.trim(),
        time: row.time_seconds == null ? null : String(row.time_seconds),
        note: text(row.note, 40),
      });
    }
  }
  const saved = await rows(() =>
    supabase.from("formfav_workouts").select("work_date,track,detail").ilike("horse_name", runner.horseName).order("work_date", { ascending: false }).limit(6),
  );
  for (const row of saved) {
    const workDate = text(row.work_date, 10);
    if (!workDate || works.some((work) => work.workDate === workDate)) continue;
    const detail = row.detail && typeof row.detail === "object" ? (row.detail as Row) : {};
    works.push({
      workDate,
      trackName: text(row.track, 80),
      distance: text(detail.distance, 20),
      time: text(detail.time ?? detail.timeSeconds, 20),
      note: text(detail.note, 40),
    });
  }
  return works.slice(0, 6);
}

function claimFacts(rowsForHorse: Row[]) {
  const facts: HistoryFact[] = [];
  const latest = rowsForHorse[0];
  if (!latest) return facts;
  const record = text(latest.record_text, 80);
  const earnings = money(latest.earnings_usd);
  const black = text(latest.own_black_type_text, 240);
  const damBlack = objectText(latest.first_dam, ["black_type_text", "blackType", "text", "record"], 240);
  const layoff = latest.layoff && typeof latest.layoff === "object" ? (latest.layoff as Row) : {};
  const saleText = objectText(latest.sales_history, ["summary", "text", "note"], 240) ?? (typeof latest.sales_history === "string" ? text(latest.sales_history, 240) : null);
  if (record) facts.push({ label: "Record on file", value: record });
  if (earnings != null) facts.push({ label: "Career earnings on file", value: `$${earnings}` });
  if (black) facts.push({ label: "Black type on file", value: black });
  if (damBlack) facts.push({ label: "Dam record on file", value: damBlack });
  if (saleText) facts.push({ label: "Claim Game sales note", value: saleText });
  if (text(layoff.last_start_line, 200)) facts.push({ label: "Last start on file", value: String(layoff.last_start_line) });
  if (Number.isFinite(Number(layoff.days_since_last_start))) facts.push({ label: "Days since last start on file", value: String(layoff.days_since_last_start) });
  if (text(latest.why_value, 240)) facts.push({ label: "Claim Game note", value: String(latest.why_value).slice(0, 240) });
  return facts;
}

function recordFromStarts(starts: StartFact[]) {
  const finished = starts.filter((start) => start.finish != null && start.finish > 0);
  if (!finished.length) return null;
  const wins = finished.filter((start) => start.finish === 1).length;
  const seconds = finished.filter((start) => start.finish === 2).length;
  const thirds = finished.filter((start) => start.finish === 3).length;
  return `${finished.length} stored starts, ${wins}-${seconds}-${thirds}`;
}

export async function loadRunnerHistories(race: GroundRace | null, claimRows: Row[], sales: SaleFact[], sireFees: Map<string, number>): Promise<RunnerHistory[]> {
  const runners = race?.runners ?? [];
  const out: RunnerHistory[] = [];
  for (const runner of runners) {
    const claim = claimRows.filter((row) => foldHorseName(String(row.horse_name ?? "")) === foldHorseName(runner.horseName));
    const starts = await startsForHorse(runner);
    const workouts = await workoutsForHorse(runner);
    const horseSales = sales.filter((sale) => sale.horseName && foldHorseName(sale.horseName) === foldHorseName(runner.horseName));
    const facts = claimFacts(claim);
    const storedRecord = recordFromStarts(starts);
    if (storedRecord && !facts.some((fact) => fact.label === "Record on file")) facts.push({ label: "Record from stored finishes", value: storedRecord });
    if (runner.form) facts.push({ label: "Recent form string on file", value: runner.form });
    if (runner.last20) facts.push({ label: "Last 20 on file", value: runner.last20 });
    const missing = [
      facts.some((fact) => /earnings/i.test(fact.label)) ? "" : "career earnings not on file",
      facts.some((fact) => /record/i.test(fact.label)) ? "" : "career record not on file",
      facts.some((fact) => /black type/i.test(fact.label)) ? "" : "black type not on file",
      horseSales.length ? "" : "auction sales history not on file",
      starts.length ? "" : "prior race results not on file",
      workouts.length ? "" : "workouts not on file",
    ].filter(Boolean);
    out.push({
      horseName: runner.horseName,
      facts,
      sales: horseSales,
      starts,
      workouts,
      sireStudFee: runner.sire ? sireFees.get(foldHorseName(runner.sire)) ?? null : null,
      missing,
    });
  }
  return out;
}

async function comboRecord(trainer: string | null, jockey: string | null) {
  if (!trainer || !jockey) return { starts: null as number | null, wins: null as number | null, note: "Trainer-jockey combo is not on file." };
  const entries = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("position,scratched,jockey_name,trainer_name")
      .ilike("trainer_name", trainer)
      .ilike("jockey_name", jockey)
      .limit(200),
  );
  const finished = entries.filter((row) => row.scratched !== true && Number.isInteger(Number(row.position)) && Number(row.position) > 0);
  if (!finished.length) return { starts: null, wins: null, note: "No stored finishes for this trainer-jockey combo." };
  const wins = finished.filter((row) => Number(row.position) === 1).length;
  return {
    starts: finished.length,
    wins,
    note: `${wins} win${wins === 1 ? "" : "s"} from ${finished.length} stored finishes with this trainer and jockey.`,
  };
}

type FinishRow = { name: string; track: string | null; position: number };

async function personFinishes(kind: "jockey" | "trainer", name: string): Promise<FinishRow[]> {
  const out: FinishRow[] = [];
  const column = kind === "jockey" ? "jockey_name" : "trainer_name";
  const entries = await rows(() =>
    supabase.from("formfav_entries").select("slug,position,scratched,jockey_name,trainer_name").ilike(column, name).limit(400),
  );
  for (const row of entries) {
    if (row.scratched === true) continue;
    const position = Number(row.position);
    if (!Number.isInteger(position) || position < 1) continue;
    out.push({ name, track: text(String(row.slug ?? "").replace(/-/g, " "), 80), position });
  }
  const people = await rows(() => supabase.from("racing_people").select("id,name,kind").ilike("name", name).limit(8));
  const ids = people.filter((row) => foldHorseName(String(row.name ?? "")) === foldHorseName(name)).map((row) => String(row.id));
  if (ids.length) {
    const idColumn = kind === "jockey" ? "jockey_id" : "trainer_id";
    const runners = await rows(() => supabase.from("racing_runners").select(`race_id,finish_position,scratched,${idColumn}`).in(idColumn, ids).limit(400));
    const raceIds = [...new Set(runners.map((row) => String(row.race_id)).filter(Boolean))];
    const races = raceIds.length ? await rows(() => supabase.from("racing_races").select("id,day_id,status").in("id", raceIds).eq("status", "official").limit(200)) : [];
    const dayIds = [...new Set(races.map((row) => String(row.day_id)).filter(Boolean))];
    const days = dayIds.length ? await rows(() => supabase.from("racing_days").select("id,track_id,status").in("id", dayIds).eq("status", "published").limit(200)) : [];
    const trackIds = [...new Set(days.map((row) => String(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(80)) : [];
    const raceById = new Map(races.map((row) => [String(row.id), row]));
    const dayById = new Map(days.map((row) => [String(row.id), row]));
    const trackById = new Map(tracks.map((row) => [String(row.id), text(row.name, 80)]));
    for (const row of runners) {
      if (row.scratched === true) continue;
      const position = Number(row.finish_position);
      if (!Number.isInteger(position) || position < 1) continue;
      const race = raceById.get(String(row.race_id));
      const day = race ? dayById.get(String(race.day_id)) : null;
      if (!race || !day) continue;
      out.push({ name, track: trackById.get(String(day.track_id)) ?? null, position });
    }
  }
  return out;
}

function personRates(starts: FinishRow[], trackName: string | null) {
  if (!starts.length) return { winPct: null as number | null, itmPct: null as number | null, sample: null as number | null, trackWinPct: null as number | null, trackSample: null as number | null };
  const wins = starts.filter((row) => row.position === 1).length;
  const itm = starts.filter((row) => row.position <= 3).length;
  const trackStarts = trackName ? starts.filter((row) => row.track && foldTrack(row.track) === foldTrack(trackName)) : [];
  return {
    winPct: pct(wins, starts.length),
    itmPct: pct(itm, starts.length),
    sample: starts.length,
    trackWinPct: trackStarts.length ? pct(trackStarts.filter((row) => row.position === 1).length, trackStarts.length) : null,
    trackSample: trackStarts.length || null,
  };
}

export async function loadConnections(race: GroundRace | null): Promise<Map<string, Connections>> {
  const map = new Map<string, Connections>();
  const trainerCache = new Map<string, FinishRow[]>();
  const jockeyCache = new Map<string, FinishRow[]>();
  for (const runner of race?.runners ?? []) {
    if (runner.trainer && !trainerCache.has(foldHorseName(runner.trainer))) trainerCache.set(foldHorseName(runner.trainer), await personFinishes("trainer", runner.trainer));
    if (runner.jockey && !jockeyCache.has(foldHorseName(runner.jockey))) jockeyCache.set(foldHorseName(runner.jockey), await personFinishes("jockey", runner.jockey));
    const trainerStats = runner.trainer ? personRates(trainerCache.get(foldHorseName(runner.trainer)) ?? [], race?.trackName ?? null) : personRates([], null);
    const jockeyStats = runner.jockey ? personRates(jockeyCache.get(foldHorseName(runner.jockey)) ?? [], race?.trackName ?? null) : personRates([], null);
    const combo = await comboRecord(runner.trainer, runner.jockey);
    const notes = [
      trainerStats.sample ? "" : "Trainer win and in-the-money percentages are not on file.",
      jockeyStats.sample ? "" : "Jockey win and in-the-money percentages are not on file.",
      trainerStats.trackSample ? "" : "Trainer stats at this track are not on file.",
      jockeyStats.trackSample ? "" : "Jockey stats at this track are not on file.",
    ].filter(Boolean);
    map.set(foldHorseName(runner.horseName), {
      trainer: runner.trainer,
      trainerWinPct: trainerStats.winPct,
      trainerItmPct: trainerStats.itmPct,
      trainerSampleSize: trainerStats.sample,
      trainerTrackWinPct: trainerStats.trackWinPct,
      trainerTrackSampleSize: trainerStats.trackSample,
      jockey: runner.jockey,
      jockeyWinPct: jockeyStats.winPct,
      jockeyItmPct: jockeyStats.itmPct,
      jockeySampleSize: jockeyStats.sample,
      jockeyTrackWinPct: jockeyStats.trackWinPct,
      jockeyTrackSampleSize: jockeyStats.trackSample,
      comboStarts: combo.starts,
      comboWins: combo.wins,
      comboNote: combo.note,
      notes,
    });
  }
  return map;
}

export async function loadOfficialFinish(trackName: string, raceDate: string, raceNumber: number) {
  const racingDays = await rows(() => supabase.from("racing_days").select("id,track_id,status").eq("race_date", raceDate).eq("status", "published").limit(80));
  if (racingDays.length) {
    const trackIds = [...new Set(racingDays.map((row) => String(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await rows(() => supabase.from("racing_tracks").select("id,name,code").in("id", trackIds).limit(80)) : [];
    const want = foldTrack(trackName);
    const matched = tracks.filter((track) => foldTrack(String(track.name ?? "")) === want || foldTrack(String(track.code ?? "")) === want);
    if (matched.length === 1) {
      const day = racingDays.find((row) => String(row.track_id) === String(matched[0].id));
      if (day) {
        const races = await rows(() => supabase.from("racing_races").select("id,status,surface,conditions,distance_value,distance_unit").eq("day_id", day.id).eq("race_number", raceNumber).limit(2));
        if (races.length === 1 && races[0].status === "official") {
          const runners = await rows(() =>
            supabase.from("racing_runners").select("horse_id,program_number,finish_position,scratched").eq("race_id", races[0].id).limit(40),
          );
          const horseIds = [...new Set(runners.map((row) => String(row.horse_id)).filter(Boolean))];
          const horses = horseIds.length ? await rows(() => supabase.from("racing_horses").select("id,name").in("id", horseIds).limit(40)) : [];
          const horseById = new Map(horses.map((row) => [String(row.id), text(row.name, 80)]));
          const finish = runners
            .filter((row) => row.scratched !== true && Number.isInteger(Number(row.finish_position)))
            .map((row) => ({
              programNumber: text(row.program_number, 8),
              horseName: horseById.get(String(row.horse_id)) ?? null,
              finish: Number(row.finish_position),
            }))
            .filter((row) => row.horseName)
            .sort((a, b) => a.finish - b.finish);
          if (finish.length) {
            return {
              finish,
              surface: text(races[0].surface, 20),
              conditions: text(races[0].conditions, 300),
            };
          }
        }
      }
    }
  }
  const cards = await rows(() =>
    supabase.from("formfav_cards").select("code,slug,track,race_number,status,condition,conditions,distance").eq("race_date", raceDate).eq("race_number", raceNumber).limit(40),
  );
  const want = foldTrack(trackName);
  const matched = cards.filter((card) => foldTrack(String(card.track ?? "")) === want || foldTrack(String(card.slug ?? "")) === want);
  if (matched.length !== 1) return null;
  const entries = await rows(() =>
    supabase
      .from("formfav_entries")
      .select("horse_name,program,position,scratched")
      .eq("code", matched[0].code)
      .eq("race_date", raceDate)
      .eq("slug", matched[0].slug)
      .eq("race_number", raceNumber)
      .limit(40),
  );
  const finish = entries
    .filter((row) => row.scratched !== true && Number.isInteger(Number(row.position)) && Number(row.position) > 0)
    .map((row) => ({
      programNumber: row.program == null ? null : String(row.program),
      horseName: text(row.horse_name, 80),
      finish: Number(row.position),
    }))
    .filter((row) => row.horseName)
    .sort((a, b) => a.finish - b.finish);
  if (!finish.some((row) => row.finish === 1)) return null;
  return { finish, surface: null, conditions: text(matched[0].conditions ?? matched[0].condition, 300) };
}
