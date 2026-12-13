import { execFile } from "node:child_process";
import { supabase } from "./supabase";
import { indexedMeetings } from "./formFavIndex";
import { cardFromFormFav, parseLarcCard, type ParsedCard, type ParsedRunner } from "./laCard";
import { compactName, planSegments, tracksMatch, type SegmentVideo } from "./raceMatch";

export const LA_USER_AGENT = "StayblzBot/1.0 (+https://stayblz-app.com)";
export const LA_GAP_MS = 2000;
const LA_ORIGIN = "https://www.losalamitos.com";

export function laEntriesOn(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.LA_ENTRIES_INGEST ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(raw);
}

/** FormFav cards are shown only when the existing public-meetings switch is on. */
export function formFavDisplayed(env: NodeJS.ProcessEnv = process.env) {
  return env.FORMFAV_PUBLIC_MEETINGS?.trim().toLowerCase() === "on";
}

/** A missing robots.txt allows the fetch. A disallow of the path does not. */
export function robotsAllows(body: string | null, path: string) {
  if (body === null) return true;
  let star = false;
  const blocked: string[] = [];
  for (const line of body.split("\n")) {
    const agent = /^user-agent:\s*(.+)/i.exec(line.trim());
    if (agent) {
      star = agent[1].trim() === "*";
      continue;
    }
    const rule = /^disallow:\s*(.*)/i.exec(line.trim());
    if (rule && star && rule[1].trim()) blocked.push(rule[1].trim());
  }
  return !blocked.some((rule) => path === rule || path.startsWith(rule));
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher = (url, init) => fetch(url, init);
let sleeper = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let lastFetch = 0;
let pdfText: (buf: Buffer) => Promise<string> = (buf) =>
  new Promise((resolve, reject) => {
    const child = execFile("pdftotext", ["-layout", "-", "-"], { maxBuffer: 5_000_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin?.end(buf);
  });

/** Tests stand in for the network and for pdftotext. */
export function setLaEntriesIo(next: { fetch?: Fetcher; sleep?: (ms: number) => Promise<void>; pdf?: (buf: Buffer) => Promise<string> } | null) {
  fetcher = next?.fetch ?? ((url, init) => fetch(url, init));
  sleeper = next?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  pdfText = next?.pdf ?? pdfText;
  lastFetch = 0;
}

async function polite(url: string) {
  const wait = LA_GAP_MS - (Date.now() - lastFetch);
  if (lastFetch && wait > 0) await sleeper(wait);
  lastFetch = Date.now();
  return fetcher(url, { headers: { "User-Agent": LA_USER_AGENT, Accept: "*/*" }, signal: AbortSignal.timeout(30000) });
}

export function calendarDates(html: string) {
  const dates = new Set<string>();
  for (const tag of html.match(/<a\b[^>]*>/gi) ?? []) {
    if (/drf\.com/i.test(tag)) continue;
    const href = /href="([^"]+)"/i.exec(tag)?.[1] ?? "";
    const found = /(\d{4})(\d{2})(\d{2})/.exec(href);
    if (found) dates.add(`${found[1]}-${found[2]}-${found[3]}`);
  }
  return [...dates];
}

async function allowed(path: string) {
  const robots = await polite(`${LA_ORIGIN}/robots.txt`);
  if (robots.status === 404) return true;
  if (!robots.ok) return false;
  return robotsAllows(await robots.text(), path);
}

export async function fetchLarcCard(date: string) {
  const ymd = date.replace(/-/g, "");
  const path = `/Admin/pdfs/Wagering/${ymd}.pdf`;
  if (!(await allowed(path))) return null;
  const pdf = await polite(`${LA_ORIGIN}${path}`);
  if (pdf.status === 404) return null;
  if (!pdf.ok) throw new Error(`Los Alamitos card ${pdf.status}`);
  const text = await pdfText(Buffer.from(await pdf.arrayBuffer()));
  const card = parseLarcCard(text);
  return card.date ? card : { ...card, date };
}

async function personId(name: string, kind: "jockey" | "trainer" | "owner", source: string) {
  const clean = name.replace(/\s+/g, " ").trim();
  if (clean.length < 2) return null;
  const { data } = await supabase.from("racing_people").select("id,name,kind").eq("kind", kind).limit(2000);
  const found = (data ?? []).find((row) => compactName(row.name as string) === compactName(clean));
  if (found) return found.id as string;
  const inserted = await supabase.from("racing_people").insert({ name: clean.slice(0, 80), kind, country: "US", source }).select("id").single();
  return (inserted.data?.id as string) ?? null;
}

async function horseId(name: string, breed: string, source: string) {
  const { data } = await supabase.from("racing_horses").select("id,name").eq("country", "US").limit(5000);
  const found = (data ?? []).find((row) => compactName(row.name as string) === compactName(name));
  if (found) return found.id as string;
  const inserted = await supabase.from("racing_horses").insert({
    name: name.slice(0, 40),
    country: "US",
    breed,
    source,
  }).select("id").single();
  return inserted.data?.id as string;
}

async function suggestions(name: string) {
  const key = compactName(name);
  const owners = await supabase.from("owner_horses").select("id,name").limit(3000);
  const owner = (owners.data ?? []).find((row) => compactName(row.name as string) === key);
  let stub: string | null = null;
  const stubs = await supabase.from("workout_index_horses").select("id,name").limit(3000);
  if (!stubs.error) stub = ((stubs.data ?? []).find((row) => compactName(row.name as string) === key)?.id as string) ?? null;
  return {
    suggestion_status: owner || stub ? "suggested" : "",
    suggested_owner_horse_id: (owner?.id as string) ?? null,
    suggested_stub_id: stub,
  };
}

/** Writes one card. A hand-entered day or race is left alone. FormFav wins over the PDF. */
export async function saveEntryCard(card: ParsedCard) {
  if (!card.date || !card.races.length) return { skipped: true, races: 0, runners: 0 };
  const zone = tracksMatch(card.track, "Los Alamitos") ? "America/Los_Angeles" : "";
  const tracks = await supabase.from("racing_tracks").select("id,name,time_zone").limit(500);
  let trackId = (tracks.data ?? []).find((row) => tracksMatch(row.name as string, card.track))?.id as string | undefined;
  if (!trackId) {
    const code = card.track.replace(/[^A-Za-z]/g, "").slice(0, 6).toUpperCase() || "TRK";
    const created = await supabase.from("racing_tracks").insert({
      code,
      name: card.track.slice(0, 80),
      country: "US",
      breed: card.races[0].breed,
      time_zone: zone,
      source: card.source,
    }).select("id").single();
    trackId = created.data?.id as string;
  } else if (zone) {
    const row = (tracks.data ?? []).find((item) => item.id === trackId);
    if (row && !row.time_zone) await supabase.from("racing_tracks").update({ time_zone: zone }).eq("id", trackId);
  }
  if (!trackId) return { skipped: true, races: 0, runners: 0 };
  const day = await supabase.from("racing_days").select("id,source,updated_by").eq("track_id", trackId).eq("race_date", card.date).maybeSingle();
  if (day.data?.updated_by || day.data?.source === "manual") return { skipped: true, races: 0, runners: 0 };
  let dayId = day.data?.id as string | undefined;
  if (!dayId) {
    const created = await supabase.from("racing_days").insert({
      track_id: trackId,
      race_date: card.date,
      status: "draft",
      source: card.source,
    }).select("id").single();
    dayId = created.data?.id as string;
  }
  if (!dayId) return { skipped: true, races: 0, runners: 0 };
  let races = 0;
  let runners = 0;
  for (const race of card.races) {
    const existing = await supabase.from("racing_races").select("id,source").eq("day_id", dayId).eq("race_number", race.number).maybeSingle();
    if (existing.data && (existing.data.source === "manual" || existing.data.source === "")) continue;
    if (existing.data?.source === "formfav" && card.source === "larc_pdf") continue;
    const fields = {
      day_id: dayId,
      race_number: race.number,
      post_time: race.postTime,
      race_type: race.raceType,
      breed: race.breed,
      distance_value: race.distanceValue,
      distance_unit: race.distanceUnit,
      surface: race.surface,
      source: card.source,
      status: "scheduled",
    };
    const saved = existing.data
      ? await supabase.from("racing_races").update(fields).eq("id", existing.data.id).select("id").single()
      : await supabase.from("racing_races").insert(fields).select("id").single();
    const raceId = saved.data?.id as string | undefined;
    if (!raceId) continue;
    races += 1;
    if (existing.data) await supabase.from("racing_runners").delete().eq("race_id", raceId).eq("source", card.source);
    for (const runner of race.runners) await insertRunner(raceId, runner, race.breed, card.source).then((ok) => { if (ok) runners += 1; });
  }
  return { skipped: false, races, runners };
}

async function insertRunner(raceId: string, runner: ParsedRunner, breed: string, source: string) {
  const horse = await horseId(runner.horse, breed, source);
  if (!horse) return false;
  const [jockey, trainer, owner] = await Promise.all([
    personId(runner.jockey, "jockey", source),
    personId(runner.trainer, "trainer", source),
    personId(runner.owner, "owner", source),
  ]);
  const hint = await suggestions(runner.horse);
  const inserted = await supabase.from("racing_runners").insert({
    race_id: raceId,
    horse_id: horse,
    program_number: runner.program,
    jockey_id: jockey,
    trainer_id: trainer,
    owner_id: owner,
    source,
    morning_line: "",
    ...hint,
  }).select("id");
  return !inserted.error;
}

export async function saveFormFavIndex(dates: string[]) {
  let races = 0;
  for (const date of dates) {
    const meetings = indexedMeetings(date);
    if (!meetings) continue;
    for (const meeting of meetings) {
      const card = cardFromFormFav({ ...meeting, date });
      if (!card) continue;
      races += (await saveEntryCard(card)).races;
    }
  }
  return races;
}

let broadcastSource: () => Promise<SegmentVideo[]> = async () => [];

export function setBroadcastSource(next: (() => Promise<SegmentVideo[]>) | null) {
  broadcastSource = next ?? (async () => []);
}

export async function linkBroadcasts() {
  const videos = await broadcastSource();
  if (!videos.length) return 0;
  const { data: rows } = await supabase.from("racing_races").select("id,race_number,post_time,source,day_id").limit(500);
  const drafts = [];
  for (const race of rows ?? []) {
    const day = await supabase.from("racing_days").select("race_date,track_id,source").eq("id", race.day_id).maybeSingle();
    const track = day.data ? await supabase.from("racing_tracks").select("name,time_zone").eq("id", day.data.track_id).maybeSingle() : { data: null };
    if (!day.data || !track.data) continue;
    drafts.push({
      id: race.id as string,
      date: day.data.race_date as string,
      track: track.data.name as string,
      number: race.race_number as number,
      postTime: race.post_time as string,
      zone: (track.data.time_zone as string) || "",
    });
  }
  let linked = 0;
  for (const plan of planSegments(drafts, videos)) {
    const existing = await supabase.from("race_video_segments").select("id,status").eq("race_id", plan.raceId).eq("youtube_video_id", plan.videoId).maybeSingle();
    if (existing.data?.status === "confirmed") continue;
    const fields = { race_id: plan.raceId, youtube_video_id: plan.videoId, start_sec: plan.startSec, method: plan.method, confidence: plan.confidence, status: "auto" };
    const saved = existing.data
      ? await supabase.from("race_video_segments").update(fields).eq("id", existing.data.id)
      : await supabase.from("race_video_segments").insert(fields);
    if (!saved.error) linked += 1;
  }
  return linked;
}

export async function runLaEntries(dates: string[]) {
  if (!laEntriesOn()) return { skipped: true, formfav: 0, pdf: 0 };
  const formfav = await saveFormFavIndex(dates);
  let pdf = 0;
  for (const date of dates) {
    const card = await fetchLarcCard(date).catch(() => null);
    if (!card) continue;
    // Per race, FormFav already stored is left in place. The PDF fills the rest, including LA quarter horses.
    pdf += (await saveEntryCard(card)).races;
  }
  await linkBroadcasts();
  return { skipped: false, formfav, pdf };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startLaEntries() {
  if (!laEntriesOn() || timer) return false;
  const tick = () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    void runLaEntries([yesterday, today]).catch((error) => {
      console.error("[la-entries]", (error as Error).message?.slice(0, 180));
    });
  };
  timer = setInterval(tick, 24 * 60 * 60 * 1000);
  setTimeout(tick, 60_000);
  return true;
}
