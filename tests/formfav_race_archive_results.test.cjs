// Race-card results come from Stayblz's stored official finish before FormFav is asked.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
const KEY = "fk_test_only_archive_results";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const { supabase } = require("../dist/lib/supabase");
const { installDatabase } = require("./support/pgrest.cjs");

const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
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
  assert.equal(text.includes(KEY), false, "the key never reaches the browser");
  assert.equal(text.includes("Invented Horse"), false);
  return JSON.parse(text);
}

async function statusJson() {
  const response = await fetch(origin + "/api/status");
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(text.includes(KEY), false);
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

async function clearRaceStore() {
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

async function storeFormAndPredictions() {
  const params = { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" };
  await insertArchive("/form", params, {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 1,
    raceName: "Maiden",
    numberOfRunners: 2,
    runners: [
      { number: 1, name: "Archive Winner", jockey: "J Archive", trainer: "T Archive", scratched: false },
      { number: 2, name: "Archive Second", jockey: "J Other", trainer: "T Other", scratched: false },
    ],
  });
  await insertArchive("/predictions", params, {
    confidence: "medium",
    predictions: [{ number: 1, name: "Archive Winner", winProb: 0.4, placeProb: 0.7, modelRank: 1 }],
  });
}

async function storeArchiveFinish(order) {
  await db.query(
    `insert into results_archive_races (
       race_date, track_slug, track_name, country, code, race_number, race_class, purse,
       finishing_order, scratches, source, search_text, updated_at
     ) values (
       $1::date, 'gulfstream-park', 'Gulfstream Park', 'us', 'gallops', 1, 'MDN', '$20,000',
       $2::jsonb, $3::jsonb, 'turfarchive', 'gulfstream park archive winner archive second', now()
     )`,
    [TODAY, JSON.stringify(order), JSON.stringify(["Scratched Horse"])],
  );
}

test("a stored official finish is served on the race card with no FormFav call", async () => {
  await clearRaceStore();
  await storeFormAndPredictions();
  await storeArchiveFinish([
    { finish: 1, name: "Archive Winner", program: "1", post: 2, jockey: "J Archive", trainer: "T Archive", margin: null, odds: "5-2" },
    { finish: 2, name: "Archive Second", program: "2", post: 5, jockey: "J Other", trainer: "T Other" },
    { finish: null, name: "No Finish", program: "3", post: 7 },
  ]);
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
  assert.equal(race.results.status, "final");
  assert.deepEqual(
    race.results.placings.map((row) => ({ name: row.name, position: row.position, startingPrice: row.startingPrice, margin: row.margin })),
    [
      { name: "Archive Winner", position: 1, startingPrice: null, margin: null },
      { name: "Archive Second", position: 2, startingPrice: null, margin: null },
      { name: "Scratched Horse", position: null, startingPrice: null, margin: null },
    ],
  );
  assert.equal(race.results.placings.some((row) => row.name === "No Finish"), false);
  assert.equal(race.results.placings.some((row) => row.name === "Invented Horse"), false);
  assert.equal(race.form.runners.map((runner) => runner.name).join(","), "Archive Winner,Archive Second");
  assert.equal("saved" in race.results, false);
  assert.equal("source" in race.form, false);

  const usage = (await statusJson()).formfavUsage;
  assert.equal(typeof usage.callsLastHour, "number");
  assert.equal(typeof usage.calls24h, "number");
  assert.equal(usage.servedFromStoreLast24h > 0, true);
  assert.equal(Array.isArray(usage.byEndpoint), true);
});

test("a stored FormFav final results body is not requested again", async () => {
  await clearRaceStore();
  await storeFormAndPredictions();
  await insertArchive("/results", { date: TODAY, track: "gulfstream-park", race: "1", race_code: "gallops", country: "us" }, {
    resultStatus: "final",
    resultUpdatedAt: "2026-12-26T20:00:00Z",
    placings: [
      { number: 1, name: "Archive Winner", position: 1, startingPrice: 3.5 },
      { number: 2, name: "Archive Second", position: 2 },
    ],
  });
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
  assert.equal(race.results.placings[0].name, "Archive Winner");
  assert.equal(race.results.placings[0].startingPrice, 3.5);
});

test("FormFav is asked for results only when nothing stored has that finish", async () => {
  await clearRaceStore();
  await storeFormAndPredictions();
  await storeArchiveFinish([{ finish: null, name: "Archive Winner", program: "1", post: 2 }]);
  const seen = [];
  formFav.setFormFavFetch(async (url) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/v1/results") {
      return reply(200, {
        resultStatus: "final",
        placings: [{ number: 1, name: "Archive Winner", position: 1 }],
      });
    }
    throw new Error("unexpected FormFav call " + path);
  });
  const race = await json("/race?date=" + TODAY + "&track=gulfstream-park&race=1&race_code=gallops&country=us&timezone=America/New_York");
  assert.deepEqual(seen, ["/v1/results"]);
  assert.equal(race.results.status, "final");
  assert.equal(race.results.placings[0].name, "Archive Winner");

  const usage = (await statusJson()).formfavUsage;
  assert.equal(usage.calls24h >= 1, true);
  assert.equal(usage.byEndpoint.some((row) => row.endpoint === "/results" && row.calls >= 1), true);
});
