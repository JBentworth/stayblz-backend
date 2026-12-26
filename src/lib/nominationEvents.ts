/**
 * Race-day events on the nominations calendar: trials, the final, a consolation,
 * the entry box, or a stakes day. Members only see a published row.
 * `stakes_day` is returned as type `stakes` so the calendar filter can say `stakes`.
 */
import { supabase } from "./supabase";

export const EVENT_KINDS = ["trial", "final", "consolation", "stakes_day", "entry_box"] as const;

const TYPE_NAMES = new Set(["deadline", "trial", "final", "stakes", "consolation", "entry_box", "race"]);

export function eventType(kind: string) {
  return kind === "stakes_day" ? "stakes" : kind;
}

export function eventLabel(kind: string) {
  if (kind === "trial") return "Trials";
  if (kind === "final") return "Final";
  if (kind === "consolation") return "Consolation";
  if (kind === "entry_box") return "Entry box";
  return "Stakes";
}

/** null means every type. A bad list is returned as an error string. */
export function parseTypes(raw: string): { types: Set<string> | null; error: string } {
  if (!raw) return { types: null, error: "" };
  const parts = [...new Set(raw.split(",").map((part) => part.trim()).filter(Boolean))];
  if (!parts.length || parts.some((part) => !TYPE_NAMES.has(part))) {
    return { types: null, error: "types is deadline, trial, final, stakes, consolation, or entry_box." };
  }
  return { types: new Set(parts), error: "" };
}

export function eventDate(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

export function presentEvent(row: Record<string, unknown>) {
  const kind = String(row.kind);
  return {
    id: row.id,
    raceId: row.race_id,
    type: eventType(kind),
    kind,
    date: eventDate(row.event_date),
    track: row.track ?? "",
    notes: row.notes ?? "",
    sourceUrl: row.source_url || null,
    sourceLabel: row.source_label ?? "",
    lastVerifiedAt: row.last_verified_at ?? null,
    status: row.status,
  };
}

/** PostgREST sends `.in("race_id")` in the URL. A few hundred uuids can exceed that limit. */
export const RACE_ID_CHUNK = 100;

type ChunkError = { code?: string; message?: string } | null;
type ChunkPage = { data: any[] | null; error: ChunkError };

export async function inRaceIdChunks(
  raceIds: string[],
  load: (chunk: string[]) => PromiseLike<ChunkPage>,
): Promise<{ data: any[]; error: ChunkError }> {
  const chunks: string[][] = [];
  for (let start = 0; start < raceIds.length; start += RACE_ID_CHUNK) chunks.push(raceIds.slice(start, start + RACE_ID_CHUNK));
  const parts = await Promise.all(chunks.map((chunk) => load(chunk)));
  const data: any[] = [];
  for (const part of parts) {
    if (part.error) return { data, error: part.error };
    if (part.data) data.push(...part.data);
  }
  return { data, error: null };
}

let publishedEvents: { at: number; rows: Record<string, unknown>[] } | null = null;
let publishedEventsLoad: Promise<{ rows: Record<string, unknown>[]; error: ChunkError }> | null = null;
const EVENTS_TTL_MS = 30_000;
const EVENTS_STALE_MS = 5 * 60_000;

async function readPublishedEvents(): Promise<{ rows: Record<string, unknown>[]; error: ChunkError }> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const page = await supabase
      .from("nomination_race_events")
      .select("*")
      .eq("status", "published")
      .order("id")
      .range(from, from + 999);
    if (page.error) return { rows, error: page.error };
    const batch = (page.data ?? []) as Record<string, unknown>[];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return { rows, error: null };
}

function rememberPublishedEvents(): Promise<{ rows: Record<string, unknown>[]; error: ChunkError }> {
  if (publishedEventsLoad) return publishedEventsLoad;
  publishedEventsLoad = readPublishedEvents()
    .then((result) => {
      if (!result.error) publishedEvents = { at: Date.now(), rows: result.rows };
      return result;
    })
    .finally(() => {
      publishedEventsLoad = null;
    });
  return publishedEventsLoad;
}

/** All published race-day events, shared by the race list and My schedule. */
export async function loadPublishedEvents(): Promise<{ rows: Record<string, unknown>[]; error: ChunkError }> {
  if (process.env.NODE_ENV === "test") return readPublishedEvents();
  const hit = publishedEvents;
  if (hit && Date.now() - hit.at < EVENTS_TTL_MS) return { rows: hit.rows, error: null };
  if (hit && Date.now() - hit.at < EVENTS_STALE_MS) {
    void rememberPublishedEvents();
    return { rows: hit.rows, error: null };
  }
  return rememberPublishedEvents();
}

export function dropPublishedEvents() {
  publishedEvents = null;
  publishedEventsLoad = null;
}

export async function eventsFor(
  raceIds: string[],
  publishedOnly: boolean,
): Promise<{ rows: Record<string, unknown>[]; error: ChunkError }> {
  if (!raceIds.length) return { rows: [], error: null };
  if (publishedOnly) {
    const loaded = await loadPublishedEvents();
    if (loaded.error) return loaded;
    const wanted = new Set(raceIds);
    return { rows: loaded.rows.filter((row) => wanted.has(String(row.race_id ?? ""))), error: null };
  }
  const loaded = await inRaceIdChunks(raceIds, (chunk) => supabase.from("nomination_race_events").select("*").in("race_id", chunk).limit(2000));
  return { rows: (loaded.data ?? []) as Record<string, unknown>[], error: loaded.error };
}
