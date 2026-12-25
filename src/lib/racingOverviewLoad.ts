/**
 * Public racing overview from table reads. The older path called racing_section
 * seven times; horses, jockeys and trainers each rescanned every official runner
 * through racing_leaders. This loader reads published days once, then builds the
 * same eight sections the landing page already expects.
 */
import { publicNote } from "./publicNotes";
import { fetchAll, fetchInChunksAll, supabase } from "./pageQuery";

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
    fetchAll<Row>(() => supabase.from("racing_tracks").select("id,name")),
    loadNotes(),
  ]);
  const publicDays = days.filter((day) => dayPublic(day, now));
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
  const officialIds = official.map((race) => text(race.id));

  const [cardRunners, officialRunners, workouts] = await Promise.all([
    neededRaceIds.length
      ? fetchInChunksAll<Row>(neededRaceIds, (chunk) =>
          supabase
            .from("racing_runners")
            .select("race_id,horse_id,jockey_id,trainer_id,scratched,finish_position,beaten_lengths,final_odds,earnings")
            .in("race_id", chunk),
        )
      : Promise.resolve([] as Row[]),
    officialIds.length
      ? fetchInChunksAll<Row>(officialIds, (chunk) =>
          supabase
            .from("racing_runners")
            .select("race_id,horse_id,jockey_id,trainer_id,scratched,finish_position,earnings")
            .in("race_id", chunk),
        )
      : Promise.resolve([] as Row[]),
    loadWorkouts(now),
  ]);

  const runnersByRace = groupBy(cardRunners, (row) => text(row.race_id));
  const horseIds = [...new Set(cardRunners.map((row) => text(row.horse_id)).filter(Boolean))];
  const peopleIds = [
    ...new Set(cardRunners.flatMap((row) => [text(row.jockey_id), text(row.trainer_id)]).filter(Boolean)),
  ];
  const leaderHorseIds = [...new Set(officialRunners.filter((row) => !row.scratched).map((row) => text(row.horse_id)).filter(Boolean))];
  const leaderPeopleIds = [
    ...new Set(
      officialRunners
        .filter((row) => !row.scratched)
        .flatMap((row) => [text(row.jockey_id), text(row.trainer_id)])
        .filter(Boolean),
    ),
  ];
  const [horses, people, leaderHorses, leaderPeople] = await Promise.all([
    horseIds.length ? fetchInChunksAll<Row>(horseIds, (chunk) => supabase.from("racing_horses").select("id,name,breed").in("id", chunk)) : Promise.resolve([] as Row[]),
    peopleIds.length ? fetchInChunksAll<Row>(peopleIds, (chunk) => supabase.from("racing_people").select("id,name").in("id", chunk)) : Promise.resolve([] as Row[]),
    leaderHorseIds.length
      ? fetchInChunksAll<Row>(leaderHorseIds, (chunk) => supabase.from("racing_horses").select("id,name").in("id", chunk))
      : Promise.resolve([] as Row[]),
    leaderPeopleIds.length
      ? fetchInChunksAll<Row>(leaderPeopleIds, (chunk) => supabase.from("racing_people").select("id,name").in("id", chunk))
      : Promise.resolve([] as Row[]),
  ]);
  const horseById = new Map([...horses, ...leaderHorses].map((row) => [text(row.id), row]));
  const personById = new Map([...people, ...leaderPeople].map((row) => [text(row.id), text(row.name)]));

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

  const leaders = rankLeaders(officialRunners, horseById, personById);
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

async function loadWorkouts(now: string) {
  const rows = await fetchAll<Row>(() =>
    supabase
      .from("racing_workouts")
      .select("id,horse_id,track_id,work_date,time_seconds,distance_value,distance_unit,note,rank,rank_of,status,published_at")
      .eq("status", "published")
      .lte("published_at", now)
      .order("work_date", { ascending: false }),
  );
  const top = rows.slice(0, 30);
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

function rankLeaders(runners: Row[], horses: Map<string, Row>, people: Map<string, string>) {
  const horsesAgg = new Map<string, { starts: number; wins: number; places: number; shows: number; earnings: number }>();
  const jockeysAgg = new Map<string, { starts: number; wins: number; places: number; shows: number; earnings: number }>();
  const trainersAgg = new Map<string, { starts: number; wins: number; places: number; shows: number; earnings: number }>();
  const bump = (map: Map<string, { starts: number; wins: number; places: number; shows: number; earnings: number }>, id: string, finish: number, earnings: number) => {
    if (!id) return;
    const row = map.get(id) ?? { starts: 0, wins: 0, places: 0, shows: 0, earnings: 0 };
    row.starts += 1;
    if (finish === 1) row.wins += 1;
    if (finish === 2) row.places += 1;
    if (finish === 3) row.shows += 1;
    row.earnings += earnings;
    map.set(id, row);
  };
  for (const runner of runners) {
    if (runner.scratched) continue;
    const finish = Number(runner.finish_position) || 0;
    const earnings = num(runner.earnings);
    bump(horsesAgg, text(runner.horse_id), finish, earnings);
    bump(jockeysAgg, text(runner.jockey_id), finish, earnings);
    bump(trainersAgg, text(runner.trainer_id), finish, earnings);
  }
  const present = (
    map: Map<string, { starts: number; wins: number; places: number; shows: number; earnings: number }>,
    nameOf: (id: string) => string,
    horsesKind: boolean,
  ) =>
    [...map.entries()]
      .map(([id, row]) => ({ id, name: nameOf(id), ...row }))
      .filter((row) => row.name)
      .sort((a, b) => b.wins - a.wins || b.earnings - a.earnings || b.places - a.places || b.shows - a.shows || compareText(a.name, b.name))
      .slice(0, 30)
      .map((row) =>
        stripNulls({
          id: row.id,
          name: row.name,
          starts: row.starts,
          wins: row.wins,
          detail: horsesKind ? `Earnings ${earningsLabel(row.earnings)}` : `Win rate ${Math.round((100 * row.wins) / row.starts)}%`,
        }),
      );
  return {
    horses: present(horsesAgg, (id) => text(horses.get(id)?.name), true),
    jockeys: present(jockeysAgg, (id) => people.get(id) ?? "", false),
    trainers: present(trainersAgg, (id) => people.get(id) ?? "", false),
  };
}
