import { supabase } from "./supabase";
import { tvSettings } from "./tv";
import { sourceLive } from "./workoutSources";
import { youtubeStatus, type YouTubeStatus } from "./youtubeLive";
import { searchKey, textMatches } from "./tvSearchRank";

const EMPTY_STATUS: YouTubeStatus = { live: [], upcoming: null, latest: null };

type Row = Record<string, unknown>;

function asRows(value: unknown): Row[] {
  return Array.isArray(value) ? (value as Row[]) : [];
}

function presentRow(row: Row) {
  const { score: _score, ...rest } = row;
  if (typeof rest.clipCount === "number") rest.showCount = rest.clipCount >= 3;
  return rest;
}

/** The card names the horse the query found. Every horse on the line stays in horseNames. */
function labelClips(rows: Row[], horses: Row[], query: string) {
  const canonical = new Map(horses.map((horse) => [searchKey(String(horse.name ?? "")), String(horse.name ?? "")]));
  return rows.map((row) => {
    if (!Array.isArray(row.horseNames)) return row;
    const names = row.horseNames.map((name) => String(name));
    let horseName: string | null = null;
    for (const name of names) {
      if (!textMatches(query, name)) continue;
      const chosen = canonical.get(searchKey(name)) ?? name;
      if (!horseName || chosen.length < horseName.length) horseName = chosen;
    }
    return { ...row, horseNames: names, horseName };
  });
}

/** Live leads. A group with nothing in it is left out. */
export function presentGroups(groups: Record<string, unknown[]>, order: string[]) {
  const out: Record<string, unknown[]> = {};
  for (const key of order) {
    const rows = groups[key];
    if (rows?.length) out[key] = rows;
  }
  return out;
}

async function liveSources() {
  const { data } = await supabase.from("workout_sources").select("key,enabled");
  const live = new Set<string>();
  for (const row of data ?? []) if (sourceLive(row.key as string, row.enabled === true)) live.add(row.key as string);
  return live;
}

function clipVisible(row: Row, live: Set<string>) {
  const source = row.source;
  if (source === "video" || source === "auction" || source === "stayblz" || source === "stub") return true;
  return typeof source !== "string" || live.has(source);
}

async function streams(query: string | null) {
  const featured = tvSettings();
  const yt = await Promise.race([
    youtubeStatus(),
    new Promise<YouTubeStatus>((resolve) => setTimeout(() => resolve(EMPTY_STATUS), 200)),
  ]);
  const live = [];
  if (featured.state === "live" && (query === null || textMatches(query, featured.title))) {
    live.push({ title: featured.title, track: null, channelName: "Stayblz", startedAt: null });
  }
  for (const item of yt.live) {
    if (query !== null && !textMatches(query, item.title) && !textMatches(query, item.track) && !textMatches(query, item.channelName)) continue;
    live.push({ title: item.title, track: item.track, channelName: item.channelName, videoId: item.videoId, startedAt: item.startedAt });
  }
  const upcoming = [];
  if (featured.state === "upcoming" && (query === null || textMatches(query, featured.title))) {
    upcoming.push({ title: featured.title, channelName: "Stayblz", startsAt: featured.startsAt });
  }
  if (yt.upcoming && (query === null || textMatches(query, yt.upcoming.title) || textMatches(query, yt.upcoming.channelName))) {
    upcoming.push({ title: yt.upcoming.title, channelName: yt.upcoming.channelName, videoId: yt.upcoming.videoId, startsAt: yt.upcoming.startsAt });
  }
  return { live, upcoming };
}

export async function searchCatalog(query: string, limit: number) {
  const { data, error } = await supabase.rpc("tv_search_catalog", { p_query: query, p_limit: limit });
  if (error || !data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  const live = await liveSources();
  const on = (rows: Row[]) => rows.filter((row) => clipVisible(row, live)).map(presentRow);
  const horses = on(asRows(body.horses));
  const air = await streams(query);
  return presentGroups(
    {
      live: air.live,
      upcoming: air.upcoming,
      horses,
      workouts: labelClips(on(asRows(body.workouts)), horses, query),
      replays: labelClips(on(asRows(body.replays)), horses, query),
      sales: labelClips(on(asRows(body.sales)), horses, query),
    },
    ["live", "upcoming", "horses", "workouts", "replays", "sales"],
  );
}

export async function searchSuggest(limit: number, recent: string) {
  const { data, error } = await supabase.rpc("tv_search_suggest", { p_limit: limit, p_recent: recent });
  if (error || !data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  const air = await streams(null);
  return presentGroups(
    {
      live: air.live,
      trending: asRows(body.trending).map(presentRow),
      tracks: asRows(body.tracks).map(presentRow),
      recent: asRows(body.recent),
    },
    ["live", "trending", "tracks", "recent"],
  );
}
