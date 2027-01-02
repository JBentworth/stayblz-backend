import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import * as ff from "../lib/formFav";
import { ownPerson, ownRunner, ownSearch, ownTrackBias } from "../lib/formFavOwnStats";
import * as idx from "../lib/formFavIndex";
import * as hist from "../lib/formFavHistory";
import { historyHorseByName, storedFormFavHorse } from "../lib/formFavHorseLookup";
import { presentRaceMoney } from "../lib/raceMoney";
import { ENTRIES_AHEAD_HARD_CAP } from "../lib/entriesAhead";
import { entriesAheadOn, searchUpcomingEntries1223On } from "../lib/features";
import { TRACK_TIMEZONES } from "../lib/trackTimezone";
import { noteTrackView } from "../lib/alertTriggers";
import { remember } from "../lib/freshCache";
import { utahToday } from "../lib/appTime";
import { PP_FILES_EMPTY } from "../lib/ppFiles";

/**
 * Stayblz Data → FormFav (signed in): racing form, results, predictions and stats from FormFav, through our server.
 * GET /status, /meetings, /race, /search, /jockey/:name, /trainer/:name, /runner/:id, /track-bias/:track,
 * and the A–Z lists built by lib/formFavIndex.ts: /horses, /horse, /people, plus /overview (dashboard) and /older
 * (horses and people outside the 30-day window: the Stayblz race history, lib/formFavHistory.ts, then FormFav's search).
 */
const router = Router();
router.use(requireAuth);

const DAY = 86_400_000;

class Invalid extends Error {}
/** One query value: undefined when absent; a repeated or non-string value is invalid. */
function one(req: Request, name: string): string | undefined {
  const v = req.query[name];
  if (v === undefined || v === "") return undefined;
  if (typeof v !== "string") throw new Invalid();
  return v;
}
function need<T>(v: T | undefined): T {
  if (v === undefined) throw new Invalid();
  return v;
}
function date(v: string | undefined) {
  if (v === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Invalid();
  const at = Date.parse(`${v}T00:00:00Z`);
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== v) throw new Invalid();
  // FormFav serves 30 days back to 7 ahead; a day of slack either side covers time zones.
  // FEATURE_ENTRIES_AHEAD=on widens the forward bound to 28 days.
  const today = Date.parse(utahToday() + "T00:00:00Z");
  const aheadDays = entriesAheadOn() ? ENTRIES_AHEAD_HARD_CAP : 8;
  if (at < today - 31 * DAY || at > today + aheadDays * DAY) throw new Invalid();
  return v;
}
/** One value that must be in `allowed`. */
function oneOf<T extends string>(v: string | undefined, allowed: readonly T[]): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new Invalid();
  return v as T;
}
/** A comma-separated list, each value in `allowed` (duplicates dropped); absent = all of them. */
function someOf<T extends string>(v: string | undefined, allowed: readonly T[]): T[] {
  if (v === undefined) return [...allowed];
  const picked = [...new Set(v.split(","))];
  if (!picked.length || picked.length > allowed.length) throw new Invalid();
  for (const p of picked) if (!(allowed as readonly string[]).includes(p)) throw new Invalid();
  return picked as T[];
}
const raceCode = (v: string | undefined) => oneOf(v, ff.RACE_CODES);
/** Stayblz Data → FormFav covers the United States and Canada, by New York or Los Angeles days. */
const country = (v: string | undefined) => oneOf(v, ff.COUNTRIES);
/** A race may be opened with the track's own zone. Meetings are still asked by New York or Los Angeles days. */
const trackTimezone = (v: string | undefined) => oneOf(v, TRACK_TIMEZONES);
function int(v: string | undefined, min: number, max: number) {
  if (v === undefined) return undefined;
  if (!/^\d{1,9}$/.test(v)) throw new Invalid();
  const n = Number(v);
  if (n < min || n > max) throw new Invalid();
  return n;
}
function match(v: string | undefined, re: RegExp) {
  if (v === undefined) return undefined;
  if (!re.test(v)) throw new Invalid();
  return v;
}
const SLUG = /^[a-z0-9-]{2,100}$/;
const DISTANCE = /^\d{3,4}(?:-\d{3,4})?$/;
/** A person's name as FormFav spells it (letters in any script, spaces, . ' - &). */
const NAME = /^[\p{L}\p{M}0-9 .'&(),/-]{2,100}$/u;

/**
 * `make` validates the request (throwing Invalid → 400) and returns the FormFav read; the read only runs after the
 * person's rate limit allows it. FormFav failures become friendly errors.
 */
function handle(make: (req: Request) => () => Promise<unknown>) {
  return asyncRoute(async (req: Request, res: Response) => {
    let run: () => Promise<unknown>;
    try {
      run = make(req);
    } catch (e) {
      if (e instanceof Invalid) return void res.status(400).json({ error: "That racing lookup isn't valid." });
      throw e;
    }
    if (!ff.formFavAllowed((req as AuthenticatedRequest).user.id)) {
      return void res.status(429).json({ error: "That's a lot of lookups. Wait a moment.", retryAfterSeconds: 60 });
    }
    try {
      const started = Date.now();
      const body = await run();
      res.set("Cache-Control", "private, max-age=60");
      if (req.path === "/overview") res.set("Server-Timing", `formfav-overview;dur=${Date.now() - started}`);
      res.json(body);
    } catch (e) {
      if (e instanceof ff.FormFavError && e.status === 404) return void res.status(404).json({ error: "Not found." });
      if (e instanceof ff.FormFavError && (e.status === 400 || e.status === 422))
        return void res.status(400).json({ error: "That racing lookup isn't valid." });
      res.status(503).json({ error: "Stayblz Racing Data isn't available right now." });
    }
  });
}

router.get(
  "/status",
  asyncRoute(async (_req, res) => {
    const started = Date.now();
    const body = await ff.status();
    const index = idx.indexStatus();
    res.set("Server-Timing", `formfav-status;dur=${Date.now() - started}`);
    res.json({ ...body, building: index.building, loading: index.building, retryAfterMs: index.building ? 500 : 0, loadError: index.loadError });
  }),
);

router.get(
  "/meetings",
  handle((req) => {
    // ?from=&to= (to defaults to from: a single day), at most MAX_RANGE_DAYS days.
    const from = need(date(one(req, "from")));
    const to = date(one(req, "to")) ?? from;
    if (to < from || Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) >= ff.meetingsRangeDays() * DAY) throw new Invalid();
    const q = {
      from,
      to,
      raceCodes: someOf(one(req, "race_codes"), ff.RACE_CODES),
      timezones: someOf(one(req, "timezones"), ff.TIMEZONES),
      countries: someOf(one(req, "countries"), ff.COUNTRIES),
    };
    return () => ff.meetings(q);
  }),
);

router.get(
  "/race",
  handle((req) => {
    const w = {
      date: need(date(one(req, "date"))),
      track: need(match(one(req, "track"), SLUG)),
      race: need(int(one(req, "race"), 1, 20)),
      raceCode: raceCode(one(req, "race_code")) ?? "gallops",
      country: country(one(req, "country")) ?? "us",
      timezone: trackTimezone(one(req, "timezone")) ?? "America/New_York",
    };
    const userId = (req as AuthenticatedRequest).user.id;
    return async () => {
      const body = await ff.race(w);
      ff.prewarmMeetingRaces(w);
      void noteTrackView(userId, w.track, String(w.race)).catch(() => undefined);
      return body;
    };
  }),
);

/**
 * Jockeys, trainers and tracks are shown only when they're in the US/Canada window of the A–Z index (FormFav's own
 * stats are worldwide): 404 otherwise, 503 while the index is still being built.
 */
function northAmerican(known: () => boolean) {
  idx.ensureIndex();
  if (idx.indexStatus().building) throw new ff.FormFavError(503);
  if (!known()) throw new ff.FormFavError(404);
}

router.get(
  "/search",
  handle((req) => {
    const kind = one(req, "kind");
    if (kind !== "jockey" && kind !== "trainer" && kind !== "runner") throw new Invalid();
    const q = need(one(req, "q")).trim();
    if (q.length < 3 || q.length > 100) throw new Invalid();
    const code = raceCode(one(req, "race_code"));
    // Runner results are kept to the US and Canada in ff.search; people to those in the US/Canada index.
    const fromHistory = async () => {
      const hits = await hist.historySearch(kind === "runner" ? "horse" : kind, q, code ? [code] : idx.INDEX_CODES, 50);
      if (!hits.length) return null;
      return {
        query: q,
        saved: true,
        stale: true,
        savedAt: null,
        source: "history" as const,
        results: hits.map((hit) =>
          hit.kind === "horse"
            ? { id: null, name: hit.name, country: null, totalStarts: hit.starts, lastRaceDate: hit.lastDate, sire: null, dam: null, damSire: null }
            : { name: hit.name, totalStarts: hit.rides, ambiguous: false },
        ),
      };
    };
    const fromStayblz = async () => {
      const hits = await ownSearch(kind, q, code);
      const history = await hist.historySearch(kind === "runner" ? "horse" : kind, q, code ? [code] : idx.INDEX_CODES, 50);
      const results = kind === "runner"
        ? [
            ...hits.map((hit) => ({ id: hit.id, name: hit.name, country: hit.country, totalStarts: hit.totalStarts, lastRaceDate: hit.lastRaceDate, sire: hit.sire, dam: hit.dam, damSire: hit.damSire })),
            ...history.filter((hit) => hit.kind === "horse" && !hits.some((own) => own.name.toLowerCase() === hit.name.toLowerCase())).map((hit) =>
              hit.kind === "horse" ? { id: null, name: hit.name, country: null, totalStarts: hit.starts, lastRaceDate: hit.lastDate, sire: null, dam: null } : null,
            ).filter((hit) => hit !== null),
          ]
        : [
            ...hits.map((hit) => ({ name: hit.name, totalStarts: hit.totalStarts, ambiguous: hit.ambiguous })),
            ...history.filter((hit) => hit.kind !== "horse" && !hits.some((own) => own.name.toLowerCase() === hit.name.toLowerCase())).map((hit) =>
              hit.kind === "horse" ? null : { name: hit.name, totalStarts: hit.rides, ambiguous: false },
            ).filter((hit) => hit !== null),
          ];
      if (!results.length) return null;
      return { query: q, results, saved: true, stale: false, savedAt: null, source: "stayblz" as const };
    };
    if (kind === "runner")
      return async () => {
        const own = await fromStayblz();
        if (own) return own;
        try {
          return await ff.search(kind, q, code);
        } catch (e) {
          if (!(e instanceof ff.FormFavError) || e.status !== 503) throw e;
          const saved = await fromHistory();
          if (!saved) throw e;
          return saved;
        }
      };
    return async () => {
      northAmerican(() => true);
      const own = await fromStayblz();
      if (own) return own;
      try {
        const found = await ff.search(kind, q, code);
        return { ...found, results: found.results.filter((r: any) => r.name && idx.knownPerson(kind, r.name)) };
      } catch (e) {
        if (!(e instanceof ff.FormFavError) || e.status !== 503) throw e;
        const saved = await fromHistory();
        if (!saved) throw e;
        return saved;
      }
    };
  }),
);

/**
 * Jockey/trainer stats. Shown for people in the US/Canada window or in the Stayblz race history (both US/Canada); with
 * ?older=1 also for anyone FormFav's search found, marked countryConfirmed: false (FormFav gives no country for
 * people). `history` is their record in the Stayblz race history; `noStats` when FormFav has no stats for them.
 */
for (const kind of ["jockey", "trainer"] as const) {
  router.get(
    `/${kind}/:name`,
    handle((req) => {
      const name = need(match(String(req.params.name).trim(), NAME));
      const code = raceCode(one(req, "race_code"));
      const window = int(one(req, "window"), 14, 365);
      const older = one(req, "older") === "1";
      return async () => {
        northAmerican(() => true);
        const inWindow = idx.knownPerson(kind, name);
        const history = await hist.historyPerson(kind, name);
        const own = await ownPerson(kind, name, code, window);
        const windowStats = idx.personWindow(kind, name);
        if (own) {
          return {
            ...own,
            rides: windowStats?.rides ?? own.totalStarts,
            upcoming: windowStats?.upcoming ?? 0,
            countryConfirmed: true,
            history,
          };
        }
        if (!inWindow && !history && !older) throw new ff.FormFavError(404);
        let stats: Record<string, unknown> | null = null;
        let savedStats = false;
        try {
          stats = (await (kind === "jockey" ? ff.jockey(name, code, window) : ff.trainer(name, code, window))) as Record<string, unknown>;
        } catch (e) {
          // A live miss still answers from the index or the race history. A 404 for someone we have not stored stays 404.
          const outage = e instanceof ff.FormFavError && e.status === 503;
          const missing = e instanceof ff.FormFavError && e.status === 404;
          if (outage && (history || inWindow)) savedStats = true;
          else if (!(missing && !inWindow)) throw e;
        }
        return {
          ...(stats ?? {
            kind,
            name: history?.name ?? name,
            raceCode: null,
            totalStarts: null,
            totalWins: null,
            winRate: null,
            placeRate: null,
            ambiguous: false,
            bestCondition: null,
            worstCondition: null,
            tracks: null,
            conditions: null,
          }),
          noStats: !stats,
          rides: windowStats?.rides ?? (typeof stats?.totalStarts === "number" ? stats.totalStarts : history?.rides ?? null),
          upcoming: windowStats?.upcoming ?? 0,
          countryConfirmed: inWindow || !!history,
          history,
          ...(savedStats ? { saved: true, stale: true, savedAt: null, source: "history" as const } : {}),
        };
      };
    }),
  );
}

router.get(
  "/runner/:id",
  handle((req) => {
    const id = need(int(String(req.params.id), 1, 999_999_999));
    const window = int(one(req, "window"), 14, 365);
    return async () => (await ownRunner(id, window)) ?? ff.runner(id, window);
  }),
);

router.get(
  "/track-bias/:track",
  handle((req) => {
    const track = need(match(String(req.params.track), SLUG));
    const o = {
      raceCode: raceCode(one(req, "race_code")),
      country: country(one(req, "country")) ?? "us",
      window: int(one(req, "window"), 14, 365),
      distance: match(one(req, "distance"), DISTANCE),
    };
    return async () => {
      const own = await ownTrackBias(track, o);
      if (own) return own;
      northAmerican(() => idx.knownTrack(track));
      return ff.trackBias(track, o);
    };
  }),
);

// ── A–Z lists (lib/formFavIndex.ts) ─────────────────────────────────────────────────────────────────────────────────
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
/** ?offset&limit&q&codes&countries for the A–Z lists. */
function listQuery(req: Request): idx.ListQuery {
  const offset = int(one(req, "offset"), 0, 100_000) ?? 0;
  const limit = int(one(req, "limit"), 1, MAX_LIMIT) ?? DEFAULT_LIMIT;
  const q = one(req, "q")?.trim().slice(0, 60);
  return { offset, limit, q: q || undefined, codes: someOf(one(req, "codes"), idx.INDEX_CODES), countries: someOf(one(req, "countries"), ff.COUNTRIES) };
}

router.get(
  "/horses",
  handle((req) => {
    const q = listQuery(req);
    return async () => {
      idx.ensureIndex();
      return idx.listHorses(q);
    };
  }),
);

router.get(
  "/horse",
  handle((req) => {
    const name = need(one(req, "name")).trim();
    if (!name || name.length > 100) throw new Invalid();
    const code = need(oneOf(one(req, "code"), idx.INDEX_CODES));
    return async () => {
      idx.ensureIndex();
      const horse = idx.getHorse(name, code);
      // Older runs from the Stayblz race history (before the window, or all of them for a horse not in it).
      const stored = await hist.historyHorse(idx.horseKey(name, code), horse ? idx.windowStart() : null);
      const older = stored && stored.starts.length ? stored : null;
      if (horse || older) return withHistory(horse, older, code);
      // Exact window/history miss: a trailing `(KY)` name, then stored entries and career rows.
      const suffixHorse = idx.getHorseByBareName(name, code);
      const suffixStored = await historyHorseByName(suffixHorse?.name ?? name, code, suffixHorse ? idx.windowStart() : null);
      const suffixOlder = suffixStored && suffixStored.starts.length ? suffixStored : null;
      if (suffixHorse || suffixOlder) return withHistory(suffixHorse, suffixOlder, code);
      const fallback = await storedFormFavHorse(name, code);
      if (!fallback) throw new ff.FormFavError(404);
      return fallback;
    };
  }),
);

/** GET /overview?codes&countries&track — the dashboard's race data, from the index (no FormFav calls). */
router.get(
  "/overview",
  handle((req) => {
    const q = {
      codes: someOf(one(req, "codes"), idx.INDEX_CODES),
      countries: someOf(one(req, "countries"), ff.COUNTRIES),
      track: match(one(req, "track"), SLUG),
    };
    return async () => {
      idx.ensureIndex();
      const load = async () => {
        const body = idx.overview(q);
        if (!body.building && body.loadError && !idx.hasIndexedDays()) throw new ff.FormFavError(503);
        return { ...body, ppFiles: PP_FILES_EMPTY };
      };
      // A first build answers at once with whatever days are already in memory. The page polls while building.
      if (idx.indexStatus().building) return load();
      const stamp = idx.indexStatus().updatedAt ?? "none";
      return remember(
        `formfav-overview:${q.codes.join(",")}:${q.countries.join(",")}:${q.track ?? ""}:${stamp}`,
        { ttlMs: 20_000, staleMs: 5 * 60_000, timeoutMs: 2_500 },
        load,
      );
    };
  }),
);

type Window = NonNullable<ReturnType<typeof idx.getHorse>>;
const TZ = "America/New_York";
/** A history run in the index's start shape (always a final run; scratchings aren't stored). */
const asStart = (s: hist.HistoryStart): idx.Start => {
  const money = presentRaceMoney(s);
  return {
    date: s.date,
    code: s.code,
    timezone: TZ,
    track: s.track,
    slug: s.slug,
    country: s.country,
    raceNumber: s.raceNumber,
    raceName: s.raceName,
    distance: s.distance,
    startTime: s.startTime,
    status: "final",
    position: s.position,
    fieldSize: s.fieldSize,
    scratched: false,
    jockey: s.jockey,
    trainer: s.trainer,
    purse: money.purse,
    purseCurrency: money.purseCurrency,
    purseFormatted: money.purseFormatted,
    claimingPrice: money.claimingPrice,
    claimingPriceMin: money.claimingPriceMin,
    claimingPriceMax: money.claimingPriceMax,
  };
};
/**
 * The window's horse with its older runs appended, or (not in the window) the history's. `inWindow` says which;
 * `archive` = the Stayblz record since the history began (window + older final runs), null without history.
 */
function withHistory(horse: Window | null, older: hist.HistoryHorse | null, code: idx.IndexCode) {
  const olderStarts = (older?.starts ?? []).map(asStart);
  const history = [...(horse?.history ?? []), ...olderStarts];
  const runs = history.filter((s) => !s.scratched && s.status === "final");
  const archive = older
    ? {
        since: hist.historySince(),
        starts: runs.length,
        wins: runs.filter((s) => s.position === 1).length,
        places: runs.filter((s) => s.position !== null && s.position <= 3).length,
      }
    : null;
  const last = runs[0] ?? null;
  const lastStart = last && {
    date: last.date,
    track: last.track,
    slug: last.slug,
    position: last.position,
    raceNumber: last.raceNumber,
    code: last.code,
    country: last.country,
    timezone: last.timezone,
    fieldSize: last.fieldSize,
  };
  // In the window only as an entry or a scratching: its last run is an older one.
  if (horse) return { ...horse, lastStart: horse.lastStart ?? lastStart, history, inWindow: true, archive };
  return {
    name: older!.name,
    code,
    countries: [...new Set(olderStarts.map((s) => s.country))].sort(),
    starts: 0,
    wins: 0,
    places: 0,
    lastStart,
    nextEntry: null,
    jockey: last?.jockey ?? null,
    trainer: last?.trainer ?? null,
    history,
    inWindow: false,
    archive,
  };
}

/**
 * GET /older?kind=horse|jockey|trainer&q&codes — names (3+ letters) not in the 30-day window: first the Stayblz race
 * history (US/Canada, with their record), then FormFav's search (horses: US/Canada only, with last race date and
 * pedigree; people: countryConfirmed false). At most 20.
 */
const OLDER_MAX = 20;
router.get(
  "/older",
  handle((req) => {
    const kind = need(oneOf(one(req, "kind"), ["horse", "jockey", "trainer"] as const));
    const q = need(one(req, "q")).trim();
    if (q.length < 3 || q.length > 60) throw new Invalid();
    const codes = someOf(one(req, "codes"), idx.INDEX_CODES);
    return async () => {
      northAmerican(() => true);
      const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
      if (kind === "horse") {
        const fromHistory = (await hist.historySearch("horse", q, codes, OLDER_MAX * 2))
          .filter((h) => h.kind === "horse" && !idx.getHorse(h.name, h.code))
          .slice(0, OLDER_MAX)
          .map((h) => ({ ...h, source: "history" as const, countryConfirmed: true }));
        const exactHistory = fromHistory.some((h) => fold(h.name) === fold(q));
        if (fromHistory.length && (!searchUpcomingEntries1223On() || exactHistory)) return { query: q, records: fromHistory };
        const fromOwn = [];
        for (const code of codes) {
          for (const hit of await ownSearch("runner", q, code)) {
            if (!hit.name || idx.getHorse(hit.name, code)) continue;
            fromOwn.push({
              kind: "horse" as const,
              key: idx.horseKey(hit.name, code),
              name: hit.name,
              code,
              lastDate: hit.lastRaceDate,
              starts: hit.totalStarts,
              runnerId: hit.id,
              country: hit.country,
              sire: hit.sire,
              dam: hit.dam,
              damSire: hit.damSire,
              source: "stayblz" as const,
              countryConfirmed: true,
            });
          }
        }
        const exactOwn = fromOwn.some((h) => fold(h.name) === fold(q));
        if (fromOwn.length && (!searchUpcomingEntries1223On() || exactOwn)) return { query: q, records: fromOwn.slice(0, OLDER_MAX) };
        const seen = new Set([...fromHistory, ...fromOwn].map((h) => h.key));
        const fromFormFav: Record<string, unknown>[] = [];
        for (const code of codes) {
          let found;
          try {
            found = await ff.search("runner", q, code);
          } catch {
            continue; // FormFav's search is extra; the history answer still stands
          }
          for (const r of found.results as any[]) {
            if (!r.name || r.id === null) continue;
            const key = idx.horseKey(r.name, code);
            if (seen.has(key) || idx.getHorse(r.name, code)) continue;
            seen.add(key);
            fromFormFav.push({
              kind: "horse",
              key,
              name: r.name,
              code,
              lastDate: r.lastRaceDate ?? null,
              starts: r.totalStarts ?? null,
              runnerId: r.id,
              country: r.country ?? null,
              sire: r.sire ?? null,
              dam: r.dam ?? null,
              source: "formfav",
              countryConfirmed: true,
            });
          }
        }
        return { query: q, records: [...fromHistory, ...fromOwn, ...fromFormFav].slice(0, OLDER_MAX) };
      }
      const fromHistory = (await hist.historySearch(kind, q, [], OLDER_MAX * 2))
        .filter((p) => !idx.knownPerson(kind, p.name))
        .slice(0, OLDER_MAX)
        .map((p) => ({ ...p, source: "history" as const, countryConfirmed: true }));
      if (fromHistory.length) return { query: q, records: fromHistory };
      const fromOwn = (await ownSearch(kind, q))
        .filter((hit) => !idx.knownPerson(kind, hit.name))
        .slice(0, OLDER_MAX)
        .map((hit) => ({ kind, key: idx.personKey(hit.name), name: hit.name, lastDate: null, rides: hit.totalStarts, source: "stayblz" as const, countryConfirmed: true }));
      if (fromOwn.length) return { query: q, records: fromOwn };
      const seen = new Set(fromHistory.map((p) => p.key));
      let found: { results: any[] } = { results: [] };
      try {
        found = (await ff.search(kind, q)) as { results: any[] };
      } catch {
        // as above
      }
      const fromFormFav = found.results
        .filter((p) => p.name && !idx.knownPerson(kind, p.name) && !seen.has(idx.personKey(p.name)) && fold(p.name).length > 1)
        .map((p) => ({ kind, key: idx.personKey(p.name), name: p.name, lastDate: null, rides: p.totalStarts ?? null, source: "formfav" as const, countryConfirmed: false }));
      return { query: q, records: [...fromHistory, ...fromFormFav].slice(0, OLDER_MAX) };
    };
  }),
);

router.get(
  "/people",
  handle((req) => {
    const kind = need(oneOf(one(req, "kind"), ["jockey", "trainer"] as const));
    const q = listQuery(req);
    return async () => {
      idx.ensureIndex();
      return idx.listPeople(kind, q);
    };
  }),
);

export default router;
