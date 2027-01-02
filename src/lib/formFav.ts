/**
 * FormFav (https://formfav.com/docs): racing form, results, model predictions and jockey/trainer/runner/track stats,
 * shown in Stayblz Data → FormFav. The browser never talks to FormFav: it asks our server, which adds the key
 * (FORMFAV_API_KEY, kept on Render) and returns trimmed shapes. Without a key the tab says the data isn't available.
 *
 * The quota is per FormFav account (Premium: 100,000 requests per rolling 24 h, 250 per 10 s), shared by every
 * member. Stayblz's own published cards are served first. A stored FormFav copy is next and is not requested
 * again. FormFav is called only when neither of those has the data. Identical requests in flight share one call.
 * A 429 is not retried; Retry-After pauses every FormFav call. Live prices are not used. Each successful body is
 * copied into the private formfav_archive and formfav_snapshots tables (lib/formFavArchive.ts) without another
 * FormFav call, and the races, entries and people in it are upserted. Tests never reach FormFav (see setFormFavFetch).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { noteFormFavResponse } from "./formFavArchive";
import { aheadRace, attachAheadDetails, ENTRIES_AHEAD_RANGE_DAYS, entriesAheadToday, FORMFAV_FETCH_AHEAD_DAYS, mergeEntriesAhead } from "./entriesAhead";
import { entriesAheadOn } from "./features";
import { applyHrnMeetings, applyHrnRace, canonicalTrackName, RACE_HRN_BUDGET_MS } from "./hrnRaceMoney";
import { storedRunnerForm, trackVenue } from "./formFavOwnStats";
import { applyFormFavCardFields, attachStoredCardFields } from "./formFavCardFields";
import { archiveRaceResults, catalogMeetings, catalogRace, clearSavedReadCache, ownMeetings, racingRace, readSavedResponse, savedMeetingsKey, savedMeetingsRange, storedResultsAreOfficial, type SavedBody } from "./formFavSaved";
import { clearFormFavUsage, noteFormFavCall, noteFormFavStore } from "./formFavUsage";
import { liveHttpCount, liveHttpRequest, runAsBackground, DatabaseBusyError } from "./dbGate";
import { isDatabaseBusy, withBusyBackoff } from "./dbBusy";
import { moneyAmount, presentRaceMoney, purseFromFormFav, resolveClaiming } from "./raceMoney";
import { sexRestrictionOf, stampMeetingSexRestrictions } from "./sexRestriction";
import { utahToday } from "./appTime";
const API = "https://api.formfav.com/v1";
const TIMEOUT_MS = 8000;
const MAX_CACHE = 500;
const MIN = 60_000;

/** Why a FormFav read could not be used. 404 and 400 are not outages and are not replaced with saved data. */
export type FormFavFailureReason = "missing_key" | "refused" | "timeout" | "quota" | "upstream";

/** A FormFav answer we can't use: 400 = FormFav refused the request, 404 = no such race/person/venue, 503 = unavailable. */
export class FormFavError extends Error {
  constructor(
    readonly status: number,
    readonly reason: FormFavFailureReason | null = null,
  ) {
    super(`formfav_${status}`);
  }
}

export interface FormFavFailure {
  reason: FormFavFailureReason;
  httpStatus: number | null;
  at: string | null;
}

let lastFailure: FormFavFailure | null = null;
const failureLogged = new Map<string, number>();

function noteFailure(reason: FormFavFailureReason, httpStatus: number | null) {
  lastFailure = { reason, httpStatus, at: new Date().toISOString() };
  const now = Date.now();
  if ((failureLogged.get(reason) ?? 0) > now) return;
  failureLogged.set(reason, now + 30_000);
  console.error(`[formfav] request failed: ${reason}${httpStatus == null ? "" : ` ${httpStatus}`}`);
}

/** The last outage since this process started. Null once FormFav has answered. The key is never included. */
export function formFavFailure(): FormFavFailure | null {
  if (!formFavKey()) return { reason: "missing_key", httpStatus: null, at: null };
  if (keyAnswer === "ok") return null;
  return lastFailure;
}

type LiveRefreshHealth = {
  state: "ok" | "stale" | "failing" | "off";
  today: string;
  tomorrow: string;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
};

let lastLiveOkAt: string | null = null;
let lastLiveErrorAt: string | null = null;
let lastLiveError: string | null = null;

function noteLiveRefresh(url: string, ok: boolean, reason?: string) {
  const day = requestDay(url);
  if (!day) return;
  const today = nyDay(Date.now());
  const tomorrow = shiftDay(today, 1);
  if (day !== today && day !== tomorrow) return;
  if (ok) {
    lastLiveOkAt = new Date().toISOString();
    lastLiveError = null;
    return;
  }
  lastLiveErrorAt = new Date().toISOString();
  lastLiveError = reason ?? "upstream";
  console.error(`[formfav] live refresh failed for ${day}: ${lastLiveError}`);
}

/** GET /api/status: whether today's and tomorrow's live cards refreshed. */
export function raceRefreshHealth(): LiveRefreshHealth {
  const today = nyDay(Date.now());
  const tomorrow = shiftDay(today, 1);
  if (!formFavKey()) {
    return { state: "off", today, tomorrow, lastOkAt: lastLiveOkAt, lastErrorAt: lastLiveErrorAt, lastError: "missing_key" };
  }
  if (lastLiveError && (!lastLiveOkAt || (lastLiveErrorAt && lastLiveErrorAt > lastLiveOkAt))) {
    return { state: "failing", today, tomorrow, lastOkAt: lastLiveOkAt, lastErrorAt: lastLiveErrorAt, lastError: lastLiveError };
  }
  if (lastLiveOkAt && Date.now() - Date.parse(lastLiveOkAt) > 45 * 60_000) {
    return { state: "stale", today, tomorrow, lastOkAt: lastLiveOkAt, lastErrorAt: lastLiveErrorAt, lastError: lastLiveError };
  }
  return { state: lastLiveOkAt ? "ok" : "stale", today, tomorrow, lastOkAt: lastLiveOkAt, lastErrorAt: lastLiveErrorAt, lastError: lastLiveError };
}

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
let fetcher: Fetcher | null = null;
/** For tests: stand in for FormFav. */
export function setFormFavFetch(fn: Fetcher | null) {
  fetcher = fn;
  resetBackgroundFormFavPause();
  keyAnswer = null;
  probeSettled = false;
  raceProbe = null;
  lastFailure = null;
  lastLiveOkAt = null;
  lastLiveErrorAt = null;
  lastLiveError = null;
  failureLogged.clear();
  cache.clear();
  inflight.clear();
  fetchInflight.clear();
  fetchMarks.clear();
  savedLookup = null;
  dayHold.clear();
  meetingsAnswer.clear();
  meetingsRefresh.clear();
  meetingsLoad.clear();
  quotaUntil = 0;
  clearSavedReadCache();
  raceAnswer.clear();
  raceInflight.clear();
  meetingWarm.clear();
  clearFormFavUsage();
}

export { formFavUsage } from "./formFavUsage";

/** Drop the short FormFav answers. The last good meeting day is kept. */
export function clearFormFavReadCache() {
  cache.clear();
  inflight.clear();
  fetchInflight.clear();
  meetingsAnswer.clear();
  meetingsRefresh.clear();
  meetingsLoad.clear();
  clearSavedReadCache();
  raceAnswer.clear();
  raceInflight.clear();
  meetingWarm.clear();
}

/**
 * The FormFav quota is shared by every member, so each person gets 60 FormFav-backed requests a minute (cached answers
 * count too), across Stayblz Data and Virtual Stayblz's Racing horses.
 */
const recent = new Map<string, number[]>();
export function formFavAllowed(id: string) {
  const now = Date.now();
  const hits = (recent.get(id) ?? []).filter((t) => now - t < 60_000);
  if (hits.length >= 60) return false;
  hits.push(now);
  recent.set(id, hits);
  if (recent.size > 5000) recent.delete(recent.keys().next().value as string);
  return true;
}

export function formFavKey() {
  if (process.env.NODE_ENV === "test" && !fetcher) return null;
  const key = process.env.FORMFAV_API_KEY?.trim();
  return key || null;
}

/**
 * What FormFav last said about our key: "refused" after a 401 (wrong, expired or switched off), "ok" after any good
 * answer, null before the first one. A dead key used to look fine ("enabled") while every page failed (2026-12-16).
 */
let keyAnswer: "ok" | "refused" | null = null;
function noteKeyAnswer(status: number, ok: boolean) {
  const next = ok ? "ok" : status === 401 ? "refused" : keyAnswer;
  if (next === "refused" && keyAnswer !== "refused")
    console.error("[formfav] FormFav refuses our access (401). How to replace it: docs/production-config.md, Changing a setting.");
  keyAnswer = next;
}
/** For GET /api/status: off = no key, checking = not used yet since the start, failing = FormFav refuses the key. */
let probeSettled = false;
let raceProbe: Promise<void> | null = null;
export const raceDataState = (): "on" | "off" | "checking" | "failing" =>
  !formFavKey() ? "off" : keyAnswer === "refused" ? "failing" : keyAnswer === "ok" ? "on" : probeSettled ? "failing" : "checking";

/**
 * Ask FormFav once after startup so /api/status does not stay on "checking".
 * A saved race copy does not count: that path never hears whether the key still works.
 */
export function settleRaceData(timeoutMs = 8_000): Promise<void> {
  if (!formFavKey() || keyAnswer || probeSettled) return Promise.resolve();
  if (raceProbe) return raceProbe;
  raceProbe = probeRaceData(timeoutMs).finally(() => {
    raceProbe = null;
  });
  return raceProbe;
}

async function probeRaceData(timeoutMs: number) {
  const key = formFavKey();
  if (!key) return;
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  const url = urlFor("/form/meetings", { date, race_code: "gallops", timezone: "America/New_York" });
  try {
    noteFormFavCall(url);
    const res = await (fetcher ?? fetch)(url, {
      headers: { "X-API-Key": key, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    noteKeyAnswer(res.status, res.ok);
    if (res.ok) lastFailure = null;
    else noteFailure(outageReason(res.status), res.status);
  } catch (error) {
    noteFailure(timeoutError(error) ? "timeout" : "upstream", null);
  } finally {
    probeSettled = true;
  }
}

const STALE_MS = 10 * 60_000;
const SAVED_TTL_MS = 60_000;
/** No Retry-After on a 429: stop calling long enough that a page refresh is not another loop. */
const QUOTA_PAUSE_MS = 15 * MIN;
const QUOTA_PAUSE_MAX_MS = 24 * 60 * MIN;
const cache = new Map<string, { at: number; until: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
const fetchInflight = new Map<string, Promise<unknown>>();
const fetchMarks = new Map<string, { savedAt: string | null; source: "live" | "archive" | "snapshot" | "memory"; stale: boolean }>();
let quotaUntil = 0;

/** For tests: allow FormFav calls again after a 429. */
export function clearFormFavBackoff() {
  quotaUntil = 0;
}

/** Where the last read of this FormFav URL came from. Null before that URL is read. */
export function formFavMark(path: string, params: Params) {
  return fetchMarks.get(urlFor(path, params)) ?? null;
}

function timeoutError(error: unknown) {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name?: string }).name) : "";
  return name === "TimeoutError" || name === "AbortError";
}

function outageReason(status: number): FormFavFailureReason {
  if (status === 401) return "refused";
  if (status === 429) return "quota";
  return "upstream";
}

const meetingsSavedHint = new AsyncLocalStorage<Map<string, SavedBody>>();
const BACKGROUND_BUSY_PAUSE_MS = 60_000;
let backgroundBusyUntil = 0;

export function pauseBackgroundFormFav(ms = BACKGROUND_BUSY_PAUSE_MS) {
  backgroundBusyUntil = Date.now() + Math.max(0, ms);
}

export function backgroundFormFavPaused() {
  return Date.now() < backgroundBusyUntil;
}

export function resetBackgroundFormFavPause() {
  backgroundBusyUntil = 0;
}

function backgroundFormFavLookup() {
  return !liveHttpRequest();
}

type SavedLookup = (url: string) => Promise<SavedBody | null>;
let savedLookup: SavedLookup | null = null;
/** For tests: stand in for the stored FormFav copy lookup. */
export function setFormFavSavedLookup(fn: SavedLookup | null) {
  savedLookup = fn;
}

/** Tests: run the saved-copy lookup, including busy backoff. */
export function savedCopyLookup(url: string) {
  return savedBody(url);
}

function safeLookupDetail(error: unknown) {
  const raw =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: string }).message ?? "no detail")
      : String(error ?? "no detail");
  return raw.replace(/fk_[A-Za-z0-9_-]+/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 180);
}

class SavedLookupError extends Error {
  constructor() {
    super("saved_lookup_failed");
  }
}

async function savedBody(url: string): Promise<SavedBody | null> {
  const hint = meetingsSavedHint.getStore();
  if (hint && url.includes("/form/meetings")) {
    try {
      const parsed = new URL(url);
      const key = savedMeetingsKey(parsed.searchParams.get("date") ?? "", parsed.searchParams.get("race_code") ?? "", parsed.searchParams.get("timezone") ?? "");
      return hint.get(key) ?? null;
    } catch {
      return null;
    }
  }
  const lookup = savedLookup ?? readSavedResponse;
  try {
    return await withBusyBackoff(async () => lookup(url), 2);
  } catch (error) {
    console.error(`[formfav] saved copy lookup failed${isDatabaseBusy(error) ? "" : ", retrying"}: ${safeLookupDetail(error)}`);
    if (isDatabaseBusy(error)) {
      if (backgroundFormFavLookup()) {
        pauseBackgroundFormFav();
        throw error instanceof DatabaseBusyError ? error : new DatabaseBusyError();
      }
      throw error instanceof SavedLookupError ? error : new SavedLookupError();
    }
    try {
      return await lookup(url);
    } catch (retryError) {
      console.error(`[formfav] saved copy lookup failed: ${safeLookupDetail(retryError)}`);
      throw retryError instanceof SavedLookupError ? retryError : new SavedLookupError();
    }
  }
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function withBudget<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  if (ms <= 0) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type Params = Record<string, string | number | undefined>;

function urlFor(path: string, params: Params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const query = qs.toString();
  return `${API}${path}${query ? `?${query}` : ""}`;
}

export interface StoredDecision {
  /** Serve the stored copy and do not call FormFav. */
  use: boolean;
  /** The copy was kept because FormFav did not answer, or a 429 pause is in effect. Age alone is not stale. */
  stale: boolean;
}

const MEETINGS_REFRESH_MS = 15 * 60_000;
const FORM_REFRESH_MS = 15 * 60_000;
const RESULTS_REFRESH_MS = 3 * 60_000;
const RACE_TZ = "America/New_York";

function requestDay(url: string): string {
  try {
    return new URL(url).searchParams.get("date") ?? "";
  } catch {
    return "";
  }
}

function nyDay(now: number) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: RACE_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

function shiftDay(iso: string, n: number) {
  return new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

function isResultsUrl(url: string) {
  try {
    const path = new URL(url).pathname.replace(/^\/v1(?=\/)/, "");
    return path === "/results/meeting" || path === "/results";
  } catch {
    return url.includes("/results/meeting") || /\/results(\?|$)/.test(url);
  }
}

function raceFinished(status: string, abandoned: boolean) {
  return abandoned || status === "final" || status === "abandoned";
}

function raceRows(url: string, body: unknown): Array<{ status: string; startTime: string | null; abandoned: boolean }> {
  if (!body || typeof body !== "object") return [];
  const root = body as Record<string, unknown>;
  const rows = Array.isArray(root.races)
    ? root.races
    : isResultsUrl(url) && (root.resultStatus != null || root.status != null || Array.isArray(root.placings))
      ? [root]
      : [];
  return rows.map((row) => {
    const race = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    return {
      status: String(race.resultStatus ?? race.status ?? "").toLowerCase(),
      startTime: typeof race.startTime === "string" ? race.startTime : typeof race.offTime === "string" ? race.offTime : null,
      abandoned: race.abandoned === true,
    };
  });
}

/** True when a stored results card is still open and must not be treated as settled. */
function resultsStillOpen(url: string, body: unknown, now: number): boolean {
  if (!isResultsUrl(url)) return false;
  const day = requestDay(url);
  if (!day) return false;
  const today = nyDay(now);
  const yesterday = shiftDay(today, -1);
  const settleOldest = shiftDay(today, -3);
  const raceDayWindow = day === today || day === yesterday;
  const settleWindow = day >= settleOldest && day <= today;
  const races = raceRows(url, body);
  // A stored card with 0 races is not a finished day while the 3-day settle window is still open.
  if (!races.length) return settleWindow;
  const open = races.filter((race) => !raceFinished(race.status, race.abandoned));
  if (!open.length) return false;
  if (raceDayWindow) return true;
  return open.some((race) => {
    if (race.status && race.status !== "pending" && race.status !== "interim") return true;
    const post = race.startTime ? Date.parse(race.startTime) : NaN;
    return Number.isNaN(post) || post <= now;
  });
}

export function refreshWindowMs(url: string, body: unknown = {}, now = Date.now()): number {
  if (url.includes("/form/meetings")) return MEETINGS_REFRESH_MS;
  if (isFormCardUrl(url)) return FORM_REFRESH_MS;
  if (resultsStillOpen(url, body, now)) return RESULTS_REFRESH_MS;
  return 0;
}

function isFormCardUrl(url: string) {
  try {
    const path = new URL(url).pathname.replace(/^\/v1(?=\/)/, "");
    return path === "/form" || path === "/predictions";
  } catch {
    return /\/form(\?|$)/.test(url) || url.includes("/predictions");
  }
}

/** New York racing day, used so a New Year UTC rollover does not freeze today's cards. */
export function racingDayNy(now = Date.now()) {
  return nyDay(now);
}

/** True when FormFav cannot be asked: no key, a 429 pause, or the last live read failed. */
function formFavOutage() {
  if (!process.env.FORMFAV_API_KEY?.trim()) return true;
  if (Date.now() < quotaUntil) return true;
  return lastFailure != null && keyAnswer !== "ok";
}

/**
 * Past days keep the stored copy. Today and later meetings/cards refresh after a short window
 * so Stayblz Data does not stay on a days-old snapshot. Open `/results` and `/results/meeting`
 * cards on race day and the day after refresh every few minutes until every race is final.
 * A stored card with 0 races keeps refreshing through the 3-day settle window.
 * A failed live read still serves the copy.
 * Choosing a stored copy is not itself stale: `stale` is reserved for an outage or a 429 pause.
 */
export function storedDecision(url: string, saved: { savedAt: string; body: unknown }, now = Date.now()): StoredDecision {
  const savedMs = Date.parse(saved.savedAt);
  if (Number.isNaN(savedMs)) return { use: false, stale: true };
  const day = requestDay(url);
  const today = nyDay(now);
  const yesterday = shiftDay(today, -1);
  const tomorrow = shiftDay(today, 1);
  const refreshMs = refreshWindowMs(url, saved.body, now);
  if (isResultsUrl(url)) {
    // An official finish already stored is not requested again, even on race day.
    if (storedResultsAreOfficial(saved.body)) return { use: true, stale: false };
    if (refreshMs && now - savedMs > refreshMs) return { use: false, stale: formFavOutage() };
    return { use: true, stale: formFavOutage() };
  }
  // Yesterday through tomorrow stay live: scratches, entries, and New Year date changes.
  if (refreshMs && day && day >= yesterday && day <= tomorrow && now - savedMs > refreshMs) {
    return { use: false, stale: formFavOutage() };
  }
  if (refreshMs && day && day > tomorrow && now - savedMs > refreshMs) {
    return { use: false, stale: formFavOutage() };
  }
  return { use: true, stale: formFavOutage() };
}

function retryAfterMs(res: Response) {
  const header = res.headers.get("retry-after")?.trim();
  if (!header) return QUOTA_PAUSE_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.max(Math.round(seconds * 1000), 1000), QUOTA_PAUSE_MAX_MS);
  const when = Date.parse(header);
  if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 1000), QUOTA_PAUSE_MAX_MS);
  return QUOTA_PAUSE_MS;
}

function useSaved(url: string, saved: SavedBody, stale: boolean) {
  fetchMarks.set(url, { savedAt: saved.savedAt, source: saved.source, stale });
  noteFormFavStore(url);
  return saved.body;
}

async function savedOrLookupFailure(url: string): Promise<{ saved: SavedBody | null; cached?: unknown }> {
  try {
    return { saved: await savedBody(url) };
  } catch (error) {
    if (!(error instanceof SavedLookupError)) throw error;
    const hit = cache.get(url);
    if (hit) return { saved: null, cached: hit.value };
    noteFailure("upstream", null);
    throw new FormFavError(503, "upstream");
  }
}

async function fetchUrlOnce(url: string): Promise<any> {
  if (backgroundFormFavLookup() && backgroundFormFavPaused()) throw new DatabaseBusyError();
  const key = formFavKey();
  const paused = Date.now() < quotaUntil;
  if (!key || paused) {
    const looked = await savedOrLookupFailure(url);
    if (looked.cached !== undefined) return looked.cached;
    const saved = looked.saved;
    if (saved) return useSaved(url, saved, paused ? true : storedDecision(url, saved).stale);
    if (!key) {
      noteFailure("missing_key", null);
      throw new FormFavError(503, "missing_key");
    }
    noteFailure("quota", 429);
    throw new FormFavError(503, "quota");
  }
  const looked = await savedOrLookupFailure(url);
  if (looked.cached !== undefined) return looked.cached;
  const saved = looked.saved;
  if (saved) {
    const decision = storedDecision(url, saved);
    if (decision.use) return useSaved(url, saved, decision.stale);
  }
  let res: Response;
  try {
    noteFormFavCall(url);
    res = await (fetcher ?? fetch)(url, { headers: { "X-API-Key": key, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const reason = timeoutError(error) ? "timeout" : "upstream";
    noteLiveRefresh(url, false, reason);
    if (saved) return useSaved(url, saved, true);
    noteFailure(reason, null);
    throw new FormFavError(503, reason);
  }
  noteKeyAnswer(res.status, res.ok);
  if (res.ok) {
    try {
      const body = await res.json();
      // Copy the raw body aside. A failed copy must not turn a good FormFav answer into an error.
      try {
        noteFormFavResponse(url, res.status, body);
      } catch (error) {
        const detail = ((error as { message?: string })?.message ?? "no detail").replace(/fk_[A-Za-z0-9_-]+/g, "[redacted]");
        console.error("[formfav-archive] save failed:", detail.slice(0, 180));
      }
      lastFailure = null;
      noteLiveRefresh(url, true);
      fetchMarks.set(url, { savedAt: null, source: "live", stale: false });
      return body;
    } catch (error) {
      if (error instanceof FormFavError) throw error;
      if (saved) return useSaved(url, saved, true);
      noteFailure("upstream", res.status);
      throw new FormFavError(503, "upstream");
    }
  }
  if (res.status === 404 || res.status === 400 || res.status === 422) {
    // A refresh miss still serves the stored card. A missing race with nothing saved stays 404.
    if (saved) return useSaved(url, saved, true);
    throw new FormFavError(res.status);
  }
  const reason = outageReason(res.status);
  if (res.status === 429) quotaUntil = Date.now() + retryAfterMs(res);
  noteLiveRefresh(url, false, reason);
  if (saved) return useSaved(url, saved, true);
  noteFailure(reason, res.status);
  throw new FormFavError(503, reason);
}

function liveBusyJoin(error: unknown) {
  return liveHttpRequest() && (error instanceof DatabaseBusyError || isDatabaseBusy(error));
}

async function joinShared<T>(running: Promise<T>, retry: () => Promise<T>): Promise<T> {
  try {
    return await running;
  } catch (error) {
    if (liveBusyJoin(error)) return retry();
    throw error;
  }
}

async function fetchUrl(url: string): Promise<any> {
  const running = fetchInflight.get(url);
  if (running) return joinShared(running, () => fetchUrl(url));
  const job = fetchUrlOnce(url);
  fetchInflight.set(url, job);
  try {
    return await job;
  } finally {
    fetchInflight.delete(url);
  }
}

/** One uncached GET (for the A–Z index in lib/formFavIndex.ts, which keeps its own copy of what it reads). */
export const fetchJson = (path: string, params: Params) => fetchUrl(urlFor(path, params));

function marked<T>(url: string, value: T): T {
  const mark = fetchMarks.get(url);
  if (!mark?.savedAt || !value || typeof value !== "object" || Array.isArray(value)) return value;
  return { ...(value as object), saved: true, stale: mark.stale, savedAt: mark.savedAt, source: mark.source } as T;
}

/** GET path?params → shape(body), cached for ttl(body) ms. A missing key still reads saved data. */
async function call<T>(path: string, params: Params, ttl: number | ((body: any) => number), shape: (body: any) => T): Promise<T> {
  const url = urlFor(path, params);
  const hit = cache.get(url);
  if (hit && Date.now() < hit.until) return hit.value as T;
  const running = inflight.get(url);
  if (running) return joinShared(running as Promise<T>, () => call(path, params, ttl, shape));
  const job = (async () => {
    const body = await fetchUrl(url);
    const value = marked(url, shape(body));
    const asked = typeof ttl === "function" ? ttl(body) : ttl;
    const life = fetchMarks.get(url)?.savedAt ? Math.min(asked, SAVED_TTL_MS) : asked;
    cache.set(url, { at: Date.now(), until: Date.now() + life, value });
    while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value as string);
    return value;
  })();
  inflight.set(url, job);
  try {
    return await job;
  } catch (error) {
    // Upstream timeout or quota: serve the last good body for a few minutes instead of 503.
    const stale = cache.get(url);
    if (error instanceof FormFavError && error.status === 503 && stale && Date.now() - stale.at < STALE_MS) {
      const value = stale.value;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const row = value as { saved?: boolean; savedAt?: string };
        if (row.saved) return { ...row, stale: true } as T;
        const savedAt = new Date(stale.at).toISOString();
        fetchMarks.set(url, { savedAt, source: "memory", stale: true });
        return { ...row, stale: true, saved: false, savedAt, source: "memory" } as T;
      }
      return value as T;
    }
    throw error;
  } finally {
    inflight.delete(url);
  }
}

// ── small helpers: copy only what we expect, with the type we expect ──────────────────────────────────────────────
export const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 300) : null);
export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const bool = (v: unknown) => v === true;
export const list = (v: unknown, max = 200): any[] => (Array.isArray(v) ? v.slice(0, max) : []);
const obj = (v: unknown): Record<string, any> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null);
/** A plain JSON stats block (numbers/strings/bools, nested once), or null. */
function block(v: unknown, depth = 2): any {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.slice(0, 300);
  if (typeof v === "boolean") return v;
  if (depth <= 0) return null;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => block(x, depth - 1));
  const o = obj(v);
  if (!o) return null;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o).slice(0, 60)) out[k] = block(o[k], depth - 1);
  return out;
}

export type RaceCode = "gallops" | "harness" | "greyhounds";
export interface Where {
  date: string;
  raceCode: RaceCode;
  timezone: string;
}
export interface RaceWhere extends Where {
  track: string;
  race: number;
  country: string;
}

/** A published claiming tag on a runner. FormFav's `claim` is an apprentice weight allowance and is not read here. */
function runnerClaimTag(r: any): number | null {
  if (!r || typeof r !== "object") return null;
  for (const key of ["claimingPrice", "claimPrice", "claim_price", "claim_price_usd"]) {
    if (key in r) return moneyAmount(r[key]);
  }
  return null;
}

function raceMoneyFields(input: { prizeMoney: unknown; country?: string | null; raceClass?: unknown; name?: unknown; runnerPrices?: unknown[] }) {
  const purse = purseFromFormFav(input.prizeMoney, input.country);
  const claiming = resolveClaiming({
    texts: [input.raceClass, input.name],
    runnerPrices: input.runnerPrices ?? [],
  });
  return {
    fields: presentRaceMoney({
      purse: purse.amount,
      purseCurrency: purse.currency,
      claimingPrice: claiming.race.price,
      claimingPriceMin: claiming.race.min,
      claimingPriceMax: claiming.race.max,
    }),
    perRunner: claiming.perRunner,
  };
}

function raceHead(b: any) {
  return {
    date: str(b?.date),
    track: str(b?.track),
    raceNumber: num(b?.raceNumber),
    raceName: str(b?.raceName),
    distance: str(b?.distance),
    condition: str(b?.condition),
    weather: str(b?.weather),
    raceClass: str(b?.raceClass),
    abandoned: bool(b?.abandoned),
    startTime: str(b?.startTime),
    timezone: str(b?.timezone),
    prizeMoney: str(b?.prizeMoney),
    numberOfRunners: num(b?.numberOfRunners),
    conditions: raceConditionsOf(b),
    sexRestriction: sexRestrictionOf(b),
  };
}

export async function status() {
  // A key FormFav refuses is as good as none. The index keeps trying, so this turns back on by itself.
  const refresh = raceRefreshHealth();
  return {
    enabled: !!formFavKey() && keyAnswer !== "refused",
    refresh,
    loading: false,
  };
}

function raceConditionsOf(r: any): string | null {
  return str(r?.conditions) ?? str(r?.raceConditions) ?? str(r?.race_conditions) ?? str(r?.conditionBook) ?? str(r?.restrictions);
}

function shapeMeetingsBody(b: any) {
  return {
    date: str(b?.date),
    raceCode: str(b?.raceType),
    meetings: list(b?.meetings, 300).map((m) => ({
      track: str(m?.track),
      slug: str(m?.slug),
      country: str(m?.country),
      abandoned: bool(m?.abandoned),
      races: list(m?.races, 30).map((r) => {
        const conditions = raceConditionsOf(r);
        return {
          number: num(r?.raceNumber),
          name: str(r?.raceName),
          distance: str(r?.distance),
          raceClass: str(r?.raceClass),
          conditions,
          abandoned: bool(r?.abandoned),
          startTime: str(r?.startTime),
          timezone: str(r?.timezone),
          runners: num(r?.numberOfRunners),
          ...raceMoneyFields({
            prizeMoney: r?.prizeMoney,
            country: str(m?.country),
            raceClass: r?.raceClass,
            name: r?.raceName,
          }).fields,
          sexRestriction: sexRestrictionOf({ ...r, conditions: conditions ?? r?.conditions }),
        };
      }),
    })),
  };
}

/** Meetings on a day for one race code; `timezone` decides which racing falls on `date`. */
function meetingsOn(w: Where) {
  // A day that's over doesn't change much any more; today and later can (scratchings, abandonments).
  const past = w.date < shiftDay(nyDay(Date.now()), -1);
  return call("/form/meetings", { date: w.date, race_code: w.raceCode, timezone: w.timezone }, past ? 60 * MIN : 5 * MIN, shapeMeetingsBody);
}

function savedMeetingsJob(job: Where, stale = formFavOutage()) {
  const saved = meetingsSavedHint.getStore()?.get(savedMeetingsKey(job.date, job.raceCode, job.timezone));
  if (!saved) return null;
  const shaped = shapeMeetingsBody(saved.body);
  return {
    date: shaped.date ?? job.date,
    raceCode: shaped.raceCode ?? job.raceCode,
    meetings: shaped.meetings,
    saved: true as const,
    stale,
    savedAt: saved.savedAt,
    source: saved.source,
  };
}

/** Stayblz Data shows North American racing only, by New York or Los Angeles days. */
export const COUNTRIES = ["us", "ca"] as const;
/**
 * Stayblz only shows United States and Canada racing. FormFav writes countries as "us"/"ca" on meetings and as
 * "USA"/"CAN" on runners; both count, any case.
 */
export const isNorthAmerica = (country: unknown) => typeof country === "string" && ["us", "ca", "usa", "can"].includes(country.trim().toLowerCase());
/** FormFav writes us/ca or USA/CAN. Other country codes stay lowercase so a caller that asked for them can still match. */
export function meetingCountry(country: unknown): string | null {
  if (typeof country !== "string") return null;
  const code = country.trim().toLowerCase();
  if (!code) return null;
  if (code === "usa") return "us";
  if (code === "can") return "ca";
  if (code === "gbr" || code === "uk") return "gb";
  return code;
}
export const TIMEZONES = ["America/New_York", "America/Los_Angeles"] as const;
/** FormFav only files a card under New York or Los Angeles. A track zone is asked as New York. */
export function formFavTimezone(zone: string) {
  return (TIMEZONES as readonly string[]).includes(zone) ? zone : "America/New_York";
}
export const RACE_CODES = ["gallops", "harness", "greyhounds"] as const;
/** Longest range of days one request may cover while the entries-ahead flag is off. */
export const MAX_RANGE_DAYS = 7;

/** Range limit for this request. The wider window applies only when FEATURE_ENTRIES_AHEAD is exactly on. */
export function meetingsRangeDays() {
  return entriesAheadOn() ? ENTRIES_AHEAD_RANGE_DAYS : MAX_RANGE_DAYS;
}
const DAY_HOLD_MS = 24 * 60 * 60 * 1000;
type HeldMeeting = {
  track: string | null;
  slug: string;
  country: string;
  abandoned: boolean;
  races: unknown[];
  date: string;
  raceCode: string;
  timezone: string;
};
type DayHold = { at: number; meetings: HeldMeeting[] };
const dayHold = new Map<string, DayHold>();

function dayKey(date: string, q: MeetingsQuery) {
  return [date, [...q.raceCodes].join(","), [...q.timezones].join(","), [...q.countries].join(",")].join("|");
}

/** The public meeting only. Odds, prices and anything else FormFav sent are not kept. */
function heldMeetings(rows: HeldMeeting[]): HeldMeeting[] {
  return rows.map((row) => ({
    track: row.track,
    slug: row.slug,
    country: row.country,
    abandoned: row.abandoned,
    races: row.races.map((race) => {
      const item = race as Record<string, unknown>;
      return {
        number: item.number ?? null,
        name: item.name ?? null,
        distance: item.distance ?? null,
        raceClass: item.raceClass ?? null,
        abandoned: item.abandoned === true,
        startTime: item.startTime ?? null,
        timezone: item.timezone ?? null,
        runners: item.runners ?? null,
        purse: item.purse ?? null,
        purseCurrency: item.purseCurrency ?? null,
        purseFormatted: item.purseFormatted ?? null,
        claimingPrice: item.claimingPrice ?? null,
        claimingPriceMin: item.claimingPriceMin ?? null,
        claimingPriceMax: item.claimingPriceMax ?? null,
        conditions: typeof item.conditions === "string" && item.conditions ? item.conditions : null,
        sexRestriction: sexRestrictionOf(item),
      };
    }),
    date: row.date,
    raceCode: row.raceCode,
    timezone: row.timezone,
  }));
}

function rememberDay(date: string, q: MeetingsQuery, meetings: HeldMeeting[]) {
  dayHold.set(dayKey(date, q), { at: Date.now(), meetings: heldMeetings(meetings) });
  while (dayHold.size > 400) dayHold.delete(dayHold.keys().next().value as string);
}

function heldDay(date: string, q: MeetingsQuery): HeldMeeting[] | null {
  const hit = dayHold.get(dayKey(date, q));
  if (!hit || Date.now() - hit.at > DAY_HOLD_MS) return null;
  return hit.meetings;
}

export interface MeetingsQuery {
  from: string;
  to: string;
  raceCodes: RaceCode[];
  timezones: string[];
  countries: string[];
}

function days(from: string, to: string) {
  const out: string[] = [];
  const limit = meetingsRangeDays();
  for (let at = Date.parse(`${from}T12:00:00Z`); out.length < limit; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    if (day > to) break;
    out.push(day);
  }
  return out;
}

function jobKey(job: Where) {
  return `${job.date}|${job.raceCode}|${job.timezone}`;
}

function savedStamp(parts: Array<{ saved?: boolean; stale?: boolean; savedAt?: string | null; source?: string | null }>) {
  const saved = parts.some((part) => part.saved === true);
  const stale = parts.some((part) => part.stale === true);
  if (!saved && !stale) return {};
  const savedAt = parts
    .map((part) => (typeof part.savedAt === "string" ? part.savedAt : null))
    .filter((part): part is string => !!part)
    .sort()[0] ?? null;
  const named = parts.map((part) => part.source).filter((source): source is string => !!source && source !== "saved" && source !== "memory");
  const source = named.length && named.every((item) => item === named[0]) ? named[0] : saved ? "saved" : "memory";
  return { saved, stale, savedAt, source };
}

/**
 * Meetings for every day in from…to, every chosen code and time zone, kept to the chosen countries. The same meeting
 * seen under both zones (or both sides of midnight) is listed once, under the first day/zone it was found. Each meeting
 * carries the date, code and zone FormFav knows it by, which is what opening one of its races needs.
 * Some lookups failing still returns the rest (`partial: true`). A failed lookup is filled from a saved FormFav body
 * or the catalog when one was stored. All failing, with nothing saved, is an error.
 * A 404, 400, or 422 is an empty day, code, or zone for every breed. Those answers do not set `partial`.
 * A greyhound outage does not set `partial` either. Another outage sets it only when that day and code
 * still have no meetings after Horse Racing Nation and stored cards are merged in.
 * A meeting with no races is left out, so it cannot hide the card that has runners.
 * Far-future days past the FormFav window are not asked of FormFav.
 */
function ownJob(
  own: Awaited<ReturnType<typeof ownMeetings>>,
  job: Where,
  primaryZone: string,
) {
  if (!own) return null;
  const rows = own.meetings.filter((meeting) => meeting.date === job.date && meeting.raceCode === job.raceCode);
  if (!rows.length) return null;
  const savedAt = rows.map((row) => row.savedAt).filter((value): value is string => !!value).sort()[0] ?? own.savedAt;
  const source = rows.map((row) => row.source).find((value) => !!value) ?? "stayblz";
  return {
    date: job.date,
    raceCode: job.raceCode,
    meetings: job.timezone === primaryZone ? rows : [],
    saved: true as const,
    stale: false,
    savedAt,
    source,
  };
}

function heldCatalogJob(
  catalog: Awaited<ReturnType<typeof catalogMeetings>>,
  job: Where,
  allowStale = false,
  markStale?: boolean,
) {
  if (!catalog) return null;
  const rows = catalog.meetings.filter((meeting) => meeting.date === job.date && meeting.raceCode === job.raceCode && meeting.timezone === job.timezone);
  if (!rows.length) return null;
  const savedAt = rows.map((row) => row.savedAt).filter((value): value is string => !!value).sort()[0] ?? null;
  if (!savedAt) return null;
  const decision = storedDecision(urlFor("/form/meetings", { date: job.date, race_code: job.raceCode, timezone: job.timezone }), { savedAt, body: {} });
  if (!decision.use && !allowStale) return null;
  const stale = markStale ?? (allowStale ? formFavOutage() : decision.stale);
  return { date: job.date, raceCode: job.raceCode, meetings: rows, saved: true as const, stale, savedAt };
}

const MEETINGS_LIVE_WAIT_MS = 6_000;
const MEETINGS_LIVE_WAIT_NO_FALLBACK_MS = 2_500;
const MEETINGS_STORED_LIVE_WAIT_MS = 250;
const MEETINGS_CATALOG_WAIT_MS = 3_000;
const MEETINGS_ENRICH_WAIT_MS = 2_000;
const MEETINGS_STORED_ENRICH_WAIT_MS = 400;
const MEETINGS_ANSWER_MS = 45_000;
const MEETINGS_STALE_MS = 5 * 60_000;
const meetingsAnswer = new Map<string, { at: number; value: unknown }>();
const meetingsRefresh = new Map<string, Promise<unknown>>();
const meetingsLoad = new Map<string, Promise<unknown>>();

function meetingsCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

function meetingsAnswerKey(q: MeetingsQuery) {
  return [q.from, q.to, [...q.raceCodes].join(","), [...q.timezones].join(","), [...q.countries].join(",")].join("|");
}

function meetingsArePartial(
  failed: Array<{ job: Where; reason: unknown }>,
  missed: Array<{ job: Where }>,
  meetings: Array<{ date?: string; raceCode?: string }>,
) {
  const gaps = [...missed, ...failed.filter((row) => !(row.reason instanceof FormFavError))];
  const today = entriesAheadToday();
  return gaps.some((row) => {
    if (row.job.raceCode === "greyhounds") return false;
    if (meetings.some((meeting) => meeting.date === row.job.date && meeting.raceCode === row.job.raceCode)) return false;
    // A later day that already has meetings is not an incomplete landing list.
    return !(row.job.date > today && meetings.some((meeting) => meeting.date === row.job.date));
  });
}

function meetingsJobs(q: MeetingsQuery) {
  const jobs: Where[] = [];
  const utcToday = new Date().toISOString().slice(0, 10);
  const formFavThrough = new Date(Date.parse(`${utcToday}T12:00:00Z`) + FORMFAV_FETCH_AHEAD_DAYS * 86_400_000).toISOString().slice(0, 10);
  const ahead = entriesAheadOn();
  for (const date of days(q.from, q.to)) {
    // With the flag off, every requested day is still sent to FormFav, as before.
    if (ahead && date > formFavThrough) continue;
    for (const raceCode of q.raceCodes) for (const timezone of q.timezones) jobs.push({ date, raceCode, timezone });
  }
  return { jobs, ahead };
}

async function loadMeetings(q: MeetingsQuery, refresh: boolean) {
  const { jobs, ahead } = meetingsJobs(q);
  const ownP = ownMeetings(q).catch(() => null);
  const catalogP = catalogMeetings(q).catch(() => null);
  const savedP = savedMeetingsRange(q.from, q.to).catch(() => new Map<string, SavedBody>());
  const savedRange = await withBudget(savedP, MEETINGS_CATALOG_WAIT_MS, new Map<string, SavedBody>());
  // A stored range is enough to answer. Do not let a slow catalog or published-card read hold the first hit.
  const followWait = savedRange.size && !refresh ? 300 : MEETINGS_CATALOG_WAIT_MS;
  const [own, catalogFirst] = await Promise.all([
    withBudget(ownP, followWait, null),
    withBudget(catalogP, followWait, null),
  ]);
  return meetingsSavedHint.run(savedRange, () => finishMeetings(q, jobs, own, catalogFirst, ahead, refresh));
}

function startMeetingsLoad(q: MeetingsQuery, refresh: boolean): Promise<Awaited<ReturnType<typeof loadMeetings>>> {
  const key = `${meetingsAnswerKey(q)}|${refresh ? "refresh" : "read"}`;
  const running = meetingsLoad.get(key);
  if (running) return joinShared(running as ReturnType<typeof loadMeetings>, () => startMeetingsLoad(q, refresh));
  const job = loadMeetings(q, refresh).finally(() => {
    if (meetingsLoad.get(key) === job) meetingsLoad.delete(key);
  });
  meetingsLoad.set(key, job);
  return job;
}

function refreshMeetingsLater(q: MeetingsQuery) {
  if (!meetingsCacheOn()) return;
  const key = meetingsAnswerKey(q);
  if (meetingsRefresh.has(key)) return;
  const job = runAsBackground(() => startMeetingsLoad(q, true)).catch(() => undefined).finally(() => {
    if (meetingsRefresh.get(key) === job) meetingsRefresh.delete(key);
  });
  meetingsRefresh.set(key, job);
}

export async function meetings(q: MeetingsQuery) {
  if (meetingsCacheOn()) {
    const cached = meetingsAnswer.get(meetingsAnswerKey(q));
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < MEETINGS_ANSWER_MS) return cached.value as Awaited<ReturnType<typeof finishMeetings>>;
    if (cached && age < MEETINGS_STALE_MS) {
      refreshMeetingsLater(q);
      return cached.value as Awaited<ReturnType<typeof finishMeetings>>;
    }
  }
  return startMeetingsLoad(q, false);
}

/** Fill the default landing meetings after boot so the first visitor is not the cold path. */
export function startMeetingsWarm() {
  if (process.env.NODE_ENV === "test") return false;
  const run = async () => {
    const from = utahToday();
    const span = Math.max(0, meetingsRangeDays() - 1);
    const to = new Date(Date.parse(`${from}T12:00:00Z`) + span * 86_400_000).toISOString().slice(0, 10);
    await meetings({
      from,
      to,
      raceCodes: [...RACE_CODES],
      timezones: [...TIMEZONES],
      countries: [...COUNTRIES],
    });
  };
  const first = setTimeout(() => {
    void import("./bootQueue.js").then(({ enqueueWarmJob }) => enqueueWarmJob("meetings-warm", run));
  }, 0);
  first.unref?.();
  const timer = setInterval(() => {
    void import("./bootQueue.js").then(({ enqueueWarmJob }) => enqueueWarmJob("meetings-warm", run));
  }, 10 * 60_000);
  timer.unref?.();
  return true;
}

async function finishMeetings(
  q: MeetingsQuery,
  jobs: Where[],
  own: Awaited<ReturnType<typeof ownMeetings>>,
  catalogFirst: Awaited<ReturnType<typeof catalogMeetings>>,
  ahead: boolean,
  refresh = false,
) {
  const primaryZone = q.timezones[0] ?? "";
  const hasFallback = !!(catalogFirst?.meetings.length || own?.meetings.length || (meetingsSavedHint.getStore()?.size ?? 0) > 0);
  const preferStored = hasFallback && !refresh && meetingsCacheOn();
  const liveWait = preferStored ? MEETINGS_STORED_LIVE_WAIT_MS : hasFallback ? MEETINGS_LIVE_WAIT_MS : MEETINGS_LIVE_WAIT_NO_FALLBACK_MS;
  // Every code and zone for these days starts together. A pool that waited on each call made one slow day block the next.
  // A Stayblz card or a stored catalog day is not sent to FormFav. A stored copy that is due for refresh is still
  // served at once; the live FormFav read runs after the answer.
  const pending = jobs.map((job) => {
    const published = ownJob(own, job, primaryZone);
    if (published) return Promise.resolve({ status: "fulfilled" as const, value: published, job });
    const held = heldCatalogJob(catalogFirst, job, preferStored, preferStored ? formFavOutage() : undefined);
    if (held) return Promise.resolve({ status: "fulfilled" as const, value: held, job });
    if (preferStored) {
      const saved = savedMeetingsJob(job, formFavOutage());
      if (saved) return Promise.resolve({ status: "fulfilled" as const, value: saved, job });
    }
    return meetingsOn(job).then(
      (value) => ({ status: "fulfilled" as const, value, job }),
      (reason) => {
        // FormFav has no card for this day, code, or zone (404, 400, or 422). That is not a failed load.
        if (reason instanceof FormFavError && (reason.status === 404 || reason.status === 400 || reason.status === 422)) {
          return { status: "fulfilled" as const, value: { date: job.date, raceCode: job.raceCode, meetings: [] }, job };
        }
        return { status: "rejected" as const, reason, job };
      },
    );
  });
  const settled: Array<Awaited<(typeof pending)[number]>> = jobs.map((job) => ({
    status: "rejected" as const,
    reason: new FormFavError(503, "timeout"),
    job,
  }));
  const finished = jobs.map(() => false);
  await Promise.race([
    Promise.all(
      pending.map((work, index) =>
        work.then((row) => {
          settled[index] = row;
          finished[index] = true;
        }),
      ),
    ),
    sleep(liveWait),
  ]);
  const cutoff = new Set<string>();
  for (let index = 0; index < jobs.length; index++) {
    if (settled[index]?.status === "fulfilled") continue;
    if (preferStored && !finished[index]) cutoff.add(jobKey(jobs[index]));
    const held = heldCatalogJob(catalogFirst, jobs[index], true, preferStored && !finished[index] ? formFavOutage() : true);
    if (held) {
      settled[index] = { status: "fulfilled", value: held, job: jobs[index] };
      continue;
    }
    const saved = savedMeetingsJob(jobs[index], preferStored && !finished[index] ? formFavOutage() : true);
    if (saved) settled[index] = { status: "fulfilled", value: saved, job: jobs[index] };
  }
  const failed = settled.filter((row) => row.status === "rejected");
  const outage = failed.filter((row) => row.reason instanceof FormFavError && row.reason.status === 503);
  const catalog = outage.length ? catalogFirst ?? (await withBudget(catalogMeetings(q).catch(() => null), MEETINGS_CATALOG_WAIT_MS, null)) : null;
  const covered = new Set<string>();
  let memoryMeetings: HeldMeeting[] = [];
  let memoryAt: string | null = null;
  if (jobs.length && failed.length === jobs.length && !catalog?.meetings.length) {
    const recovered: HeldMeeting[] = [];
    const times: string[] = [];
    for (const date of days(q.from, q.to)) {
      const hit = dayHold.get(dayKey(date, q));
      if (!hit || Date.now() - hit.at > DAY_HOLD_MS) continue;
      times.push(new Date(hit.at).toISOString());
      recovered.push(...hit.meetings);
    }
    // Flag off: the same memory copy or error as before. Flag on keeps going so a published card can fill the day.
    if (!ahead) {
      if (!recovered.length) throw (failed[0] as { reason: unknown }).reason;
      const merged = await mergeEntriesAhead(await applyHrnMeetings({
        from: q.from,
        to: q.to,
        partial: true,
        stale: true,
        saved: false,
        savedAt: times.sort()[0] ?? null,
        source: "memory",
        meetings: recovered,
      }), MEETINGS_ENRICH_WAIT_MS);
      return {
        ...merged,
        meetings: stampMeetingSexRestrictions(merged.meetings.filter((meeting) => q.raceCodes.includes(String(meeting.raceCode) as RaceCode))),
      };
    }
    memoryMeetings = recovered;
    memoryAt = times.sort()[0] ?? null;
  }

  const seen = new Set<string>();
  const out: Array<HeldMeeting & { slug: string; country: string; firstStart: string; savedAt?: string | null }> = [];
  const pushMeeting = (
    meeting: {
      track: string | null;
      slug: string | null;
      country: string | null;
      abandoned: boolean;
      races: unknown[];
      date?: string;
      raceCode?: string;
      timezone?: string;
      savedAt?: string | null;
    },
    raceCode: string,
    fallbackDate: string,
    timezone: string,
  ) => {
    const country = meetingCountry(meeting.country);
    if (!meeting.slug || !country || !q.countries.includes(country)) return;
    const first = (meeting.races as Array<{ startTime?: string | null }>).find((race) => race.startTime)?.startTime ?? fallbackDate;
    const date = meeting.date ?? fallbackDate;
    const key = `${raceCode}|${country}|${meeting.slug}|${date}`;
    const prior = out.findIndex((row) => `${row.raceCode}|${row.country}|${row.slug}|${row.date}` === key);
    if (prior >= 0) {
      if ((meeting.races?.length ?? 0) > (out[prior]?.races.length ?? 0)) {
        seen.add(key);
        out[prior] = {
          track: canonicalTrackName(meeting.slug) ?? canonicalTrackName(meeting.track) ?? meeting.track,
          slug: meeting.slug,
          country,
          abandoned: meeting.abandoned,
          races: meeting.races,
          date,
          raceCode: meeting.raceCode ?? raceCode,
          timezone: meeting.timezone ?? timezone,
          savedAt: meeting.savedAt,
          firstStart: first,
        };
      }
      return;
    }
    seen.add(key);
    const track = canonicalTrackName(meeting.slug) ?? canonicalTrackName(meeting.track) ?? meeting.track;
    out.push({
      track,
      slug: meeting.slug,
      country,
      abandoned: meeting.abandoned,
      races: meeting.races,
      date: meeting.date ?? fallbackDate,
      raceCode: meeting.raceCode ?? raceCode,
      timezone: meeting.timezone ?? timezone,
      savedAt: meeting.savedAt,
      firstStart: first,
    });
  };
  const marks: Array<{ saved?: boolean; stale?: boolean; savedAt?: string | null }> = [];
  for (const row of settled) {
    if (row.status !== "fulfilled") continue;
    const stamp = row.value as { saved?: boolean; stale?: boolean; savedAt?: string | null };
    marks.push(stamp);
    for (const meeting of row.value.meetings) {
      const item = meeting as {
        track: string | null;
        slug: string | null;
        country: string | null;
        abandoned: boolean;
        races: unknown[];
        date?: string;
        raceCode?: string;
        timezone?: string;
        savedAt?: string | null;
      };
      pushMeeting(stamp.savedAt ? { ...item, savedAt: stamp.savedAt } : item, row.job.raceCode, row.job.date, row.job.timezone);
    }
  }
  for (const meeting of catalog?.meetings ?? []) {
    const key = jobKey({ date: meeting.date, raceCode: meeting.raceCode as RaceCode, timezone: meeting.timezone });
    if (!outage.some((row) => jobKey(row.job) === key)) continue;
    covered.add(key);
    marks.push({ saved: true, stale: true, savedAt: meeting.savedAt });
    pushMeeting(meeting, meeting.raceCode, meeting.date, meeting.timezone);
  }
  if (memoryAt) marks.push({ saved: false, stale: true, savedAt: memoryAt });
  for (const meeting of memoryMeetings) pushMeeting(meeting, meeting.raceCode, meeting.date, meeting.timezone);
  // Flag off already returned above when every lookup failed. Flag on may have no FormFav jobs
  // for a range that starts past the FormFav window; that case is filled from the ahead cards instead.
  if (!ahead && !out.length && failed.length === jobs.length && jobs.length > 0) throw (failed[0] as { reason: unknown }).reason;
  out.sort((a, b) => a.firstStart.localeCompare(b.firstStart) || (a.track ?? "").localeCompare(b.track ?? ""));
  const byDate = new Map<string, HeldMeeting[]>();
  for (const row of out) {
    const { firstStart: _first, savedAt: _saved, ...meeting } = row;
    const list = byDate.get(meeting.date) ?? [];
    list.push(meeting);
    byDate.set(meeting.date, list);
  }
  for (const date of days(q.from, q.to)) {
    const dayJobs = settled.filter((row) => row.job.date === date);
    const live = dayJobs.filter((row) => row.status === "fulfilled") as Array<{ status: "fulfilled"; value: { saved?: boolean; stale?: boolean } }>;
    if (live.length && live.every((row) => !row.value.saved && !row.value.stale)) rememberDay(date, q, byDate.get(date) ?? []);
  }
  const missed = outage.filter((row) => !covered.has(jobKey(row.job)) && !settled.some((item) => item.status === "fulfilled" && jobKey(item.job) === jobKey(row.job)));
  const cutoffOnly = preferStored && cutoff.size > 0;
  const assembled = {
    from: q.from,
    to: q.to,
    partial: false,
    ...savedStamp(marks),
    meetings: out.map(({ firstStart: _first, ...meeting }) => meeting),
  };
  const enrichWait = preferStored ? MEETINGS_STORED_ENRICH_WAIT_MS : MEETINGS_ENRICH_WAIT_MS;
  const withMoney = await withBudget(applyHrnMeetings(assembled), enrichWait, assembled);
  const aheadWait = withMoney.meetings.length ? enrichWait : preferStored ? 400 : 4_000;
  const merged = await withBudget(mergeEntriesAhead(withMoney, aheadWait), aheadWait + 500, withMoney);
  const meetings = merged.meetings.filter((meeting) => {
    const country = meetingCountry(meeting.country);
    return !!country && q.countries.includes(country) && q.raceCodes.includes(String(meeting.raceCode) as RaceCode);
  }).map((meeting) => ({ ...meeting, country: meetingCountry(meeting.country) }));
  const stamped = stampMeetingSexRestrictions(meetings);
  if (!stamped.length && jobs.length > 0 && failed.length === jobs.length) throw (failed[0] as { reason: unknown }).reason;
  const partialFailed = cutoffOnly && stamped.length ? failed.filter((row) => !cutoff.has(jobKey(row.job))) : failed;
  const partialMissed = cutoffOnly && stamped.length ? missed.filter((row) => !cutoff.has(jobKey(row.job))) : missed;
  const answer = { ...merged, meetings: stamped, partial: meetingsArePartial(partialFailed, partialMissed, stamped) };
  if (meetingsCacheOn()) {
    meetingsAnswer.set(meetingsAnswerKey(q), { at: Date.now(), value: answer });
    while (meetingsAnswer.size > 80) meetingsAnswer.delete(meetingsAnswer.keys().next().value as string);
  }
  if (preferStored) refreshMeetingsLater(q);
  return answer;
}

const raceParams = (w: RaceWhere): Params => ({ date: w.date, track: w.track, race: w.race, race_code: w.raceCode, country: w.country, timezone: w.timezone });

function form(w: RaceWhere) {
  return call("/form", raceParams(w), 5 * MIN, (b) => {
    const rawRunners = list(b?.runners, 40);
    const money = raceMoneyFields({
      prizeMoney: b?.prizeMoney,
      country: w.country,
      raceClass: b?.raceClass,
      name: b?.raceName,
      runnerPrices: rawRunners.map(runnerClaimTag),
    });
    const runners = rawRunners.map((r, index) => ({
      number: num(r?.number),
      name: str(r?.name),
      jockey: str(r?.jockey),
      trainer: str(r?.trainer),
      weight: num(r?.weight),
      claim: num(r?.claim),
      claimingPrice: money.perRunner[index] ?? null,
      barrier: num(r?.barrier),
      age: num(r?.age),
      sex: str(r?.sex),
      sire: str(r?.sire),
      dam: str(r?.dam),
      careerPrizeMoney: str(r?.careerPrizeMoney),
      workouts: list(r?.workouts, 20),
      trials: list(r?.trials, 10),
      form: str(r?.form),
      last20Starts: str(r?.last20Starts),
      scratched: bool(r?.scratched),
      stats: block(r?.stats, 3),
      speedMap: block(r?.speedMap, 1),
      classProfile: block(r?.classProfile, 1),
      badges: list(r?.decorators, 12).map((d) => ({ label: str(d?.label), sentiment: str(d?.sentiment), detail: str(d?.detail) })),
    }));
    const card = {
      ...raceHead(b),
      ...money.fields,
      surface: applyFormFavCardFields(b, runners, rawRunners),
      runners,
    };
    return card;
  });
}

function predictions(w: RaceWhere) {
  return call("/predictions", raceParams(w), 5 * MIN, (b) => ({
    confidence: str(b?.confidence),
    modelVersion: str(b?.modelVersion),
    predictedAt: str(b?.predictedAt),
    runners: list(b?.predictions, 40).map((p) => ({
      number: num(p?.number),
      name: str(p?.name),
      winProb: num(p?.winProb),
      placeProb: num(p?.placeProb),
      rank: num(p?.modelRank),
    })),
  }));
}

function shapeResults(w: RaceWhere, b: any) {
  const placings = list(b?.placings, 40);
  const money = raceMoneyFields({
    prizeMoney: b?.prizeMoney,
    country: w.country,
    raceClass: b?.raceClass,
    name: b?.raceName,
    runnerPrices: placings.map(runnerClaimTag),
  });
  return {
    status: str(b?.resultStatus),
    updatedAt: str(b?.resultUpdatedAt),
    revised: bool(b?.resultRevised),
    ...money.fields,
    placings: placings.map((p, index) => ({
      number: num(p?.number),
      name: str(p?.name),
      jockey: str(p?.jockey),
      trainer: str(p?.trainer),
      barrier: num(p?.barrier),
      position: num(p?.position),
      margin: str(p?.margin),
      scratched: bool(p?.scratched),
      startingPrice: num(p?.startingPrice),
      claimingPrice: money.perRunner[index] ?? null,
    })),
  };
}

function results(w: RaceWhere) {
  // A race still running changes quickly; a final result practically never does.
  const ttl = (b: any) => (b?.resultStatus === "final" ? 60 * MIN : MIN);
  return call("/results", raceParams(w), ttl, (b) => shapeResults(w, b));
}

type StoredOfficialResults = {
  results: Record<string, unknown>;
  savedAt: string | null;
  source: "stayblz" | "saved";
};

/** Official finish Stayblz already stored. Archive first, then a stored FormFav /results body. */
async function storedOfficialResults(w: RaceWhere): Promise<StoredOfficialResults | null> {
  const archive = await archiveRaceResults(w).catch(() => null);
  if (archive?.results) {
    noteFormFavStore("/results");
    return { results: archive.results, savedAt: archive.savedAt, source: "stayblz" };
  }
  const url = urlFor("/results", raceParams(w));
  const saved = await readSavedResponse(url).catch(() => null);
  if (!saved || !storedResultsAreOfficial(saved.body)) return null;
  noteFormFavStore("/results");
  return { results: shapeResults(w, saved.body) as Record<string, unknown>, savedAt: saved.savedAt, source: "saved" };
}

function resultsOrStored(w: RaceWhere, stored: StoredOfficialResults | null) {
  if (stored) return Promise.resolve(stored.results);
  return results(w);
}

async function savedCard(w: RaceWhere) {
  return (await catalogRace(w).catch(() => null)) ?? (await racingRace(w).catch(() => null));
}

async function ownRace(w: RaceWhere) {
  const own = await racingRace(w).catch(() => null);
  if (!own?.form) return null;
  const stored = own.results ? null : await storedOfficialResults(w);
  const results = own.results ?? stored?.results ?? null;
  const body = await applyHrnRace(
    { form: own.form, predictions: own.predictions, results } as {
      form: typeof own.form;
      predictions: typeof own.predictions;
      results: typeof own.results;
    },
    w,
    RACE_HRN_BUDGET_MS,
  );
  const markedCard = await attachStoredCardFields(body as { form: { track?: string | null; surface?: string | null; runners?: Record<string, unknown>[] } }, w);
  const source = stored?.source === "stayblz" && !own.results ? "stayblz" : own.source;
  return { ...markedCard, saved: true as const, stale: false, savedAt: own.savedAt ?? stored?.savedAt ?? null, source };
}

/** The race card alone (cached like the rest): what lib/formFavSync.ts reads a horse's sex, age and pedigree from. */
export async function raceCard(input: RaceWhere) {
  const w = { ...input, timezone: formFavTimezone(input.timezone) };
  const own = await ownRace(w);
  if (own) return own.form as Awaited<ReturnType<typeof form>>;
  const stored = await storedCatalogCard(w);
  if (stored) return stored.form as Awaited<ReturnType<typeof form>>;
  try {
    return await form(w);
  } catch (error) {
    if (error instanceof FormFavError && (error.status === 404 || error.status === 400 || error.status === 422)) throw error;
    const saved = await savedCard(w);
    if (!saved) throw error;
    return saved.form as Awaited<ReturnType<typeof form>>;
  }
}

function liftSaved(parts: Array<Record<string, unknown> | null>) {
  const times = parts
    .map((part) => (part?.saved === true && typeof part.savedAt === "string" ? part.savedAt : null))
    .filter((part): part is string => !!part)
    .sort();
  const saved = parts.some((part) => part?.saved === true);
  const stale = parts.some((part) => part?.stale === true);
  for (const part of parts) {
    if (!part) continue;
    delete part.saved;
    delete part.stale;
    delete part.savedAt;
    delete part.source;
  }
  if (!saved && !stale) return {};
  return { saved, stale, savedAt: times[0] ?? null, source: saved ? ("saved" as const) : ("memory" as const) };
}

async function storedCatalogCard(w: RaceWhere) {
  const formUrl = urlFor("/form", raceParams(w));
  const raw = await readSavedResponse(formUrl).catch(() => null);
  if (raw && storedDecision(formUrl, raw).use) return null;
  const card = await savedCard(w);
  if (!card?.savedAt) return null;
  const status = card.results && typeof card.results.status === "string" ? card.results.status : null;
  const settled = status === "final" || status === "abandoned";
  const decision = settled ? { use: true, stale: false } : storedDecision(formUrl, { savedAt: card.savedAt, body: {} });
  if (!decision.use) return null;
  if (card.results) return { ...card, stale: decision.stale };
  const stored = await storedOfficialResults(w);
  if (!stored) return { ...card, stale: decision.stale };
  return { ...card, results: stored.results, savedAt: card.savedAt ?? stored.savedAt, stale: false, source: stored.source };
}

const RACE_ANSWER_MS = 30_000;
const RACE_STALE_MS = 5 * 60_000;
const RACE_ANSWER_MAX = 200;
const RACE_ENRICH_MS = 1_500;
const raceAnswer = new Map<string, { at: number; value: unknown }>();
const raceInflight = new Map<string, Promise<unknown>>();
const meetingWarm = new Set<string>();

function raceCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.FRESH_CACHE === "on";
}

function raceAnswerKey(w: RaceWhere) {
  return `${w.date}|${w.track}|${w.race}|${w.raceCode}|${w.country}|${w.timezone}`;
}

function rememberRace(key: string, value: unknown) {
  raceAnswer.set(key, { at: Date.now(), value });
  while (raceAnswer.size > RACE_ANSWER_MAX) raceAnswer.delete(raceAnswer.keys().next().value as string);
}

function startRaceLoad(w: RaceWhere, key: string): Promise<unknown> {
  const running = raceInflight.get(key);
  if (running) return joinShared(running, () => startRaceLoad(w, key));
  const job = raceUncached(w).then((value) => {
    rememberRace(key, value);
    return value;
  }).finally(() => {
    if (raceInflight.get(key) === job) raceInflight.delete(key);
  });
  raceInflight.set(key, job);
  return job;
}

async function warmStoredRace(w: RaceWhere) {
  const key = raceAnswerKey(w);
  if (raceAnswer.has(key) || raceInflight.has(key)) return;
  // Fill the source memories only. The click still builds the finished card.
  await Promise.all([
    racingRace(w).catch(() => null),
    catalogRace(w).catch(() => null),
    readSavedResponse(urlFor("/form", raceParams(w))).catch(() => null),
  ]);
}

async function waitForLiveIdle() {
  const started = Date.now();
  while (liveHttpCount() > 0 && Date.now() - started < 2_000) await sleep(15);
}

/** Warm the other races on a card that was just opened. Stored copies only; live FormFav stays on the click. */
export function prewarmMeetingRaces(input: RaceWhere) {
  if (!raceCacheOn()) return;
  const w = { ...input, timezone: formFavTimezone(input.timezone) };
  const meeting = `${w.date}|${w.track}|${w.raceCode}|${w.country}|${w.timezone}`;
  if (meetingWarm.has(meeting)) return;
  meetingWarm.add(meeting);
  if (meetingWarm.size > 40) meetingWarm.delete(meetingWarm.keys().next().value as string);
  void runAsBackground(async () => {
    await sleep(20);
    for (let raceNumber = 1; raceNumber <= 12; raceNumber += 1) {
      if (raceNumber === w.race) continue;
      await waitForLiveIdle();
      if (liveHttpCount() > 0) return;
      await warmStoredRace({ ...w, race: raceNumber }).catch(() => undefined);
    }
  });
}

/** A today or tomorrow sheet whose saved copy is older than the form refresh window must not be served from the per-race cache. */
function cachedRaceNeedsRefresh(w: RaceWhere, value: unknown, now = Date.now()) {
  if (!value || typeof value !== "object") return false;
  const savedAt = (value as { savedAt?: unknown }).savedAt;
  if (typeof savedAt !== "string") return false;
  const savedMs = Date.parse(savedAt);
  if (!Number.isFinite(savedMs) || now - savedMs <= FORM_REFRESH_MS) return false;
  const today = nyDay(now);
  return w.date === today || w.date === shiftDay(today, 1);
}

/** One race: form (required) plus predictions and results when FormFav has them (else null). */
export async function race(input: RaceWhere) {
  const w = { ...input, timezone: formFavTimezone(input.timezone) };
  if (!raceCacheOn()) return raceUncached(w);
  const key = raceAnswerKey(w);
  const hit = raceAnswer.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  // The short cache can otherwise keep serving a Dec 30 sheet after the stored card is due to refresh.
  if (hit && cachedRaceNeedsRefresh(w, hit.value)) return startRaceLoad(w, key);
  if (hit && age < RACE_ANSWER_MS) return hit.value;
  if (hit && age < RACE_STALE_MS) {
    void startRaceLoad(w, key).catch(() => undefined);
    return hit.value;
  }
  return startRaceLoad(w, key);
}

function emptyForm(value: unknown) {
  return value == null || value === "";
}

/**
 * Fill empty runner form from stored finals. A FormFav form string already on
 * the card is kept. Speed map, class profile, badges, and stats stay as they are.
 */
async function fillStoredRunnerForm(form: Record<string, unknown>, w: RaceWhere) {
  const runners = Array.isArray(form.runners) ? (form.runners as Record<string, unknown>[]) : [];
  const missing = runners.filter((runner) => typeof runner.name === "string" && runner.name && (emptyForm(runner.form) || emptyForm(runner.last20Starts)));
  if (!missing.length) return { form, filled: false, savedAt: null as string | null };
  const figures = await storedRunnerForm(
    missing.map((runner) => String(runner.name)),
    w.raceCode,
    w.date,
  ).catch(() => new Map());
  if (!figures.size) return { form, filled: false, savedAt: null as string | null };
  let filled = false;
  let savedAt: string | null = null;
  const next = runners.map((runner) => {
    const name = typeof runner.name === "string" ? runner.name.trim().replace(/\s+/g, " ").toLowerCase() : "";
    const stored = name ? figures.get(name) : undefined;
    if (!stored) return runner;
    const formValue = emptyForm(runner.form) ? stored.form : runner.form;
    const last20 = emptyForm(runner.last20Starts) ? stored.last20Starts : runner.last20Starts;
    if (formValue === runner.form && last20 === runner.last20Starts) return runner;
    filled = true;
    if (stored.savedAt && (!savedAt || stored.savedAt < savedAt)) savedAt = stored.savedAt;
    return { ...runner, form: formValue, last20Starts: last20 };
  });
  if (!filled) return { form, filled: false, savedAt: null as string | null };
  noteFormFavStore("/form");
  return { form: { ...form, runners: next }, filled: true, savedAt };
}

async function enrichRaceCard<T extends { form: Record<string, unknown>; predictions?: unknown; results?: unknown }>(
  body: T,
  w: RaceWhere,
  stamp: Record<string, unknown>,
) {
  const storedForm = await fillStoredRunnerForm(body.form, w);
  const filledBody = storedForm.filled ? { ...body, form: storedForm.form } : body;
  const filledStamp =
    storedForm.filled && stamp.saved === true
      ? { ...stamp, stale: false, source: stamp.source === "saved" || !stamp.source ? "stayblz" : stamp.source }
      : stamp;
  const work = (async () => {
    const withHrn = await applyHrnRace(
      {
        form: filledBody.form,
        predictions: filledBody.predictions,
        results: (filledBody.results ?? null) as Record<string, unknown> | null,
      },
      w,
      RACE_HRN_BUDGET_MS,
    );
    const marked = await attachStoredCardFields(withHrn as { form: { track?: string | null; surface?: string | null; runners?: Record<string, unknown>[] } }, w);
    const enriched = await attachAheadDetails(marked, w);
    return { ...enriched, ...filledStamp };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = await Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), RACE_ENRICH_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (timed) return timed;
  void work.then((value) => {
    if (raceCacheOn()) rememberRace(raceAnswerKey(w), value);
  }).catch(() => undefined);
  return { ...filledBody, ...filledStamp };
}

async function raceUncached(w: RaceWhere) {
  const racingP = racingRace(w).catch(() => null);
  const storedP = storedCatalogCard(w).catch(() => null);
  const own = await racingP;
  if (own?.form) {
    const today = nyDay(Date.now());
    const tomorrow = shiftDay(today, 1);
    const savedMs = own.savedAt ? Date.parse(own.savedAt) : NaN;
    const due = (w.date === today || w.date === tomorrow) && (!Number.isFinite(savedMs) || Date.now() - savedMs > FORM_REFRESH_MS);
    if (!due) {
      noteFormFavStore("/race");
      const stored = own.results ? null : await storedOfficialResults(w);
      const source = stored?.source === "stayblz" ? "stayblz" : own.source;
      return enrichRaceCard(
        { form: own.form, predictions: own.predictions, results: own.results ?? stored?.results ?? null },
        w,
        { saved: true as const, stale: false, savedAt: own.savedAt ?? stored?.savedAt ?? null, source },
      );
    }
  }
  const stored = await storedP;
  if (stored) {
    noteFormFavStore("/race");
    const archive = stored.results ? null : await storedOfficialResults(w);
    const source = (stored as { source?: string }).source === "stayblz" || archive?.source === "stayblz" ? "stayblz" : "saved";
    return enrichRaceCard(
      { form: stored.form, predictions: stored.predictions, results: stored.results ?? archive?.results ?? null },
      w,
      { saved: true as const, stale: stored.stale, savedAt: stored.savedAt ?? archive?.savedAt ?? null, source },
    );
  }
  const officialP = storedOfficialResults(w);
  const official = await officialP;
  const [f, p, r] = await Promise.allSettled([form(w), predictions(w), resultsOrStored(w, official)]);
  let formValue: Record<string, unknown> | null = f.status === "fulfilled" ? (f.value as Record<string, unknown>) : null;
  let predictionsValue: Record<string, unknown> | null = p.status === "fulfilled" ? (p.value as Record<string, unknown>) : null;
  let resultsValue: Record<string, unknown> | null = r.status === "fulfilled" ? (r.value as Record<string, unknown>) : official?.results ?? null;
  let fallback: { saved: true; stale: true; savedAt: string | null; source: "saved" } | null = null;
  if (!formValue) {
    const reason = f.status === "rejected" ? f.reason : new FormFavError(503, "upstream");
    if (reason instanceof FormFavError && (reason.status === 404 || reason.status === 400 || reason.status === 422)) {
      const ahead = await aheadRace(w);
      if (ahead) return attachAheadDetails(ahead, w);
    }
    const saved = await savedCard(w);
    if (!saved) throw reason;
    formValue = saved.form;
    predictionsValue = (saved.predictions as Record<string, unknown> | null) ?? null;
    resultsValue = (saved.results as Record<string, unknown> | null) ?? official?.results ?? null;
    fallback = { saved: true, stale: true, savedAt: saved.savedAt, source: "saved" };
  }
  const formSaved = !!(formValue && (formValue as { saved?: boolean }).saved === true);
  const predictionsSaved = !predictionsValue || (predictionsValue as { saved?: boolean }).saved === true;
  const lifted = fallback ?? liftSaved([formValue, predictionsValue, resultsValue]);
  const stamp =
    official && formSaved && predictionsSaved
      ? { saved: true as const, stale: false, savedAt: official.savedAt ?? lifted.savedAt ?? null, source: official.source }
      : lifted;
  if (formSaved || official) noteFormFavStore("/race");
  // Predictions and results are extras: missing (404), not on the plan, or a hiccup there shouldn't hide the form.
  return enrichRaceCard(
    { form: formValue, predictions: predictionsValue, results: resultsValue },
    w,
    stamp as Record<string, unknown>,
  );
}

export type SearchKind = "jockey" | "trainer" | "runner";

export function search(kind: SearchKind, q: string, raceCode?: RaceCode) {
  const params: Params = { q };
  // Jockey/trainer stats exist for gallops and harness only.
  if (raceCode && (kind === "runner" || raceCode !== "greyhounds")) params.race_code = raceCode;
  return call(`/stats/${kind}/search`, params, 60 * MIN, (b) => ({
    query: str(b?.query),
    results: list(b?.results, 50).map((x) =>
      kind === "runner"
        ? { id: num(x?.runnerId), name: str(x?.name), country: str(x?.country), totalStarts: num(x?.totalStarts), lastRaceDate: str(x?.lastRaceDate), sire: str(x?.sire), dam: str(x?.dam) }
        : { name: str(x?.name), totalStarts: num(x?.totalStarts), ambiguous: bool(x?.isAmbiguous) },
    ).filter((x: any) => kind !== "runner" || !x.country || isNorthAmerica(x.country)), // FormFav's runner search is worldwide; a missing country is kept for an exact-name profile match
  }));
}

const sortByStarts = (rows: any[]) => [...rows].sort((a, b) => (b?.totalStarts ?? 0) - (a?.totalStarts ?? 0));

/** Career-by-track rows use one display name per track, even when FormFav sent a slug. */
function mergeTrackStats(rows: any[]) {
  const buckets = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const named = trackVenue(typeof row?.venue === "string" ? row.venue : null, typeof row?.slug === "string" ? row.slug : null);
    if (!named) continue;
    const held = buckets.get(named.key);
    if (!held) {
      buckets.set(named.key, { ...block(row, 2), venue: named.venue });
      continue;
    }
    for (const field of ["totalStarts", "wins", "seconds", "thirds", "places"]) {
      const next = Number(held[field] ?? 0) + Number(row?.[field] ?? 0);
      if (Number.isFinite(next) && (held[field] != null || row?.[field] != null)) held[field] = next;
    }
    const starts = Number(held.totalStarts ?? 0);
    const wins = Number(held.wins ?? 0);
    if (starts > 0 && held.winRate != null) held.winRate = wins / starts;
  }
  return sortByStarts([...buckets.values()]).slice(0, 40);
}

function person(kind: "jockey" | "trainer", name: string, raceCode?: RaceCode, window?: number) {
  const params: Params = { window };
  if (raceCode && raceCode !== "greyhounds") params.race_code = raceCode;
  return call(`/stats/${kind}/${encodeURIComponent(name)}`, params, 60 * MIN, (b) => ({
    kind,
    name: str(kind === "jockey" ? b?.jockeyName : b?.trainerName),
    raceCode: str(b?.raceType),
    totalStarts: num(b?.totalStarts),
    totalWins: num(b?.totalWins),
    winRate: num(b?.overallWinRate),
    placeRate: num(b?.overallPlaceRate),
    ambiguous: bool(b?.isAmbiguous),
    bestCondition: str(b?.bestCondition),
    worstCondition: str(b?.worstCondition),
    tracks: mergeTrackStats(list(b?.trackStats)),
    conditions: block(list(b?.conditionStats, 20), 2),
    recent: block(b?.recentStats, 2),
  }));
}
export const jockey = (name: string, raceCode?: RaceCode, window?: number) => person("jockey", name, raceCode, window);
export const trainer = (name: string, raceCode?: RaceCode, window?: number) => person("trainer", name, raceCode, window);

/** One runner's career stats; a runner from outside the US and Canada is "not found" here. */
export async function runner(id: number, window?: number) {
  const stats = await runnerStats(id, window);
  if (!isNorthAmerica((stats.runner as any)?.country)) throw new FormFavError(404);
  return stats;
}

/**
 * Profile fill already knows the horse is a North American runner.
 * FormFav sometimes omits country on the stats row; keep that row when the name matches.
 */
export async function runnerForKnownHorse(id: number, expectedName: string, window?: number) {
  const stats = await runnerStats(id, window);
  const country = (stats.runner as { country?: unknown } | null)?.country;
  const name = (stats.runner as { name?: unknown } | null)?.name;
  if (isNorthAmerica(country)) return stats;
  const fold = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  if ((country == null || country === "") && fold(name) === fold(expectedName)) return stats;
  throw new FormFavError(404);
}
function runnerStats(id: number, window?: number) {
  return call(`/stats/runner/${id}`, { window }, 60 * MIN, (b) => ({
    runner: block(b?.runner, 1),
    career: block(b?.career, 1),
    distances: block(list(b?.distanceStats, 40), 2),
    conditions: block(list(b?.conditionStats, 20), 2),
    venues: block(sortByStarts(list(b?.venueStats)).slice(0, 30), 2),
    spells: block(list(b?.spellStats, 10), 2),
    jockeys: block(sortByStarts(list(b?.jockeyStats)).slice(0, 20), 2),
    classProfile: block(b?.classProfile, 1),
    runningStyle: block(b?.runningStyle, 1),
    formTrend: block(b?.formTrend, 1),
    trialForm: block(b?.trialForm, 1),
    workouts: block(list(b?.workouts, 40), 2),
    sire: block(b?.sireProfile, 1),
    recent: block(b?.recentStats, 2),
  }));
}

export function trackBias(track: string, o: { raceCode?: RaceCode; country?: string; window?: number; distance?: string }) {
  const params: Params = { race_code: o.raceCode, country: o.country, window: o.window, distance: o.distance };
  return call(`/stats/track-bias/${encodeURIComponent(track)}`, params, 60 * MIN, (b) => ({
    venue: str(b?.venue),
    raceCode: str(b?.raceType),
    totalRaces: num(b?.totalRaces),
    expectedWinRate: num(b?.expectedWinRate),
    strongestBarrier: num(b?.strongestBarrier),
    weakestBarrier: num(b?.weakestBarrier),
    biasStrength: str(b?.biasStrength),
    barriers: block(list(b?.barrierStats, 30), 2),
    distances: list(b?.distanceStats, 10).map((d) => ({
      category: str(d?.category),
      minDistance: num(d?.minDistance),
      maxDistance: num(d?.maxDistance),
      totalRaces: num(d?.totalRaces),
      strongestBarrier: num(d?.strongestBarrier),
      weakestBarrier: num(d?.weakestBarrier),
      biasStrength: str(d?.biasStrength),
    })),
  }));
}
