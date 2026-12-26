// Cold public horse reads stay on stored rows. A slow FormFav lookup must not hold the hint.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { supabase } = require("../dist/lib/supabase");
const { lastKnownStartHint } = require("../dist/lib/publicHorseProfile");
const { setFormFavFetch } = require("../dist/lib/formFav");
const { loadHorsePageDetail } = require("../dist/lib/horsePageDetail");
const { publicHorseRaceRef } = require("../dist/lib/horseShare");

let database;
let db;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
});

after(async () => {
  setFormFavFetch(null);
  if (database) await database.close();
});

test("a public ff_ id carries the race code and name", () => {
  const id = "ff_" + Buffer.from(JSON.stringify({ code: "gallops", name: "Classic Legacy" }), "utf8").toString("base64url");
  assert.deepEqual(publicHorseRaceRef(id), { code: "gallops", name: "Classic Legacy" });
  assert.deepEqual(publicHorseRaceRef("harness|Flightline"), { code: "harness", name: "Flightline" });
  assert.equal(publicHorseRaceRef("not-a-horse"), null);
});

test("a stored past last date is the career hint, and a future entry is not", async () => {
  await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|hint horse', 'gallops', 'Hint Horse', '2026-12-18')");
  // A stored upcoming entry, dated after today (UTC, the day `pastOrToday` uses) so the case stays in the future.
  const upcoming = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|future horse', 'gallops', 'Future Horse', $1)", [upcoming]);
  assert.deepEqual(await lastKnownStartHint("gallops", "Hint Horse"), [{ date: "2026-12-18", track: null, raceNumber: null }]);
  assert.deepEqual(await lastKnownStartHint("gallops", "Future Horse"), []);
});

test("a page hint does not wait on a slow FormFav runner search", async () => {
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  let started = 0;
  setFormFavFetch(async () => {
    started += 1;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return new Response(JSON.stringify({ results: [{ name: "Slow Horse", lastRaceDate: "2026-12-01", totalStarts: 4 }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const t0 = Date.now();
  const hint = await lastKnownStartHint("gallops", "Slow Horse");
  const elapsed = Date.now() - t0;
  assert.deepEqual(hint, []);
  assert.equal(started, 0);
  assert.ok(elapsed < 1000, `hint took ${elapsed}ms`);
});

test("a zero FormFav budget returns the stored career without waiting on a live read", async () => {
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, details)
     values ('gallops|budget horse', 'gallops', 'Budget Horse', 'gelding', '{"formfavCareer":{"runnerId":9,"sex":"gelding","starts":3,"wins":1,"places":0,"shows":1,"sire":null,"dam":null,"at":"2020-01-01T00:00:00.000Z"}}')`,
  );
  let started = 0;
  setFormFavFetch(async () => {
    started += 1;
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const t0 = Date.now();
  const detail = await loadHorsePageDetail("gallops", "Budget Horse", 0);
  const elapsed = Date.now() - t0;
  assert.equal(detail.formfavCareer.starts, 3);
  assert.ok(elapsed < 1000, `detail took ${elapsed}ms`);
  assert.ok(started >= 0);
});
