/**
 * Restart-safe Barn Watch alert events. Banner and history both read this store.
 * Uses the already-applied barn_watch_device_events table from 202701090005.
 */
import { supabase } from "./supabase";
import type { BarnWatchEvent } from "./barnWatch";


const ALLOWED_SEVERITY = new Set(["info", "warn", "warning", "critical", "high", "normal"]);

let eventsReady: boolean | null = null;
let eventsMissingUntil = 0;
let resetWait: Promise<void> = Promise.resolve();
let hydrated = false;
let hydrateWait: Promise<void> | null = null;
let forcedReadError = false;
let forcedRecentReadError = false;
let forcedProbeError: { code?: string; message: string } | null = null;
const MISSING_TABLE_RETRY_MS = process.env.NODE_ENV === "test" ? 40 : 30_000;

export function forceBarnWatchEventReadError(on: boolean) {
  if (process.env.NODE_ENV !== "test") return;
  forcedReadError = on;
}

export function forceBarnWatchRecentReadError(on: boolean) {
  if (process.env.NODE_ENV !== "test") return;
  forcedRecentReadError = on;
}

export function forceBarnWatchEventProbeError(error: { code?: string; message: string } | null) {
  if (process.env.NODE_ENV !== "test") return;
  forcedProbeError = error;
}

function missingTable(error: { message?: string; code?: string } | null) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

async function probeEvents() {
  if (forcedReadError) {
    console.error("[barn-watch] persisted read failed", "barn_watch_device_events", "forced test read error");
    throw readError("barn_watch_device_events read failed", "forced_read_error");
  }
  if (eventsReady === true) return true;
  if (eventsReady === false && Date.now() < eventsMissingUntil) return false;
  const probed = forcedProbeError ? { error: forcedProbeError } : await supabase.from("barn_watch_device_events").select("id").limit(1);
  const error = probed.error;
  if (error && missingTable(error)) {
    eventsReady = false;
    eventsMissingUntil = Date.now() + MISSING_TABLE_RETRY_MS;
    return false;
  }
  if (error) {
    console.error("[barn-watch] persisted read failed", "barn_watch_device_events", error.message);
    throw new Error("barn_watch_device_events read failed");
  }
  eventsReady = true;
  return true;
}

async function truncateEvents() {
  if (!(await probeEvents())) return;
  await supabase.from("barn_watch_device_events").delete().neq("camera_id", "");
}

export function resetBarnWatchEventStore() {
  eventsReady = null;
  eventsMissingUntil = 0;
  hydrated = false;
  hydrateWait = null;
  gatingColumnsReady = null;
  forcedReadError = false;
  forcedRecentReadError = false;
  forcedProbeError = null;
  if (process.env.NODE_ENV === "test") {
    resetWait = truncateEvents().catch(() => undefined);
  }
}

export function forgetBarnWatchEventMemory() {
  eventsReady = null;
  eventsMissingUntil = 0;
  hydrated = false;
  hydrateWait = null;
  forcedReadError = false;
  forcedRecentReadError = false;
  forcedProbeError = null;
}

function severityForStore(value: string | undefined) {
  const raw = (value ?? "warning").trim().toLowerCase();
  if (raw === "warn") return "warning";
  return ALLOWED_SEVERITY.has(raw) ? raw : "warning";
}

let gatingColumnsReady: boolean | null = null;

function missingGatingColumn(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("confidence") || text.includes("suppressed_reason") || error?.code === "42703" || error?.code === "PGRST204";
}

export async function persistBarnWatchEvent(event: BarnWatchEvent & { clientEventId?: string | null; details?: unknown }) {
  await resetWait;
  if (!(await probeEvents())) return false;
  const base = {
    id: event.id,
    client_event_id: event.clientEventId ?? null,
    stable_id: event.barnId,
    camera_id: event.cameraId,
    event_ts: event.at,
    type: event.type,
    severity: severityForStore(event.severity),
    details: event.details ?? null,
    snapshot_url: event.snapshotUrl,
    snapshot_ref: event.snapshotUrl,
    test: Boolean(event.test),
    title: event.title ?? null,
    acknowledged_by: event.acknowledgedBy,
    acknowledged_at: event.acknowledgedAt,
    resolved_at: event.resolvedAt ?? null,
    created_at: event.receivedAt,
  };
  const extra = {
    suppressed_reason: event.suppressedReason ?? null,
    alert_action: event.alertAction ?? null,
    alert_action_by: event.alertActionBy ?? null,
    alert_action_at: event.alertActionAt ?? null,
    rollup_count: event.rollupCount ?? 1,
    rollup_since: event.rollupSince ?? null,
    rollup_parent_id: event.rollupParentId ?? null,
    confidence: event.confidence,
  };
  const written = await supabase.from("barn_watch_device_events").upsert({ ...base, ...extra }, { onConflict: "id" });
  if (written.error && (written.error.code === "42703" || written.error.code === "PGRST204" || /suppressed_reason|alert_action|rollup_|confidence/i.test(written.error.message ?? ""))) {
    const withoutConfidence = { ...base, ...extra };
    delete (withoutConfidence as { confidence?: unknown }).confidence;
    const retry = await supabase.from("barn_watch_device_events").upsert(withoutConfidence, { onConflict: "id" });
    if (!retry.error) return true;
    const fallback = await supabase.from("barn_watch_device_events").upsert(base, { onConflict: "id" });
    return !fallback.error;
  }
  return !written.error;
}

export async function persistBarnWatchEventAck(event: BarnWatchEvent) {
  await resetWait;
  if (!(await probeEvents())) return false;
  const written = await supabase.from("barn_watch_device_events").update({
    acknowledged_by: event.acknowledgedBy,
    acknowledged_at: event.acknowledgedAt,
    resolved_at: event.resolvedAt ?? null,
    suppressed_reason: event.suppressedReason ?? null,
    alert_action: event.alertAction ?? null,
    alert_action_by: event.alertActionBy ?? null,
    alert_action_at: event.alertActionAt ?? null,
    rollup_count: event.rollupCount ?? 1,
    rollup_since: event.rollupSince ?? null,
    rollup_parent_id: event.rollupParentId ?? null,
  }).eq("id", event.id);
  if (written.error && (written.error.code === "42703" || written.error.code === "PGRST204" || /suppressed_reason|alert_action|rollup_/i.test(written.error.message ?? ""))) {
    const fallback = await supabase.from("barn_watch_device_events").update({
      acknowledged_by: event.acknowledgedBy,
      acknowledged_at: event.acknowledgedAt,
      resolved_at: event.resolvedAt ?? null,
    }).eq("id", event.id);
    return !fallback.error;
  }
  return !written.error;
}

function eventFromRow(row: Record<string, unknown>): BarnWatchEvent & { clientEventId?: string | null; details?: unknown } {
  return {
    id: String(row.id),
    barnId: String(row.stable_id),
    cameraId: String(row.camera_id),
    type: String(row.type),
    confidence: row.confidence == null || row.confidence === "" ? null : Number(row.confidence),
    snapshotUrl: typeof row.snapshot_url === "string" ? row.snapshot_url : typeof row.snapshot_ref === "string" ? row.snapshot_ref : null,
    at: String(row.event_ts),
    receivedAt: String(row.created_at ?? row.event_ts),
    acknowledgedBy: row.acknowledged_by ? String(row.acknowledged_by) : null,
    acknowledgedAt: row.acknowledged_at ? String(row.acknowledged_at) : null,
    severity: typeof row.severity === "string" ? row.severity : undefined,
    details: row.details ?? null,
    test: row.test === true,
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
    title: typeof row.title === "string" ? row.title : undefined,
    clientEventId: typeof row.client_event_id === "string" ? row.client_event_id : null,
    suppressedReason: row.suppressed_reason === "paused" || row.suppressed_reason === "quieted" || row.suppressed_reason === "rolled_up" || row.suppressed_reason === "watch_mode" || row.suppressed_reason === "below_threshold" || row.suppressed_reason === "outside_zone"
      ? row.suppressed_reason
      : null,
    alertAction: typeof row.alert_action === "string" ? row.alert_action : null,
    alertActionBy: row.alert_action_by ? String(row.alert_action_by) : null,
    alertActionAt: row.alert_action_at ? String(row.alert_action_at) : null,
    rollupCount: Number.isFinite(Number(row.rollup_count)) ? Number(row.rollup_count) : 1,
    rollupSince: row.rollup_since ? String(row.rollup_since) : null,
    rollupParentId: row.rollup_parent_id ? String(row.rollup_parent_id) : null,
  };
}

function readError(message: string, code?: string) {
  const error = new Error(message) as Error & { code?: string };
  if (code) error.code = code;
  return error;
}

async function loadBarnWatchEventRows(ascending: boolean) {
  await resetWait;
  if (!(await probeEvents())) return [] as ReturnType<typeof eventFromRow>[];
  if (forcedReadError) {
    console.error("[barn-watch] persisted read failed", "barn_watch_device_events", "forced test read error");
    throw readError("barn_watch_device_events read failed", "forced_read_error");
  }
  const extraSelect = "id,client_event_id,stable_id,camera_id,event_ts,type,severity,details,snapshot_url,snapshot_ref,test,title,acknowledged_by,acknowledged_at,resolved_at,created_at,suppressed_reason,alert_action,alert_action_by,alert_action_at,rollup_count,rollup_since,rollup_parent_id,confidence";
  const baseSelect = "id,client_event_id,stable_id,camera_id,event_ts,type,severity,details,snapshot_url,snapshot_ref,test,title,acknowledged_by,acknowledged_at,resolved_at,created_at";
  let loaded = await supabase
    .from("barn_watch_device_events")
    .select(extraSelect)
    .order("created_at", { ascending })
    .limit(500);
  if (loaded.error && (loaded.error.code === "42703" || loaded.error.code === "PGRST204" || /suppressed_reason|alert_action|rollup_|confidence/i.test(loaded.error.message ?? ""))) {
    loaded = await supabase
      .from("barn_watch_device_events")
      .select(baseSelect)
      .order("created_at", { ascending })
      .limit(500) as typeof loaded;
  }
  const { data, error } = loaded;
  if (error) {
    console.error("[barn-watch] persisted read failed", "barn_watch_device_events", error.code ?? "", error.message);
    throw readError("barn_watch_device_events read failed", error.code);
  }
  if (!error) gatingColumnsReady = gatingColumnsReady ?? true;
  return (data ?? []).map((row) => eventFromRow(row as Record<string, unknown>));
}

export async function loadBarnWatchEvents() {
  return loadBarnWatchEventRows(true);
}

/** Newest persisted events, used to restore ingest dedupe after a restart. */
export async function loadRecentBarnWatchEvents() {
  if (forcedRecentReadError) {
    console.error("[barn-watch] persisted read failed", "barn_watch_device_events", "forced test recent read error");
    throw readError("barn_watch_device_events read failed", "forced_recent_read_error");
  }
  return loadBarnWatchEventRows(false);
}

export async function hydrateBarnWatchEvents(restore: (event: BarnWatchEvent & { clientEventId?: string | null; details?: unknown }) => void) {
  if (hydrated) return;
  if (hydrateWait) {
    await hydrateWait;
    return;
  }
  hydrateWait = (async () => {
    try {
      const rows = await loadBarnWatchEvents();
      for (const row of rows) restore(row);
      hydrated = true;
    } catch (error) {
      console.error("[barn-watch] alert history load failed; in-memory events were left unchanged", error instanceof Error ? error.message : error);
    }
  })();
  try {
    await hydrateWait;
  } finally {
    hydrateWait = null;
  }
}
