/**
 * Public race history for a race-data horse. Reads stored Stayblz rows only.
 * Videos are a single-race replay, or a chapter-clipped segment of a race-day broadcast.
 * An unclipped full-day stream is never returned.
 */
import { supabase } from "./supabase";
import { horseProfileOn } from "./features";
import { schemaMissing } from "./schemaGap";
import { horseKey } from "./formFavIndex";
import { channelIdsForTrack, foldTrackName, tvChannel } from "./tvChannels";
import { raceDayOf } from "./youtubeFeed";
import { clipWindow, decodeClipMeta, raceClipEmbedUrl } from "./youtubeRaceChapters";
import { loadPublicHorsePhoto, type PublicHorsePhoto } from "./publicHorsePhoto";
import { horseNameKey } from "./claimValueProfile";

export type RaceStatus = "finished" | "entered" | "scratched" | "unplaced";
export type VideoKind = "race_replay" | "race_clip";

export type HistoryVideo = {
  youtubeId: string;
  embedUrl: string;
  thumbnailUrl: string;
  title: string;
  videoKind: VideoKind;
  label: string;
  startSeconds: number | null;
  endSeconds: number | null;
};

export type HistoryRace = {
  date: string;
  track: string | null;
  raceNumber: number | null;
  status: RaceStatus;
  finishPosition: number | null;
  fieldSize: number | null;
  distance: string | null;
  surface: string | null;
  condition: string | null;
  raceClass: string | null;
  jockey: string | null;
  trainer: string | null;
  purse: number | null;
  claimingPrice: number | null;
  earnings: number | null;
  finalTime: string | null;
  postPosition: number | null;
  program: string | null;
  video: HistoryVideo | null;
};

export type CareerStats = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
  source: string;
};

export type PublicHorseHistory = {
  code: "gallops" | "harness";
  name: string;
  races: HistoryRace[];
  careerStats: CareerStats | null;
  videoCoverageNote: string | null;
  photo: PublicHorsePhoto | null;
};

type Row = Record<string, unknown>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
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

function money(value: unknown): number | null {
  if (typeof value === "string") {
    const digits = value.replace(/[^0-9.]/g, "");
    const n = Number(digits);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  }
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function nyToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>): Promise<T | null> {
  try {
    const { data, error } = await read();
    if (error) {
      if (!schemaMissing(error)) return null;
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function raceTrackKey(value: string) {
  return foldTrackName(value)
    .replace(/\b(race course|racecourse|racing course|race track|racetrack)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function displayTrackName(value: string | null) {
  if (!value) return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  const key = raceTrackKey(trimmed);
  if (key === "mahoning valley") return "Mahoning Valley";
  if (key === "los alamitos") return "Los Alamitos";
  return trimmed.replace(/\s+(Race Course|Racecourse|Racing Course|Race Track|Racetrack)$/i, "").trim() || trimmed;
}

function knownField(value: number | null) {
  return value != null && value > 0 ? value : null;
}

function raceKey(row: Pick<HistoryRace, "date" | "track" | "raceNumber">) {
  return `${row.date}|${raceTrackKey(row.track ?? "")}|${row.raceNumber ?? ""}`;
}

function preferredTrack(a: string | null, b: string | null) {
  if (!a) return b;
  if (!b) return a;
  return a.length <= b.length ? a : b;
}

function emptyRace(partial: Partial<HistoryRace> & Pick<HistoryRace, "date" | "status">): HistoryRace {
  return {
    date: partial.date,
    track: partial.track ?? null,
    raceNumber: partial.raceNumber ?? null,
    status: partial.status,
    finishPosition: partial.finishPosition ?? null,
    fieldSize: partial.fieldSize ?? null,
    distance: partial.distance ?? null,
    surface: partial.surface ?? null,
    condition: partial.condition ?? null,
    raceClass: partial.raceClass ?? null,
    jockey: partial.jockey ?? null,
    trainer: partial.trainer ?? null,
    purse: partial.purse ?? null,
    claimingPrice: partial.claimingPrice ?? null,
    earnings: partial.earnings ?? null,
    finalTime: partial.finalTime ?? null,
    postPosition: partial.postPosition ?? null,
    program: partial.program ?? null,
    video: null,
  };
}

const CONDITIONS = /^(fast|good|slow|muddy|sloppy|firm|yielding|soft|heavy|wet fast|sealed|frozen|good to firm|good to soft|yielding to soft)$/i;
const SURFACES = /^(dirt|turf|synthetic|all weather|tapeta|inner turf|awt)$/i;

/** Split a stored trip such as "6F, Dirt" or a track condition stored in the surface field. */
export function splitTrip(distance: string | null, surface: string | null, condition: string | null = null) {
  let nextDistance = distance;
  let nextSurface = surface;
  let nextCondition = condition;
  const take = (value: string | null) => {
    const raw = (value ?? "").trim();
    if (!raw) return;
    if (CONDITIONS.test(raw)) {
      nextCondition = nextCondition || raw;
      return "condition";
    }
    if (SURFACES.test(raw)) {
      nextSurface = SURFACES.test(nextSurface ?? "") ? nextSurface : raw;
      return "surface";
    }
    return "";
  };
  if (nextDistance && nextDistance.includes(",")) {
    const [head, ...rest] = nextDistance.split(",").map((part) => part.trim()).filter(Boolean);
    nextDistance = head || null;
    for (const part of rest) take(part);
  }
  if (take(nextSurface) === "condition") nextSurface = SURFACES.test(surface ?? "") ? surface : null;
  take(nextCondition);
  if (nextSurface && CONDITIONS.test(nextSurface)) nextSurface = null;
  return { distance: nextDistance, surface: nextSurface, condition: nextCondition };
}

function mergeRace(into: HistoryRace, extra: HistoryRace): HistoryRace {
  return {
    date: into.date,
    track: preferredTrack(into.track, extra.track),
    raceNumber: into.raceNumber ?? extra.raceNumber,
    status: into.status === "finished" || extra.status === "finished" ? "finished" : into.status === "scratched" || extra.status === "scratched" ? "scratched" : into.status === "entered" || extra.status === "entered" ? "entered" : into.status,
    finishPosition: into.finishPosition ?? extra.finishPosition,
    fieldSize: knownField(into.fieldSize) ?? knownField(extra.fieldSize),
    distance: into.distance ?? extra.distance,
    surface: into.surface ?? extra.surface,
    condition: into.condition ?? extra.condition,
    raceClass: into.raceClass ?? extra.raceClass,
    jockey: into.jockey ?? extra.jockey,
    trainer: into.trainer ?? extra.trainer,
    purse: into.purse ?? extra.purse,
    claimingPrice: into.claimingPrice ?? extra.claimingPrice,
    earnings: into.earnings ?? extra.earnings,
    finalTime: into.finalTime ?? extra.finalTime,
    postPosition: into.postPosition ?? extra.postPosition,
    program: into.program ?? extra.program,
    video: into.video ?? extra.video,
  };
}

async function formfavHistory(code: string, name: string): Promise<HistoryRace[]> {
  const key = horseKey(name, code);
  const horses = await quiet<Row[]>(() => supabase.from("formfav_horses").select("id,horse_key,horse_name,code").eq("horse_key", key).limit(2));
  const horse = (horses ?? []).find((row) => fold(String(row.horse_name ?? "")) === fold(name)) ?? horses?.[0];
  if (!horse?.id) return [];
  const starts = await quiet<Row[]>(() =>
    supabase.from("formfav_starts").select("race_id,horse_id,position,jockey_id,trainer_id,claiming_price").eq("horse_id", horse.id).limit(500),
  );
  if (!starts?.length) return [];
  const raceIds = [...new Set(starts.map((row) => row.race_id).filter((id) => id != null))];
  const races = await quiet<Row[]>(() =>
    supabase
      .from("formfav_races")
      .select("id,race_date,code,slug,track,race_number,race_name,race_class,distance,field_size,purse_amount,claiming_price")
      .in("id", raceIds)
      .limit(500),
  );
  const raceById = new Map((races ?? []).map((row) => [row.id, row]));
  const personIds = [...new Set(starts.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id) => id != null))];
  const people = personIds.length
    ? await quiet<Row[]>(() => supabase.from("formfav_people").select("id,name").in("id", personIds).limit(500))
    : [];
  const personById = new Map((people ?? []).map((row) => [row.id, text(row.name)]));
  const out: HistoryRace[] = [];
  for (const start of starts) {
    const race = raceById.get(start.race_id);
    const date = day(race?.race_date);
    if (!race || !date || (race.code && race.code !== code)) continue;
    const position = int(start.position);
    out.push(
      emptyRace({
        date,
        track: text(race.track) ?? text(race.slug),
        raceNumber: int(race.race_number),
        status: "finished",
        finishPosition: position && position > 0 ? position : null,
        fieldSize: knownField(int(race.field_size)),
        distance: text(race.distance, 40),
        raceClass: text(race.race_class, 80) ?? text(race.race_name, 80),
        jockey: personById.get(start.jockey_id) ?? null,
        trainer: personById.get(start.trainer_id) ?? null,
        purse: money(race.purse_amount),
        claimingPrice: money(start.claiming_price) ?? money(race.claiming_price),
      }),
    );
  }
  return out;
}

async function formfavEntries(code: string, name: string): Promise<HistoryRace[]> {
  const key = horseKey(name, code);
  const entries = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("code,race_date,slug,race_number,horse_key,horse_name,jockey_name,trainer_name,scratched,position,barrier,program")
      .eq("horse_key", key)
      .limit(400),
  );
  if (!entries?.length) return [];
  const today = nyToday();
  const dates = [...new Set(entries.map((entry) => day(entry.race_date)).filter((value): value is string => !!value))];
  const cards = dates.length
    ? await quiet<Row[]>(() =>
        supabase
          .from("formfav_cards")
          .select("code,race_date,slug,race_number,track,race_name,race_class,distance,field_size,prize_money,claiming,condition")
          .eq("code", code)
          .in("race_date", dates)
          .limit(800),
      )
    : [];
  const cardByRace = new Map((cards ?? []).map((card) => [`${day(card.race_date)}|${card.slug}|${card.race_number}`, card]));
  const out: HistoryRace[] = [];
  for (const entry of entries) {
    if (entry.code && entry.code !== code) continue;
    if (entry.horse_name && fold(String(entry.horse_name)) !== fold(name)) continue;
    const date = day(entry.race_date);
    if (!date) continue;
    const card = cardByRace.get(`${date}|${entry.slug}|${entry.race_number}`);
    const scratched = entry.scratched === true;
    const position = int(entry.position);
    let status: RaceStatus | null = null;
    if (scratched) status = "scratched";
    else if (position && position > 0) status = "finished";
    else if (date >= today) status = "entered";
    else if (date < today && !scratched) status = "unplaced";
    if (!status) continue;
    out.push(
      emptyRace({
        date,
        track: text(card?.track) ?? text(entry.slug),
        raceNumber: int(entry.race_number),
        status,
        finishPosition: status === "finished" ? position : null,
        fieldSize: knownField(int(card?.field_size)),
        distance: text(card?.distance, 40),
        condition: text(card?.condition, 40),
        raceClass: text(card?.race_class, 80) ?? text(card?.race_name, 80),
        jockey: text(entry.jockey_name),
        trainer: text(entry.trainer_name),
        purse: money(card?.prize_money),
        claimingPrice: money(card?.claiming),
        postPosition: int(entry.barrier),
        program: text(entry.program, 8),
      }),
    );
  }
  return out;
}

async function racingHistory(name: string): Promise<{ races: HistoryRace[]; horse: Row | null }> {
  const horses = await quiet<Row[]>(() => supabase.from("racing_horses").select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,breeder").ilike("name", name).limit(5));
  const matches = (horses ?? []).filter((row) => fold(String(row.name ?? "")) === fold(name));
  if (matches.length !== 1) return { races: [], horse: matches[0] ?? null };
  const horse = matches[0];
  const history = await quiet<Row[]>(() =>
    supabase
      .from("racing_horse_history")
      .select("race_date,track_name,track_code,race_number,race_name,race_type,distance_value,distance_unit,surface,field_size,finish_position,rider")
      .eq("horse_id", horse.id)
      .limit(300),
  );
  const races = (history ?? []).flatMap((row) => {
    const date = day(row.race_date);
    if (!date) return [];
    const distance =
      row.distance_value != null && row.distance_unit
        ? `${row.distance_value} ${row.distance_unit}`
        : null;
    return [
      emptyRace({
        date,
        track: text(row.track_name) ?? text(row.track_code, 8),
        raceNumber: int(row.race_number),
        status: "finished",
        finishPosition: int(row.finish_position),
        fieldSize: knownField(int(row.field_size)),
        distance,
        surface: text(row.surface, 20),
        raceClass: text(row.race_type, 60) ?? text(row.race_name, 80),
        jockey: text(row.rider),
      }),
    ];
  });
  return { races, horse };
}

function parseRecord(value: string | null): CareerStats | null {
  if (!value) return null;
  const match = value.match(/(\d+)\s*(?:sts?|starts?)\s*:?\s*(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/i);
  if (!match) return null;
  return {
    starts: Number(match[1]),
    wins: Number(match[2]),
    places: Number(match[3]),
    shows: Number(match[4]),
    earnings: null,
    source: "claim_value",
  };
}

async function claimRows(name: string): Promise<Row[]> {
  const key = horseNameKey(name);
  const keyed = await quiet<Row[]>(() =>
    supabase.from("claim_game_value_entries").select("horse_name,record_text,earnings_usd,layoff,race_date,track_name,race_number,jockey,trainer,claiming_price,purse_amount,distance_surface").eq("name_key", key).limit(20),
  );
  if (keyed) return keyed.filter((row) => fold(String(row.horse_name ?? "")) === fold(name));
  const all = await quiet<Row[]>(() =>
    supabase.from("claim_game_value_entries").select("horse_name,record_text,earnings_usd,layoff,race_date,track_name,race_number,jockey,trainer,claiming_price,purse_amount,distance_surface").limit(2000),
  );
  return (all ?? []).filter((row) => horseNameKey(String(row.horse_name ?? "")) === key);
}

function hrnRace(row: Row): HistoryRace | null {
  const layoff = row.layoff && typeof row.layoff === "object" ? (row.layoff as Row) : {};
  const line = text(layoff.last_start_line, 500);
  const date = day(layoff.last_start_date) ?? (line ? day(line.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1]) : null);
  if (!date || !line) return null;
  const track = text(row.track_name) && fold(line).includes(fold(String(row.track_name))) ? text(row.track_name) : null;
  if (!track) return null;
  const foundTrack = track;
  const finish = line.match(/\b(?:fin(?:ish(?:ed)?)?|placed?)\s*(\d{1,2})\b/i) ?? line.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/i);
  return emptyRace({
    date,
    track: foundTrack,
    raceNumber: int(row.race_number),
    status: "finished",
    finishPosition: finish ? Number(finish[1]) : null,
    jockey: text(row.jockey),
    trainer: text(row.trainer),
    claimingPrice: money(row.claiming_price),
    purse: money(row.purse_amount),
    distance: text(row.distance_surface, 80),
  });
}

function raceMatchKey(date: string, track: string | null, raceNumber: number | null) {
  return `${date}|${raceTrackKey(track ?? "")}|${raceNumber ?? ""}`;
}

function fillRace(race: HistoryRace, extra: Partial<HistoryRace>) {
  const trip = splitTrip(race.distance ?? extra.distance ?? null, race.surface ?? extra.surface ?? null, race.condition ?? extra.condition ?? null);
  race.distance = trip.distance;
  race.surface = trip.surface;
  race.condition = trip.condition;
  if (!race.distance && extra.distance) {
    const added = splitTrip(extra.distance, extra.surface ?? null, extra.condition ?? null);
    race.distance = added.distance;
    race.surface = race.surface ?? added.surface;
    race.condition = race.condition ?? added.condition;
  }
  race.fieldSize = knownField(race.fieldSize) ?? knownField(extra.fieldSize ?? null);
  race.raceClass = race.raceClass ?? extra.raceClass ?? null;
  race.purse = race.purse ?? extra.purse ?? null;
  race.claimingPrice = race.claimingPrice ?? extra.claimingPrice ?? null;
  race.jockey = race.jockey ?? extra.jockey ?? null;
  race.trainer = race.trainer ?? extra.trainer ?? null;
  race.earnings = race.earnings ?? extra.earnings ?? null;
}

async function fillEntryPeople(code: string, name: string, races: HistoryRace[]) {
  const dates = [...new Set(races.map((race) => race.date))];
  if (!dates.length) return;
  const entries = await quiet<Row[]>(() =>
    supabase
      .from("formfav_entries")
      .select("race_date,race_number,horse_key,horse_name,jockey_name,trainer_name,barrier,program")
      .eq("horse_key", horseKey(name, code))
      .in("race_date", dates)
      .limit(400),
  );
  for (const entry of entries ?? []) {
    if (entry.horse_name && fold(String(entry.horse_name)) !== fold(name)) continue;
    const date = day(entry.race_date);
    const race = races.find((row) => row.date === date && row.raceNumber === int(entry.race_number));
    if (!race) continue;
    race.jockey = race.jockey ?? text(entry.jockey_name);
    race.trainer = race.trainer ?? text(entry.trainer_name);
    race.postPosition = race.postPosition ?? int(entry.barrier);
    race.program = race.program ?? text(entry.program, 8);
  }
}

async function enrichStoredRaces(code: string, races: HistoryRace[], racingHorseId: string | null, claims: Row[]) {
  const dates = [...new Set(races.map((race) => race.date))];
  if (!dates.length) return;
  const [formRaces, cards] = await Promise.all([
    quiet<Row[]>(() =>
      supabase
        .from("formfav_races")
        .select("race_date,track,slug,race_number,distance,race_class,race_name,field_size,purse_amount,claiming_price")
        .eq("code", code)
        .in("race_date", dates)
        .limit(800),
    ),
    quiet<Row[]>(() =>
      supabase
        .from("formfav_cards")
        .select("race_date,track,slug,race_number,distance,condition,race_class,race_name,field_size,prize_money,claiming")
        .eq("code", code)
        .in("race_date", dates)
        .limit(800),
    ),
  ]);
  const findRace = (date: string, track: string | null, raceNumber: number | null) =>
    races.find((race) => race.date === date && race.raceNumber === raceNumber && (!track || raceTrackKey(race.track ?? "") === raceTrackKey(track) || raceTrackKey(race.track ?? "") === raceTrackKey(track.replace(/-/g, " "))));
  for (const row of formRaces ?? []) {
    const date = day(row.race_date);
    if (!date) continue;
    const race = findRace(date, text(row.track) ?? text(row.slug), int(row.race_number));
    if (!race) continue;
    fillRace(race, {
      distance: text(row.distance, 40),
      raceClass: text(row.race_class, 80) ?? text(row.race_name, 80),
      fieldSize: knownField(int(row.field_size)),
      purse: money(row.purse_amount),
      claimingPrice: money(row.claiming_price),
    });
  }
  for (const row of cards ?? []) {
    const date = day(row.race_date);
    if (!date) continue;
    const race = findRace(date, text(row.track) ?? text(row.slug), int(row.race_number));
    if (!race) continue;
    fillRace(race, {
      distance: text(row.distance, 40),
      condition: text(row.condition, 40),
      raceClass: text(row.race_class, 80) ?? text(row.race_name, 80),
      fieldSize: knownField(int(row.field_size)),
      purse: money(row.prize_money),
      claimingPrice: money(row.claiming),
    });
  }
  for (const claim of claims) {
    const date = day(claim.race_date);
    const race = date ? findRace(date, text(claim.track_name), int(claim.race_number)) : null;
    if (!race) continue;
    fillRace(race, {
      distance: text(claim.distance_surface, 80),
      jockey: text(claim.jockey),
      trainer: text(claim.trainer),
      purse: money(claim.purse_amount),
      claimingPrice: money(claim.claiming_price),
    });
  }
  if (racingHorseId) {
    const runners = await quiet<Row[]>(() =>
      supabase.from("racing_runners").select("race_id,earnings,jockey_id,trainer_id").eq("horse_id", racingHorseId).limit(300),
    );
    const personIds = [...new Set((runners ?? []).flatMap((row) => [text(row.jockey_id), text(row.trainer_id)]).filter(Boolean))];
    const people = personIds.length
      ? await quiet<Row[]>(() => supabase.from("racing_people").select("id,name").in("id", personIds).limit(300))
      : [];
    const personById = new Map((people ?? []).map((row) => [text(row.id), text(row.name)]));
    const raceIds = [...new Set((runners ?? []).map((row) => text(row.race_id)).filter(Boolean))];
    const storedRaces = raceIds.length
      ? await quiet<Row[]>(() =>
          supabase.from("racing_races").select("id,day_id,race_number,race_type,distance_value,distance_unit,surface,track_condition,purse,claiming_price").in("id", raceIds).limit(300),
        )
      : [];
    const dayIds = [...new Set((storedRaces ?? []).map((row) => text(row.day_id)).filter(Boolean))];
    const days = dayIds.length ? await quiet<Row[]>(() => supabase.from("racing_days").select("id,track_id,race_date").in("id", dayIds).limit(300)) : [];
    const trackIds = [...new Set((days ?? []).map((row) => text(row.track_id)).filter(Boolean))];
    const tracks = trackIds.length ? await quiet<Row[]>(() => supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(100)) : [];
    const trackById = new Map((tracks ?? []).map((row) => [text(row.id), text(row.name)]));
    const dayById = new Map((days ?? []).map((row) => [text(row.id), row]));
    const runnerByRace = new Map((runners ?? []).map((row) => [text(row.race_id), row]));
    for (const row of storedRaces ?? []) {
      const dayRow = dayById.get(text(row.day_id));
      const date = day(dayRow?.race_date);
      const track = trackById.get(text(dayRow?.track_id)) ?? null;
      if (!date) continue;
      const race = findRace(date, track, int(row.race_number));
      if (!race) continue;
      const runner = runnerByRace.get(text(row.id));
      const distance = row.distance_value != null && row.distance_unit ? `${row.distance_value} ${row.distance_unit}` : null;
      fillRace(race, {
        distance,
        surface: text(row.surface, 40),
        condition: text(row.track_condition, 40),
        raceClass: text(row.race_type, 60),
        purse: money(row.purse),
        claimingPrice: money(row.claiming_price),
        earnings: money(runner?.earnings),
        jockey: personById.get(text(runner?.jockey_id)) ?? null,
        trainer: personById.get(text(runner?.trainer_id)) ?? null,
      });
    }
  }
  for (const race of races) {
    const trip = splitTrip(race.distance, race.surface, race.condition);
    race.distance = trip.distance;
    race.surface = trip.surface;
    race.condition = trip.condition;
  }
}

function statsFromRaces(races: HistoryRace[]): CareerStats | null {
  const ran = races.filter((race) => race.status === "finished" && race.finishPosition);
  if (!ran.length) return null;
  return {
    starts: ran.length,
    wins: ran.filter((race) => race.finishPosition === 1).length,
    places: ran.filter((race) => race.finishPosition === 2).length,
    shows: ran.filter((race) => race.finishPosition === 3).length,
    earnings: null,
    source: "stored_starts",
  };
}

const FULL_DAY = /full\s*card|live\s*stream|\blive racing\b|day at the races|\b\d{1,2}\s+races?\b|second delay/i;
const SINGLE_RACE = /\brace\s*#?\s*\d{1,2}\b|\bR\d{1,2}\b/i;

function clipDay(clip: Row): string | null {
  const published = typeof clip.published_at === "string" ? clip.published_at : `${day(clip.work_date) ?? ""}T12:00:00Z`;
  return raceDayOf(String(clip.title ?? ""), published) ?? day(clip.work_date) ?? day(clip.published_at);
}

function clipTrackKey(value: string) {
  return foldTrackName(value)
    .replace(/\b(race course|racecourse|racing course|race track|racetrack|racino|cincinnati)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clipCoversTrack(clip: Row, track: string): boolean {
  const channel = typeof clip.channel_id === "string" ? tvChannel(clip.channel_id) : undefined;
  if (channel && channelIdsForTrack(track).includes(channel.id)) return true;
  const clipTrack = clipTrackKey(String(clip.track ?? ""));
  const wanted = clipTrackKey(track);
  return !!clipTrack && !!wanted && (clipTrack === wanted || clipTrack.includes(wanted) || wanted.includes(clipTrack));
}

function titleRaceNumber(title: string): number | null {
  const match = title.match(/\brace\s*#?\s*(\d{1,2})\b/i) ?? title.match(/\bR(\d{1,2})\b/);
  const n = match ? Number(match[1]) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}

function isFullCardTitle(title: string) {
  return FULL_DAY.test(title) || /\blive\b/i.test(title);
}

function isSingleRaceTitle(title: string, raceNumber: number | null) {
  if (!raceNumber || isFullCardTitle(title)) return false;
  return titleRaceNumber(title) === raceNumber;
}

function videoPayload(clip: Row, kind: VideoKind, label: string, startSeconds: number | null, endSeconds: number | null): HistoryVideo | null {
  const youtubeId = text(clip.youtube_id, 20) ?? text(clip.external_id, 20);
  if (!youtubeId || !/^[A-Za-z0-9_-]{11}$/.test(youtubeId)) return null;
  const embedUrl =
    kind === "race_clip" && startSeconds != null && endSeconds != null
      ? raceClipEmbedUrl(youtubeId, startSeconds, endSeconds)
      : `https://www.youtube-nocookie.com/embed/${youtubeId}`;
  return {
    youtubeId,
    embedUrl,
    thumbnailUrl: `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`,
    title: text(clip.title, 200) ?? label,
    videoKind: kind,
    label,
    startSeconds,
    endSeconds,
  };
}

const YOUTUBE_FRESH_MS = 30 * 86400000;

function clipIsFresh(clip: Row, now = Date.now()) {
  const checked = typeof clip.checked_at === "string" ? Date.parse(clip.checked_at) : NaN;
  return Number.isFinite(checked) && now - checked <= YOUTUBE_FRESH_MS;
}

function publishedDistance(clip: Row, raceDate: string) {
  const published = typeof clip.published_at === "string" ? Date.parse(clip.published_at) : NaN;
  const race = Date.parse(`${raceDate}T12:00:00Z`);
  if (!Number.isFinite(published) || !Number.isFinite(race)) return Number.POSITIVE_INFINITY;
  return Math.abs(published - race);
}

async function loadClips(dates: string[]): Promise<Row[]> {
  if (!horseProfileOn() || !dates.length) return [];
  const rows = (await quiet<Row[]>(() =>
    supabase
      .from("workout_clips")
      .select("id,title,track,category,work_date,published_at,checked_at,youtube_id,external_id,channel_id,hidden,owner_name,source")
      .eq("hidden", false)
      .eq("source", "youtube")
      .in("work_date", dates)
      .limit(2000),
  )) ?? [];
  return rows.filter((clip) => clipIsFresh(clip));
}

function matchVideo(race: HistoryRace, _horse: string, clips: Row[]): HistoryVideo | null {
  if (!race.track || race.status === "entered" || !race.raceNumber) return null;
  const sameDay = clips
    .filter((clip) => clipDay(clip) === race.date && clipCoversTrack(clip, race.track!))
    .filter((clip) => publishedDistance(clip, race.date) <= 45 * 86400000)
    .sort((a, b) => publishedDistance(a, race.date) - publishedDistance(b, race.date));
  const replay = sameDay.find((clip) => isSingleRaceTitle(String(clip.title ?? ""), race.raceNumber));
  if (replay) return videoPayload(replay, "race_replay", text(replay.title, 200) ?? "Race replay", null, null);
  for (const clip of sameDay) {
    const title = String(clip.title ?? "");
    const meta = decodeClipMeta(typeof clip.owner_name === "string" ? clip.owner_name : "", title);
    const window = clipWindow(meta.chapters, race.raceNumber);
    if (!window) continue;
    return videoPayload(clip, "race_clip", `Race ${race.raceNumber} clip`, window.startSeconds, window.endSeconds);
  }
  return null;
}

export async function loadPublicHorseHistory(codeRaw: string, nameRaw: string): Promise<PublicHorseHistory | null> {
  const code = codeRaw.trim().toLowerCase();
  const name = nameRaw.trim().replace(/\s+/g, " ");
  if ((code !== "gallops" && code !== "harness") || name.length < 1 || name.length > 100) return null;
  const [history, entries, racing, claims] = await Promise.all([
    formfavHistory(code, name),
    formfavEntries(code, name),
    racingHistory(name),
    claimRows(name),
  ]);
  const merged = new Map<string, HistoryRace>();
  for (const row of [...history, ...entries, ...racing.races]) {
    const key = raceKey(row);
    const current = merged.get(key);
    merged.set(key, current ? mergeRace(current, row) : row);
  }
  for (const claim of claims) {
    const extra = hrnRace(claim);
    if (!extra) continue;
    const key = raceKey(extra);
    if (![...merged.values()].some((row) => row.date === extra.date)) merged.set(key, extra);
  }
  const collapsed = new Map<string, HistoryRace>();
  for (const race of [...merged.values()].map((row) => ({ ...row, track: displayTrackName(row.track), fieldSize: knownField(row.fieldSize) }))) {
    const key = raceKey(race);
    const current = collapsed.get(key);
    collapsed.set(key, current ? mergeRace(current, race) : race);
  }
  const races = [...collapsed.values()]
    .sort((a, b) => b.date.localeCompare(a.date) || (b.raceNumber ?? 0) - (a.raceNumber ?? 0));
  await enrichStoredRaces(code, races, text(racing.horse?.id) || null, claims);
  await fillEntryPeople(code, name, races);
  const clips = await loadClips([...new Set(races.map((race) => race.date))]);
  for (const race of races) race.video = matchVideo(race, name, clips);
  const fromStarts = statsFromRaces(races);
  const claim = claims[0];
  const fromClaim = parseRecord(text(claim?.record_text, 200));
  if (fromClaim && money(claim?.earnings_usd) != null) fromClaim.earnings = money(claim?.earnings_usd);
  const profile = await quiet<Row>(() =>
    supabase.from("formfav_horse_profiles").select("career_prize,details,sex,horse_name").eq("horse_key", horseKey(name, code)).maybeSingle(),
  );
  const careerStats = fromStarts
    ? { ...fromStarts, earnings: fromClaim?.earnings ?? money(profile?.career_prize) }
    : fromClaim
      ? fromClaim
      : null;
  const photo = await loadPublicHorsePhoto({
    name,
    code,
    breed: text(racing.horse?.breed) ?? (code === "harness" ? "Standardbred" : "Thoroughbred"),
    sex: text(racing.horse?.sex, 20) ?? text(profile?.sex, 20),
    foalYear: int(racing.horse?.foaled_year),
  });
  return {
    code,
    name,
    races,
    careerStats,
    videoCoverageNote: null,
    photo,
  };
}

export async function careerStatsFor(code: string, name: string): Promise<CareerStats | null> {
  const history = await loadPublicHorseHistory(code, name);
  return history?.careerStats ?? null;
}
