import { Router, type Response } from 'express';
import { formFavKey } from '../lib/formFav';
import { indexedMeetings, indexStatus, type Meeting, type Race } from '../lib/formFavIndex';
import { BREEDS, dateRange } from '../lib/racingInput';
import { instantUtc, postTimeUtc, trackTimeZone } from '../lib/raceTime';
import { remember } from '../lib/freshCache';
import { PP_FILES_EMPTY } from '../lib/ppFiles';
import { loadRacingOverviewFast } from '../lib/racingOverviewLoad';
import { withDatabaseDeadline } from '../lib/dbGate';
import { supabase } from '../lib/supabase';
import { asyncRoute } from '../middleware/asyncRoute';
import { authLimit } from '../middleware/authLimits';
import { featureOn } from '../lib/features';
import { searchCatalog } from '../lib/auction/catalogSearch';
import { fillRacingHorsePedigree } from '../lib/horsePedigree';
import { moneyAmount, presentRaceMoney } from '../lib/raceMoney';
import { sexRestrictionOf, withSexRestriction } from '../lib/sexRestriction';
import { publicNote, stripWorkoutNotes } from '../lib/publicNotes';
import { ratesFromRecord } from '../lib/publicHorseFacts';
import { racingAge } from '../lib/appTime';

const router = Router();
export const kinds = [
  'racecards',
  'results',
  'workouts',
  'horses',
  'jockeys',
  'trainers',
  'stakes',
  'notes',
] as const;
export type Kind = (typeof kinds)[number];
const textFields = [
  'name',
  'detail',
  'track',
  'date',
  'time',
  'race',
  'surface',
  'distance',
  'margin',
  'category',
  'summary',
  'body',
] as const;
const numberFields = ['runners', 'starts', 'wins', 'figure'] as const;
const allowed: Record<Kind, readonly string[]> = {
  racecards: [
    'name',
    'track',
    'date',
    'time',
    'race',
    'surface',
    'distance',
    'runners',
  ],
  results: ['name', 'track', 'date', 'time', 'race', 'margin', 'detail'],
  workouts: ['name', 'track', 'date', 'time', 'distance', 'detail'],
  horses: ['name', 'detail', 'starts', 'wins', 'figure'],
  jockeys: ['name', 'detail', 'starts', 'wins'],
  trainers: ['name', 'detail', 'starts', 'wins'],
  stakes: ['name', 'track', 'date', 'surface', 'distance', 'runners'],
  notes: ['name', 'category', 'summary', 'body'],
};
const required: Record<Kind, readonly string[]> = {
  racecards: [
    'name',
    'track',
    'time',
    'race',
    'surface',
    'distance',
    'runners',
  ],
  results: ['name', 'track', 'time', 'race'],
  workouts: ['name', 'track', 'time', 'distance'],
  horses: ['name', 'starts', 'wins', 'figure'],
  jockeys: ['name', 'starts', 'wins'],
  trainers: ['name', 'starts', 'wins'],
  stakes: ['name', 'track', 'date'],
  notes: ['name', 'category', 'summary', 'body'],
};

// Project only reviewed public fields, even when a payload has extra properties.
export function publicRecord(
  row: { id: unknown; payload: unknown },
  kind: Kind,
) {
  if (
    typeof row.id !== 'string' ||
    !row.payload ||
    typeof row.payload !== 'object' ||
    Array.isArray(row.payload)
  )
    return null;
  const payload = row.payload as Record<string, unknown>;
  const record: Record<string, string | number> = { id: row.id };
  for (const field of textFields) {
    const value = payload[field];
    if (
      allowed[kind].includes(field) &&
      typeof value === 'string' &&
      value.trim()
    ) {
      const cleaned = field === 'detail' || field === 'body' || field === 'summary' ? publicNote(value) : value.trim();
      if (cleaned) record[field] = cleaned.slice(0, field === 'body' ? 5000 : 500);
    }
  }
  for (const field of numberFields) {
    const value = payload[field];
    if (
      allowed[kind].includes(field) &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0
    )
      record[field] = value;
  }
  if (required[kind].some((field) => record[field] === undefined)) return null;
  if (kind === 'stakes' && !Number.isFinite(Date.parse(String(record.date))))
    return null;
  return record;
}

const RACING = { ttlMs: 20_000, staleMs: 10 * 60_000, timeoutMs: 12_000 };
const OVERVIEW = { ttlMs: 60_000, staleMs: 10 * 60_000, timeoutMs: 8_000, keepLast: true };

function rpcKey(name: string, args: Record<string, unknown>) {
  const keys = Object.keys(args).sort();
  return `racing:${name}:${JSON.stringify(args, keys)}`;
}

async function loadRpc(name: string, args: Record<string, unknown>) {
  return remember(rpcKey(name, args), RACING, async () => {
    const { data, error } = await supabase.rpc(name, args);
    if (error) throw error;
    return data ?? null;
  });
}

/** Overview rows. Racing sections come from published race days; racing notes from site records. */
async function loadRacingSection(kind: Kind, offset: number, limit: number) {
  if (kind === 'notes') {
    const { data, error } = await supabase
      .from('site_racing_records')
      .select('id,payload')
      .eq('kind', 'notes')
      .eq('publication_status', 'published')
      .lte('published_at', new Date().toISOString())
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true })
      .limit(offset + limit);
    if (error) throw error;
    return (data ?? [])
      .slice(offset)
      .map((row) => publicRecord(row, 'notes'))
      .filter(Boolean);
  }
  const { data, error } = await supabase.rpc('racing_section', {
    p_kind: kind,
    p_offset: offset,
    p_limit: limit,
  });
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

export async function racingSection(kind: Kind, offset: number, limit: number) {
  return remember(`racing-section:${kind}:${offset}:${limit}`, RACING, () => loadRacingSection(kind, offset, limit));
}

async function racingOverviewFromSections() {
  const sections = await Promise.all(
    kinds.map(async (kind) => [kind, await racingSection(kind, 0, 30)] as const),
  );
  return { sections: Object.fromEntries(sections), fetchedAt: new Date().toISOString() };
}

let overviewInflight: Promise<Record<string, unknown>> | null = null;

async function racingOverviewBody() {
  if (overviewInflight) return overviewInflight;
  const work = (async () => {
    try {
      const body = await loadRacingOverviewFast();
      return { ...body, ppFiles: PP_FILES_EMPTY };
    } catch {
      const body = await racingOverviewFromSections();
      return { ...body, ppFiles: PP_FILES_EMPTY };
    }
  })().finally(() => {
    if (overviewInflight === work) overviewInflight = null;
  });
  overviewInflight = work;
  return work;
}

/** Fill the dashboard racing overview after boot so the first visitor is not the cold path. */
export function startRacingOverviewWarm() {
  if (process.env.NODE_ENV === 'test') return false;
  const run = () => {
    void import('../lib/bootQueue.js').then(({ enqueueWarmJob }) =>
      enqueueWarmJob('racing-overview', () => remember('racing-overview', OVERVIEW, racingOverviewBody).then(() => undefined)),
    ).catch(() => undefined);
  };
  const first = setTimeout(run, 1_500);
  first.unref?.();
  const timer = setInterval(run, 45_000);
  timer.unref?.();
  return true;
}

router.get('/racing-overview', async (_req, res) => {
  const started = Date.now();
  try {
    const body = await remember('racing-overview', OVERVIEW, racingOverviewBody);
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.set('Server-Timing', `racing-overview;dur=${Date.now() - started}`);
    res.json(body);
  } catch {
    res
      .status(503)
      .json({ error: 'Racing data is unavailable. Please try again later.' });
  }
});

// ----- Linked racing pages (published race days only; no sign-in needed) -----
const unavailable = (res: Response) =>
  res.status(503).json({ error: 'Racing data is unavailable. Please try again later.' });
const notFound = (res: Response, what: string) =>
  res.status(404).json({ error: `That ${what} isn't published on Stayblz.` });
const isDay = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value + 'T00:00:00Z'));
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function rpc(res: Response, name: string, args: Record<string, unknown>, what?: string) {
  let data;
  try {
    data = await loadRpc(name, args);
  } catch {
    unavailable(res);
    return undefined;
  }
  if (what && !data) {
    notFound(res, what);
    return undefined;
  }
  return data;
}

router.get('/racing/calendar', async (req, res) => {
  const range = dateRange(req.query.from, req.query.to, 42, 400);
  if (!range) return res.status(400).json({ error: 'Choose a valid date range.' });
  const data = await rpc(res, 'racing_calendar', { p_from: range.from, p_to: range.to });
  if (data !== undefined) res.json({ days: data ?? [], ...range });
});
export async function racingDaysBody(date: string) {
  const data = await rpcData('racing_days_on', { p_date: date });
  return { date, days: (Array.isArray(data) ? data : []).map(decorateDay) };
}
router.get('/racing/days', async (req, res) => {
  const date = req.query.date ?? new Date().toISOString().slice(0, 10);
  if (!isDay(date)) return res.status(400).json({ error: 'Choose a valid date.' });
  try {
    const body = await remember(`racing-days:${date}`, { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 8_000 }, () => racingDaysBody(String(date)));
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=300');
    res.json(body);
  } catch {
    res.status(503).json({ error: 'Racing days are unavailable right now.' });
  }
});

// ----- Entries & results for one date (also read by the Shopify store: lib/site.ts STORE_PATHS) -----
type Json = Record<string, any>;
const ref = (p: Json | null | undefined) => (p ? { id: p.id, name: p.name } : null);
// Card order: runners first, then non-runners; by draw, then program number ("1", "1A", "2", "10").
const cardOrder = (a: Json, b: Json) =>
  Number(a.scratched) - Number(b.scratched) ||
  (a.post ?? 99) - (b.post ?? 99) ||
  String(a.program).localeCompare(String(b.program), 'en', { numeric: true });

/**
 * One race of a published card: the entries always; results only once the race is official. `date` is the meeting's
 * local date and `zone` its track's IANA time zone (null when unknown), for `postTimeUtc` (lib/raceTime.ts).
 */
function publicRace(race: Json, date: unknown, zone: string | null) {
  const runners: Json[] = Array.isArray(race.runners) ? race.runners : [];
  const official = race.status === 'official';
  const money = presentRaceMoney(race);
  return {
    id: race.id,
    number: race.number,
    postTime: race.postTime,
    // The same post time as an exact moment (ISO 8601 UTC), or null when the track's time zone or the time is unknown.
    postTimeUtc: zone ? postTimeUtc(date, race.postTime, zone) : null,
    name: race.name,
    type: race.type,
    grade: race.grade,
    breed: race.breed,
    distance: race.distance,
    distanceValue: race.distanceValue,
    distanceUnit: race.distanceUnit,
    surface: race.surface,
    condition: race.condition,
    purse: money.purse,
    currency: race.currency,
    purseCurrency: money.purseCurrency,
    purseFormatted: money.purseFormatted,
    claimingPrice: money.claimingPrice,
    claimingPriceMin: money.claimingPriceMin,
    claimingPriceMax: money.claimingPriceMax,
    conditions: race.conditions,
    sexRestriction: sexRestrictionOf(race),
    status: race.status,
    runnerCount: race.runnerCount,
    entries: [...runners].sort(cardOrder).map((r) => ({
      id: r.id,
      program: r.program,
      post: r.post,
      horse: r.horse ?? null,
      jockey: ref(r.jockey),
      trainer: ref(r.trainer),
      owner: ref(r.owner),
      weight: r.weight,
      medication: r.medication,
      equipment: r.equipment,
      morningLine: r.morningLine,
      scratched: r.scratched,
      scratchReason: r.scratchReason,
      claimingPrice: moneyAmount(r.claimingPrice),
    })),
    // racing_race_json already withholds finishing order, odds, time and payouts until a race is official.
    results: official
      ? {
          winningTime: race.winningTime,
          footnotes: race.footnotes,
          payouts: Array.isArray(race.payouts) ? race.payouts : [],
          finishers: runners
            .filter((r) => typeof r.finish === 'number')
            .sort((a, b) => a.finish - b.finish)
            .map((r) => ({
              position: r.finish,
              entryId: r.id,
              program: r.program,
              horse: r.horse ? { id: r.horse.id, name: r.horse.name } : null,
              lengths: r.lengths,
              odds: r.odds,
              earnings: r.earnings,
              comment: r.comment,
              claimingPrice: moneyAmount(r.claimingPrice),
            })),
        }
      : null,
  };
}

/** A published race day (racing_day_json) as a meeting. */
const publicMeeting = (day: Json) => {
  const zone = trackTimeZone(day.track?.country);
  return {
    id: day.id,
    date: day.date,
    track: day.track,
    source: day.source ?? '',
    notes: day.notes ?? '',
    races: (Array.isArray(day.races) ? day.races : []).map((race: Json) => publicRace(race, day.date, zone)),
  };
};

// ----- FormFav US/Canada racing beside the meetings (docs/public-racing.md → "FormFav") -----
// Off unless FORMFAV_PUBLIC_MEETINGS=on: FormFav's Free/Pro/Premium plans are personal, non-commercial.
const formFavPublic = () => process.env.FORMFAV_PUBLIC_MEETINGS?.trim().toLowerCase() === 'on';
type FormFavStatus = 'ok' | 'building' | 'unavailable' | 'disabled';
const byNumber = (a: { number: number | null }, b: { number: number | null }) => (a.number ?? 999) - (b.number ?? 999);
const trackOrder = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** One indexed FormFav race: entries in program order; results (finishers by position) only once it's final. */
function formFavRace(r: Race) {
  const final = r.status === 'final' && !r.abandoned;
  return {
    number: r.number,
    name: r.name,
    raceClass: r.raceClass ?? null,
    distance: r.distance ?? null,
    startTime: r.startTime,
    postTimeUtc: instantUtc(r.startTime),
    status: r.status,
    abandoned: r.abandoned,
    runnerCount: r.runners.filter((x) => !x.scratched).length,
    sexRestriction: r.sexRestriction ?? sexRestrictionOf(r),
    ...presentRaceMoney(r),
    entries: [...r.runners]
      .sort((a, b) => byNumber(a, b) || a.name.localeCompare(b.name))
      .map((x) => ({
        number: x.number,
        horse: x.name,
        jockey: x.jockey,
        trainer: x.trainer,
        scratched: x.scratched,
        claimingPrice: moneyAmount(x.claimingPrice),
      })),
    results: final
      ? r.runners
          .filter((x) => !x.scratched && x.position !== null)
          .sort((a, b) => a.position! - b.position!)
          .map((x) => ({
            position: x.position,
            number: x.number,
            horse: x.name,
            jockey: x.jockey,
            trainer: x.trainer,
            claimingPrice: moneyAmount(x.claimingPrice),
          }))
      : null,
  };
}

/**
 * The `formfav` block for one date, from the background A–Z index only (lib/formFavIndex.ts): no FormFav call and no
 * refresh per request. Never throws: anything going wrong reads as "unavailable", and the meetings are unaffected.
 */
function formFavBlock(date: string) {
  const answer = (status: FormFavStatus, extra: { updatedAt?: string | null; coverage?: { from: string; to: string } | null } = {}, meetings: unknown[] = []) => ({
    status,
    updatedAt: extra.updatedAt ?? null,
    dateBasis: 'America/New_York',
    coverage: extra.coverage ?? null,
    meetings,
  });
  if (!formFavPublic()) return answer('disabled');
  try {
    // No key, or the index switched off: it will never fill, so it isn't "building".
    if (!formFavKey() || process.env.FORMFAV_INDEX?.trim().toLowerCase() === 'off') return answer('unavailable');
    const status = indexStatus();
    const extra = { updatedAt: status.updatedAt, coverage: status.coverage };
    if (status.building) return answer('building', extra);
    const held = indexedMeetings(date);
    // Nothing held for a day inside the window after a refresh with failures: FormFav didn't answer, not "no racing".
    const inWindow = date >= status.coverage.from && date <= status.coverage.to;
    if (!held && inWindow && (status.lastRun?.failed ?? 0) > 0) return answer('unavailable', extra);
    const meetings = (held ?? [])
      .sort((a, b) => trackOrder.compare(a.track ?? a.slug, b.track ?? b.slug) || a.code.localeCompare(b.code))
      .map((m: Meeting & { code: string }) => ({
        source: 'formfav',
        track: m.track,
        slug: m.slug,
        country: m.country,
        code: m.code,
        date,
        races: [...m.races].sort(byNumber).map(formFavRace),
      }));
    const body = answer('ok', extra, meetings);
    return status.saved ? { ...body, saved: true, stale: true, savedAt: status.savedAt } : body;
  } catch {
    return answer('unavailable');
  }
}

function decorateRunner(runner: Json): Json {
  return { ...runner, claimingPrice: moneyAmount(runner.claimingPrice) };
}
function decorateRace(race: Json): Json {
  if (!race || typeof race !== 'object') return race;
  const next: Json = { ...race, ...presentRaceMoney(race), sexRestriction: sexRestrictionOf(race) };
  if (Array.isArray(race.runners)) next.runners = race.runners.map(decorateRunner);
  if (Array.isArray(race.entries)) next.entries = race.entries.map(decorateRunner);
  return next;
}
function decorateDay(day: Json): Json {
  if (!day || typeof day !== 'object') return day;
  const next: Json = { ...day };
  if (Array.isArray(day.races) && day.races.some((race: Json) => race && typeof race === 'object' && 'id' in race))
    next.races = day.races.map(decorateRace);
  if (Array.isArray(day.raceList)) next.raceList = day.raceList.map(decorateRace);
  return next;
}
function decorateStarts(body: Json): Json {
  if (!body || typeof body !== 'object') return body;
  const horse = body.horse && typeof body.horse === 'object' ? { ...body.horse } : body.horse;
  const history = Array.isArray(body.history) ? body.history : [];
  if (horse && horse.breed === 'thoroughbred' && history.some((row: Json) => row && row.breed === 'quarter_horse')) {
    horse.breed = 'quarter_horse';
  }
  if (horse && typeof horse === 'object') {
    const foalYear = typeof horse.foaled === 'number' ? horse.foaled : null;
    horse.foalYear = foalYear;
    horse.age = racingAge(foalYear);
    horse.about = null;
    const latest = Array.isArray(body.starts) ? body.starts.find((start: Json) => start?.trainer?.name) : null;
    horse.trainer = latest?.trainer?.name ?? horse.trainer ?? null;
  }
  const stats = body.stats && typeof body.stats === 'object' ? { ...body.stats } : body.stats;
  if (stats && typeof stats === 'object' && horse) {
    const rates = ratesFromRecord(stats.starts, stats.wins, stats.places, stats.shows);
    stats.winRate = rates.winRate;
    stats.inTheMoneyPct = rates.inTheMoneyPct;
  }
  const workouts = Array.isArray(body.workouts) ? body.workouts.map((row: Json) => stripWorkoutNotes(row && typeof row === 'object' ? row : {})) : body.workouts;
  const historyRows = history.map((row: Json) =>
    row && typeof row === 'object'
      ? { ...row, raceName: row.name ?? row.raceName ?? null, raceNumber: row.race ?? row.raceNumber ?? null, earnings: row.earnings ?? null }
      : row,
  );
  if (!Array.isArray(body.starts)) return { ...body, horse, stats, workouts, history: historyRows };
  return {
    ...body,
    horse,
    stats,
    workouts,
    history: historyRows,
    starts: body.starts.map((start: Json) => ({
      ...start,
      raceNumber: start.race ?? start.raceNumber ?? null,
      earnings: start.earnings ?? null,
      ...presentRaceMoney({
        purse: start.purse,
        currency: start.currency,
        purseCurrency: start.purseCurrency,
        claimingPrice: start.claimingPrice,
        claimingPriceMin: start.claimingPriceMin,
        claimingPriceMax: start.claimingPriceMax,
      }),
    })),
  };
}

async function rpcData(name: string, args: Record<string, unknown>) {
  return loadRpc(name, args);
}
const meetingsLimit = authLimit('racing-meetings', 300, 60_000);

/**
 * GET /racing/meetings?date=YYYY-MM-DD — every published meeting on that date (default: today, UTC), each with its
 * races, entries and (for official races) results. Same visibility as the racing pages: racing_days_on only lists
 * published days, and racing_day(id, false) refuses anything else. `formfav` beside them: that New York day's
 * FormFav US/Canada racing from the index (status "disabled" unless FORMFAV_PUBLIC_MEETINGS=on).
 */
router.get(
  '/racing/meetings',
  meetingsLimit,
  asyncRoute(async (req, res) => {
    const date = req.query.date ?? new Date().toISOString().slice(0, 10);
    if (!isDay(date)) return res.status(400).json({ error: 'Choose a valid date.' });
    let packed: { meetings: Json[]; fetchedAt: string };
    try {
      packed = await remember(`racing-meetings:${date}`, RACING, async () => {
        const days = (await rpcData('racing_days_on', { p_date: date })) ?? [];
        const cards = await Promise.all(
          (Array.isArray(days) ? days : [])
            .filter((d: Json) => typeof d?.id === 'string' && uuidPattern.test(d.id))
            .map((d: Json) => rpcData('racing_day', { p_id: d.id, p_admin: false })),
        );
        // A day unpublished between the two reads comes back null and is left out.
        const meetings = cards.filter((c): c is Json => !!c && typeof c === 'object').map(publicMeeting);
        return { meetings, fetchedAt: new Date().toISOString() };
      });
    } catch {
      return unavailable(res);
    }
    res.json({ date, meetings: packed.meetings, fetchedAt: packed.fetchedAt, formfav: formFavBlock(String(date)) });
  }),
);
for (const [path, fn, what] of [
  ['/racing/days/:id', 'racing_day', 'race day'],
  ['/racing/races/:id', 'racing_race', 'race'],
  ['/racing/horses/:id', 'racing_horse', 'horse'],
  ['/racing/people/:id', 'racing_person', 'person'],
] as const)
  router.get(path, async (req, res) => {
    const id = String(req.params.id);
    if (!uuidPattern.test(id)) return notFound(res, what);
    let data;
    try {
      data = await Promise.race([
        loadRpc(fn, fn === 'racing_day' ? { p_id: id, p_admin: false } : { p_id: id }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('racing_timeout')), 8000)),
      ]);
    } catch {
      if (fn === 'racing_horse') return res.json({ horse: null, workouts: [], pending: true });
      return unavailable(res);
    }
    if (what && !data) return notFound(res, what);
    if (data !== undefined) {
      if (fn === 'racing_day') res.json({ day: decorateDay(data as Json) });
      else if (fn === 'racing_race') res.json({ ...(data as Json), race: decorateRace((data as Json).race) });
      else if (fn === 'racing_horse' || fn === 'racing_person') res.json(decorateStarts(data as Json));
      else res.json(data);
    }
  });
router.get('/racing/search', async (req, res) => {
  const started = Date.now();
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
  try {
    const data = await remember(`racing-search:${q.toLowerCase()}`, { ttlMs: 5 * 60_000, staleMs: 15 * 60_000, timeoutMs: 8_000, keepLast: true }, async () => {
      return withDatabaseDeadline(7_000, async () => {
        const catalogWait = featureOn('auctionArchive') && q.length >= 2
          ? searchCatalog(q).then((catalog) => catalog, () => null)
          : null;
        const found = await loadRpc('racing_search', { p_query: q });
        const body: Record<string, unknown> =
          found && typeof found === 'object' ? { ...(found as Record<string, unknown>) } : { horses: [], people: [], tracks: [] };
        const horses = Array.isArray(body.horses) ? body.horses : [];
        body.horses = await fillRacingHorsePedigree(horses as { id?: unknown }[]);
        if (catalogWait && horses.length < 2) {
          const catalog = await catalogWait;
          if (!catalog) {
            // Catalog enrichment is optional. A catalog timeout must not fail the racing search.
            body.catalog = [];
            body.suggestions = [];
            body.partial = true;
          } else {
            body.catalog = catalog.results;
            body.suggestions = horses.length === 0 && catalog.results.length === 0 ? catalog.suggestions : [];
          }
        }
        return body;
      });
    });
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.set('Server-Timing', `racing-search;dur=${Date.now() - started}`);
    res.json(data);
  } catch {
    res.json({ horses: [], people: [], tracks: [], catalog: [], suggestions: [], partial: true });
  }
});
router.get('/racing/leaders', async (req, res) => {
  const role = String(req.query.role ?? 'jockey');
  const year = req.query.year === undefined || req.query.year === '' ? null : Number(req.query.year);
  const breed = req.query.breed === undefined || req.query.breed === '' ? null : String(req.query.breed);
  if (
    !['jockey', 'trainer', 'owner', 'horse'].includes(role) ||
    (year !== null && (!Number.isInteger(year) || year < 1980 || year > 2100)) ||
    (breed !== null && !BREEDS.includes(breed as (typeof BREEDS)[number]))
  )
    return res.status(400).json({ error: "Those filters aren't valid." });
  const data = await rpc(res, 'racing_leaders', { p_role: role, p_year: year, p_breed: breed, p_limit: 50 });
  if (data !== undefined) {
    res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    res.json({ role, year, breed, leaders: data ?? [] });
  }
});
router.get('/racing/stakes', async (req, res) => {
  const range = dateRange(req.query.from, req.query.to, 120, 400);
  if (!range) return res.status(400).json({ error: 'Choose a valid date range.' });
  const data = await rpc(res, 'racing_stakes', { p_from: range.from, p_to: range.to });
  if (data !== undefined) {
    const races = Array.isArray(data) ? data.map((race) => (race && typeof race === 'object' ? withSexRestriction(race as Json) : race)) : [];
    res.json({ races, ...range });
  }
});
router.get('/racing/workouts', async (req, res) => {
  const range = dateRange(
    req.query.from ?? new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10),
    req.query.to ?? new Date().toISOString().slice(0, 10),
    7,
    100,
  );
  const track =
    typeof req.query.track === 'string' && req.query.track ? req.query.track.toUpperCase() : null;
  if (!range || (track && !/^[A-Z0-9]{2,6}$/.test(track)))
    return res.status(400).json({
      error: 'Choose a valid date range. Use dates as YYYY-MM-DD, keep To on or after From, and stay within 100 days. Track codes are 2 to 6 letters or digits.',
      code: 'invalid_date_range',
      maxDays: 100,
    });
  try {
    const data = await Promise.race([
      loadRpc('racing_workouts_list', {
        p_from: range.from,
        p_to: range.to,
        p_track: track,
        p_admin: false,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('workout_timeout')), 8000)),
    ]);
    const workouts = Array.isArray(data) ? data.map((row) => stripWorkoutNotes(row && typeof row === 'object' ? row as Record<string, unknown> : {})) : [];
    res.json({ workouts, pending: false, ...range, track });
  } catch {
    res.json({ workouts: [], pending: true, ...range, track });
  }
});

export default router;
