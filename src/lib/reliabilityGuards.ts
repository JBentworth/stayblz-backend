/**
 * Reliability guards behind FEATURE_RELIABILITY_GUARDS.
 * On only when the value is exactly "on". Unset, "off", "ON", and "true" leave the earlier behaviour.
 * Equibase is never fetched. Counts stay null when a read fails; they are never filled with a fake zero.
 */
import { readdir, rm, stat, statfs, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { notify } from "./notify";

export const PIPELINES = [
  "keeneland_catalog",
  "catalogs",
  "auction_calendar",
  "race_history",
  "nominations_hub",
  "formfav",
  "racing_api",
  "horse_public_lookup",
] as const;
export type PipelineName = (typeof PIPELINES)[number];

export type PipelineStatus = "running" | "ok" | "partial" | "failed" | "skipped";

export type PipelineSummary = {
  status: Exclude<PipelineStatus, "running">;
  counts: Record<string, number | null>;
  errorReason?: string;
};

const STALE_MS: Record<PipelineName, number> = {
  keeneland_catalog: 36 * 60 * 60_000,
  catalogs: 36 * 60 * 60_000,
  auction_calendar: 36 * 60 * 60_000,
  race_history: 2 * 24 * 60 * 60_000,
  nominations_hub: 5 * 24 * 60 * 60_000,
  formfav: 3 * 60 * 60_000,
  racing_api: 2 * 60 * 60_000,
  horse_public_lookup: 2 * 60 * 60_000,
};

const DISK_WARN_PERCENT = 90;
const DISK_MIN_FREE_BYTES = 200 * 1024 * 1024;
const TEMP_PREFIXES = ["keeneland-books-", "qh-catalog-", "stayblz-work-", "stayblz-chat-video-"];
const CATALOG_CACHE_DIRS = ["/tmp/stayblz-catalog-pdfs", "/tmp/stayblz-catalog-pages"];
const TEMP_MAX_AGE_MS = 30 * 60_000;

let timer: NodeJS.Timeout | null = null;
let checking: Promise<void> | null = null;

/** Off unless the value is exactly "on". */
export function reliabilityGuardsOn() {
  return (process.env.FEATURE_RELIABILITY_GUARDS ?? "").trim() === "on";
}

function clipReason(value: unknown) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.slice(0, 400);
}

function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function publicCounts(counts: Record<string, number | null> | null | undefined) {
  const out: Record<string, number | null> = {};
  if (!counts) return out;
  for (const [key, value] of Object.entries(counts)) {
    if (!/^[a-z][a-zA-Z0-9]{0,39}$/.test(key)) continue;
    out[key] = typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  return out;
}

export async function recordPipelineRun<T>(
  pipeline: PipelineName,
  work: () => Promise<T>,
  summarize?: (result: T) => PipelineSummary,
): Promise<T> {
  if (!reliabilityGuardsOn()) return work();
  const started = await supabase.from("pipeline_runs").insert({ pipeline, status: "running", counts: {} }).select("id").maybeSingle();
  if (started.error && schemaMissing(started.error)) {
    warnOnce("pipeline-runs", "pipeline_runs is not on this database yet.");
  }
  const runId = started.data?.id as string | undefined;
  try {
    const result = await work();
    const summary = summarize?.(result) ?? { status: "ok" as const, counts: {} };
    if (runId && summary.status === "skipped") {
      await supabase.from("pipeline_runs").delete().eq("id", runId);
    } else if (runId) {
      await supabase.from("pipeline_runs").update({
        finished_at: new Date().toISOString(),
        status: summary.status,
        counts: publicCounts(summary.counts),
        error_reason: clipReason(summary.errorReason ?? ""),
      }).eq("id", runId);
    }
    if (summary.status === "failed" || summary.status === "partial") {
      await alertReliabilityIssue(
        `job_${summary.status}:${pipeline}`,
        `${pipeline.replace(/_/g, " ")} ${summary.status}`,
        clipReason(summary.errorReason || `${pipeline} finished ${summary.status}.`),
      );
    }
    return result;
  } catch (error) {
    const reason = clipReason(error instanceof Error ? error.message : "unknown");
    if (runId) {
      await supabase.from("pipeline_runs").update({
        finished_at: new Date().toISOString(),
        status: "failed",
        counts: {},
        error_reason: reason,
      }).eq("id", runId);
    }
    await alertReliabilityIssue(`job_failed:${pipeline}`, `${pipeline.replace(/_/g, " ")} failed`, reason || `${pipeline} failed.`);
    throw error;
  }
}

async function staffAdminIds() {
  const preferred = (process.env.RELIABILITY_ALERT_ACCOUNT_ID ?? "").trim();
  if (/^[0-9a-f-]{36}$/i.test(preferred)) return [preferred];
  const { data, error } = await supabase
    .from("accounts")
    .select("id,first_name,last_name,platform_role,status")
    .in("platform_role", ["admin", "superadmin"])
    .eq("status", "active")
    .limit(50);
  if (error || !data) return [];
  const jason = data.filter((row) => /^jason$/i.test(String(row.first_name ?? "")) && /^berry$/i.test(String(row.last_name ?? "")));
  if (jason.length) return jason.map((row) => row.id as string);
  return data.map((row) => row.id as string);
}

export async function alertReliabilityIssue(issueKey: string, title: string, body: string) {
  if (!reliabilityGuardsOn()) return { sent: false, reason: "flag_off" as const };
  const key = issueKey.slice(0, 120);
  const day = utcDay();
  const claimed = await supabase.from("reliability_alert_sends").insert({ issue_key: key, alert_on: day }).select("issue_key").maybeSingle();
  if (claimed.error) {
    if (schemaMissing(claimed.error)) {
      warnOnce("reliability-alerts", "reliability_alert_sends is not on this database yet.");
      return { sent: false, reason: "schema" as const };
    }
    if (/duplicate|unique|23505/i.test(String(claimed.error.message ?? claimed.error))) {
      return { sent: false, reason: "deduped" as const };
    }
    return { sent: false, reason: "storage" as const };
  }
  const to = await staffAdminIds();
  if (!to.length) return { sent: false, reason: "no_admin" as const };
  notify({
    kind: "reliability",
    to,
    title: title.slice(0, 120),
    body: body.slice(0, 300),
    link: "/status",
    ref: `reliability:${key}:${day}`,
  });
  return { sent: true, reason: "sent" as const };
}

export async function diskReport(root = "/") {
  try {
    const info = await statfs(root);
    const block = Number(info.bsize) || 0;
    const totalBytes = Number(info.blocks) * block;
    const freeBytes = Number(info.bavail) * block;
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) {
      return { ok: null as boolean | null, usedPercent: null as number | null, freeBytes: null as number | null, totalBytes: null as number | null };
    }
    const usedPercent = Number((((totalBytes - freeBytes) / totalBytes) * 100).toFixed(1));
    const ok = usedPercent < DISK_WARN_PERCENT && freeBytes >= DISK_MIN_FREE_BYTES;
    return { ok, usedPercent, freeBytes, totalBytes };
  } catch {
    return { ok: null as boolean | null, usedPercent: null as number | null, freeBytes: null as number | null, totalBytes: null as number | null };
  }
}

export async function diskAllowsWrite() {
  if (!reliabilityGuardsOn()) return true;
  const report = await diskReport("/tmp");
  if (report.ok === false) return false;
  const root = await diskReport("/");
  return root.ok !== false;
}

async function removeIfPresent(target: string) {
  await rm(target, { recursive: true, force: true }).catch(() => undefined);
}

/** Deletes leftover catalog/PDF temp files after processing, and stale leftovers from a crashed run. */
export async function cleanupCatalogTemps(options: { force?: boolean } = {}) {
  if (!reliabilityGuardsOn() && !options.force) return { removed: 0 };
  let removed = 0;
  const now = Date.now();
  const roots = [tmpdir(), "/tmp"];
  for (const root of roots) {
    let names: string[] = [];
    try {
      names = await readdir(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!TEMP_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
      const full = path.join(root, name);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      if (!options.force && now - info.mtimeMs < TEMP_MAX_AGE_MS) continue;
      await removeIfPresent(full);
      removed += 1;
    }
  }
  for (const dir of CATALOG_CACHE_DIRS) {
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".part")) continue;
      await unlink(path.join(dir, name)).catch(() => undefined);
      removed += 1;
    }
  }
  return { removed };
}

export async function dropProcessedFile(file: string) {
  if (!reliabilityGuardsOn()) return;
  await unlink(file).catch(() => undefined);
}

async function latestRuns() {
  const { data, error } = await supabase
    .from("pipeline_runs")
    .select("pipeline,status,started_at,finished_at,counts,error_reason")
    .order("started_at", { ascending: false })
    .limit(200);
  if (error) return { ready: false as const, rows: [] as Array<Record<string, unknown>> };
  return { ready: true as const, rows: (data ?? []) as Array<Record<string, unknown>> };
}

export async function pipelineFreshness() {
  const latest = await latestRuns();
  const byName = new Map<string, Record<string, unknown>>();
  for (const row of latest.rows) {
    const name = String(row.pipeline ?? "");
    if (!byName.has(name)) byName.set(name, row);
  }
  return PIPELINES.map((pipeline) => {
    const row = byName.get(pipeline);
    if (!latest.ready) {
      return { pipeline, ready: false, lastStatus: null, lastFinishedAt: null, ageHours: null, stale: null, errorReason: null, counts: null };
    }
    if (!row) {
      return { pipeline, ready: true, lastStatus: null, lastFinishedAt: null, ageHours: null, stale: null, errorReason: null, counts: null };
    }
    const finished = row.finished_at ? String(row.finished_at) : null;
    const ageMs = finished ? Date.now() - Date.parse(finished) : null;
    const ageHours = ageMs != null && Number.isFinite(ageMs) ? Number((ageMs / 3_600_000).toFixed(2)) : null;
    const stale = ageMs != null && Number.isFinite(ageMs) ? ageMs > STALE_MS[pipeline] : null;
    return {
      pipeline,
      ready: true,
      lastStatus: row.status ?? null,
      lastFinishedAt: finished,
      ageHours,
      stale,
      errorReason: row.error_reason ? String(row.error_reason) : null,
      counts: row.counts && typeof row.counts === "object" ? row.counts : null,
    };
  });
}

async function newestRaceHistoryDate() {
  const racing = await supabase.from("racing_horse_history").select("race_date").order("race_date", { ascending: false }).limit(1);
  if (racing.error) return { ready: false as const, date: null as string | null };
  const racingDate = racing.data?.[0]?.race_date ? String(racing.data[0].race_date).slice(0, 10) : null;
  const formfav = await supabase.from("formfav_history_days").select("race_date").order("race_date", { ascending: false }).limit(1);
  const formfavDate = !formfav.error && formfav.data?.[0]?.race_date ? String(formfav.data[0].race_date).slice(0, 10) : null;
  const dates = [racingDate, formfavDate].filter((value): value is string => !!value);
  if (!dates.length) return { ready: true as const, date: null as string | null };
  dates.sort();
  return { ready: true as const, date: dates[dates.length - 1] };
}

export async function catalogCompletenessBySale() {
  const sales = await supabase
    .from("auction_sales")
    .select("id,name,sale_code,year,start_date,listed_hips,house_id")
    .order("start_date", { ascending: false })
    .limit(200);
  if (sales.error) return { ready: false as const, sales: [] as Array<Record<string, unknown>> };
  const out = [];
  for (const sale of sales.data ?? []) {
    const hips = await supabase.from("auction_hips").select("id", { count: "exact", head: true }).eq("sale_id", sale.id);
    const storedHips = hips.error ? null : (typeof hips.count === "number" ? hips.count : null);
    const listedHips = typeof sale.listed_hips === "number" ? sale.listed_hips : null;
    const complete = listedHips == null || storedHips == null ? null : storedHips >= listedHips;
    out.push({
      saleId: sale.id,
      sale: sale.name,
      saleCode: sale.sale_code,
      year: sale.year,
      startDate: sale.start_date,
      listedHips,
      storedHips,
      complete,
    });
  }
  return { ready: true as const, sales: out };
}

function daysBetween(isoDate: string, today: string) {
  const a = Date.parse(`${isoDate}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((a - b) / 86_400_000);
}

export async function checkReliability() {
  if (!reliabilityGuardsOn()) return { checked: false };
  await cleanupCatalogTemps();
  const disk = await diskReport("/");
  if (disk.ok === false) {
    await alertReliabilityIssue("disk_space", "Server disk is low", `Disk used ${disk.usedPercent}% with ${disk.freeBytes} bytes free.`);
  }
  const history = await newestRaceHistoryDate();
  if (history.ready && history.date) {
    const age = daysBetween(utcDay(), history.date);
    if (age != null && age > 2) {
      await alertReliabilityIssue("race_history_stale", "Race history is stale", `Newest stored race history is ${history.date}, older than 2 days.`);
    }
  }
  const completeness = await catalogCompletenessBySale();
  if (completeness.ready) {
    const today = utcDay();
    for (const sale of completeness.sales) {
      const start = sale.startDate ? String(sale.startDate).slice(0, 10) : "";
      if (!start) continue;
      const delta = daysBetween(start, today);
      if (delta == null || Math.abs(delta) > 30) continue;
      if (sale.storedHips === 0) {
        await alertReliabilityIssue(
          `sale_no_hips:${sale.saleCode}:${sale.year}`,
          "Sale has no hips",
          `${sale.sale} is within 30 days of ${start} and has no hips stored.`,
        );
      } else if (sale.complete === false) {
        await alertReliabilityIssue(
          `sale_incomplete:${sale.saleCode}:${sale.year}`,
          "Catalog is incomplete",
          `${sale.sale} has ${sale.storedHips} hips stored and ${sale.listedHips} listed.`,
        );
      }
    }
  }
  const freshness = await pipelineFreshness();
  for (const row of freshness) {
    if (row.lastStatus === "failed") {
      await alertReliabilityIssue(`job_failed:${row.pipeline}`, `${row.pipeline.replace(/_/g, " ")} failed`, row.errorReason || `${row.pipeline} failed.`);
    }
    if (row.stale === true) {
      await alertReliabilityIssue(`job_stale:${row.pipeline}`, `${row.pipeline.replace(/_/g, " ")} is stale`, `${row.pipeline} last finished ${row.lastFinishedAt}.`);
    }
  }
  return { checked: true };
}

export async function reliabilityHealthLite() {
  if (!reliabilityGuardsOn()) return null;
  const disk = await diskReport("/");
  return {
    enabled: true,
    disk: { ok: disk.ok, usedPercent: disk.usedPercent, freeBytes: disk.freeBytes },
  };
}

export async function reliabilityHealth() {
  if (!reliabilityGuardsOn()) return null;
  const [disk, pipelines, catalog] = await Promise.all([
    diskReport("/"),
    pipelineFreshness(),
    catalogCompletenessBySale(),
  ]);
  return {
    enabled: true,
    disk: { ok: disk.ok, usedPercent: disk.usedPercent, freeBytes: disk.freeBytes },
    pipelines,
    catalogCompleteness: catalog.ready ? catalog.sales.map((sale) => ({
      sale: sale.sale,
      saleCode: sale.saleCode,
      year: sale.year,
      startDate: sale.startDate,
      listedHips: sale.listedHips,
      storedHips: sale.storedHips,
      complete: sale.complete,
    })) : null,
  };
}

export function startReliabilityGuards() {
  if (!reliabilityGuardsOn() || process.env.NODE_ENV === "test" || timer) return false;
  const tick = () => {
    checking ??= checkReliability().then(() => undefined).catch((error) => {
      console.error("[reliability] check failed", error instanceof Error ? error.message : "unknown");
    }).finally(() => {
      checking = null;
    });
  };
  timer = setInterval(tick, 60 * 60_000);
  timer.unref?.();
  setTimeout(tick, 20_000).unref?.();
  return true;
}
