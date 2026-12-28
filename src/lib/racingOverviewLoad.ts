/**
 * Public racing overview from table reads. Cards, results, and stakes come from
 * published days. Leaders stay in Postgres (`racing_leaders`) so this process
 * does not pull every official runner onto the Node thread.
 */
import { publicNote } from "./publicNotes";
import { fetchAll, fetchInChunksAll, supabase } from "./pageQuery";
import { yieldLoop } from "./yieldLoop";
import { isUsTrack } from "./usTracks";

type Row = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));
const num = (value: unknown) => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};

function stripNulls(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && value !== undefined) out[key] = value;
  }
  return out;
}

function numberLabel(value: unknown) {
  if (value == null || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return String(n).replace(/(\.[0-9]*?)0+$/, "$1").replace(/\.$/, "");
}

function distanceLabel(value: unknown, unit: unknown) {
  if (value == null || value === "") return "";
  const suffix = unit === "furlongs" ? " f" : unit === "miles" ? " mi" : unit === "yards" ? " yd" : unit === "meters" ? " m" : "";
  return numberLabel(value) + suffix;
}

function timeLabel(seconds: unknown) {
  const s = Number(seconds);
  if (!Number.isFinite(s)) return "";
  if (s >= 60) {
    const minutes = Math.floor(s / 60);
    const rest = s - minutes * 60;
    return `${minutes}:${rest.toFixed(2).padStart(5, "0")}`;
  }
  return s.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}

function initcapSurface(surface: unknown) {
  return text(surface)
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function earningsLabel(value: unknown) {
  return Math.round(num(value)).toLocaleString("en-US");
}

function dayPublic(day: Row, now: string) {
  return day.status === "published" && text(day.published_at) <= now;
}

function compareText(a: string, b: string) {
  return a.localeCompare(b);
}

export async function loadRacingOverviewFast() {
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  const [days, tracks, notes] = await Promise.all([
    fetchAll<Row>(() =>
      supabase.from("racing_days").select("id,track_id,race_date,status,published_at").eq("status", "published").lte("published_at", now),
    ),
    fetchAll<Row>(() => supabase.from("racing_tracks").select("id,name,code,country")),
    loadNotes(),
  ]);
  const usTrackIds = new Set(tracks.filter((track) => isUsTrack({ country: text(track.country), code: text(track.code), name: text(track.name) })).map((track) => text(track.id)));
  const publicDays = days.filter((day) => dayPublic(day, now) && usTrackIds.has(text(day.track_id)));
  const dayById = new Map(publicDays.map((day) => [text(day.id), day]));
  const trackById = new Map(tracks.map((track) => [text(track.id), text(track.name)]));
  const dayIds = publicDays.map((day) => text(day.id));
  const races = dayIds.length
    ? await fetchInChunksAll<Row>(dayIds, (chunk) =>
        supabase
          .from("racing_races")
          .select("id,day_id,race_number,post_time,name,race_type,grade,breed,distance_value,distance_unit,surface,purse,currency,status")
          .in("day_id", chunk),
      )
    : [];

  const upcoming = races.filter((race) => {
    const day = dayById.get(text(race.day_id));
    return race.status === "scheduled" && day && text(day.race_date) >= today;
  });
  const official = races.filter((race) => race.status === "official");
  const stakes = races.filter((race) => {
    const day = dayById.get(text(race.day_id));
    return race.race_type === "stakes" && day && text(day.race_date) >= today;
  });

  const cardRaces = [...upcoming].sort((a, b) => raceOrder(a, b, dayById, trackById, 1)).slice(0, 30);
  const resultRaces = [...official].sort((a, b) => raceOrder(a, b, dayById, trackById, -1)).slice(0, 30);
  const stakeRaces = [...stakes].sort((a, b) => raceOrder(a, b, dayById, trackById, 1)).slice(0, 30);
  const neededRaceIds = [...new Set([...cardRaces, ...resultRaces, ...stakeRaces].map((race) => text(race.id)))];

  const [cardRunners, workouts, leaders] = await Promise.all([
    neededRaceIds.length
      ? fetchInChunksAll<Row>(neededRaceIds, (chunk) =>
          supabase
            .from("racing_runners")
            .select("race_id,horse_id,jockey_id,trainer_id,scratched,finish_position,beaten_lengths,final_odds,earnings")
            .in("race_id", chunk),
        )
      : Promise.resolve([] as Row[]),
    loadWorkouts(now),
    loadLeaders(),
  ]);

  const runnersByRace = groupBy(cardRunners, (row) => text(row.race_id));
  const horseIds = [...new Set(cardRunners.map((row) => text(row.horse_id)).filter(Boolean))];
  const peopleIds = [
    ...new Set(cardRunners.flatMap((row) => [text(row.jockey_id), text(row.trainer_id)]).filter(Boolean)),
  ];
  const [horses, people] = await Promise.all([
    horseIds.length ? fetchInChunksAll<Row>(horseIds, (chunk) => supabase.from("racing_horses").select("id,name,breed").in("id", chunk)) : Promise.resolve([] as Row[]),
    peopleIds.length ? fetchInChunksAll<Row>(peopleIds, (chunk) => supabase.from("racing_people").select("id,name").in("id", chunk)) : Promise.resolve([] as Row[]),
  ]);
  const horseById = new Map(horses.map((row) => [text(row.id), row]));
  const personById = new Map(people.map((row) => [text(row.id), text(row.name)]));

  const racecards = cardRaces.map((race) => {
    const day = dayById.get(text(race.day_id))!;
    const runners = (runnersByRace.get(text(race.id)) ?? []).filter((row) => !row.scratched).length;
    return stripNulls({
      id: text(race.id),
      name: text(race.name) || `Race ${race.race_number}`,
      track: trackById.get(text(day.track_id)) ?? "",
      date: text(day.race_date),
      time: text(race.post_time) || null,
      race: `Race ${race.race_number}`,
      surface: initcapSurface(race.surface),
      distance: distanceLabel(race.distance_value, race.distance_unit) || null,
      runners,
      category: race.breed === "harness" ? "harness" : null,
    });
  });

  const results = resultRaces.map((race) => {
    const day = dayById.get(text(race.day_id))!;
    const field = runnersByRace.get(text(race.id)) ?? [];
    const winner = field.find((row) => Number(row.finish_position) === 1);
    const second = field.find((row) => Number(row.finish_position) === 2 && row.beaten_lengths != null);
    const horse = winner ? horseById.get(text(winner.horse_id)) : undefined;
    const detail = [
      winner && personById.get(text(winner.jockey_id)) ? `Jockey ${personById.get(text(winner.jockey_id))}` : "",
      winner && personById.get(text(winner.trainer_id)) ? `Trainer ${personById.get(text(winner.trainer_id))}` : "",
      winner?.final_odds != null ? `${numberLabel(winner.final_odds)}-1` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return stripNulls({
      id: text(race.id),
      name: text(horse?.name) || text(race.name) || `Race ${race.race_number}`,
      track: trackById.get(text(day.track_id)) ?? "",
      date: text(day.race_date),
      time: text(race.post_time) || null,
      race: `Race ${race.race_number}`,
      margin: second ? `${numberLabel(second.beaten_lengths)} lengths` : null,
      detail: detail || null,
      category: race.breed === "harness" ? "harness" : null,
    });
  });

  const stakesRows = stakeRaces.map((race) => {
    const day = dayById.get(text(race.day_id))!;
    const runners = (runnersByRace.get(text(race.id)) ?? []).filter((row) => !row.scratched).length;
    const detail = [
      race.grade != null ? `Grade ${race.grade}` : "",
      race.purse != null ? `${text(race.currency) || "USD"} ${earningsLabel(race.purse)}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return stripNulls({
      id: text(race.id),
      name: text(race.name) || "Stakes race",
      track: trackById.get(text(day.track_id)) ?? "",
      date: text(day.race_date),
      surface: initcapSurface(race.surface),
      distance: distanceLabel(race.distance_value, race.distance_unit) || null,
      runners,
      detail: detail || null,
      category: race.breed === "harness" ? "harness" : null,
    });
  });

  await yieldLoop();
  return {
    sections: {
      racecards,
      results,
      workouts,
      horses: leaders.horses,
      jockeys: leaders.jockeys,
      trainers: leaders.trainers,
      stakes: stakesRows,
      notes,
    },
    fetchedAt: new Date().toISOString(),
  };
}

async function loadNotes() {
  const { data, error } = await supabase
    .from("site_racing_records")
    .select("id,payload")
    .eq("kind", "notes")
    .eq("publication_status", "published")
    .lte("published_at", new Date().toISOString())
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true })
    .limit(30);
  if (error) throw error;
  return (data ?? [])
    .map((row) => {
      if (typeof row.id !== "string" || !row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) return null;
      const payload = row.payload as Record<string, unknown>;
      const record: Record<string, string> = { id: row.id };
      for (const field of ["name", "category", "summary", "body"] as const) {
        const value = payload[field];
        if (typeof value !== "string" || !value.trim()) continue;
        const cleaned = field === "name" || field === "category" ? value.trim() : publicNote(value);
        if (cleaned) record[field] = cleaned.slice(0, field === "body" ? 5000 : 500);
      }
      if (!record.name || !record.category || !record.summary || !record.body) return null;
      return record;
    })
    .filter(Boolean);
}

async function loadLeaders() {
  const read = async (role: "horse" | "jockey" | "trainer", horsesKind: boolean) => {
    const { data, error } = await supabase.rpc("racing_leaders", { p_role: role, p_year: null, p_breed: null, p_limit: 30 });
    if (error) throw error;
    const rows = Array.isArray(data) ? (data as Row[]) : [];
    return rows
      .map((row) =>
        stripNulls({
          id: text(row.id),
          name: text(row.name),
          starts: num(row.starts),
          wins: num(row.wins),
          detail: horsesKind ? `Earnings ${earningsLabel(row.earnings)}` : `Win rate ${Math.round(num(row.winPct) || (num(row.starts) ? (100 * num(row.wins)) / num(row.starts) : 0))}%`,
        }),
      )
      .filter((row) => row.name);
  };
  const [horses, jockeys, trainers] = await Promise.all([read("horse", true), read("jockey", false), read("trainer", false)]);
  return { horses, jockeys, trainers };
}

async function loadWorkouts(now: string) {
  const { data, error } = await supabase
    .from("racing_workouts")
    .select("id,horse_id,track_id,work_date,time_seconds,distance_value,distance_unit,note,rank,rank_of,status,published_at")
    .eq("status", "published")
    .lte("published_at", now)
    .order("work_date", { ascending: false })
    .limit(30);
  if (error) throw error;
  const top = (data ?? []) as Row[];
  const horseIds = [...new Set(top.map((row) => text(row.horse_id)))];
  const trackIds = [...new Set(top.map((row) => text(row.track_id)))];
  const [horses, tracks] = await Promise.all([
    horseIds.length ? fetchInChunksAll<Row>(horseIds, (chunk) => supabase.from("racing_horses").select("id,name,breed").in("id", chunk)) : Promise.resolve([] as Row[]),
    trackIds.length ? fetchInChunksAll<Row>(trackIds, (chunk) => supabase.from("racing_tracks").select("id,name").in("id", chunk)) : Promise.resolve([] as Row[]),
  ]);
  const horseById = new Map(horses.map((row) => [text(row.id), row]));
  const trackById = new Map(tracks.map((row) => [text(row.id), text(row.name)]));
  return top
    .sort((a, b) => text(b.work_date).localeCompare(text(a.work_date)) || compareText(trackById.get(text(a.track_id)) ?? "", trackById.get(text(b.track_id)) ?? "") || num(a.time_seconds) - num(b.time_seconds))
    .map((row) => {
      const horse = horseById.get(text(row.horse_id));
      const detail = [text(row.note), row.rank != null && row.rank_of != null ? `${row.rank}/${row.rank_of}` : ""].filter(Boolean).join(" · ");
      return stripNulls({
        id: text(row.id),
        name: text(horse?.name),
        track: trackById.get(text(row.track_id)) ?? "",
        date: text(row.work_date),
        time: timeLabel(row.time_seconds),
        distance: distanceLabel(row.distance_value, row.distance_unit),
        detail: detail || null,
        category: horse?.breed === "harness" ? "harness" : null,
      });
    });
}

function raceOrder(a: Row, b: Row, days: Map<string, Row>, tracks: Map<string, string>, direction: 1 | -1) {
  const dayA = days.get(text(a.day_id));
  const dayB = days.get(text(b.day_id));
  const date = text(dayA?.race_date).localeCompare(text(dayB?.race_date)) * direction;
  if (date) return date;
  const track = compareText(tracks.get(text(dayA?.track_id)) ?? "", tracks.get(text(dayB?.track_id)) ?? "");
  if (track) return track;
  return (num(a.race_number) - num(b.race_number)) * direction;
}

function groupBy(rows: Row[], keyOf: (row: Row) => string) {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

