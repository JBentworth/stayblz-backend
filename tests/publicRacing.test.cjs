const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SECRET_KEY = 'test-only-placeholder';
const { app } = require('../dist/app');
const { supabase } = require('../dist/lib/supabase');
let server, origin;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  // As in security.test.cjs: fetch reuses idle connections, and the meetings tests below spend ~13 s building their
  // database first. With Node's 5 s default the server closes the idle connection just as the next request reuses it
  // (ECONNRESET, seen on Windows). Keep idle connections open for the whole file; after() closes them.
  server.keepAliveTimeout = 120_000;
  await new Promise((resolve) => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
after(() => new Promise((resolve) => server.close(resolve)));

test('public overview builds racing sections from published race days and projects notes safely', async () => {
  const originalFrom = supabase.from;
  const originalRpc = supabase.rpc;
  const queries = [];
  const rpcCalls = [];
  supabase.rpc = async (name, args) => {
    rpcCalls.push([name, args]);
    assert.equal(name, 'racing_section');
    return {
      data: args.p_kind === 'racecards' ? [{ id: 'r1', name: 'Race 1', track: 'Test Park', runners: 3 }] : [],
      error: null,
    };
  };
  supabase.from = (table) => {
    assert.equal(table, 'site_racing_records');
    const query = { filters: [], orders: [] };
    queries.push(query);
    const builder = {
      select(value) {
        assert.equal(value, 'id,payload');
        return this;
      },
      eq(key, value) {
        query.filters.push([key, value]);
        return this;
      },
      lte(key, value) {
        query.before = [key, value];
        return this;
      },
      order(key, options) {
        query.orders.push([key, options]);
        return this;
      },
      limit(count) {
        query.limit = count;
        return Promise.resolve({
          data: [
            {
              id: 'n1',
              payload: { name: 'Track note', category: 'News', summary: 'Short', body: 'Long', owner_email: 'private@example.test' },
            },
            { id: 'bad', payload: { name: 'Missing fields' } },
          ],
          error: null,
        });
      },
    };
    return builder;
  };
  try {
    const response = await fetch(origin + '/api/public/racing-overview');
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(Object.keys(data.sections).length, 8);
    assert.deepEqual(data.sections.racecards, [{ id: 'r1', name: 'Race 1', track: 'Test Park', runners: 3 }]);
    assert.deepEqual(data.sections.notes, [{ id: 'n1', name: 'Track note', category: 'News', summary: 'Short', body: 'Long' }]);
    assert.ok(!JSON.stringify(data).includes('private'));
    assert.deepEqual(
      rpcCalls.map(([, args]) => args.p_kind).sort(),
      ['horses', 'jockeys', 'racecards', 'results', 'stakes', 'trainers', 'workouts'],
    );
    assert.ok(rpcCalls.every(([, args]) => args.p_offset === 0 && args.p_limit === 30));
    assert.equal(queries.length, 1, 'only racing notes still come from site records');
    assert.ok(queries[0].filters.some(([k, v]) => k === 'publication_status' && v === 'published'));
    assert.equal(queries[0].before[0], 'published_at');
  } finally {
    supabase.from = originalFrom;
    supabase.rpc = originalRpc;
  }
});

test('missing schema and database failures never fall back to mock racing arrays', async () => {
  const original = supabase.from;
  supabase.from = () => {
    throw new Error('internal database credentials');
  };
  try {
    const response = await fetch(origin + '/api/public/racing-overview');
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: 'Racing data is unavailable. Please try again later.',
    });
    assert.equal((await fetch(origin + '/api/racing/entries')).status, 401);
    assert.equal((await fetch(origin + '/api/inventory')).status, 401);
  } finally {
    supabase.from = original;
  }
});

/* ---------------------------------------------- GET /api/public/racing/meetings */
// Runs the real racing SQL (racing_days_on + racing_day) against an in-memory database (tests/support/pgrest.cjs).
// Every name below is fictional and exists only in this test database.
describe('entries & results: GET /api/public/racing/meetings', () => {
  const { installDatabase } = require('./support/pgrest.cjs');
  const DAY = '2099-06-01';
  let database, db;
  const meetings = async (query) => {
    const res = await fetch(origin + '/api/public/racing/meetings' + query);
    return { status: res.status, data: await res.json() };
  };
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];

  before(async () => {
    database = await installDatabase(supabase);
    db = database.db;
    const track = (code, name, country) =>
      one('insert into racing_tracks(code,name,country) values($1,$2,$3) returning id', [code, name, country]);
    const day = (trackId, date, status, publishedAt, source = '') =>
      one('insert into racing_days(track_id,race_date,status,published_at,source) values($1,$2,$3,$4,$5) returning id',
        [trackId, date, status, publishedAt, source]);
    const race = (dayId, number, fields = {}) =>
      one(`insert into racing_races(day_id,race_number,post_time,name,race_type,distance_value,distance_unit,surface,
             purse,currency,status,winning_time,payouts,footnotes)
           values($1,$2,$3,$4,'handicap',7,'furlongs','turf',5000,'GBP',$5,$6,$7,$8) returning id`,
        [dayId, number, fields.postTime ?? '13:40', fields.name ?? `Fixture Race ${number}`, fields.status ?? 'scheduled',
         fields.winningTime ?? '', JSON.stringify(fields.payouts ?? []), fields.footnotes ?? '']);
    const horse = (name) => one("insert into racing_horses(name,country,sire,dam) values($1,'GB','Fixture Sire','Fixture Dam') returning id", [name]);
    const person = (name, kind) => one('insert into racing_people(name,kind) values($1,$2) returning id', [name, kind]);
    const runner = (raceId, program, post, horseId, extra = {}) =>
      db.query(`insert into racing_runners(race_id,program_number,post_position,horse_id,jockey_id,trainer_id,owner_id,weight,
                  scratched,scratch_reason,finish_position,beaten_lengths,final_odds,earnings,comment)
                values($1,$2,$3,$4,$5,$6,$7,130,$8,$9,$10,$11,$12,$13,$14)`,
        [raceId, program, post, horseId, extra.jockey ?? null, extra.trainer ?? null, extra.owner ?? null,
         !!extra.scratched, extra.scratchReason ?? '', extra.finish ?? null, extra.lengths ?? null, extra.odds ?? null,
         extra.earnings ?? null, extra.comment ?? '']);

    const jockey = (await person('Jo Fixture', 'jockey')).id;
    const trainer = (await person('Tam Fixture', 'trainer')).id;
    const owner = (await person('Fixture Partners', 'owner')).id;
    const h = {};
    for (const name of ['Alpha One', 'Alpha Two', 'Alpha Three', 'Alpha Four', 'Alpha Five', 'Beta One', 'Hidden Draft', 'Hidden Future', 'Other Day'])
      h[name] = (await horse(name)).id;
    const past = '2026-01-01T00:00:00Z';

    // Alpha Park (published, from the feed): an official race, a scheduled race with results typed but not official, a cancelled race.
    const alpha = await day((await track('ALP', 'Alpha Park', 'GB')).id, DAY, 'published', past, 'theracingapi');
    const r1 = (await race(alpha.id, 1, { status: 'official', winningTime: '1:26.40', footnotes: 'Fixture footnote',
      payouts: [{ pool: 'Win', combination: '2', amount: 4.5 }] })).id;
    await runner(r1, '1', 1, h['Alpha One'], { jockey, trainer, owner, finish: 2, lengths: 1.5, odds: 5, earnings: 1000, comment: 'kept on' });
    await runner(r1, '2', 2, h['Alpha Two'], { jockey, trainer, owner, finish: 1, lengths: 0, odds: 3.5, earnings: 3100 });
    await runner(r1, '3', 3, h['Alpha Three'], { scratched: true, scratchReason: 'vet' });
    const r2 = (await race(alpha.id, 2, { postTime: '14:10', winningTime: '1:30.00', payouts: [{ pool: 'Win', combination: '10', amount: 9 }] })).id;
    await runner(r2, '10', 2, h['Alpha Four'], { jockey, finish: 1, odds: 2 });
    await runner(r2, '2', 1, h['Alpha Five'], { jockey, finish: 2, odds: 4 });
    await race(alpha.id, 3, { postTime: '14:45', status: 'cancelled' });

    // Beta Downs (published, entered by hand): one scheduled race.
    const beta = await day((await track('BET', 'Beta Downs', 'IE')).id, DAY, 'published', past);
    await runner((await race(beta.id, 1, { postTime: '12:30' })).id, '1', 1, h['Beta One'], { trainer });

    // Never shown: a draft, a day published for later, and another date.
    const draft = await day((await track('CED', 'Cedar Vale', 'GB')).id, DAY, 'draft', null);
    await runner((await race(draft.id, 1)).id, '1', 1, h['Hidden Draft']);
    const later = await day((await track('DEL', 'Delta Heath', 'GB')).id, DAY, 'published', '2099-01-01T00:00:00Z');
    await runner((await race(later.id, 1)).id, '1', 1, h['Hidden Future']);
    const other = await day((await track('EPS', 'Echo Sands', 'FR')).id, '2099-06-02', 'published', past);
    await runner((await race(other.id, 1)).id, '1', 1, h['Other Day']);
  });
  after(() => database.close());

  test('lists every published meeting on the date, in track order, with nothing unpublished', async () => {
    const { status, data } = await meetings('?date=' + DAY);
    assert.equal(status, 200);
    assert.equal(data.date, DAY);
    assert.ok(Number.isFinite(Date.parse(data.fetchedAt)));
    assert.deepEqual(data.meetings.map((m) => m.track.name), ['Alpha Park', 'Beta Downs']);
    const [alpha, beta] = data.meetings;
    assert.deepEqual(Object.keys(alpha).sort(), ['date', 'id', 'notes', 'races', 'source', 'track']);
    assert.equal(alpha.date, DAY);
    assert.deepEqual(alpha.track, { id: alpha.track.id, code: 'ALP', name: 'Alpha Park', country: 'GB', region: '', breed: 'thoroughbred' });
    assert.equal(alpha.source, 'theracingapi');
    assert.equal(beta.source, '');
    const text = JSON.stringify(data);
    for (const hidden of ['Cedar Vale', 'Hidden Draft', 'Delta Heath', 'Hidden Future', 'Echo Sands', 'Other Day'])
      assert.ok(!text.includes(hidden), `${hidden} must not be listed`);
    assert.ok(!text.includes('publishedAt'), 'publishing details stay internal');
  });

  test('each meeting carries its races, and each race its entries in card order', async () => {
    const { data } = await meetings('?date=' + DAY);
    const [alpha, beta] = data.meetings;
    assert.deepEqual(alpha.races.map((r) => [r.number, r.postTime, r.status]), [[1, '13:40', 'official'], [2, '14:10', 'scheduled'], [3, '14:45', 'cancelled']]);
    const r1 = alpha.races[0];
    assert.equal(r1.name, 'Fixture Race 1');
    assert.equal(r1.distance, '7 f');
    assert.equal(r1.surface, 'turf');
    assert.equal(r1.purse, 5000);
    assert.equal(r1.currency, 'GBP');
    assert.equal(r1.runnerCount, 2, 'non-runners are not counted');
    // Runners by draw, the non-runner last.
    assert.deepEqual(r1.entries.map((e) => [e.program, e.horse.name, e.scratched]), [['1', 'Alpha One', false], ['2', 'Alpha Two', false], ['3', 'Alpha Three', true]]);
    const first = r1.entries[0];
    assert.deepEqual(Object.keys(first).sort(),
      ['equipment', 'horse', 'id', 'jockey', 'medication', 'morningLine', 'owner', 'post', 'program', 'scratchReason', 'scratched', 'trainer', 'weight']);
    assert.deepEqual(first.jockey, { id: first.jockey.id, name: 'Jo Fixture' });
    assert.deepEqual(first.trainer, { id: first.trainer.id, name: 'Tam Fixture' });
    assert.deepEqual(first.owner, { id: first.owner.id, name: 'Fixture Partners' });
    assert.equal(first.horse.sire, 'Fixture Sire');
    assert.equal(first.weight, 130);
    assert.equal(r1.entries[2].scratchReason, 'vet');
    assert.equal(r1.entries[2].jockey, null);
    // Program numbers sort as numbers ("2" before "10") within the draw order.
    assert.deepEqual(alpha.races[1].entries.map((e) => e.program), ['2', '10']);
    assert.deepEqual(alpha.races[2].entries, []);
    assert.deepEqual(beta.races.map((r) => r.entries.map((e) => e.horse.name)), [['Beta One']]);
  });

  test('an official race has its results: finishing order, odds, time and payouts', async () => {
    const { data } = await meetings('?date=' + DAY);
    const r1 = data.meetings[0].races[0];
    assert.equal(r1.results.winningTime, '1:26.40');
    assert.equal(r1.results.footnotes, 'Fixture footnote');
    assert.deepEqual(r1.results.payouts, [{ pool: 'Win', combination: '2', amount: 4.5 }]);
    assert.deepEqual(r1.results.finishers.map((f) => [f.position, f.program, f.horse.name, f.lengths, f.odds, f.earnings]),
      [[1, '2', 'Alpha Two', 0, 3.5, 3100], [2, '1', 'Alpha One', 1.5, 5, 1000]]);
    assert.equal(r1.results.finishers[1].comment, 'kept on');
    assert.equal(r1.results.finishers[0].entryId, r1.entries[1].id, 'a finisher points at its entry');
    // Results live under `results` only; entries never carry them.
    for (const e of r1.entries) for (const key of ['finish', 'odds', 'lengths', 'earnings']) assert.equal(e[key], undefined);
  });

  test('results stay null until a race is official, even if they were typed in already', async () => {
    const { data } = await meetings('?date=' + DAY);
    const [alpha, beta] = data.meetings;
    const [, scheduled, cancelled] = alpha.races;
    assert.equal(scheduled.results, null);
    assert.equal(cancelled.results, null);
    assert.equal(beta.races[0].results, null);
    const text = JSON.stringify(scheduled);
    for (const leak of ['1:30.00', '"finish"', '"odds"', '"amount"']) assert.ok(!text.includes(leak), `scheduled race must not show ${leak}`);
  });

  test('a date without meetings answers with an empty list', async () => {
    const { status, data } = await meetings('?date=2099-07-01');
    assert.equal(status, 200);
    assert.deepEqual(data.meetings, []);
    assert.equal(data.date, '2099-07-01');
  });

  test('without a date it answers for today (UTC), like /racing/days', async () => {
    const { status, data } = await meetings('');
    assert.equal(status, 200);
    assert.match(data.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Math.abs(Date.parse(data.date + 'T12:00:00Z') - Date.now()) < 36 * 3600e3);
    assert.ok(Array.isArray(data.meetings));
  });

  test('an invalid date is refused with 400', async () => {
    for (const query of ['?date=2099-13-01', '?date=tomorrow', '?date=2099-6-1', '?date=2099-06-01T00:00', '?date=', '?date=2099-06-01&date=2099-06-02', '?date[x]=1']) {
      const { status, data } = await meetings(query);
      assert.equal(status, 400, query);
      assert.deepEqual(data, { error: 'Choose a valid date.' }, query);
    }
  });

  test('a database failure answers 503 without internals', async () => {
    const original = supabase.rpc;
    supabase.rpc = async () => ({ data: null, error: { code: 'XX000', message: 'internal database credentials' } });
    try {
      const { status, data } = await meetings('?date=' + DAY);
      assert.equal(status, 503);
      assert.deepEqual(data, { error: 'Racing data is unavailable. Please try again later.' });
    } finally {
      supabase.rpc = original;
    }
  });
});
