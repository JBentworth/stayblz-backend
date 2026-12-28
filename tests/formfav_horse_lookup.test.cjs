// GET /stayblz-data/formfav/horse falls back to stored entries and career rows
// when the FormFav window and exact history miss. No fabricated starts or earnings.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_horse_lookup_key";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");
const { horseNamesAgree } = require("../dist/lib/formFavHorseLookup");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, server, origin, token;

const nyDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shift = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const TODAY = nyDate(new Date());
const AHEAD = shift(TODAY, 3); // past the index window (today+2)
const RECENT = shift(TODAY, -4);

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  formFav.setFormFavFetch(async () => new Response(JSON.stringify({ meetings: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
  index.setIndexStore(null);
  index.resetIndex();
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values ($1, 'gallops', 'oaklawn-park', 'us', 'Oaklawn Park', $2::jsonb)`,
    [
      AHEAD,
      JSON.stringify([
        {
          number: 7,
          name: "Claiming",
          distance: "1700m",
          startTime: `${AHEAD}T21:25:00.000Z`,
          purse: 35000,
          claimingPrice: 35000,
          runners: [
            { number: 7, name: "Classic Legacy (KY)", trainer: "Cipriano Contreras", barrier: 7 },
            { number: 8, name: "Classic Legacy", trainer: "Cipriano Contreras", barrier: 7 },
          ],
        },
      ]),
    ],
  );
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, trainer, finish_position, field_size)
     values
       ('gallops|stored starter', 'Stored Starter', 'sporting_life', $1, 'Churchill Downs', 'churchill-downs', 5, 'Stored Trainer', 1, 8),
       ('gallops|stored starter', 'Stored Starter', 'sporting_life', $2, 'Keeneland', 'keeneland', 3, 'Stored Trainer', 4, 9)`,
    [RECENT, shift(TODAY, -11)],
  );
});

after(async () => {
  formFav.setFormFavFetch(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

const FF = "/api/stayblz-data/formfav";

test("suffix names agree; a different bare name does not", () => {
  assert.equal(horseNamesAgree("Classic Legacy", "Classic Legacy (KY)"), true);
  assert.equal(horseNamesAgree("Classic Legacy (KY)", "Classic Legacy"), true);
  assert.equal(horseNamesAgree("Classic Legacy", "Classic Legend"), false);
});

test("an entered horse past the FormFav window is found from the stored card", async () => {
  const bare = await call(`${FF}/horse?name=Classic%20Legacy&code=gallops`);
  assert.equal(bare.status, 200, JSON.stringify(bare.data));
  assert.equal(bare.data.nextEntry.date, AHEAD);
  assert.equal(bare.data.nextEntry.track, "Oaklawn Park");
  assert.equal(bare.data.nextEntry.raceNumber, 7);
  assert.equal(bare.data.starts, 0);
  assert.equal(bare.data.wins, 0);
  assert.equal(bare.data.places, 0);
  assert.equal(bare.data.lastStart, null);
  assert.equal(bare.data.trainer, "Cipriano Contreras");
  assert.equal(bare.data.inWindow, false);
  assert.equal(bare.data.history.length, 1);
  assert.equal(bare.data.history[0].status, "pending");
  assert.equal(bare.data.history[0].position, null);
  assert.equal(bare.data.nextEntry.purse, 35000);
  assert.equal("earnings" in bare.data, false);
  assert.equal(bare.data.history[0].earnings, undefined);

  const suffixed = await call(`${FF}/horse?name=Classic%20Legacy%20(KY)&code=gallops`);
  assert.equal(suffixed.status, 200, JSON.stringify(suffixed.data));
  assert.equal(suffixed.data.nextEntry.raceNumber, 7);
  assert.equal(suffixed.data.starts, 0);
});

test("stored career finishes are counted; a race purse is not turned into starts", async () => {
  const found = await call(`${FF}/horse?name=Stored%20Starter&code=gallops`);
  assert.equal(found.status, 200, JSON.stringify(found.data));
  assert.equal(found.data.starts, 2);
  assert.equal(found.data.wins, 1);
  assert.equal(found.data.places, 1);
  assert.deepEqual(
    found.data.history.map((row) => [row.date, row.position, row.track]),
    [
      [RECENT, 1, "Churchill Downs"],
      [shift(TODAY, -11), 4, "Keeneland"],
    ],
  );
  assert.equal(found.data.history[0].purse ?? null, null);
});

test("an unknown horse stays 404", async () => {
  const missing = await call(`${FF}/horse?name=Nobody%20Entered&code=gallops`);
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error, "Not found.");
});
