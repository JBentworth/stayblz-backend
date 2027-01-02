// Career-summary used to scan horse_career_starts with ilike on horse_name.
// Handoff lists used select(*) and one unbounded IN read. These checks keep the
// indexed horse_key lookup and the per-viewer cache.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";
process.env.USER_CACHE = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const career = require("../dist/lib/horseCareerStore");
const { forgetUserKey } = require("../dist/lib/userCache");

const ann = "a1111111-1111-4111-8111-111111111111";
const bea = "b2222222-2222-4222-8222-222222222222";
let database, db, server, origin, annToken, beaToken, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann-speed@example.test", bea, "bea-speed@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ann', last_name='Speed' where id=$1", [ann, "ann-speed@example.test"]);
  await db.query("update accounts set email=$2, first_name='Bea', last_name='Speed' where id=$1", [bea, "bea-speed@example.test"]);
  horseId = (await db.query(
    `insert into owner_horses(owner_id, name, breed, sex, foaled_year, formfav_name, formfav_code, formfav_key, formfav_linked_at)
     values ($1, 'Speed Horse', 'Thoroughbred', 'mare', 2018, 'Speed Horse', 'gallops', 'gallops|speed horse', now()) returning id`,
    [ann],
  )).rows[0].id;
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_norm, race_number, finish_position)
     values ('gallops|speed horse', 'Different Spelling', 'sporting_life', '2026-05-01', 'churchill', 4, 1),
            ('gallops|speed horse', 'Different Spelling', 'sporting_life', '2026-06-01', 'churchill', 5, 2)`,
  );
  annToken = auth.createSession({ id: ann, username: "ann-speed@example.test", displayName: "Ann Speed", role: "member", email: "ann-speed@example.test" });
  beaToken = auth.createSession({ id: bea, username: "bea-speed@example.test", displayName: "Bea Speed", role: "member", email: "bea-speed@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(annToken);
  auth.destroySession(beaToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, token) {
  const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token, "User-Agent": "StayblzTest/1" } });
  return { status: response.status, data: await response.json().catch(() => null) };
}

test("career starts are counted from the indexed horse key, not a name scan", async () => {
  const summary = await career.mergeCareerStarts(
    { name: "Speed Horse", formfav_name: "Speed Horse", formfav_code: "gallops", formfav_key: "gallops|speed horse" },
    { starts: null, wins: null, seconds: null, thirds: null, earningsCents: null, peakFigure: null, peakFigureSource: null, source: null, citations: [], status: "unknown" },
  );
  assert.equal(summary.starts, 2);
  assert.equal(summary.wins, 1);
  assert.equal(summary.seconds, 1);

  const originalFrom = supabase.from.bind(supabase);
  let usedIlike = false;
  supabase.from = (table) => {
    const query = originalFrom(table);
    if (table === "horse_career_starts") {
      const originalIlike = query.ilike?.bind(query);
      query.ilike = (...args) => {
        usedIlike = true;
        return originalIlike(...args);
      };
    }
    return query;
  };
  try {
    const listed = await call(`/api/horses/${horseId}/career-summary`, annToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    assert.equal(listed.data.careerSummary.starts, 2);
    assert.equal(usedIlike, false);
  } finally {
    supabase.from = originalFrom;
  }
});

test("a career summary cache stays on the viewer who was allowed to read it", async () => {
  forgetUserKey(ann, `career-summary:${horseId}`);
  forgetUserKey(bea, `career-summary:${horseId}`);
  const owner = await call(`/api/horses/${horseId}/career-summary`, annToken);
  assert.equal(owner.status, 200, JSON.stringify(owner.data));
  const stranger = await call(`/api/horses/${horseId}/career-summary`, beaToken);
  assert.equal(stranger.status, 404, JSON.stringify(stranger.data));
});

test("handoff list reads stay on the signed-in sender", async () => {
  const listed = await call("/api/horse-handoffs", annToken);
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(Array.isArray(listed.data.handoffs), true);
  const other = await call("/api/horse-handoffs", beaToken);
  assert.equal(other.status, 200, JSON.stringify(other.data));
  assert.deepEqual(other.data.handoffs, []);
});
