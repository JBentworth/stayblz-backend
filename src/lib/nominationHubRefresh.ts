/**
 * Twice a week the hub re-reads each track's official links.
 * Monday and Thursday at 3:00 AM America/Denver, and for 30 minutes after that if the API was restarting.
 * One run at a time. Each track waits, then each request waits, so this cannot sit on the event loop.
 * A failed fetch keeps the last good value. A link that answers 404 twice in a row is hidden.
 * Nothing is invented: the only new value is a final https URL the server itself redirected to.
 */
import { nominationsHubOn, nominationsHubRefreshOn } from "./features";
import { supabase } from "./supabase";
import {
  hubOverride,
  hubTracks,
  nextRaceDays,
  rememberHubField,
  storedMeetings,
  upcomingStakes,
  type HubTrack,
} from "./nominationHub";
import { loadCatalog } from "./nominations";

export const REFRESH_ZONE = "America/Denver";
export const REFRESH_HOUR = 3;
export const REFRESH_GRACE_MS = 30 * 60_000;
const UA = "StayblzNominations/1.0 (+https://stayblz-app.com; track hub refresh)";
const LINK_FIELDS = ["website", "racingOffice", "horsemen", "conditionBook", "stallApplication", "stakes", "association", "bookkeeper"] as const;

export type UrlCheck = { status: number; finalUrl?: string; blocked?: boolean };

let paceMs = 2000;
let checkUrl: (url: string) => Promise<UrlCheck> = liveCheck;
let running = false;
let timer: NodeJS.Timeout | null = null;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function setHubRefreshPace(ms: number) {
  paceMs = ms;
}

export function useHubUrlCheck(next: ((url: string) => Promise<UrlCheck>) | null) {
  checkUrl = next ?? liveCheck;
}

type Clock = { weekday: string; year: number; month: number; day: number; hour: number; minute: number };

export function denverClock(now: number): Clock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: REFRESH_ZONE,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    weekday: get("weekday").slice(0, 3),
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
  };
}

/** 3:00 AM America/Denver on a calendar day, as a UTC instant. */
export function atDenver(year: number, month: number, day: number, hour = REFRESH_HOUR, minute = 0) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const got = denverClock(guess);
  const gotUtc = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute);
  const want = Date.UTC(year, month - 1, day, hour, minute);
  return guess + (want - gotUtc);
}

function pad(n: number) {
  return String(n).padStart(2, "0");
}

function addDays(year: number, month: number, day: number, count: number) {
  const at = new Date(Date.UTC(year, month - 1, day) + count * 86_400_000);
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

/** The date key when a refresh is due, or null. Monday and Thursday, 3:00 through 3:30 AM Denver. */
export function refreshSlot(now = Date.now()): string | null {
  const clock = denverClock(now);
  if (clock.weekday !== "Mon" && clock.weekday !== "Thu") return null;
  if (clock.hour !== REFRESH_HOUR) return null;
  const slotTime = atDenver(clock.year, clock.month, clock.day, REFRESH_HOUR, 0);
  if (now < slotTime || now - slotTime > REFRESH_GRACE_MS) return null;
  return `${clock.year}-${pad(clock.month)}-${pad(clock.day)}`;
}

/** The next Monday or Thursday 3:00 AM Denver strictly after `now`. */
export function nextRefreshAt(now = Date.now()): string {
  const clock = denverClock(now);
  for (let add = 0; add < 8; add++) {
    const date = addDays(clock.year, clock.month, clock.day, add);
    const at = atDenver(date.year, date.month, date.day, REFRESH_HOUR, 0);
    const when = denverClock(at);
    if ((when.weekday === "Mon" || when.weekday === "Thu") && at > now) return new Date(at).toISOString();
  }
  return new Date(now + 7 * 86_400_000).toISOString();
}

export function hubRefreshEnabled() {
  return nominationsHubOn() && nominationsHubRefreshOn();
}

const robots = new Map<string, string[] | "blocked">();

function allowed(url: string) {
  const host = new URL(url).host;
  const rules = robots.get(host);
  if (rules === "blocked") return false;
  if (!rules) return true;
  const path = new URL(url).pathname;
  return !rules.some((rule) => rule === "/" || (rule && path.startsWith(rule)));
}

async function liveCheck(url: string): Promise<UrlCheck> {
  const host = new URL(url).host;
  if (!robots.has(host)) {
    try {
      const res = await fetch(`https://${host}/robots.txt`, {
        headers: { "User-Agent": UA },
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      if (res.status === 403 || res.status === 429) {
        robots.set(host, "blocked");
        return { status: res.status, blocked: true };
      }
      const body = await res.text();
      const rules: string[] = [];
      let star = false;
      for (const raw of body.split("\n")) {
        const line = raw.split("#")[0].trim();
        if (/^user-agent:/i.test(line)) star = line.slice(11).trim() === "*";
        else if (star && /^disallow:/i.test(line)) {
          const path = line.slice(9).trim();
          if (path) rules.push(path);
        }
      }
      robots.set(host, rules);
    } catch {
      robots.set(host, []);
    }
  }
  if (!allowed(url)) return { status: 0, blocked: true };
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    const type = res.headers.get("content-type") ?? "";
    const sample = /html|text/i.test(type) ? (await res.text()).slice(0, 400) : "";
    if (!sample) await res.body?.cancel().catch(() => undefined);
    const blocked = res.status === 403 || res.status === 429 || /just a moment|attention required/i.test(sample);
    if (blocked) {
      robots.set(host, "blocked");
      return { status: res.status, blocked: true };
    }
    return { status: res.status, finalUrl: res.url };
  } catch {
    return { status: 0 };
  }
}

function currentUrl(track: HubTrack, field: string, fallback: string | null) {
  return hubOverride(track.id, field)?.value || fallback;
}

async function writeChange(trackId: string, field: string, oldValue: string | null, newValue: string | null) {
  const { error } = await supabase.from("nomination_hub_refresh_changes").insert({
    track_id: trackId,
    field,
    old_value: oldValue,
    new_value: newValue,
  });
  if (error) throw new Error("change log");
}

async function saveField(trackId: string, field: string, value: string, hidden: boolean, misses: number) {
  rememberHubField(trackId, field, { value, hidden, misses });
  const { error } = await supabase.from("nomination_hub_fields").upsert(
    { track_id: trackId, field, value, hidden, misses, checked_at: new Date().toISOString() },
    { onConflict: "track_id,field" },
  );
  if (error) throw new Error("field");
}

async function inspect(track: HubTrack, field: string, url: string | null, verified: { ok: boolean }) {
  if (!url || !url.startsWith("https://")) return "skipped" as const;
  await wait(paceMs);
  const result = await checkUrl(url);
  if (result.blocked || result.status === 0 || result.status >= 500) return "failed" as const;
  if (result.status === 404 || result.status === 410) {
    const misses = (hubOverride(track.id, field)?.misses ?? 0) + 1;
    if (misses >= 2) {
      await writeChange(track.id, field, url, null);
      await saveField(track.id, field, url, true, misses);
      return "hidden" as const;
    }
    await saveField(track.id, field, url, false, misses);
    return "miss" as const;
  }
  if (result.status < 200 || result.status >= 300) return "failed" as const;
  verified.ok = true;
  const next = result.finalUrl && result.finalUrl.startsWith("https://") ? result.finalUrl : url;
  const wasHidden = hubOverride(track.id, field)?.hidden === true;
  if (next !== url) await writeChange(track.id, field, url, next);
  else if (wasHidden) await writeChange(track.id, field, null, url);
  await saveField(track.id, field, next, false, 0);
  return "ok" as const;
}

async function refreshOne(track: HubTrack, catalog: Awaited<ReturnType<typeof loadCatalog>> | null, today: string) {
  const verified = { ok: false };
  let failed = 0;
  let hidden = 0;
  for (const field of LINK_FIELDS) {
    const url = currentUrl(track, field, track[field]);
    const outcome = await inspect(track, field, url, verified);
    if (outcome === "failed") failed += 1;
    if (outcome === "hidden") hidden += 1;
  }
  const photoUrl = track.photo && "url" in track.photo ? track.photo.url : null;
  if (photoUrl) {
    const url = currentUrl(track, "photo", photoUrl);
    const outcome = await inspect(track, "photo", url, verified);
    if (outcome === "failed") failed += 1;
    if (outcome === "hidden") hidden += 1;
  }
  for (let index = 0; index < (track.contacts ?? []).length; index++) {
    const contact = track.contacts?.[index];
    const field = `contact:${index}`;
    const url = currentUrl(track, field, contact?.sourceUrl ?? null);
    const outcome = await inspect(track, field, url, verified);
    if (outcome === "failed") failed += 1;
    if (outcome === "hidden") hidden += 1;
  }
  let raceDays = 0;
  let deadlines = 0;
  try {
    raceDays = nextRaceDays(track, storedMeetings()).length;
    if (catalog) deadlines = upcomingStakes(track, catalog, today).reduce((sum, race) => sum + race.deadlines.length, 0);
  } catch {
    failed += 1;
  }
  if (verified.ok) {
    rememberHubField(track.id, "lastVerified", { value: today, hidden: false, misses: 0 });
    await supabase.from("nomination_hub_fields").upsert(
      { track_id: track.id, field: "lastVerified", value: today, hidden: false, misses: 0, checked_at: new Date().toISOString() },
      { onConflict: "track_id,field" },
    );
  }
  const status = failed ? "failed" : "ok";
  const detail = `${raceDays} race days, ${deadlines} deadlines${hidden ? `, ${hidden} hidden` : ""}${failed ? `, ${failed} kept` : ""}`;
  await supabase.from("nomination_hub_refresh_tracks").upsert(
    { track_id: track.id, status, detail, checked_at: new Date().toISOString() },
    { onConflict: "track_id" },
  );
  return status;
}

export async function runHubRefresh(options: { now?: number; slot?: string; force?: boolean } = {}) {
  const { recordPipelineRun } = await import("./reliabilityGuards.js");
  return recordPipelineRun("nominations_hub", () => runHubRefreshInner(options), (result) => ({
    status: !result.ran ? "skipped" : result.failed ? "partial" : "ok",
    counts: { failed: result.ran ? result.failed : null },
    errorReason: !result.ran ? String(result.reason) : result.failed ? `${result.failed} tracks kept last good` : "",
  }));
}

async function runHubRefreshInner(options: { now?: number; slot?: string; force?: boolean } = {}) {
  if (!hubRefreshEnabled()) return { ran: false as const, reason: "off" as const };
  if (running) return { ran: false as const, reason: "running" as const };
  const now = options.now ?? Date.now();
  const slot = options.slot ?? (options.force ? `manual-${now}` : refreshSlot(now));
  if (!slot) return { ran: false as const, reason: "idle" as const };
  running = true;
  try {
    const claimed = await supabase.from("nomination_hub_refresh_runs").insert({ slot, status: "running" }).select("id").maybeSingle();
    if (claimed.error) {
      const message = String((claimed.error as { message?: string }).message ?? claimed.error);
      if (/duplicate|unique|23505/i.test(message)) return { ran: false as const, reason: "running" as const };
      return { ran: false as const, reason: "storage" as const };
    }
    let catalog: Awaited<ReturnType<typeof loadCatalog>> | null = null;
    try {
      catalog = await loadCatalog(false);
    } catch {
      catalog = null;
    }
    const today = `${denverClock(now).year}-${pad(denverClock(now).month)}-${pad(denverClock(now).day)}`;
    let failed = 0;
    for (const track of hubTracks) {
      await wait(0);
      try {
        const status = await refreshOne(track, catalog, today);
        if (status === "failed") failed += 1;
      } catch {
        failed += 1;
      }
    }
    await supabase
      .from("nomination_hub_refresh_runs")
      .update({ status: failed ? "failed" : "ok", finished_at: new Date().toISOString(), note: `${hubTracks.length} tracks, ${failed} kept last good` })
      .eq("slot", slot);
    return { ran: true as const, slot, failed };
  } finally {
    running = false;
  }
}

export async function refreshStatus() {
  const runs = await supabase.from("nomination_hub_refresh_runs").select("*").order("started_at", { ascending: false }).limit(1);
  const tracks = await supabase.from("nomination_hub_refresh_tracks").select("*").order("track_id").limit(50);
  const changes = await supabase.from("nomination_hub_refresh_changes").select("*").order("changed_at", { ascending: false }).limit(40);
  const last = runs.data?.[0] as Record<string, unknown> | undefined;
  return {
    enabled: hubRefreshEnabled(),
    schedule: "Monday and Thursday at 3:00 AM America/Denver",
    lastRun: last
      ? {
          slot: last.slot,
          status: last.status,
          startedAt: last.started_at,
          finishedAt: last.finished_at,
          note: last.note,
        }
      : null,
    nextRun: nextRefreshAt(),
    tracks: (tracks.data ?? []).map((row) => {
      const item = row as Record<string, unknown>;
      return { id: item.track_id, status: item.status, detail: item.detail, checkedAt: item.checked_at };
    }),
    changes: (changes.data ?? []).map((row) => {
      const item = row as Record<string, unknown>;
      return { trackId: item.track_id, field: item.field, oldValue: item.old_value, newValue: item.new_value, changedAt: item.changed_at };
    }),
  };
}

export async function loadHubOverrides() {
  const { data, error } = await supabase.from("nomination_hub_fields").select("track_id,field,value,hidden,misses").limit(2000);
  if (error || !data) return;
  for (const row of data as Array<{ track_id: string; field: string; value: string; hidden: boolean; misses: number }>) {
    rememberHubField(row.track_id, row.field, { value: row.value ?? "", hidden: !!row.hidden, misses: row.misses ?? 0 });
  }
}

/** Checks the clock every minute. Does nothing unless both flags are exactly on and a slot is due. */
export function startHubRefresh() {
  if (timer || process.env.NODE_ENV === "test") return false;
  const tick = () => {
    if (!refreshSlot(Date.now())) return;
    void runHubRefresh().catch(() => undefined);
  };
  timer = setInterval(tick, 60_000);
  timer.unref?.();
  void loadHubOverrides().catch(() => undefined);
  return true;
}
