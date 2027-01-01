// Saved FormFav bodies answer meetings and race cards after the in-memory cache is empty.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
const KEY = "fk_test_only_saved_key";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");

const iso = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
const TODAY = iso(0);
const SAVED_AT = "2026-12-18T18:04:00.000Z";
let server, origin, token, database, db;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const down = async () => reply(503, { detail: "down" });

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(async () => {
  formFav.setFormFavFetch(null);
  delete process.env.FORMFAV_SAVED;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function json(path, status = 200) {
  const response = await fetch(origin + "/api/stayblz-data/formfav" + path, { headers: { Authorization: "Bearer " + token } });
  const text = await response.text();
  assert.equal(response.status, status, path + " → " + text);
  assert.equal(text.includes(KEY), false, "the key never reaches the browser");
  assert.equal(text.includes("Invented Horse"), false);
  return JSON.parse(text);
}

async function insertArchive(endpoint, params, response) {
  const fields = archive.classify(endpoint, params);
  const hash = archive.archiveHash(endpoint, params, response);
  await db.query(
    `insert into formfav_archive (endpoint, request_params, response, status_code, fetched_at, entity_type, entity_key, race_date, sha256)
     values ($1, $2::jsonb, $3::jsonb, 200, $4::timestamptz, $5, $6, $7::date, $8)`,
    [endpoint, JSON.stringify(params), JSON.stringify(response), SAVED_AT, fields.entityType, fields.entityKey, fields.raceDate, hash],
  );
}

test("meetings and a race card come from the archive when memory is empty", async () => {
  await db.query("delete from formfav_archive");
  await insertArchive("/form/meetings", { date: TODAY, race_code: "gallops", timezone: "America/New_York" }, {
    date: TODAY,
    raceType: "gallops",
    meetings: [{
      track: "Gulfstream Park",
      slug: "gulfstream-park",
      country: "us",
      abandoned: false,
      races: [{ raceNumber: 1, raceName: "Maiden", distance: "1200m", raceClass: "MDN", abandoned: false, startTime: TODAY + "T17:00:00Z", timezone: "America/New_York", numberOfRunners: 1 }],
    }],
  });
  await insertArchive("/form", { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" }, {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 1,
    raceName: "Maiden",
    numberOfRunners: 1,
    runners: [{ number: 1, name: "Real Horse", jockey: "J. Real", trainer: "T. Real", scratched: false }],
  });
  formFav.setFormFavFetch(down);
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, true);
  assert.equal(meetings.partial, false);
  assert.equal(meetings.savedAt, SAVED_AT);
  assert.deepEqual(meetings.meetings.map((meeting) => meeting.slug), ["gulfstream-park"]);
  assert.equal(meetings.meetings[0].savedAt, SAVED_AT);
  assert.equal(meetings.meetings[0].races[0].name, "Maiden");
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(race.saved, true);
  assert.equal(race.stale, true);
  assert.equal(race.savedAt, SAVED_AT);
  assert.deepEqual(race.form.runners.map((runner) => runner.name), ["Real Horse"]);

  await db.query("delete from formfav_archive");
  formFav.setFormFavFetch(down);
  const empty = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us", 503);
  assert.equal(empty.error, "Stayblz Racing Data isn't available right now.");
  assert.equal(empty.meetings, undefined);
  const missingRace = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York", 503);
  assert.equal(missingRace.error, "Stayblz Racing Data isn't available right now.");
});

test("a catalog card is used when the raw archive is empty, and FormFav is not asked again", async () => {
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, distance, field_size, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', 'Maiden', 'MDN', '6f', 1, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, scratched, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'gallops|real-horse', 1, 'Catalog Horse', 'J. Catalog', 'T. Catalog', false, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  formFav.setFormFavFetch(down);
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, true);
  assert.equal(meetings.savedAt, SAVED_AT);
  assert.deepEqual(meetings.meetings.map((meeting) => meeting.slug), ["gulfstream-park"]);
  assert.deepEqual(meetings.meetings[0].races.map((race) => race.name), ["Maiden"]);
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(race.saved, true);
  assert.deepEqual(race.form.runners.map((runner) => runner.name), ["Catalog Horse"]);

  const freshAt = new Date().toISOString();
  await db.query("update formfav_cards set last_seen_at=$1::timestamptz", [freshAt]);
  await db.query("update formfav_entries set last_seen_at=$1::timestamptz", [freshAt]);
  formFav.clearFormFavReadCache();
  let calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    return reply(404, { detail: "Race not found" });
  });
  const kept = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(calls, 0);
  assert.equal(kept.saved, true);
  assert.deepEqual(kept.form.runners.map((runner) => runner.name), ["Catalog Horse"]);
});

test("a stored finished day and a fresh card are served without calling FormFav", async () => {
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  const past = iso(-10);
  const freshAt = new Date().toISOString();
  let calls = 0;
  const fail = async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  };
  await insertArchive("/form/meetings", { date: past, race_code: "gallops", timezone: "America/New_York" }, {
    date: past,
    raceType: "gallops",
    meetings: [{
      track: "Gulfstream Park",
      slug: "gulfstream-park",
      country: "us",
      abandoned: false,
      races: [{ raceNumber: 1, raceName: "Past Maiden", distance: "1200m", raceClass: "MDN", abandoned: false, startTime: past + "T17:00:00Z", timezone: "America/New_York", numberOfRunners: 1 }],
    }],
  });
  formFav.setFormFavFetch(fail);
  const pastMeetings = await json("/meetings?from=" + past + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(calls, 0);
  assert.equal(pastMeetings.saved, true);
  assert.equal(pastMeetings.stale, false);
  assert.equal(pastMeetings.savedAt, SAVED_AT);
  assert.deepEqual(pastMeetings.meetings.map((meeting) => meeting.slug), ["gulfstream-park"]);

  await db.query("delete from formfav_archive");
  await insertArchive("/form/meetings", { date: TODAY, race_code: "gallops", timezone: "America/New_York" }, {
    date: TODAY,
    raceType: "gallops",
    meetings: [{
      track: "Gulfstream Park",
      slug: "gulfstream-park",
      country: "us",
      abandoned: false,
      races: [{ raceNumber: 1, raceName: "Today Maiden", distance: "1200m", raceClass: "MDN", abandoned: false, startTime: TODAY + "T17:00:00Z", timezone: "America/New_York", numberOfRunners: 1 }],
    }],
  });
  await db.query("update formfav_archive set fetched_at = $1::timestamptz", [freshAt]);
  const fresh = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(calls, 0);
  assert.equal(fresh.saved, true);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.savedAt, freshAt);
  assert.equal(fresh.meetings[0].races[0].name, "Today Maiden");

  await db.query("update formfav_archive set fetched_at = $1::timestamptz", [SAVED_AT]);
  await db.query("delete from formfav_snapshots");
  formFav.clearFormFavReadCache();
  formFav.setFormFavFetch(async () => {
    calls += 1;
    return reply(200, {
      date: TODAY,
      raceType: "gallops",
      meetings: [{
        track: "Gulfstream Park",
        slug: "gulfstream-park",
        country: "us",
        abandoned: false,
        races: [{ raceNumber: 1, raceName: "Refreshed", distance: "1200m", raceClass: "MDN", abandoned: false, startTime: TODAY + "T17:00:00Z", timezone: "America/New_York", numberOfRunners: 1 }],
      }],
    });
  });
  const kept = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(calls > 0, true);
  assert.equal(kept.meetings[0].races[0].name, "Refreshed");

  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, now())`,
    [TODAY],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, distance, field_size, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', 'Catalog Today', 'MDN', '6f', 1, now())`,
    [TODAY],
  );
  formFav.clearFormFavReadCache();
  calls = 0;
  formFav.setFormFavFetch(fail);
  const catalog = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(calls, 0);
  assert.equal(catalog.saved, true);
  assert.equal(catalog.stale, false);
  assert.equal(catalog.meetings[0].races[0].name, "Catalog Today");
});

test("a final result already stored is not requested again, and a 429 is not retried", async () => {
  await db.query("delete from formfav_archive");
  const freshAt = new Date().toISOString();
  const formBody = {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 1,
    raceName: "Maiden",
    numberOfRunners: 1,
    runners: [{ number: 1, name: "Real Horse", jockey: "J. Real", trainer: "T. Real", scratched: false }],
  };
  await insertArchive("/form", { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" }, formBody);
  await insertArchive("/predictions", { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" }, {
    confidence: "medium",
    predictions: [{ number: 1, name: "Real Horse", winProb: 0.4, placeProb: 0.7, modelRank: 1 }],
  });
  await insertArchive("/results", { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" }, {
    resultStatus: "final",
    placings: [{ number: 1, name: "Real Horse", position: 1 }],
  });
  await db.query("update formfav_archive set fetched_at = $1::timestamptz where endpoint in ('/form', '/predictions')", [freshAt]);
  let calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(calls, 0);
  assert.equal(race.saved, true);
  assert.equal(race.stale, false);
  assert.equal(race.results.status, "final");
  assert.deepEqual(race.form.runners.map((runner) => runner.name), ["Real Horse"]);

  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await insertArchive("/form/meetings", { date: TODAY, race_code: "gallops", timezone: "America/New_York" }, {
    date: TODAY,
    raceType: "gallops",
    meetings: [{ track: "Gulfstream Park", slug: "gulfstream-park", country: "us", abandoned: false, races: [] }],
  });
  await db.query("update formfav_archive set fetched_at = $1::timestamptz", [freshAt]);
  formFav.setFormFavFetch(async () => {
    calls += 1;
    return new Response(JSON.stringify({ detail: "Rate limit exceeded (daily quota)." }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "90" },
    });
  });
  const first = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  assert.equal(calls, 0);
  assert.equal(first.saved, true);
  assert.equal(first.stale, false);
  const second = await json("/meetings?from=" + iso(1) + "&race_codes=gallops&timezones=America/New_York&countries=us", 503);
  const third = await json("/meetings?from=" + iso(2) + "&race_codes=gallops&timezones=America/New_York&countries=us", 503);
  assert.equal(calls, 1);
  assert.equal(second.error, "Stayblz Racing Data isn't available right now.");
  assert.equal(third.error, "Stayblz Racing Data isn't available right now.");
});

test("a published Stayblz card is served before FormFav, and an unlicensed card is not", async () => {
  await db.query("delete from racing_runners where race_id in (select id from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))))");
  await db.query("delete from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ')))");
  await db.query("delete from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))");
  await db.query("delete from racing_horses where name = 'Own Card Horse'");
  await db.query("delete from racing_people where name in ('J Own', 'T Own')");
  await db.query("delete from racing_tracks where code in ('ZZGP', 'ZZEQ')");
  const track = await db.query(
    `insert into racing_tracks (code, name, country, breed, source) values ('ZZGP', 'Own Park', 'US', 'thoroughbred', 'theracingapi') returning id`,
  );
  const horse = await db.query(
    `insert into racing_horses (name, country, breed, source) values ('Own Card Horse', 'US', 'thoroughbred', 'theracingapi') returning id`,
  );
  const jockey = await db.query(`insert into racing_people (name, kind, source) values ('J Own', 'jockey', 'theracingapi') returning id`);
  const trainer = await db.query(`insert into racing_people (name, kind, source) values ('T Own', 'trainer', 'theracingapi') returning id`);
  const day = await db.query(
    `insert into racing_days (track_id, race_date, status, published_at, source) values ($1, $2::date, 'published', now(), 'theracingapi') returning id`,
    [track.rows[0].id, TODAY],
  );
  const race = await db.query(
    `insert into racing_races (day_id, race_number, name, breed, purse, currency, conditions, status) values ($1, 1, 'Own Maiden', 'thoroughbred', 25000, 'USD', '$12,500 Claiming', 'scheduled') returning id`,
    [day.rows[0].id],
  );
  await db.query(
    `insert into racing_runners (race_id, horse_id, program_number, jockey_id, trainer_id, scratched) values ($1, $2, '1', $3, $4, true)`,
    [race.rows[0].id, horse.rows[0].id, jockey.rows[0].id, trainer.rows[0].id],
  );
  const blocked = await db.query(
    `insert into racing_tracks (code, name, country, breed, source) values ('ZZEQ', 'Blocked Park', 'US', 'thoroughbred', 'equibase') returning id`,
  );
  await db.query(
    `insert into racing_days (track_id, race_date, status, published_at, source) values ($1, $2::date, 'published', now(), 'equibase')`,
    [blocked.rows[0].id, TODAY],
  );
  let calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York,America/Los_Angeles&countries=us");
  assert.equal(calls, 0);
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, false);
  assert.equal(meetings.source, "theracingapi");
  assert.deepEqual(meetings.meetings.map((meeting) => meeting.slug), ["own-park"]);
  assert.equal(meetings.meetings[0].races[0].name, "Own Maiden");
  assert.equal(meetings.meetings[0].races[0].purse, 25000);
  assert.equal(meetings.meetings[0].races[0].claimingPrice, 12500);
  const card = await json("/race?date=" + TODAY + "&track=own-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(calls, 0);
  assert.equal(card.source, "theracingapi");
  assert.deepEqual(card.form.runners.map((runner) => [runner.name, runner.scratched]), [["Own Card Horse", true]]);
  assert.equal(JSON.stringify(meetings).includes("Blocked Park"), false);
});

test("a stale catalog answers meetings when FormFav hangs", async () => {
  await db.query("delete from racing_runners where race_id in (select id from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))))");
  await db.query("delete from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ')))");
  await db.query("delete from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))");
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, distance, field_size, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', 'Maiden', 'MDN', '6f', 1, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  formFav.clearFormFavReadCache();
  formFav.setFormFavFetch(() => new Promise(() => undefined));
  const started = Date.now();
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 8_000, "stale catalog meetings answered in " + elapsed + "ms");
  assert.equal(meetings.saved, true);
  assert.equal(meetings.stale, true);
  assert.deepEqual(meetings.meetings.map((meeting) => meeting.slug), ["gulfstream-park"]);
  assert.equal(meetings.meetings[0].races[0].name, "Maiden");
  formFav.setFormFavFetch(down);
});

test("catalog meetings keep stored conditions and the computed sexRestriction", async () => {
  await db.query("delete from racing_runners where race_id in (select id from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))))");
  await db.query("delete from racing_races where day_id in (select id from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ')))");
  await db.query("delete from racing_days where track_id in (select id from racing_tracks where code in ('ZZGP', 'ZZEQ'))");
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, conditions, distance, field_size, last_seen_at)
     values
       ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', 'Allowance', 'ALW', 'Fillies & Mares | 3 Year Olds And Up', '6f', 8, $2::timestamptz),
       ('gallops', $1::date, 'gulfstream-park', 2, 'us', 'Gulfstream Park', 'Maiden', 'MDN', null, '6f', 7, $2::timestamptz)`,
    [TODAY, SAVED_AT],
  );
  formFav.clearFormFavReadCache();
  formFav.setFormFavFetch(() => new Promise(() => undefined));
  const meetings = await json("/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us");
  const races = meetings.meetings.find((meeting) => meeting.slug === "gulfstream-park").races;
  assert.equal(races[0].conditions, "Fillies & Mares | 3 Year Olds And Up");
  assert.equal(races[0].sexRestriction, "Fillies & Mares");
  assert.equal(races[0].name, "Allowance");
  assert.equal(races[1].conditions, null);
  assert.equal(races[1].sexRestriction, null);
  formFav.setFormFavFetch(down);
});
