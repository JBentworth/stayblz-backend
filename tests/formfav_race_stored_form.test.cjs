// Empty race-card form is filled from Stayblz stored finals. FormFav /form is still used when the card itself is missing.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
const KEY = "fk_test_only_stored_form";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");

const nyDay = (offsetDays) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(Date.now() + offsetDays * 86400000));
const TODAY = nyDay(0);
const EARLIER = nyDay(-4);
const LATER_START = nyDay(-2);
let server, origin, token, database, db;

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
  delete process.env.FORMFAV_SAVED;
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function json(path, status = 200) {
  const response = await fetch(origin + "/api/stayblz-data/formfav" + path, { headers: { Authorization: "Bearer " + token } });
  const text = await response.text();
  assert.equal(response.status, status, path + " → " + text);
  assert.equal(text.includes(KEY), false);
  assert.equal(text.includes("Invented Horse"), false);
  return JSON.parse(text);
}

async function insertArchive(endpoint, params, response) {
  const fields = archive.classify(endpoint, params);
  const hash = archive.archiveHash(endpoint, params, response);
  await db.query(
    `insert into formfav_archive (endpoint, request_params, response, status_code, fetched_at, entity_type, entity_key, race_date, sha256)
     values ($1, $2::jsonb, $3::jsonb, 200, now(), $4, $5, $6::date, $7)`,
    [endpoint, JSON.stringify(params), JSON.stringify(response), fields.entityType, fields.entityKey, fields.raceDate, hash],
  );
}

async function clearStore() {
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_entries");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query("delete from formfav_predictions");
  await db.query("delete from results_archive_races");
  formFav.clearFormFavReadCache();
  formFav.setFormFavFetch(null);
}

async function storeTodayCard(formValue) {
  const params = { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" };
  const runner = { number: 1, name: "Form Horse", jockey: "J Form", trainer: "T Form", scratched: false };
  if (formValue) runner.form = formValue;
  await insertArchive("/form", params, {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 1,
    raceName: "Maiden",
    numberOfRunners: 1,
    runners: [runner],
  });
  await insertArchive("/predictions", params, {
    confidence: "medium",
    predictions: [{ number: 1, name: "Form Horse", winProb: 0.4, placeProb: 0.7, modelRank: 1 }],
  });
  await insertArchive("/results", params, {
    resultStatus: "final",
    placings: [{ number: 1, name: "Form Horse", position: 1 }],
  });
}

async function storePriorFinish(date, raceNumber, finish) {
  await db.query(
    `insert into results_archive_races (
       race_date, track_slug, track_name, country, code, race_number,
       finishing_order, source, search_text, updated_at
     ) values (
       $1::date, 'gulfstream-park', 'Gulfstream Park', 'us', 'gallops', $2,
       $3::jsonb, 'turfarchive', 'gulfstream park form horse', now()
     )`,
    [date, raceNumber, JSON.stringify([{ finish, name: "Form Horse", post: 2, jockey: "J Form", trainer: "T Form" }])],
  );
}

test("empty stored form is filled from earlier finishes and FormFav is not called", async () => {
  await clearStore();
  await storeTodayCard(null);
  await storePriorFinish(EARLIER, 3, 2);
  await storePriorFinish(LATER_START, 5, 11);
  await storePriorFinish(TODAY, 1, 1);
  let calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(calls, 0);
  assert.equal(race.saved, true);
  assert.equal(race.stale, false);
  assert.equal(race.source, "stayblz");
  assert.equal(race.form.runners[0].form, "20");
  assert.equal(race.form.runners[0].last20Starts, "20");
  assert.equal(race.form.runners[0].speedMap, null);
  assert.equal(race.form.runners[0].classProfile, null);
  assert.deepEqual(race.form.runners[0].badges, []);
  assert.equal(race.form.runners[0].stats, null);
  assert.equal(String(race.form.runners[0].form).includes("X"), false);

  const status = await (await fetch(origin + "/api/status")).json();
  assert.equal(status.formfavUsage.servedFromStoreLast24h > 0, true);
  assert.equal(JSON.stringify(status).includes(KEY), false);
});

test("a FormFav form string already on the card is kept", async () => {
  await clearStore();
  await storeTodayCard("314");
  await storePriorFinish(EARLIER, 3, 2);
  let calls = 0;
  formFav.setFormFavFetch(async () => {
    calls += 1;
    throw new Error("FormFav should not be called");
  });
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(calls, 0);
  assert.equal(race.form.runners[0].form, "314");
});

test("FormFav /form is still asked when the race card itself is not stored", async () => {
  await clearStore();
  await storePriorFinish(EARLIER, 3, 2);
  const seen = [];
  formFav.setFormFavFetch(async (url) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/v1/form") {
      return reply(200, {
        date: TODAY,
        track: "Gulfstream Park",
        raceNumber: 1,
        raceName: "Maiden",
        runners: [{ number: 1, name: "Form Horse", jockey: "J Form", trainer: "T Form", scratched: false }],
      });
    }
    if (path === "/v1/predictions") return reply(404, { detail: "none" });
    if (path === "/v1/results") return reply(404, { detail: "none" });
    throw new Error("unexpected " + path);
  });
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.equal(seen.includes("/v1/form"), true);
  assert.equal(race.form.runners[0].name, "Form Horse");
  assert.equal(race.form.runners[0].form, "2");
  assert.equal(race.form.runners[0].speedMap, null);
});
