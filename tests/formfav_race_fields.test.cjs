const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const { supabase } = require("../dist/lib/supabase");

const TODAY = new Date().toISOString().slice(0, 10);
let database, db, server, origin, token;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
  const track = (await db.query(
    "insert into racing_tracks (code, name, country, breed) values ('CT', 'Charles Town', 'US', 'thoroughbred') returning id",
  )).rows[0].id;
  const day = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id",
    [track, TODAY],
  )).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, name, surface, status) values ($1, 1, 'Maiden Claiming', 'turf', 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horse = (await db.query(
    "insert into racing_horses (name, sire, dam, dam_sire, breeder) values ('El Papacito', 'Real Sire', 'Real Dam', 'Broodmare Sire', 'Real Breeder') returning id",
  )).rows[0].id;
  const other = (await db.query(
    "insert into racing_horses (name) values ('Not On This Card') returning id",
  )).rows[0].id;
  const owner = (await db.query(
    "insert into racing_people (name, kind) values ('Ada Owner', 'owner') returning id",
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, morning_line, owner_id) values ($1, $2, '1', '5-2', $3), ($1, $4, '3', '8-1', $3)",
    [race, horse, owner, other],
  );
  const twin = (await db.query(
    "insert into racing_tracks (code, name, country, breed) values ('CT2', 'Charles-Town', 'US', 'thoroughbred') returning id",
  )).rows[0].id;
  const otherDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const twinDay = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now()) returning id",
    [twin, otherDay],
  )).rows[0].id;
  await db.query("insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', now())", [track, otherDay]);
  const twinRace = (await db.query(
    "insert into racing_races (day_id, race_number, surface, status) values ($1, 1, 'dirt', 'scheduled') returning id",
    [twinDay],
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number, morning_line) values ($1, $2, '1', '9-5')",
    [twinRace, horse],
  );
});

after(async () => {
  formFav.setFormFavFetch(null);
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

function card(track, runners) {
  return {
    date: TODAY,
    track,
    raceNumber: 1,
    raceName: "Maiden Claiming",
    distance: "4.5f",
    condition: "Fast",
    runners,
  };
}

async function race(query) {
  const response = await fetch(origin + "/api/stayblz-data/formfav/race?" + query, {
    headers: { Authorization: "Bearer " + token },
  });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  return data;
}

test("a matched Equibase card fills published fields and leaves the rest empty", async () => {
  formFav.setFormFavFetch(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === "/v1/form") {
      return reply(200, card("Charles Town", [
        { number: 1, name: "El Papacito", jockey: "M Santaella", trainer: "R W Brown", barrier: 1, age: 3, sex: "G", sire: "Real Sire", dam: "Real Dam", scratched: false },
        { number: 2, name: "Only On FormFav", jockey: "A Rider", scratched: false },
      ]));
    }
    return reply(404, { detail: "Not found" });
  });
  const body = await race(`date=${TODAY}&track=charles-town&race=1&country=us`);
  const matched = body.form.runners[0];
  const missing = body.form.runners[1];
  assert.equal(body.form.surface, "turf");
  assert.equal(matched.mlOdds, "5-2");
  assert.equal(matched.ml_odds, "5-2");
  assert.equal(matched.owner, "Ada Owner");
  assert.equal(matched.breeder, "Real Breeder");
  assert.equal(matched.damSire, "Broodmare Sire");
  assert.equal(matched.broodmareSire, "Broodmare Sire");
  assert.equal(matched.stateBred, null);
  assert.equal(matched.bred, null);
  assert.equal(matched.sire, "Real Sire");
  assert.equal(missing.mlOdds, null);
  assert.equal(missing.owner, null);
  assert.equal(missing.breeder, null);
  assert.equal(missing.damSire, null);
  assert.equal(JSON.stringify(body).includes("8-1"), false);
  assert.equal(JSON.stringify(body).includes("Not On This Card"), false);
});

test("two tracks with the same folded name do not lend a morning line", async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  formFav.setFormFavFetch(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === "/v1/form") return reply(200, { ...card("Charles Town", [{ number: 1, name: "El Papacito", scratched: false }]), date: day });
    return reply(404, { detail: "Not found" });
  });
  const body = await race(`date=${day}&track=charles-town&race=1&country=us`);
  assert.equal(body.form.surface, null);
  assert.equal(body.form.runners[0].mlOdds, null);
  assert.equal(body.form.runners[0].owner, null);
});

test("a surface or morning line FormFav itself published is kept, and a condition is not treated as a surface", async () => {
  formFav.setFormFavFetch(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === "/v1/form") {
      return reply(200, { ...card("Some Other Track", [
        { number: 1, name: "Printed Horse", mlOdds: "7/2", stateBred: "KY", owner: "Printed Owner", breeder: "Printed Breeder", damSire: "Printed Damsire", scratched: false },
      ]), surface: "Dirt" });
    }
    return reply(404, { detail: "Not found" });
  });
  const body = await race(`date=${TODAY}&track=some-other-track&race=1&country=us`);
  assert.equal(body.form.condition, "Fast");
  const runner = body.form.runners[0];
  assert.equal(body.form.surface, "dirt");
  assert.equal(runner.mlOdds, "7/2");
  assert.equal(runner.ml_odds, "7/2");
  assert.equal(runner.stateBred, "KY");
  assert.equal(runner.bred, "KY");
  assert.equal(runner.owner, "Printed Owner");
  assert.equal(runner.breeder, "Printed Breeder");
  assert.equal(runner.damSire, "Printed Damsire");
  assert.equal(runner.broodmareSire, "Printed Damsire");
});
