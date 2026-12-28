const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.USER_CACHE = "on";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const cache = require("../dist/lib/userCache");

const dan = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, token, horseA, raceId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2)", [dan, "dan@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [dan, "dan@example.test", "Dan", "Dale"]);
  token = auth.createSession({ id: dan, username: "dan@example.test", displayName: "Dan Dale", role: "member", email: "dan@example.test" });
  const track = (await db.query("insert into racing_tracks(code,name,country) values('SA','Santa Anita','US') returning id")).rows[0].id;
  const day = (await db.query("insert into racing_days(track_id,race_date,status,published_at) values($1,'2026-12-22','published',now()) returning id", [track])).rows[0].id;
  raceId = (await db.query("insert into racing_races(day_id,race_number,name,status,race_type) values($1,4,'Santa Anita Stakes','scheduled','stakes') returning id", [day])).rows[0].id;
  horseA = (await db.query("insert into racing_horses(name,sire,dam,dam_sire,sex,foaled_year,color,breed) values('Data Runner','Into Mischief','Fast Lady','Storm Cat','colt',2022,'bay','thoroughbred') returning id")).rows[0].id;
  await db.query("insert into racing_runners(race_id,horse_id,program_number) values($1,$2,'1')", [raceId, horseA]);
  await db.query("insert into racing_follows(user_id,kind,horse_id) values($1,'horse',$2)", [dan, horseA]);
  await db.query(
    "insert into member_dashboard (user_id, last_seen_at) values ($1, now() - interval '2 days') on conflict (user_id) do update set last_seen_at = excluded.last_seen_at",
    [dan],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
  delete process.env.USER_CACHE;
  cache.clearUserCache();
});

async function call(url, { body, method } = {}) {
  const started = Date.now();
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json(), ms: Date.now() - started };
}

test("a dashboard visit keeps the saved growth answer current and leaves other saved answers", async () => {
  cache.clearUserCache();
  let alertLoads = 0;
  await cache.rememberUser(dan, "alerts:probe", async () => {
    alertLoads += 1;
    return { n: alertLoads };
  });

  const first = await call("/api/dashboard/growth");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.ok(first.data.sinceLastVisit.items.find((item) => item.horseId === horseA && item.kind === "entry"), JSON.stringify(first.data.sinceLastVisit));

  let growthReads = 0;
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) => {
    if (table === "member_dashboard") growthReads += 1;
    return originalFrom(table);
  };
  try {
    const warm = await call("/api/dashboard/growth");
    assert.equal(warm.status, 200);
    assert.equal(warm.ms < 800, true, "warm growth took " + warm.ms + "ms");
    assert.equal(growthReads, 0, "warm growth rebuilt from the database");
    assert.deepEqual(warm.data.sinceLastVisit.items, first.data.sinceLastVisit.items);

    const visit = await call("/api/dashboard/visit", { body: {} });
    assert.equal(visit.status, 200);
    assert.equal(visit.data.saved, true);
    const afterVisit = await call("/api/dashboard/growth");
    assert.equal(afterVisit.status, 200);
    assert.equal(afterVisit.data.sinceLastVisit.items.length, 0);
    assert.equal(afterVisit.ms < 800, true, "growth after visit took " + afterVisit.ms + "ms");

    const alerts = await cache.rememberUser(dan, "alerts:probe", async () => {
      alertLoads += 1;
      return { n: alertLoads };
    });
    assert.deepEqual(alerts, { n: 1 });
    assert.equal(alertLoads, 1);

    await db.query("update accounts set country='US', racing_role='owner' where id=$1", [dan]);
    const stale = await call("/api/dashboard/growth");
    assert.equal(stale.data.checklist.steps.find((step) => step.id === "profile").completed, false);

    const dismissed = await call("/api/dashboard/checklist/dismiss", { body: {} });
    assert.equal(dismissed.data.saved, true);
    const hidden = await call("/api/dashboard/growth");
    assert.equal(hidden.data.checklist.dismissed, true);

    const viewed = await call("/api/dashboard/growth/events", { body: { event: "onboarding_strip_viewed", surface: "dashboard" } });
    assert.equal(viewed.status, 200, JSON.stringify(viewed.data));
    growthReads = 0;
    const afterView = await call("/api/dashboard/growth");
    assert.equal(afterView.status, 200);
    assert.equal(growthReads, 0, "a view event dropped the saved growth answer");
    assert.equal(afterView.ms < 800, true, "growth after a view event took " + afterView.ms + "ms");
  } finally {
    supabase.from = originalFrom;
  }
});
