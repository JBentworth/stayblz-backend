import { Router, type Response } from 'express';
import { BREEDS, dateRange } from '../lib/racingInput';
import { supabase } from '../lib/supabase';
import { asyncRoute } from '../middleware/asyncRoute';
import { authLimit } from '../middleware/authLimits';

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
      record[field] = value.trim().slice(0, field === 'body' ? 5000 : 500);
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

/** Overview rows. Racing sections come from published race days; racing notes from site records. */
export async function racingSection(kind: Kind, offset: number, limit: number) {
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

router.get('/racing-overview', async (_req, res) => {
  try {
    const now = new Date().toISOString();
    const sections = await Promise.all(
      kinds.map(async (kind) => [kind, await racingSection(kind, 0, 30)] as const),
    );
    res.json({ sections: Object.fromEntries(sections), fetchedAt: now });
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
  let result;
  try {
    result = await supabase.rpc(name, args);
  } catch {
    unavailable(res);
    return undefined;
  }
  const { data, error } = result;
  if (error) {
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
router.get('/racing/days', async (req, res) => {
  const date = req.query.date ?? new Date().toISOString().slice(0, 10);
  if (!isDay(date)) return res.status(400).json({ error: 'Choose a valid date.' });
  const data = await rpc(res, 'racing_days_on', { p_date: date });
  if (data !== undefined) res.json({ date, days: data ?? [] });
});

// ----- Entries & results for one date (also read by the Shopify store: lib/site.ts STORE_PATHS) -----
type Json = Record<string, any>;
const ref = (p: Json | null | undefined) => (p ? { id: p.id, name: p.name } : null);
// Card order: runners first, then non-runners; by draw, then program number ("1", "1A", "2", "10").
const cardOrder = (a: Json, b: Json) =>
  Number(a.scratched) - Number(b.scratched) ||
  (a.post ?? 99) - (b.post ?? 99) ||
  String(a.program).localeCompare(String(b.program), 'en', { numeric: true });

/** One race of a published card: the entries always; results only once the race is official. */
function publicRace(race: Json) {
  const runners: Json[] = Array.isArray(race.runners) ? race.runners : [];
  const official = race.status === 'official';
  return {
    id: race.id,
    number: race.number,
    postTime: race.postTime,
    name: race.name,
    type: race.type,
    grade: race.grade,
    breed: race.breed,
    distance: race.distance,
    distanceValue: race.distanceValue,
    distanceUnit: race.distanceUnit,
    surface: race.surface,
    condition: race.condition,
    purse: race.purse,
    currency: race.currency,
    conditions: race.conditions,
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
            })),
        }
      : null,
  };
}

/** A published race day (racing_day_json) as a meeting. */
const publicMeeting = (day: Json) => ({
  id: day.id,
  date: day.date,
  track: day.track,
  source: day.source ?? '',
  notes: day.notes ?? '',
  races: (Array.isArray(day.races) ? day.races : []).map(publicRace),
});

async function rpcData(name: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw error;
  return data;
}
const meetingsLimit = authLimit('racing-meetings', 300, 60_000);

/**
 * GET /racing/meetings?date=YYYY-MM-DD — every published meeting on that date (default: today, UTC), each with its
 * races, entries and (for official races) results. Same visibility as the racing pages: racing_days_on only lists
 * published days, and racing_day(id, false) refuses anything else.
 */
router.get(
  '/racing/meetings',
  meetingsLimit,
  asyncRoute(async (req, res) => {
    const date = req.query.date ?? new Date().toISOString().slice(0, 10);
    if (!isDay(date)) return res.status(400).json({ error: 'Choose a valid date.' });
    let meetings: Json[];
    try {
      const days = (await rpcData('racing_days_on', { p_date: date })) ?? [];
      const cards = await Promise.all(
        (Array.isArray(days) ? days : [])
          .filter((d: Json) => typeof d?.id === 'string' && uuidPattern.test(d.id))
          .map((d: Json) => rpcData('racing_day', { p_id: d.id, p_admin: false })),
      );
      // A day unpublished between the two reads comes back null and is left out.
      meetings = cards.filter((c): c is Json => !!c && typeof c === 'object').map(publicMeeting);
    } catch {
      return unavailable(res);
    }
    res.json({ date, meetings, fetchedAt: new Date().toISOString() });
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
    const data = await rpc(res, fn, fn === 'racing_day' ? { p_id: id, p_admin: false } : { p_id: id }, what);
    if (data !== undefined) res.json(fn === 'racing_day' ? { day: data } : data);
  });
router.get('/racing/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
  const data = await rpc(res, 'racing_search', { p_query: q });
  if (data !== undefined) res.json(data);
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
  if (data !== undefined) res.json({ role, year, breed, leaders: data ?? [] });
});
router.get('/racing/stakes', async (req, res) => {
  const range = dateRange(req.query.from, req.query.to, 120, 400);
  if (!range) return res.status(400).json({ error: 'Choose a valid date range.' });
  const data = await rpc(res, 'racing_stakes', { p_from: range.from, p_to: range.to });
  if (data !== undefined) res.json({ races: data ?? [], ...range });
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
    return res.status(400).json({ error: 'Choose a valid date range (up to 100 days) and track.' });
  const data = await rpc(res, 'racing_workouts_list', {
    p_from: range.from,
    p_to: range.to,
    p_track: track,
    p_admin: false,
  });
  if (data !== undefined) res.json({ workouts: data ?? [], ...range, track });
});

export default router;
