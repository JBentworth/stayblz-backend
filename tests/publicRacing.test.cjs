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
    if (table !== 'site_racing_records') {
      const builder = {
        select() { return this; },
        eq() { return this; },
        lte() { return this; },
        in() { return this; },
        order() { return this; },
        range() { return Promise.resolve({ data: null, error: { message: 'overview fallback' } }); },
        limit() { return Promise.resolve({ data: [], error: null }); },
      };
      return builder;
    }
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
    assert.ok(queries.length >= 1, 'racing notes still come from site records');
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

/* ---------------------------------------------- postTimeUtc (lib/raceTime.ts) */
describe('postTimeUtc: a local post time at a track → the exact moment in UTC', () => {
  const { postTimeUtc, trackTimeZone } = require('../dist/lib/raceTime');
  // Reads an instant back on a zone's clock, to check the moment really is the local time we started from.
  const clock = (iso, zone) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit' }).format(new Date(iso)).replace(', ', ' ');

  test('only countries with one time zone for all their racing have one', () => {
    assert.equal(trackTimeZone('GB'), 'Europe/London');
    assert.equal(trackTimeZone('IE'), 'Europe/Dublin');
    assert.equal(trackTimeZone('FR'), 'Europe/Paris');
    assert.equal(trackTimeZone('HK'), 'Asia/Hong_Kong');
    for (const country of ['US', 'CA', 'AU', 'BR', 'MX', '', 'gb', 'toString', null, undefined, 7])
      assert.equal(trackTimeZone(country), null, String(country));
  });

  test('a GB race in winter: London is on UTC', () => {
    assert.equal(postTimeUtc('2026-12-10', '20:40', 'Europe/London'), '2026-12-10T20:40:00.000Z');
    assert.equal(postTimeUtc('2026-01-15', '13:40', 'Europe/London'), '2026-01-15T13:40:00.000Z');
  });

  test('a GB race in summer: British Summer Time is UTC+1', () => {
    assert.equal(postTimeUtc('2026-06-01', '13:40', 'Europe/London'), '2026-06-01T12:40:00.000Z');
    // Either side of the 2026 changes (clocks forward 29 March, back 25 October).
    assert.equal(postTimeUtc('2026-03-28', '14:00', 'Europe/London'), '2026-03-28T14:00:00.000Z');
    assert.equal(postTimeUtc('2026-03-29', '14:00', 'Europe/London'), '2026-03-29T13:00:00.000Z');
    assert.equal(postTimeUtc('2026-10-24', '14:00', 'Europe/London'), '2026-10-24T13:00:00.000Z');
    assert.equal(postTimeUtc('2026-10-25', '14:00', 'Europe/London'), '2026-10-25T14:00:00.000Z');
  });

  test('a Hong Kong race: UTC+8 all year, no daylight saving', () => {
    assert.equal(postTimeUtc('2026-01-15', '19:15', 'Asia/Hong_Kong'), '2026-01-15T11:15:00.000Z');
    assert.equal(postTimeUtc('2026-07-15', '19:15', 'Asia/Hong_Kong'), '2026-07-15T11:15:00.000Z');
    // Early local post times fall on the previous UTC date.
    assert.equal(postTimeUtc('2026-07-15', '07:30', 'Asia/Hong_Kong'), '2026-07-14T23:30:00.000Z');
  });

  test('Ireland and France follow their own rules', () => {
    assert.equal(postTimeUtc('2026-06-01', '12:30', 'Europe/Dublin'), '2026-06-01T11:30:00.000Z');
    assert.equal(postTimeUtc('2026-06-01', '13:40', 'Europe/Paris'), '2026-06-01T11:40:00.000Z');
    assert.equal(postTimeUtc('2026-12-10', '13:40', 'Europe/Paris'), '2026-12-10T12:40:00.000Z');
  });

  test('every answer is the same local date and time back on the track clock, and reads in Mountain Time', () => {
    for (const [date, time, zone] of [['2026-12-10', '20:40', 'Europe/London'], ['2026-06-01', '13:40', 'Europe/London'],
      ['2026-07-15', '07:30', 'Asia/Hong_Kong'], ['2026-03-29', '02:30', 'Europe/London'], ['2026-06-01', '9:05', 'Europe/Paris']]) {
      const iso = postTimeUtc(date, time, zone);
      assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
      assert.equal(clock(iso, zone), `${date} ${time.padStart(5, '0')}`, `${date} ${time} ${zone}`);
    }
    // What the Entries & Results board does with it: London 13:40 in June is 06:40 in Utah (MDT, UTC-6).
    assert.equal(clock(postTimeUtc('2026-06-01', '13:40', 'Europe/London'), 'America/Denver'), '2026-06-01 06:40');
    // London 20:40 in December is 13:40 in Utah (MST, UTC-7).
    assert.equal(clock(postTimeUtc('2026-12-10', '20:40', 'Europe/London'), 'America/Denver'), '2026-12-10 13:40');
  });

  test('an unknown or invalid time zone gives null, never an error', () => {
    for (const zone of [null, undefined, '', 'Not/AZone', 'Mountain', 'UTC+8', 42, {}])
      assert.equal(postTimeUtc('2026-06-01', '13:40', zone), null, String(zone));
  });

  test('a missing or malformed post time or date gives null', () => {
    for (const time of ['', '  ', null, undefined, '24:00', '13:60', '1340', '13:40:00', '1:40 PM', 'TBA'])
      assert.equal(postTimeUtc('2026-06-01', time, 'Europe/London'), null, String(time));
    for (const date of ['', null, '2026-02-30', '2026-13-01', '2026-6-1', '2026-06-01T00:00'])
      assert.equal(postTimeUtc(date, '13:40', 'Europe/London'), null, String(date));
    // The database allows a one-digit hour, so this is valid.
    assert.equal(postTimeUtc('2026-06-01', '9:05', 'Europe/London'), '2026-06-01T08:05:00.000Z');
  });

  test('a clock time that is skipped or happens twice on the day the clocks change gives null (no guessing)', () => {
    assert.equal(postTimeUtc('2026-03-29', '01:30', 'Europe/London'), null, 'skipped: clocks go 01:00 → 02:00');
    assert.equal(postTimeUtc('2026-10-25', '01:30', 'Europe/London'), null, 'twice: clocks go 02:00 → 01:00');
    assert.equal(postTimeUtc('2026-03-29', '02:30', 'Europe/London'), '2026-03-29T01:30:00.000Z');
  });
});

/* ---------------------------------------------- instantUtc (lib/raceTime.ts): FormFav's startTime */
describe('instantUtc: a provider timestamp → the exact moment in UTC, only when it states its offset', () => {
  const { instantUtc } = require('../dist/lib/raceTime');

  test('a timestamp ending in Z is kept as that moment, written the same way as every postTimeUtc', () => {
    assert.equal(instantUtc('2026-12-10T17:50:00Z'), '2026-12-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-12-10T17:50Z'), '2026-12-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-12-10T17:50:00.123456Z'), '2026-12-10T17:50:00.123Z');
    assert.equal(instantUtc(' 2026-12-10t17:50:00z '), '2026-12-10T17:50:00.000Z');
  });

  test('an explicit offset is applied, including across midnight and the year', () => {
    assert.equal(instantUtc('2026-12-10T12:50:00-05:00'), '2026-12-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-06-10T13:50:00-04:00'), '2026-06-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-12-10T09:50:00-0800'), '2026-12-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-12-11T01:50:00+08:00'), '2026-12-10T17:50:00.000Z');
    assert.equal(instantUtc('2026-12-31T23:30:00-05:00'), '2027-01-01T04:30:00.000Z');
  });

  test('a timestamp without an offset gives null (it would be read in this server\'s own zone)', () => {
    for (const value of ['2026-12-10T17:50:00', '2026-12-10T17:50', '2026-12-10T17:50:00.000'])
      assert.equal(instantUtc(value), null, value);
  });

  test('an invalid or impossible timestamp gives null, where Date.parse would roll it over', () => {
    for (const value of ['2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-10T24:00:00Z', '2026-12-10T12:60:00Z',
      '2026-12-10T12:50:60Z', '2026-12-10T12:50:00+25:00', '2026-12-10 12:50:00Z', '2026-12-10', '17:50', 'TBA', '', null, undefined,
      1765389000000, {}])
      assert.equal(instantUtc(value), null, String(value));
  });
});

/* ---------------------------------------------- GET /api/public/racing/meetings */
// Runs the real racing SQL (racing_days_on + racing_day) against an in-memory database (tests/support/pgrest.cjs).
// Every name below is fictional and exists only in this test database.
describe('entries & results: GET /api/public/racing/meetings', () => {
  const { installDatabase } = require('./support/pgrest.cjs');
  const DAY = '2099-06-01';
  const WINTER = '2099-01-15';
  const BOTH = '2099-06-03';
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

    // postTimeUtc on a winter date: a GB track (one race without a post time), a Hong Kong track, and two tracks whose
    // time zone can't be known (a US track, a track with no country).
    const frost = await day((await track('FRC', 'Frost Common', 'GB')).id, WINTER, 'published', past);
    await race(frost.id, 1, { postTime: '13:40' });
    await race(frost.id, 2, { postTime: '' });
    await race((await day((await track('HBV', 'Harbour Vale', 'HK')).id, WINTER, 'published', past)).id, 1, { postTime: '19:15' });
    await race((await day((await track('KSD', 'Kestrel Downs', 'US')).id, WINTER, 'published', past)).id, 1, { postTime: '13:40' });
    await race((await day((await track('NWL', 'Nowhere Lane', '')).id, WINTER, 'published', past)).id, 1, { postTime: '13:40' });

    // A US card entered by hand on a day FormFav also has the same track (see the formfav tests): both stay, apart.
    await race((await day((await track('FXD', 'Fixture Downs', 'US')).id, BOTH, 'published', past)).id, 1, { postTime: '13:50' });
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
    assert.equal(r1.sexRestriction, null, 'no sex or conditions data stays unknown');
    assert.equal(r1.distance, '7 f');
    assert.equal(r1.surface, 'turf');
    assert.equal(r1.purse, 5000);
    assert.equal(r1.currency, 'GBP');
    assert.equal(r1.runnerCount, 2, 'non-runners are not counted');
    // Runners by draw, the non-runner last.
    assert.deepEqual(r1.entries.map((e) => [e.program, e.horse.name, e.scratched]), [['1', 'Alpha One', false], ['2', 'Alpha Two', false], ['3', 'Alpha Three', true]]);
    const first = r1.entries[0];
    assert.deepEqual(Object.keys(first).sort(),
      ['claimingPrice', 'equipment', 'horse', 'id', 'jockey', 'medication', 'morningLine', 'owner', 'post', 'program', 'scratchReason', 'scratched', 'trainer', 'weight']);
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

  test('postTime is unchanged and postTimeUtc is the same moment in UTC (GB and IE in summer)', async () => {
    const { data } = await meetings('?date=' + DAY);
    const [alpha, beta] = data.meetings;
    // The track's own clock, exactly as before.
    assert.deepEqual(alpha.races.map((r) => r.postTime), ['13:40', '14:10', '14:45']);
    assert.deepEqual(beta.races.map((r) => r.postTime), ['12:30']);
    // British and Irish Summer Time are UTC+1. A cancelled race keeps its post time too.
    assert.deepEqual(alpha.races.map((r) => r.postTimeUtc), ['2099-06-01T12:40:00.000Z', '2099-06-01T13:10:00.000Z', '2099-06-01T13:45:00.000Z']);
    assert.deepEqual(beta.races.map((r) => r.postTimeUtc), ['2099-06-01T11:30:00.000Z']);
    // The new field sits right after postTime; nothing else in a race changed.
    const keys = Object.keys(alpha.races[0]);
    assert.equal(keys[keys.indexOf('postTime') + 1], 'postTimeUtc');
    assert.deepEqual(keys, ['id', 'number', 'postTime', 'postTimeUtc', 'name', 'type', 'grade', 'breed', 'distance', 'distanceValue',
      'distanceUnit', 'surface', 'condition', 'purse', 'currency', 'purseCurrency', 'purseFormatted', 'claimingPrice', 'claimingPriceMin', 'claimingPriceMax',
      'conditions', 'sexRestriction', 'status', 'runnerCount', 'entries', 'results']);
    // The track is unchanged: no new fields there.
    assert.deepEqual(Object.keys(alpha.track).sort(), ['breed', 'code', 'country', 'id', 'name', 'region']);
  });

  test('postTimeUtc in winter, in Hong Kong, and null when the time zone or post time is unknown', async () => {
    const { status, data } = await meetings('?date=' + WINTER);
    assert.equal(status, 200);
    const byTrack = Object.fromEntries(data.meetings.map((m) => [m.track.name, m.races.map((r) => [r.postTime, r.postTimeUtc])]));
    assert.deepEqual(byTrack, {
      // Winter in London is UTC; a race without a post time has no moment either.
      'Frost Common': [['13:40', '2099-01-15T13:40:00.000Z'], ['', null]],
      // Hong Kong is UTC+8.
      'Harbour Vale': [['19:15', '2099-01-15T11:15:00.000Z']],
      // The US has several time zones and the track's isn't recorded; a blank country tells nothing. Never guessed.
      'Kestrel Downs': [['13:40', null]],
      'Nowhere Lane': [['13:40', null]],
    });
  });

  test('a bad time zone for a country gives null post times, never a failed answer', async () => {
    const zones = require('../dist/lib/raceTime').TRACK_TIME_ZONES;
    const original = zones.GB;
    zones.GB = 'Not/AZone';
    try {
      const { status, data } = await meetings('?date=' + DAY);
      assert.equal(status, 200);
      const [alpha, beta] = data.meetings;
      assert.deepEqual(alpha.races.map((r) => [r.postTime, r.postTimeUtc]), [['13:40', null], ['14:10', null], ['14:45', null]]);
      assert.equal(beta.races[0].postTimeUtc, '2099-06-01T11:30:00.000Z', 'other tracks are unaffected');
    } finally {
      zones.GB = original;
    }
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

  /* -------------------------------------------- formfav: FormFav US/Canada racing from the index, beside the meetings */
  describe('formfav', () => {
    const formFav = require('../dist/lib/formFav');
    const index = require('../dist/lib/formFavIndex');
    // 12:00 in New York on DAY: DAY is the index's "today", its window DAY−29 … DAY+2.
    const NOW = () => new Date(DAY + 'T16:00:00Z');
    const COVERAGE = { from: '2099-05-03', to: '2099-06-03' };
    const SETTINGS = ['FORMFAV_PUBLIC_MEETINGS', 'FORMFAV_API_KEY', 'FORMFAV_INDEX'];
    const saved = {};
    let baseline;
    let calls = 0;
    let down = false;

    // world[`${code}|${date}|${slug}`] = { track, country, classes (listing only), races (as /results/meeting answers) }
    const runner = (number, name, extra = {}) => ({ name, jockey: 'J. ' + name.split(' ')[0], trainer: 'T. Trainer', number, position: null, scratched: false, ...extra });
    const world = {
      [`gallops|${DAY}|fixture-downs`]: {
        track: 'Fixture Downs',
        country: 'us',
        classes: { 1: 'MCL', 2: 'ALW' },
        races: [
          // Listed out of order, runners out of program order: the answer puts both in order.
          { raceNumber: 2, raceName: 'Allowance', distance: '1609m', startTime: `${DAY}T14:20:00-04:00`, resultStatus: 'pending', abandoned: false,
            placings: [runner(3, 'Third Gate'), runner(1, 'First Gate'), runner(2, 'Gone Lame', { scratched: true })] },
          { raceNumber: 1, raceName: 'Maiden Claiming', distance: '1207m', startTime: `${DAY}T17:50:00Z`, resultStatus: 'final', abandoned: false,
            placings: [runner(4, 'Winner Fixture', { position: 1 }), runner(2, 'Second Fixture', { position: 2 }),
              runner(1, 'Scratched Fixture', { scratched: true }), runner(3, 'Third Fixture', { position: 3 })] },
          { raceNumber: 3, raceName: 'Claiming', distance: '1308m', startTime: `${DAY}T15:00:00`, resultStatus: 'pending', abandoned: false, placings: [runner(1, 'No Offset')] },
          { raceNumber: 4, raceName: 'Starter', distance: '1408m', startTime: 'not a time', resultStatus: 'abandoned', abandoned: true, placings: [runner(1, 'Bad Time')] },
        ],
      },
      [`harness|${DAY}|maple-raceway`]: {
        track: 'Maple Raceway',
        country: 'ca',
        races: [{ raceNumber: 1, raceName: 'Pace', distance: '1609m', startTime: null, resultStatus: 'interim', abandoned: false,
          placings: [runner(1, 'Pacer Interim', { position: 1 }), runner(2, 'Pacer Two', { position: 2 })] }],
      },
      // Outside the US and Canada: the index never keeps it.
      [`gallops|${DAY}|fixture-heath`]: {
        track: 'Fixture Heath',
        country: 'gb',
        races: [{ raceNumber: 1, raceName: 'Handicap', distance: '1609m', startTime: `${DAY}T13:00:00Z`, resultStatus: 'pending', abandoned: false, placings: [runner(1, 'Heath Horse')] }],
      },
      [`gallops|${BOTH}|fixture-downs`]: {
        track: 'Fixture Downs',
        country: 'us',
        races: [{ raceNumber: 1, raceName: 'Maiden', distance: '1207m', startTime: `${BOTH}T17:50:00Z`, resultStatus: 'pending', abandoned: false, placings: [runner(1, 'Later Horse')] }],
      },
    };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    async function fakeFormFav(url) {
      calls++;
      if (down) return reply(503, { detail: 'Service Unavailable' });
      const u = new URL(url);
      const p = Object.fromEntries(u.searchParams);
      if (u.pathname === '/v1/form/meetings') {
        const listed = Object.entries(world)
          .filter(([k]) => k.startsWith(`${p.race_code}|${p.date}|`))
          .map(([k, m]) => ({ track: m.track, slug: k.split('|')[2], country: m.country, abandoned: false,
            races: m.races.map((x) => ({ raceNumber: x.raceNumber, raceName: x.raceName, raceClass: m.classes?.[x.raceNumber] ?? null })) }));
        return reply(200, { date: p.date, raceType: p.race_code, meetings: listed });
      }
      if (u.pathname === '/v1/results/meeting') {
        const m = world[`${p.race_code}|${p.date}|${p.track}`];
        return m ? reply(200, { date: p.date, track: p.track, races: m.races }) : reply(404, { detail: 'Not Found' });
      }
      return reply(404, { detail: 'Not Found' });
    }

    const set = (values) => {
      for (const name of SETTINGS) if (name in values) process.env[name] = values[name];
    };
    /** Fake FormFav in place, an empty index on the test clock, not refreshed yet. */
    const freshIndex = () => {
      formFav.setFormFavFetch(fakeFormFav);
      index.setIndexStore(null);
      index.resetIndex(NOW);
    };
    const on = { FORMFAV_PUBLIC_MEETINGS: 'on', FORMFAV_API_KEY: 'fk_test_only_public_meetings', FORMFAV_INDEX: '' };
    /** The meetings answer for `date`, checked to keep its racing part exactly as it was. */
    const answer = async (date = DAY) => {
      const { status, data } = await meetings('?date=' + date);
      assert.equal(status, 200);
      assert.deepEqual(Object.keys(data), ['date', 'meetings', 'fetchedAt', 'formfav']);
      if (date === DAY) assert.deepEqual(data.meetings, baseline, 'the racing meetings never change with FormFav');
      return data;
    };
    const block = (status, extra = {}) => ({ status, updatedAt: null, dateBasis: 'America/New_York', coverage: null, meetings: [], ...extra });

    before(async () => {
      for (const name of SETTINGS) saved[name] = process.env[name];
      // Whatever a local .env says, these tests start with FormFav off and no key.
      set({ FORMFAV_PUBLIC_MEETINGS: '', FORMFAV_API_KEY: '', FORMFAV_INDEX: '' });
      formFav.setFormFavFetch(null);
      index.resetIndex();
      const { data } = await meetings('?date=' + DAY);
      baseline = data.meetings;
    });
    after(() => {
      for (const name of SETTINGS) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      formFav.setFormFavFetch(null);
      index.setIndexStore(undefined);
      index.resetIndex();
    });

    test('off by default: status "disabled", no FormFav meetings, the racing meetings as before', async () => {
      const data = await answer();
      assert.deepEqual(data.formfav, block('disabled'));
      // The racing part is the same answer the earlier tests checked, postTime and all.
      assert.deepEqual(data.meetings.map((m) => m.track.name), ['Alpha Park', 'Beta Downs']);
      assert.deepEqual(data.meetings[0].races.map((r) => [r.postTime, r.postTimeUtc]),
        [['13:40', '2099-06-01T12:40:00.000Z'], ['14:10', '2099-06-01T13:10:00.000Z'], ['14:45', '2099-06-01T13:45:00.000Z']]);
      // Only "on" switches it on, even with a key and an index ready.
      freshIndex();
      set({ FORMFAV_API_KEY: on.FORMFAV_API_KEY });
      await index.refreshIndex();
      for (const value of ['', 'off', 'yes', 'true', '1', 'enabled']) {
        set({ FORMFAV_PUBLIC_MEETINGS: value });
        assert.deepEqual((await answer()).formfav, block('disabled'), value);
      }
      set({ FORMFAV_PUBLIC_MEETINGS: ' ON ' });
      assert.equal((await answer()).formfav.status, 'ok', 'case and spaces are ignored');
    });

    test('on but FormFav unavailable (no key, or the index switched off): "unavailable", racing unaffected', async () => {
      freshIndex();
      await index.refreshIndex();
      set({ ...on, FORMFAV_API_KEY: '' });
      assert.deepEqual((await answer()).formfav, block('unavailable'));
      set({ ...on, FORMFAV_INDEX: 'off' });
      assert.deepEqual((await answer()).formfav, block('unavailable'));
    });

    test('on while the index is still building: "building", with its window and no meetings', async () => {
      freshIndex();
      set(on);
      assert.deepEqual((await answer()).formfav, block('building', { coverage: COVERAGE }));
    });

    test('on with the index ready: that New York day\'s meetings, races, entries and results', async () => {
      freshIndex();
      set(on);
      await index.refreshIndex();
      const blank = { purse: null, purseCurrency: null, purseFormatted: null, claimingPrice: null, claimingPriceMin: null, claimingPriceMax: null, sexRestriction: null };
      const e = (number, horse, scratched = false) => ({ number, horse, jockey: 'J. ' + horse.split(' ')[0], trainer: 'T. Trainer', scratched, claimingPrice: null });
      const f = (position, number, horse) => ({ position, number, horse, jockey: 'J. ' + horse.split(' ')[0], trainer: 'T. Trainer', claimingPrice: null });
      const { formfav } = await answer();
      assert.deepEqual(formfav, {
        status: 'ok',
        updatedAt: '2099-06-01T16:00:00.000Z',
        dateBasis: 'America/New_York',
        coverage: COVERAGE,
        meetings: [
          {
            source: 'formfav', track: 'Fixture Downs', slug: 'fixture-downs', country: 'us', code: 'gallops', date: DAY,
            races: [
              // Final: results are the finishers by position; the scratched runner stays in the entries only.
              { number: 1, name: 'Maiden Claiming', raceClass: 'MCL', distance: '1207m', startTime: `${DAY}T17:50:00Z`,
                postTimeUtc: `${DAY}T17:50:00.000Z`, status: 'final', abandoned: false, runnerCount: 3, ...blank,
                entries: [e(1, 'Scratched Fixture', true), e(2, 'Second Fixture'), e(3, 'Third Fixture'), e(4, 'Winner Fixture')],
                results: [f(1, 4, 'Winner Fixture'), f(2, 2, 'Second Fixture'), f(3, 3, 'Third Fixture')] },
              // An explicit offset: 14:20 at −04:00 is 18:20 UTC. Not final: no results.
              { number: 2, name: 'Allowance', raceClass: 'ALW', distance: '1609m', startTime: `${DAY}T14:20:00-04:00`,
                postTimeUtc: `${DAY}T18:20:00.000Z`, status: 'pending', abandoned: false, runnerCount: 2, ...blank,
                entries: [e(1, 'First Gate'), e(2, 'Gone Lame', true), e(3, 'Third Gate')], results: null },
              // No offset: the moment is unknown, the original text is kept.
              { number: 3, name: 'Claiming', raceClass: null, distance: '1308m', startTime: `${DAY}T15:00:00`,
                postTimeUtc: null, status: 'pending', abandoned: false, runnerCount: 1, ...blank, entries: [e(1, 'No Offset')], results: null },
              // Not a timestamp at all, and an abandoned race.
              { number: 4, name: 'Starter', raceClass: null, distance: '1408m', startTime: 'not a time',
                postTimeUtc: null, status: 'abandoned', abandoned: true, runnerCount: 1, ...blank, entries: [e(1, 'Bad Time')], results: null },
            ],
          },
          {
            source: 'formfav', track: 'Maple Raceway', slug: 'maple-raceway', country: 'ca', code: 'harness', date: DAY,
            races: [
              // Interim positions aren't results yet; no start time at all gives no moment.
              { number: 1, name: 'Pace', raceClass: null, distance: '1609m', startTime: null, postTimeUtc: null,
                status: 'interim', abandoned: false, runnerCount: 2, ...blank, entries: [e(1, 'Pacer Interim'), e(2, 'Pacer Two')], results: null },
            ],
          },
        ],
      });
      // No database ids are made up for FormFav records, and nothing of FormFav's is in the racing meetings.
      assert.ok(!JSON.stringify(formfav).includes('"id"'));
      assert.ok(!JSON.stringify(baseline).includes('formfav'));
    });

    test('reading the index never calls FormFav and never starts a refresh', async () => {
      freshIndex();
      set(on);
      await index.refreshIndex();
      const before = { calls, lastRun: JSON.stringify(index.indexStatus().lastRun) };
      for (let i = 0; i < 5; i++) await answer();
      await answer('2099-06-02');
      await answer('2099-07-01');
      assert.equal(calls, before.calls);
      assert.equal(JSON.stringify(index.indexStatus().lastRun), before.lastRun);
      // And while it's building, asking doesn't build it.
      freshIndex();
      await answer();
      assert.equal(calls, before.calls);
      assert.equal(index.indexStatus().building, true);
    });

    test('a day with no FormFav racing, or outside the index window, is "ok" with no meetings', async () => {
      freshIndex();
      set(on);
      await index.refreshIndex();
      const inWindow = await answer('2099-06-02');
      assert.deepEqual(inWindow.formfav, block('ok', { updatedAt: '2099-06-01T16:00:00.000Z', coverage: COVERAGE }));
      assert.deepEqual(inWindow.meetings.map((m) => m.track.name), ['Echo Sands'], 'that date\'s racing meeting still comes back');
      const outside = await answer('2099-07-01');
      assert.deepEqual(outside.formfav, block('ok', { updatedAt: '2099-06-01T16:00:00.000Z', coverage: COVERAGE }));
      assert.deepEqual(outside.meetings, []);
    });

    test('FormFav down during the refresh: "unavailable" for days it couldn\'t read, racing unaffected', async () => {
      freshIndex();
      set(on);
      down = true;
      try {
        await index.refreshIndex();
      } finally {
        down = false;
      }
      assert.equal(index.indexStatus().building, false);
      assert.ok(index.indexStatus().lastRun.failed > 0);
      assert.deepEqual((await answer()).formfav, block('unavailable', { updatedAt: '2099-06-01T16:00:00.000Z', coverage: COVERAGE }));
      // Outside the window there was nothing to read: still "ok", nothing there.
      assert.equal((await answer('2099-07-01')).formfav.status, 'ok');
    });

    test('anything going wrong while reading the index gives "unavailable", never an error answer', async () => {
      freshIndex();
      set(on);
      await index.refreshIndex();
      const original = index.indexedMeetings;
      index.indexedMeetings = () => {
        throw new Error('index exploded');
      };
      try {
        const data = await answer();
        assert.deepEqual(data.formfav, block('unavailable'));
        assert.ok(!JSON.stringify(data).includes('exploded'));
      } finally {
        index.indexedMeetings = original;
      }
    });

    test('a US card in the racing tables and the same track in FormFav both come back, apart, never merged', async () => {
      freshIndex();
      set(on);
      await index.refreshIndex();
      const data = await answer(BOTH);
      // The racing meeting keeps its ids and shape; a US track's time zone isn't known, so its postTimeUtc is null.
      assert.deepEqual(data.meetings.map((m) => [m.track.code, m.track.name, m.track.country]), [['FXD', 'Fixture Downs', 'US']]);
      assert.match(data.meetings[0].id, /^[0-9a-f-]{36}$/);
      assert.deepEqual(data.meetings[0].races.map((r) => [r.postTime, r.postTimeUtc]), [['13:50', null]]);
      // FormFav's meeting for the same track is its own record, with FormFav's moment.
      assert.deepEqual(data.formfav.meetings.map((m) => [m.source, m.slug, m.track, m.races[0].postTimeUtc]),
        [['formfav', 'fixture-downs', 'Fixture Downs', `${BOTH}T17:50:00.000Z`]]);
    });
  });
});
