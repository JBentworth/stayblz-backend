// Search and stats computed from stored results make no FormFav call.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
const KEY = "fk_test_only_own_stats";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");

const TODAY = new Date().toISOString().slice(0, 10);
let server, origin, token, database, db, calls;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function json(path, status = 200) {
  const response = await fetch(origin + "/api/stayblz-data/formfav" + path, { headers: { Authorization: "Bearer " + token } });
  const body = await response.text();
  assert.equal(response.status, status, path + " → " + body);
  assert.equal(body.includes(KEY), false);
  return JSON.parse(body);
}

async function seed() {
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_horse_profiles");
  await db.query("delete from results_archive_races");
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, distance, condition, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', '1200m', 'Fast', now())`,
    [TODAY],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, sire, dam, scratched, position, last_seen_at)
     values
       ('gallops', $1::date, 'gulfstream-park', 1, 'gallops|own-horse', 1, 'Own Horse', 'J Own', 'T Own', 2, 'Own Sire', 'Own Dam', false, 1, now()),
       ('gallops', $1::date, 'gulfstream-park', 1, 'gallops|other-horse', 2, 'Other Horse', 'J Other', 'T Other', 5, 'Other Sire', 'Other Dam', false, 2, now())`,
    [TODAY],
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, runner_id, sex, sire, dam, country, last_date, last_seen_at)
     values ('gallops|own-horse', 'gallops', 'Own Horse', 4242, 'colt', 'Own Sire', 'Own Dam', 'us', $1::date, now())`,
    [TODAY],
  );
}

test("stored results answer search, person, track bias, and runner with no FormFav call", async () => {
  await seed();
  formFav.setFormFavFetch(async () => reply(200, { meetings: [] }));
  index.setIndexStore(null);
  index.resetIndex();
  await index.refreshIndex();
  calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });

  const horses = await json("/search?kind=runner&q=Own");
  assert.equal(calls, 0);
  assert.equal(horses.source, "stayblz");
  assert.equal(horses.saved, true);
  assert.equal(horses.stale, false);
  assert.deepEqual(horses.results.map((row) => [row.id, row.name, row.sire]), [[4242, "Own Horse", "Own Sire"]]);

  const people = await json("/search?kind=jockey&q=Own");
  assert.equal(calls, 0);
  assert.deepEqual(people.results.map((row) => row.name), ["J Own"]);

  const jockey = await json("/jockey/" + encodeURIComponent("J Own") + "?race_code=gallops&older=1");
  assert.equal(calls, 0);
  assert.equal(jockey.source, "stayblz");
  assert.equal(jockey.noStats, false);
  assert.equal(jockey.totalStarts, 1);
  assert.equal(jockey.totalWins, 1);
  assert.equal(jockey.winRate, 1);
  assert.equal(jockey.placeRate, 1);
  assert.equal(jockey.bestCondition, "Fast");
  assert.equal(jockey.tracks[0].venue, "Gulfstream Park");
  assert.equal(jockey.tracks[0].wins, 1);

  const trainer = await json("/trainer/" + encodeURIComponent("T Own") + "?older=1");
  assert.equal(calls, 0);
  assert.equal(trainer.totalStarts, 1);
  assert.equal(trainer.totalWins, 1);

  const bias = await json("/track-bias/gulfstream-park?race_code=gallops&country=us");
  assert.equal(calls, 0);
  assert.equal(bias.source, "stayblz");
  assert.equal(bias.totalRaces, 1);
  assert.equal(bias.strongestBarrier, 2);
  assert.equal(bias.weakestBarrier, 5);
  assert.equal(bias.barriers.length, 2);
  assert.equal(bias.biasStrength, "present");

  const runner = await json("/runner/4242");
  assert.equal(calls, 0);
  assert.equal(runner.source, "stayblz");
  assert.equal(runner.runner.name, "Own Horse");
  assert.equal(runner.career.totalStarts, 1);
  assert.equal(runner.career.wins, 1);
  assert.equal(runner.career.seconds, 0);
  assert.equal(runner.trialForm, null);
  assert.equal(runner.runningStyle, null);
  assert.equal(runner.classProfile, null);
  assert.deepEqual(runner.spells, []);
  assert.equal(runner.sire.sireName, "Own Sire");
  assert.equal(runner.sire.winRate, null);
  assert.equal(runner.distances[0].distanceMeters, 1200);

  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, distance, condition, last_seen_at)
     values
       ('gallops', $1::date, 'parx', 2, 'us', 'parx', '1200m', 'Fast', now()),
       ('gallops', $1::date, 'parx-racing', 3, 'us', 'Parx', '1200m', 'Fast', now()),
       ('gallops', $1::date, 'laurel-park', 4, 'us', 'laurel-park', '1200m', 'Fast', now())`,
    [TODAY],
  );
  await db.query(
    `insert into formfav_entries (code, race_date, slug, race_number, horse_key, program, horse_name, jockey_name, trainer_name, barrier, sire, dam, scratched, position, last_seen_at)
     values
       ('gallops', $1::date, 'parx', 2, 'gallops|parx-horse', 1, 'Parx Horse', 'J Own', 'T Own', 1, 'S', 'D', false, 2, now()),
       ('gallops', $1::date, 'parx-racing', 3, 'gallops|parx-horse-2', 1, 'Parx Horse Two', 'J Own', 'T Own', 1, 'S', 'D', false, 1, now()),
       ('gallops', $1::date, 'laurel-park', 4, 'gallops|laurel-horse', 1, 'Laurel Horse', 'J Own', 'T Own', 1, 'S', 'D', false, 3, now())`,
    [TODAY],
  );
  const tracks = await json("/jockey/" + encodeURIComponent("J Own") + "?race_code=gallops&older=1");
  const venues = tracks.tracks.map((row) => row.venue).sort();
  assert.deepEqual(venues, ["Gulfstream Park", "Laurel Park", "Parx Racing"]);
  assert.equal(tracks.tracks.find((row) => row.venue === "Parx Racing").totalStarts, 2);
});

test("an empty store falls back to FormFav and does not invent a stat", async () => {
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_horse_profiles");
  await db.query("delete from results_archive_races");
  calls = 0;
  formFav.setFormFavFetch(async (url) => {
    calls += 1;
    const path = new URL(url).pathname;
    if (path.endsWith("/stats/runner/search")) {
      return reply(200, { query: "Zed", results: [{ runnerId: 77, name: "Zed Horse", country: "USA", totalStarts: 4, lastRaceDate: TODAY, sire: "Zed Sire", dam: "Zed Dam" }] });
    }
    if (path.includes("/stats/jockey/")) return reply(200, { jockeyName: "Zed Rider", totalStarts: 4, totalWins: 1, overallWinRate: 0.25, overallPlaceRate: 0.5, trackStats: [], conditionStats: [] });
    if (path.includes("/stats/runner/")) return reply(404, { detail: "missing" });
    if (path.includes("/stats/track-bias/")) return reply(404, { detail: "missing" });
    return reply(404, {});
  });
  const found = await json("/search?kind=runner&q=Zed");
  assert.equal(calls, 1);
  assert.equal(found.results[0].name, "Zed Horse");
  assert.equal(found.saved, undefined);
  const stats = await json("/jockey/" + encodeURIComponent("Zed Rider") + "?older=1");
  assert.equal(calls, 2);
  assert.equal(stats.totalStarts, 4);
  assert.equal(stats.bestCondition, null);
  assert.equal(stats.source, undefined);
  await json("/runner/77", 404);
  assert.equal(calls, 3);
});

test("results archive answers search and stats, and the same start is not counted twice", async () => {
  await seed();
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, runner_id, sex, sire, dam, country, last_date, last_seen_at)
     values ('gallops|archive-horse', 'gallops', 'Archive Horse', 5252, 'filly', 'Archive Sire', 'Archive Dam', 'us', $1::date, now())`,
    [TODAY],
  );
  await db.query(
    `insert into results_archive_races (
       race_date, track_slug, track_name, country, code, race_number, distance, track_condition,
       finishing_order, source, search_text, updated_at
     ) values (
       $1::date, 'gulfstream-park', 'Gulfstream Park', 'us', 'gallops', 1, '6f', 'Fast',
       $2::jsonb, 'turfarchive', 'gulfstream park archive horse other archive j archive t archive', now()
     )`,
    [
      TODAY,
      JSON.stringify([
        { finish: 1, name: "Archive Horse", post: 2, jockey: "J Archive", trainer: "T Archive", sire: "Archive Sire" },
        { finish: 2, name: "Other Archive", post: 5, jockey: "J Other", trainer: "T Other" },
        { finish: null, name: "No Finish", post: 7, jockey: "J Archive", trainer: "T Archive" },
      ]),
    ],
  );
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });
  calls = 0;

  const horses = await json("/search?kind=runner&q=Archive");
  assert.equal(calls, 0);
  assert.equal(horses.source, "stayblz");
  assert.equal(horses.results.some((row) => row.name === "Archive Horse"), true);

  const people = await json("/search?kind=jockey&q=Archive");
  assert.equal(calls, 0);
  assert.deepEqual(people.results.map((row) => row.name), ["J Archive"]);
  assert.equal(people.results[0].totalStarts, 1);

  const older = await json("/older?kind=jockey&q=Archive");
  assert.equal(calls, 0);
  assert.equal(older.records.some((row) => row.name === "J Archive"), true);

  const jockey = await json("/jockey/" + encodeURIComponent("J Archive") + "?race_code=gallops&older=1");
  assert.equal(calls, 0);
  assert.equal(jockey.source, "stayblz");
  assert.equal(jockey.totalStarts, 1);
  assert.equal(jockey.totalWins, 1);
  assert.equal(jockey.bestCondition, "Fast");
  assert.equal(jockey.tracks[0].venue, "Gulfstream Park");

  const trainer = await json("/trainer/" + encodeURIComponent("T Archive") + "?older=1");
  assert.equal(calls, 0);
  assert.equal(trainer.totalStarts, 1);
  assert.equal(trainer.totalWins, 1);

  const bias = await json("/track-bias/gulfstream-park?race_code=gallops&country=us");
  assert.equal(calls, 0);
  assert.equal(bias.source, "stayblz");
  assert.equal(bias.totalRaces, 1);
  assert.equal(bias.strongestBarrier, 2);
  assert.equal(bias.weakestBarrier, 5);

  const runner = await json("/runner/5252");
  assert.equal(calls, 0);
  assert.equal(runner.source, "stayblz");
  assert.equal(runner.runner.name, "Archive Horse");
  assert.equal(runner.career.totalStarts, 1);
  assert.equal(runner.career.wins, 1);
  assert.equal(runner.trialForm, null);
  assert.equal(runner.runningStyle, null);
  assert.equal(runner.classProfile, null);
  assert.deepEqual(runner.spells, []);

  await seed();
  await db.query(
    `insert into results_archive_races (
       race_date, track_slug, track_name, country, code, race_number, distance, track_condition,
       finishing_order, source, search_text, updated_at
     ) values (
       $1::date, 'gulfstream-park', 'Gulfstream Park', 'us', 'gallops', 1, '1200m', 'Fast',
       $2::jsonb, 'turfarchive', 'gulfstream park own horse other horse j own t own', now()
     )`,
    [
      TODAY,
      JSON.stringify([
        { finish: 1, name: "Own Horse", post: 2, jockey: "J Own", trainer: "T Own" },
        { finish: 2, name: "Other Horse", post: 5, jockey: "J Other", trainer: "T Other" },
      ]),
    ],
  );
  const again = await json("/jockey/" + encodeURIComponent("J Own") + "?race_code=gallops&older=1");
  assert.equal(again.totalStarts, 1);
  assert.equal(again.totalWins, 1);
});
