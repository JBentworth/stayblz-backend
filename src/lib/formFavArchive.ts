/**
 * Private copy of every successful FormFav response Stayblz already asked for (migration
 * 202612120001_formfav_archive.sql). Writing is queued and never awaited by the caller: a database
 * problem is logged and the FormFav answer is still returned. Nothing here calls FormFav.
 *
 * Off in tests unless FORMFAV_ARCHIVE=on, and anywhere FORMFAV_ARCHIVE=off. The API key is not stored.
 */
import { createHash } from "crypto";
import { catalogDocument } from "./formFavCatalog";
import { supabase } from "./supabase";
import { isDatabaseBusy } from "./dbBusy";

const CONCURRENCY = 1;
const LOG_GAP_MS = 30_000;
const MISSING_GAP_MS = 5 * 60_000;

export function archiveEnabled() {
  if (process.env.FORMFAV_ARCHIVE?.trim().toLowerCase() === "off") return false;
  if (process.env.NODE_ENV === "test") return process.env.FORMFAV_ARCHIVE?.trim().toLowerCase() === "on";
  return true;
}

type Row = {
  endpoint: string;
  request_params: Record<string, string>;
  response: unknown;
  status_code: number;
  fetched_at: string;
  entity_type: string | null;
  entity_key: string | null;
  race_date: string | null;
  track: string | null;
  country: string | null;
  sha256: string;
};

const waiting: Array<() => Promise<void>> = [];
let running = 0;
const inflight = new Set<Promise<void>>();
let logUntil = 0;
let mutedUntil = 0;
let snapshotMutedUntil = 0;
let catalogMutedUntil = 0;

/** For tests: allow the next save after a simulated outage. */
export function resetFormFavArchive() {
  logUntil = 0;
  mutedUntil = 0;
  snapshotMutedUntil = 0;
  catalogMutedUntil = 0;
}

function clip(value: string | null | undefined, max: number) {
  if (!value) return null;
  const text = value.trim();
  if (!text || text.length > max) return null;
  return text;
}

function day(value: string | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value) return null;
  return value;
}

function decodePath(path: string) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Stable JSON so the same payload hashes the same way when FormFav reorders keys. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = stable((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export function archiveHash(endpoint: string, params: Record<string, string>, response: unknown) {
  return createHash("sha256")
    .update(JSON.stringify({ endpoint, params: stable(params), response: stable(response) }))
    .digest("hex");
}

/** Hash of the body only, so the same payload is one snapshot whatever the key order was. */
export function payloadHash(response: unknown) {
  return createHash("sha256").update(JSON.stringify(stable(response))).digest("hex");
}

function joinKey(parts: Array<string | undefined>) {
  const kept = parts.map((part) => part?.trim()).filter((part): part is string => !!part);
  return kept.length ? kept.join("|") : null;
}

/** Lookup fields taken from the path and query. The raw body is stored separately. */
export function classify(endpoint: string, params: Record<string, string>) {
  const raceDate = day(params.date);
  let track = clip(params.track, 120);
  const country = clip(params.country?.toLowerCase(), 8);
  let entityType: string | null = null;
  let entityKey: string | null = null;
  const person = (kind: "jockey" | "trainer") => {
    entityType = kind;
    entityKey = decodePath(endpoint.slice(`/stats/${kind}/`.length));
  };
  if (endpoint === "/form/meetings") {
    entityType = "meetings";
    entityKey = joinKey([params.date, params.race_code, params.timezone]);
  } else if (endpoint === "/form" || endpoint === "/predictions" || endpoint === "/results") {
    entityType = endpoint.slice(1);
    entityKey = joinKey([params.date, params.track, params.race, params.race_code, params.country]);
  } else if (endpoint === "/results/meeting") {
    entityType = "meeting_results";
    entityKey = joinKey([params.date, params.track, params.race_code, params.country]);
  } else if (/^\/stats\/(jockey|trainer|runner)\/search$/.test(endpoint)) {
    entityType = "search";
    entityKey = joinKey([endpoint.split("/")[2], params.q, params.race_code]);
  } else if (endpoint.startsWith("/stats/jockey/")) person("jockey");
  else if (endpoint.startsWith("/stats/trainer/")) person("trainer");
  else if (endpoint.startsWith("/stats/runner/")) {
    entityType = "runner";
    entityKey = endpoint.slice("/stats/runner/".length);
  } else if (endpoint.startsWith("/stats/track-bias/")) {
    entityType = "track_bias";
    entityKey = decodePath(endpoint.slice("/stats/track-bias/".length));
    track = track ?? clip(entityKey, 120);
  } else {
    entityType = "other";
    entityKey = endpoint;
  }
  return {
    entityType: clip(entityType, 40),
    entityKey: clip(entityKey, 300),
    raceDate,
    track,
    country: country && /^[a-z]{2,8}$/.test(country) ? country : null,
  };
}

function fromUrl(url: string) {
  const parsed = new URL(url);
  const endpoint = clip(decodePath(parsed.pathname.replace(/^\/v1(?=\/)/, "")), 200);
  if (!endpoint || !endpoint.startsWith("/")) return null;
  const params: Record<string, string> = {};
  parsed.searchParams.forEach((value, key) => {
    if (key.length <= 40 && value.length <= 300) params[key] = value;
  });
  return { endpoint, params };
}

function safeDetail(error: { message?: string; code?: string }) {
  const message = (error.message ?? "no detail").replace(/fk_[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 180);
  return error.code ? `${error.code} ${message}` : message;
}

function missingObject(error: { message?: string; code?: string }, name: string) {
  const message = error.message ?? "";
  return (
    error.code === "42P01" ||
    error.code === "42883" ||
    error.code === "PGRST202" ||
    error.code === "PGRST205" ||
    (new RegExp(name, "i").test(message) && /does not exist|schema cache|could not find/i.test(message))
  );
}

function noteFailure(endpoint: string, error: { message?: string; code?: string }) {
  const now = Date.now();
  if (now < logUntil) return;
  logUntil = now + LOG_GAP_MS;
  console.error("[formfav-archive] save failed:", endpoint, safeDetail(error));
}

async function writeRow(row: Row) {
  await writeArchive(row);
  await writeSnapshot(row);
  await writeCatalog(row);
}

async function writeArchive(row: Row) {
  if (Date.now() < mutedUntil) return;
  try {
    const { error } = await supabase.from("formfav_archive").upsert(row, { onConflict: "sha256", ignoreDuplicates: true });
    if (error) {
      if (missingObject(error, "formfav_archive")) mutedUntil = Date.now() + MISSING_GAP_MS;
      if (isDatabaseBusy(error)) mutedUntil = Date.now() + 15_000;
      noteFailure(row.endpoint, error);
    }
  } catch (error) {
    if (isDatabaseBusy(error)) mutedUntil = Date.now() + 15_000;
    noteFailure(row.endpoint, error as { message?: string; code?: string });
  }
}

async function writeSnapshot(row: Row) {
  if (Date.now() < snapshotMutedUntil) return;
  try {
    const { error } = await supabase.rpc("formfav_snapshot_touch", {
      p_endpoint: row.endpoint,
      p_entity_key: row.entity_key ?? row.endpoint,
      p_race_date: row.race_date,
      p_hash: payloadHash(row.response),
      p_payload: row.response,
    });
    if (error) {
      if (missingObject(error, "formfav_snapshot")) snapshotMutedUntil = Date.now() + MISSING_GAP_MS;
      if (isDatabaseBusy(error)) snapshotMutedUntil = Date.now() + 15_000;
      noteFailure(row.endpoint, error);
    }
  } catch (error) {
    if (isDatabaseBusy(error)) snapshotMutedUntil = Date.now() + 15_000;
    noteFailure(row.endpoint, error as { message?: string; code?: string });
  }
}

async function writeCatalog(row: Row) {
  if (Date.now() < catalogMutedUntil) return;
  try {
    const doc = catalogDocument(row.endpoint, row.request_params, row.response);
    if (!doc) return;
    const { error } = await supabase.rpc("formfav_catalog_upsert", { p_doc: doc });
    if (error) {
      if (missingObject(error, "formfav_catalog")) catalogMutedUntil = Date.now() + MISSING_GAP_MS;
      if (isDatabaseBusy(error)) catalogMutedUntil = Date.now() + 15_000;
      noteFailure(row.endpoint, error);
    }
  } catch (error) {
    if (isDatabaseBusy(error)) catalogMutedUntil = Date.now() + 15_000;
    noteFailure(row.endpoint, error as { message?: string; code?: string });
  }
}

function enqueue(work: () => Promise<void>) {
  let resolve: () => void = () => undefined;
  const done = new Promise<void>((doneResolve) => {
    resolve = doneResolve;
  });
  waiting.push(async () => {
    try {
      await work();
    } finally {
      resolve();
    }
  });
  pump();
  return done;
}

function pump() {
  while (running < CONCURRENCY && waiting.length) {
    const work = waiting.shift();
    if (!work) return;
    running += 1;
    void work().finally(() => {
      running -= 1;
      pump();
    });
  }
}

/**
 * Queue one successful FormFav body. Returns immediately. Same endpoint, params and body are stored once.
 */
export function noteFormFavResponse(url: string, statusCode: number, response: unknown) {
  if (!archiveEnabled() || statusCode < 200 || statusCode >= 300 || response === undefined) return;
  try {
    const parsed = fromUrl(url);
    if (!parsed) return;
    const fields = classify(parsed.endpoint, parsed.params);
    const row: Row = {
      endpoint: parsed.endpoint,
      request_params: parsed.params,
      response,
      status_code: statusCode,
      fetched_at: new Date().toISOString(),
      entity_type: fields.entityType,
      entity_key: fields.entityKey,
      race_date: fields.raceDate,
      track: fields.track,
      country: fields.country,
      sha256: archiveHash(parsed.endpoint, parsed.params, response),
    };
    const job = enqueue(() => writeRow(row));
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
  } catch (error) {
    noteFailure("formfav", error as { message?: string; code?: string });
  }
}

/** Wait for archive writes already queued (tests). */
export function settleFormFavArchive() {
  return Promise.all([...inflight]);
}

export interface ArchiveQuery {
  endpoint?: string;
  entityKey?: string;
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

export interface ArchiveRecord {
  id: string;
  endpoint: string;
  requestParams: Record<string, unknown>;
  response: unknown;
  statusCode: number;
  fetchedAt: string;
  entityType: string | null;
  entityKey: string | null;
  raceDate: string | null;
  track: string | null;
  country: string | null;
  sha256: string;
}

function present(row: Record<string, any>): ArchiveRecord {
  return {
    id: String(row.id),
    endpoint: row.endpoint,
    requestParams: row.request_params ?? {},
    response: row.response,
    statusCode: row.status_code,
    fetchedAt: row.fetched_at,
    entityType: row.entity_type,
    entityKey: row.entity_key,
    raceDate: row.race_date ? String(row.race_date).slice(0, 10) : null,
    track: row.track,
    country: row.country,
    sha256: row.sha256,
  };
}

/** Newest first. `limit` is the page size; one extra row is read to set `hasMore`. */
export async function listFormFavArchive(query: ArchiveQuery) {
  let request = supabase
    .from("formfav_archive")
    .select("id,endpoint,request_params,response,status_code,fetched_at,entity_type,entity_key,race_date,track,country,sha256")
    .order("fetched_at", { ascending: false })
    .order("id", { ascending: false });
  if (query.endpoint) request = request.eq("endpoint", query.endpoint);
  if (query.entityKey) request = request.eq("entity_key", query.entityKey);
  if (query.from) request = request.gte("race_date", query.from);
  if (query.to) request = request.lte("race_date", query.to);
  const { data, error } = await request.range(query.offset, query.offset + query.limit);
  if (error) throw error;
  const rows = (data ?? []) as Record<string, any>[];
  return {
    records: rows.slice(0, query.limit).map(present),
    limit: query.limit,
    offset: query.offset,
    hasMore: rows.length > query.limit,
  };
}
