/**
 * Cross-worker Barn Watch heartbeats and alert merge.
 * A camera stays healthy while any worker is heartbeating it. Matching events
 * from primary and standby collapse to one alert unless the type changes.
 */
import { supabase } from "./supabase";
import { sendNotice } from "./notify";

export const WORKER_STALE_MS = 5 * 60 * 1000;
export const REDUNDANCY_LOST_MS = 10 * 60 * 1000;
export const MERGE_WINDOW_MS: Record<string, number> = {
  restless: 5 * 60 * 1000,
  up_down: 5 * 60 * 1000,
  down_long: 15 * 60 * 1000,
};

const WORKER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SEVERITY_RANK: Record<string, number> = { info: 0, warning: 1, warn: 1, critical: 2 };

export type WorkerBeat = {
  barnId: string;
  cameraId: string;
  workerId: string;
  lastSeen: string;
  lastSeenMs: number;
  videoOk: boolean;
  status: string | null;
  unhealthySinceMs: number | null;
};

export type WorkerObservation = {
  worker: string;
  clientEventId: string | null;
  severity: string;
  ts: string;
};

export type MergedAlert = {
  barnId: string;
  cameraId: string;
  type: string;
  eventId: string;
  severity: string;
  openedAtMs: number;
  workers: WorkerObservation[];
};

const beats = new Map<string, WorkerBeat>();
const merges = new Map<string, MergedAlert>();
const notices = new Map<string, number>();
let tablesReady: boolean | null = null;

function beatKey(barnId: string, cameraId: string, workerId: string) {
  return `${barnId}:${cameraId}:${workerId}`;
}

function mergeKey(barnId: string, cameraId: string, type: string) {
  return `${barnId}:${cameraId}:${type}`;
}

function noticeKey(barnId: string, workerId: string) {
  return `${barnId}:${workerId}`;
}

export function normalizeWorkerId(value: unknown) {
  if (typeof value !== "string") return null;
  const worker = value.trim();
  return WORKER_ID.test(worker) ? worker : null;
}

export function workerIdFrom(header: unknown, body: unknown) {
  const fromHeader = normalizeWorkerId(header);
  if (fromHeader) return fromHeader;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return normalizeWorkerId((body as { worker?: unknown }).worker);
  }
  return null;
}

export function mergeWindowMs(type: string) {
  return MERGE_WINDOW_MS[type] ?? 5 * 60 * 1000;
}

export function resetBarnWatchWorkers() {
  beats.clear();
  merges.clear();
  notices.clear();
  tablesReady = null;
}

function missingTable(error: { message?: string; code?: string } | null) {
  const text = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return text.includes("barn_watch_worker") || text.includes("barn_watch_alert_merges") || text.includes("does not exist") || text.includes("schema cache") || error?.code === "42P01" || error?.code === "PGRST205";
}

async function probeTables() {
  if (tablesReady !== null) return tablesReady;
  const { error } = await supabase.from("barn_watch_worker_heartbeats").select("stable_id").limit(1);
  tablesReady = !(error && missingTable(error)) && !error;
  return tablesReady;
}

export function workerBeatsForCamera(barnId: string, cameraId: string) {
  return [...beats.values()].filter((row) => row.barnId === barnId && row.cameraId === cameraId);
}

export function workersForBarn(barnId: string) {
  return [...new Set([...beats.values()].filter((row) => row.barnId === barnId).map((row) => row.workerId))];
}

export function latestWorkerBeat(barnId: string, cameraId: string) {
  let latest: WorkerBeat | null = null;
  for (const row of workerBeatsForCamera(barnId, cameraId)) {
    if (!latest || row.lastSeenMs > latest.lastSeenMs) latest = row;
  }
  return latest;
}

export function cameraHealthyFromWorkers(barnId: string, cameraId: string, now: number, staleMs: number) {
  const rows = workerBeatsForCamera(barnId, cameraId);
  if (!rows.length) return null;
  return rows.some((row) => now - row.lastSeenMs <= staleMs && row.videoOk && !(row.status && ["no_video", "unhealthy", "down", "offline", "error", "lost"].includes(row.status)));
}

export function allWorkersStale(barnId: string, cameraId: string, now: number, staleMs: number) {
  const rows = workerBeatsForCamera(barnId, cameraId);
  if (!rows.length) return null;
  return rows.every((row) => now - row.lastSeenMs > staleMs);
}

export async function recordWorkerHeartbeat(input: {
  barnId: string;
  cameraId: string;
  workerId: string;
  lastSeen: string;
  lastSeenMs: number;
  videoOk: boolean;
  status: string | null;
  unhealthySinceMs: number | null;
}) {
  const previous = beats.get(beatKey(input.barnId, input.cameraId, input.workerId));
  const unhealthy = !input.videoOk || Boolean(input.status && ["no_video", "unhealthy", "down", "offline", "error", "lost"].includes(input.status));
  const row: WorkerBeat = {
    ...input,
    unhealthySinceMs: unhealthy ? (previous?.unhealthySinceMs ?? input.lastSeenMs) : null,
  };
  beats.set(beatKey(input.barnId, input.cameraId, input.workerId), row);
  if (await probeTables()) {
    await supabase.from("barn_watch_worker_heartbeats").upsert({
      stable_id: row.barnId,
      camera_id: row.cameraId,
      worker_id: row.workerId,
      last_seen: row.lastSeen,
      video_ok: row.videoOk,
      status: row.status,
      unhealthy_since: row.unhealthySinceMs ? new Date(row.unhealthySinceMs).toISOString() : null,
    }, { onConflict: "stable_id,camera_id,worker_id" });
  }
  notices.delete(noticeKey(input.barnId, input.workerId));
  return row;
}

export function findMerge(barnId: string, cameraId: string, type: string, now: number) {
  const row = merges.get(mergeKey(barnId, cameraId, type));
  if (!row) return null;
  if (Math.abs(now - row.openedAtMs) > mergeWindowMs(type)) return null;
  return row;
}

export async function rememberMerge(row: MergedAlert) {
  merges.set(mergeKey(row.barnId, row.cameraId, row.type), row);
  if (await probeTables()) {
    await supabase.from("barn_watch_alert_merges").upsert({
      stable_id: row.barnId,
      camera_id: row.cameraId,
      event_type: row.type,
      event_id: row.eventId,
      severity: row.severity,
      opened_at: new Date(row.openedAtMs).toISOString(),
      workers: row.workers,
    }, { onConflict: "stable_id,camera_id,event_type" });
  }
  return row;
}

export function higherSeverity(left: string, right: string) {
  return (SEVERITY_RANK[right] ?? 0) > (SEVERITY_RANK[left] ?? 0) ? right : left;
}

export async function hydrateBarnWatchWorkers() {
  if (!(await probeTables())) return false;
  const [beatRows, mergeRows, noticeRows] = await Promise.all([
    supabase.from("barn_watch_worker_heartbeats").select("stable_id,camera_id,worker_id,last_seen,video_ok,status,unhealthy_since"),
    supabase.from("barn_watch_alert_merges").select("stable_id,camera_id,event_type,event_id,severity,opened_at,workers"),
    supabase.from("barn_watch_worker_notices").select("stable_id,worker_id,noticed_at"),
  ]);
  for (const row of beatRows.data ?? []) {
    const lastSeen = String(row.last_seen);
    beats.set(beatKey(String(row.stable_id), String(row.camera_id), String(row.worker_id)), {
      barnId: String(row.stable_id),
      cameraId: String(row.camera_id),
      workerId: String(row.worker_id),
      lastSeen,
      lastSeenMs: Date.parse(lastSeen) || Date.now(),
      videoOk: row.video_ok !== false,
      status: typeof row.status === "string" ? row.status : null,
      unhealthySinceMs: row.unhealthy_since ? Date.parse(String(row.unhealthy_since)) || null : null,
    });
  }
  for (const row of mergeRows.data ?? []) {
    merges.set(mergeKey(String(row.stable_id), String(row.camera_id), String(row.event_type)), {
      barnId: String(row.stable_id),
      cameraId: String(row.camera_id),
      type: String(row.event_type),
      eventId: String(row.event_id),
      severity: String(row.severity),
      openedAtMs: Date.parse(String(row.opened_at)) || Date.now(),
      workers: Array.isArray(row.workers) ? row.workers as WorkerObservation[] : [],
    });
  }
  for (const row of noticeRows.data ?? []) {
    notices.set(noticeKey(String(row.stable_id), String(row.worker_id)), Date.parse(String(row.noticed_at)) || Date.now());
  }
  return true;
}

export async function notifyRedundancyLost(barnId: string, now = Date.now()) {
  const workers = workersForBarn(barnId);
  if (workers.length < 2) return [];
  const latestByWorker = new Map<string, number>();
  for (const row of beats.values()) {
    if (row.barnId !== barnId) continue;
    latestByWorker.set(row.workerId, Math.max(latestByWorker.get(row.workerId) ?? 0, row.lastSeenMs));
  }
  const fresh = [...latestByWorker.entries()].filter(([, seen]) => now - seen <= WORKER_STALE_MS);
  const lost = [...latestByWorker.entries()].filter(([, seen]) => now - seen > REDUNDANCY_LOST_MS);
  if (!fresh.length || !lost.length) return [];
  const { data } = await supabase.from("member_stables").select("owner_id,name").eq("id", barnId).maybeSingle();
  const ownerId = typeof data?.owner_id === "string" ? data.owner_id : null;
  if (!ownerId) return [];
  const sent: string[] = [];
  for (const [workerId] of lost) {
    const key = noticeKey(barnId, workerId);
    if (notices.has(key)) continue;
    notices.set(key, now);
    if (await probeTables()) {
      await supabase.from("barn_watch_worker_notices").upsert({
        stable_id: barnId,
        worker_id: workerId,
        noticed_at: new Date(now).toISOString(),
      }, { onConflict: "stable_id,worker_id" });
    }
    await sendNotice({
      kind: "reproduction",
      to: [ownerId],
      actor: null,
      title: "Barn Watch redundancy lost",
      body: `Watcher ${workerId} has been silent for more than 10 minutes. The other watcher is still reporting.`,
      link: `/barn-watch/${barnId}`,
      ref: `barn-watch-redundancy:${barnId}:${workerId}:${new Date(now).toISOString().slice(0, 13)}`,
      push: true,
    });
    sent.push(workerId);
  }
  return sent;
}
