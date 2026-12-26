import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { foldHorseName } from "./equibase";

export type StayblzRaceStart = {
  horseId: string;
  horseName: string;
  sireName: string | null;
  foalYear: number | null;
  registrationNumber: string | null;
  equibaseHorseId: string | null;
  trackCode: string;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  raceClass: string;
  finishPosition: number;
  fieldSize: number;
  officialEarnings: number;
  isDisqualified: boolean;
  sourceTable: string;
};

export type NominatedHorse = {
  horseId: string;
  horseName: string;
  foalYear: number | null;
  sireName: string;
  registrationNumber: string | null;
  equibaseHorseId: string | null;
  formfavKey: string | null;
};

type QueryResult<T> = { data: T[] | null; error: { code?: string; message?: string } | null };

function asDate(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

function asInt(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function missing(error: { code?: string; message?: string } | null): boolean {
  return !!error && schemaMissing(error);
}

async function readRows<T>(run: () => PromiseLike<QueryResult<T>>): Promise<T[]> {
  const { data, error } = await run();
  if (missing(error)) return [];
  if (error) throw error;
  return data ?? [];
}

export function trackCodeFor(code: string | null | undefined, name: string | null | undefined, slug?: string | null): string {
  const raw = String(code || slug || name || "UNK")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return (raw || "UNK").slice(0, 16);
}

export function looksDisqualified(...parts: Array<string | null | undefined>): boolean {
  return parts.some((part) => /\b(dq|d\.q\.|disqualif)/i.test(String(part ?? "")));
}

export function raceClassFromStayblz(input: {
  raceType?: string | null;
  grade?: number | null;
  raceClass?: string | null;
  raceName?: string | null;
  conditions?: string | null;
}): string {
  const grade = asInt(input.grade, 0);
  if (grade >= 1 && grade <= 3) return `Grade ${grade}`;
  const text = [input.raceClass, input.raceType, input.raceName, input.conditions].filter(Boolean).join(" ");
  if (/\bgraded\b|\bgrade\s*[1-3]\b|\bg[1-3]\b/i.test(text)) return text || "Graded";
  const type = String(input.raceType ?? "").toLowerCase();
  if (type === "maiden" || type === "maiden_claiming") return "Maiden";
  if (type === "claiming" || type === "optional_claiming" || type === "starter" || type === "maiden_claiming") return "Claiming";
  if (type === "allowance") return "Allowance";
  if (type === "trial") return "Trial";
  if (type === "stakes") return "Stakes";
  return String(input.raceClass || input.raceName || input.raceType || "Claiming");
}

function usTrack(country: string | null | undefined): boolean {
  const value = String(country ?? "").trim().toUpperCase();
  return value === "" || value === "US" || value === "USA";
}

function startKey(start: StayblzRaceStart): string {
  return `${start.horseId}|${start.raceDate}|${start.trackCode}|${start.raceNumber}`;
}

function preferStart(current: StayblzRaceStart | undefined, next: StayblzRaceStart): StayblzRaceStart {
  if (!current) return next;
  const rank = (table: string) =>
    table === "racing_runners" ? 0 : table === "formfav_starts" ? 1 : table === "racing_horse_history" ? 2 : table === "results_archive_races" ? 3 : 4;
  return rank(next.sourceTable) < rank(current.sourceTable) ? next : current;
}

export function matchNominatedHorse(
  nominated: NominatedHorse[],
  input: {
    horseId?: string | null;
    horseName?: string | null;
    sireName?: string | null;
    foalYear?: number | null;
    registrationNumber?: string | null;
    equibaseHorseId?: string | null;
    formfavKey?: string | null;
    sourceRef?: string | null;
  },
): NominatedHorse | null {
  if (input.horseId) {
    const byId = nominated.find((row) => row.horseId === input.horseId);
    if (byId) return byId;
  }
  const registration = String(input.registrationNumber ?? "").trim().toLowerCase();
  if (registration) {
    const byReg = nominated.find((row) => String(row.registrationNumber ?? "").trim().toLowerCase() === registration);
    if (byReg) return byReg;
  }
  const equibase = String(input.equibaseHorseId || input.sourceRef || "").trim();
  if (equibase) {
    const byEq = nominated.find((row) => row.equibaseHorseId && row.equibaseHorseId === equibase);
    if (byEq) return byEq;
  }
  if (input.formfavKey) {
    const byKey = nominated.find((row) => row.formfavKey && row.formfavKey === input.formfavKey);
    if (byKey) return byKey;
  }
  const name = foldHorseName(String(input.horseName ?? ""));
  if (!name) return null;
  const named = nominated.filter((row) => foldHorseName(row.horseName) === name);
  if (!named.length) return null;
  const sire = foldHorseName(String(input.sireName ?? ""));
  const narrowed = named.filter((row) => {
    if (sire && row.sireName && foldHorseName(row.sireName) !== sire) return false;
    if (input.foalYear && row.foalYear && row.foalYear !== input.foalYear) return false;
    return true;
  });
  return (narrowed.length === 1 ? narrowed[0] : named.length === 1 ? named[0] : null) ?? null;
}

async function loadRacingStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  const days = await readRows<{ id: string; track_id: string; race_date: string; status: string }>(() =>
    supabase.from("racing_days").select("id,track_id,race_date,status").eq("status", "published").gte("race_date", from).lte("race_date", to).limit(5000),
  );
  if (!days.length) return [];
  const tracks = await readRows<{ id: string; code: string; name: string; country: string }>(() =>
    supabase
      .from("racing_tracks")
      .select("id,code,name,country")
      .in(
        "id",
        [...new Set(days.map((day) => day.track_id))],
      )
      .limit(500),
  );
  const trackById = new Map(tracks.map((track) => [track.id, track]));
  const usDays = days.filter((day) => usTrack(trackById.get(day.track_id)?.country));
  if (!usDays.length) return [];
  const races = await readRows<{
    id: string;
    day_id: string;
    race_number: number;
    name: string;
    race_type: string;
    grade: number | null;
    conditions: string;
    footnotes: string;
    status: string;
  }>(() =>
    supabase
      .from("racing_races")
      .select("id,day_id,race_number,name,race_type,grade,conditions,footnotes,status")
      .in(
        "day_id",
        usDays.map((day) => day.id),
      )
      .eq("status", "official")
      .limit(5000),
  );
  if (!races.length) return [];
  const runners = await readRows<{
    race_id: string;
    horse_id: string;
    scratched: boolean;
    finish_position: number | null;
    earnings: number | null;
    comment: string;
  }>(() =>
    supabase
      .from("racing_runners")
      .select("race_id,horse_id,scratched,finish_position,earnings,comment")
      .in(
        "race_id",
        races.map((race) => race.id),
      )
      .limit(5000),
  );
  const racingHorseIds = [...new Set(runners.map((row) => row.horse_id))];
  const racingHorses = racingHorseIds.length
    ? await readRows<{ id: string; name: string; sire: string; foaled_year: number | null; source_ref: string | null }>(() =>
        supabase.from("racing_horses").select("id,name,sire,foaled_year,source_ref").in("id", racingHorseIds).limit(5000),
      )
    : [];
  const racingHorseById = new Map(racingHorses.map((horse) => [horse.id, horse]));
  const dayById = new Map(usDays.map((day) => [day.id, day]));
  const fieldByRace = new Map<string, number>();
  for (const runner of runners) {
    if (runner.scratched) continue;
    fieldByRace.set(runner.race_id, (fieldByRace.get(runner.race_id) ?? 0) + 1);
  }

  const starts: StayblzRaceStart[] = [];
  for (const runner of runners) {
    if (runner.scratched || !runner.finish_position || runner.finish_position < 1) continue;
    const race = races.find((row) => row.id === runner.race_id);
    const day = race ? dayById.get(race.day_id) : undefined;
    const track = day ? trackById.get(day.track_id) : undefined;
    const racingHorse = racingHorseById.get(runner.horse_id);
    if (!race || !day || !racingHorse) continue;
    const horse = matchNominatedHorse(nominated, {
      horseName: racingHorse.name,
      sireName: racingHorse.sire,
      foalYear: racingHorse.foaled_year,
      sourceRef: racingHorse.source_ref,
      equibaseHorseId: racingHorse.source_ref,
    });
    if (!horse) continue;
    starts.push({
      horseId: horse.horseId,
      horseName: horse.horseName,
      sireName: racingHorse.sire || horse.sireName,
      foalYear: racingHorse.foaled_year ?? horse.foalYear,
      registrationNumber: horse.registrationNumber,
      equibaseHorseId: horse.equibaseHorseId,
      trackCode: trackCodeFor(track?.code, track?.name),
      trackName: track?.name || track?.code || "Unknown",
      raceDate: asDate(day.race_date),
      raceNumber: Math.min(20, Math.max(1, asInt(race.race_number, 1))),
      raceClass: raceClassFromStayblz({ raceType: race.race_type, grade: race.grade, raceName: race.name, conditions: race.conditions }),
      finishPosition: runner.finish_position,
      fieldSize: Math.max(runner.finish_position, fieldByRace.get(race.id) ?? runner.finish_position),
      officialEarnings: Math.max(0, asInt(runner.earnings, 0)),
      isDisqualified: looksDisqualified(runner.comment, race.footnotes),
      sourceTable: "racing_runners",
    });
  }
  return starts;
}

async function loadHistoryStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  const racingHorses = await readRows<{ id: string; name: string; sire: string; foaled_year: number | null; source_ref: string | null }>(() =>
    supabase.from("racing_horses").select("id,name,sire,foaled_year,source_ref").limit(5000),
  );
  const racingToOwner = new Map<string, NominatedHorse>();
  for (const racing of racingHorses) {
    const horse = matchNominatedHorse(nominated, {
      horseName: racing.name,
      sireName: racing.sire,
      foalYear: racing.foaled_year,
      sourceRef: racing.source_ref,
    });
    if (horse) racingToOwner.set(racing.id, horse);
  }
  if (!racingToOwner.size) return [];
  const rows = await readRows<{
    horse_id: string;
    race_date: string;
    track_code: string;
    track_name: string;
    race_number: number | null;
    race_name: string;
    race_type: string;
    field_size: number | null;
    finish_position: number | null;
  }>(() =>
    supabase
      .from("racing_horse_history")
      .select("horse_id,race_date,track_code,track_name,race_number,race_name,race_type,field_size,finish_position")
      .in("horse_id", [...racingToOwner.keys()])
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(5000),
  );
  return rows.flatMap((row) => {
    const horse = racingToOwner.get(row.horse_id);
    if (!horse || !row.finish_position || row.finish_position < 1) return [];
    return [
      {
        horseId: horse.horseId,
        horseName: horse.horseName,
        sireName: horse.sireName,
        foalYear: horse.foalYear,
        registrationNumber: horse.registrationNumber,
        equibaseHorseId: horse.equibaseHorseId,
        trackCode: trackCodeFor(row.track_code, row.track_name),
        trackName: row.track_name || row.track_code,
        raceDate: asDate(row.race_date),
        raceNumber: Math.min(20, Math.max(1, asInt(row.race_number, 1))),
        raceClass: raceClassFromStayblz({ raceType: row.race_type, raceName: row.race_name }),
        finishPosition: row.finish_position,
        fieldSize: Math.max(row.finish_position, asInt(row.field_size, row.finish_position)),
        officialEarnings: 0,
        isDisqualified: false,
        sourceTable: "racing_horse_history",
      } satisfies StayblzRaceStart,
    ];
  });
}

async function loadFormFavStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  const races = await readRows<{
    id: number;
    race_date: string;
    slug: string;
    track: string | null;
    country: string;
    race_number: number | null;
    race_name: string | null;
    race_class: string | null;
    field_size: number | null;
    code: string;
  }>(() =>
    supabase
      .from("formfav_races")
      .select("id,race_date,slug,track,country,race_number,race_name,race_class,field_size,code")
      .eq("country", "us")
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(5000),
  );
  if (!races.length) return [];
  const starts = await readRows<{ race_id: number; horse_id: number; position: number | null }>(() =>
    supabase
      .from("formfav_starts")
      .select("race_id,horse_id,position")
      .in(
        "race_id",
        races.map((race) => race.id),
      )
      .limit(5000),
  );
  const horseIds = [...new Set(starts.map((row) => row.horse_id))];
  const horses = horseIds.length
    ? await readRows<{ id: number; horse_key: string; horse_name: string; code: string }>(() =>
        supabase.from("formfav_horses").select("id,horse_key,horse_name,code").in("id", horseIds).limit(5000),
      )
    : [];
  const horseById = new Map(horses.map((horse) => [horse.id, horse]));
  const raceById = new Map(races.map((race) => [race.id, race]));
  return starts.flatMap((row) => {
    if (!row.position || row.position < 1) return [];
    const race = raceById.get(row.race_id);
    const formHorse = horseById.get(row.horse_id);
    if (!race || !formHorse) return [];
    const horse = matchNominatedHorse(nominated, { horseName: formHorse.horse_name, formfavKey: formHorse.horse_key });
    if (!horse) return [];
    return [
      {
        horseId: horse.horseId,
        horseName: horse.horseName,
        sireName: horse.sireName,
        foalYear: horse.foalYear,
        registrationNumber: horse.registrationNumber,
        equibaseHorseId: horse.equibaseHorseId,
        trackCode: trackCodeFor(null, race.track, race.slug),
        trackName: race.track || race.slug,
        raceDate: asDate(race.race_date),
        raceNumber: Math.min(20, Math.max(1, asInt(race.race_number, 1))),
        raceClass: raceClassFromStayblz({ raceClass: race.race_class, raceName: race.race_name }),
        finishPosition: row.position,
        fieldSize: Math.max(row.position, asInt(race.field_size, row.position)),
        officialEarnings: 0,
        isDisqualified: false,
        sourceTable: "formfav_starts",
      } satisfies StayblzRaceStart,
    ];
  });
}

async function loadArchiveStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  const races = await readRows<{
    race_date: string;
    track_slug: string;
    track_code: string | null;
    track_name: string;
    country: string;
    race_number: number;
    race_class: string | null;
    starters: number | null;
    finishing_order: unknown;
  }>(() =>
    supabase
      .from("results_archive_races")
      .select("race_date,track_slug,track_code,track_name,country,race_number,race_class,starters,finishing_order")
      .eq("country", "us")
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(5000),
  );
  const starts: StayblzRaceStart[] = [];
  for (const race of races) {
    const order = Array.isArray(race.finishing_order) ? race.finishing_order : [];
    for (const item of order) {
      const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const finish = asInt(row.finish ?? row.position, 0);
      if (finish < 1) continue;
      const horse = matchNominatedHorse(nominated, { horseName: String(row.name ?? row.horse ?? "") });
      if (!horse) continue;
      starts.push({
        horseId: horse.horseId,
        horseName: horse.horseName,
        sireName: horse.sireName,
        foalYear: horse.foalYear,
        registrationNumber: horse.registrationNumber,
        equibaseHorseId: horse.equibaseHorseId,
        trackCode: trackCodeFor(race.track_code, race.track_name, race.track_slug),
        trackName: race.track_name,
        raceDate: asDate(race.race_date),
        raceNumber: Math.min(20, Math.max(1, asInt(race.race_number, 1))),
        raceClass: raceClassFromStayblz({ raceClass: race.race_class }),
        finishPosition: finish,
        fieldSize: Math.max(finish, asInt(race.starters, order.length || finish)),
        officialEarnings: Math.max(0, asInt(row.earnings, 0)),
        isDisqualified: looksDisqualified(String(row.comment ?? ""), String(row.dq ?? "")),
        sourceTable: "results_archive_races",
      });
    }
  }
  return starts;
}

async function loadOwnerRecordStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  const rows = await readRows<{
    horse_id: string;
    race_date: string;
    track: string;
    race_name: string;
    finish: number | null;
    field_size: number | null;
    earnings_cents: number | string;
    notes: string;
  }>(() =>
    supabase
      .from("owner_horse_records")
      .select("horse_id,race_date,track,race_name,finish,field_size,earnings_cents,notes")
      .in(
        "horse_id",
        nominated.map((horse) => horse.horseId),
      )
      .gte("race_date", from)
      .lte("race_date", to)
      .limit(5000),
  );
  const byId = new Map(nominated.map((horse) => [horse.horseId, horse]));
  return rows.flatMap((row) => {
    const horse = byId.get(row.horse_id);
    if (!horse || !row.finish || row.finish < 1) return [];
    return [
      {
        horseId: horse.horseId,
        horseName: horse.horseName,
        sireName: horse.sireName,
        foalYear: horse.foalYear,
        registrationNumber: horse.registrationNumber,
        equibaseHorseId: horse.equibaseHorseId,
        trackCode: trackCodeFor(null, row.track),
        trackName: row.track,
        raceDate: asDate(row.race_date),
        raceNumber: 1,
        raceClass: raceClassFromStayblz({ raceName: row.race_name }),
        finishPosition: row.finish,
        fieldSize: Math.max(row.finish, asInt(row.field_size, row.finish)),
        officialEarnings: Math.max(0, Math.round(Number(row.earnings_cents ?? 0) / 100)),
        isDisqualified: looksDisqualified(row.notes, row.race_name),
        sourceTable: "owner_horse_records",
      } satisfies StayblzRaceStart,
    ];
  });
}

export async function loadStayblzStarts(nominated: NominatedHorse[], from: string, to: string): Promise<StayblzRaceStart[]> {
  if (!nominated.length) return [];
  const groups = await Promise.all([
    loadRacingStarts(nominated, from, to),
    loadFormFavStarts(nominated, from, to),
    loadHistoryStarts(nominated, from, to),
    loadArchiveStarts(nominated, from, to),
    loadOwnerRecordStarts(nominated, from, to),
  ]);
  const byKey = new Map<string, StayblzRaceStart>();
  for (const start of groups.flat()) {
    byKey.set(startKey(start), preferStart(byKey.get(startKey(start)), start));
  }
  return [...byKey.values()].sort((a, b) => a.raceDate.localeCompare(b.raceDate) || a.raceNumber - b.raceNumber);
}
