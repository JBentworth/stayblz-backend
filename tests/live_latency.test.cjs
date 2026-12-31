// Live SB-043 / SB-045: a Parx slug finds the published card, workspaces stay per person,
// and background jobs cannot take every PostgREST slot.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FRESH_CACHE = "on";
process.env.USER_CACHE = "on";
process.env.FORMFAV_SAVED = "on";
process.env.FORMFAV_INDEX = "off";
process.env.FORMFAV_API_KEY = "fk_test_only_latency_key";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const { supabase } = require("../dist/lib/supabase");
const { clearUserCache } = require("../dist/lib/userCache");
const { databaseFetch, resetDatabaseGate, runAsBackground, runAsHttp, DatabaseBusyError } = require("../dist/lib/dbGate");

const TODAY = new Date().toISOString().slice(0, 10);
const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let database, db, server, origin, annToken, benToken;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id,email) values($1,$2),($3,$4)", [
    ann, "ann@example.test",
    ben, "ben@example.test",
  ]);
  annToken = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  benToken = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  formFav.setFormFavFetch(async () => new Response(JSON.stringify({ detail: "down" }), { status: 503, headers: { "Content-Type": "application/json" } }));
  const track = (await db.query(
    "insert into racing_tracks (code, name, country, breed, source) values ('PRX', 'Parx Racing', 'US', 'thoroughbred', 'theracingapi') returning id",
  )).rows[0].id;
  const day = (await db.query(
    "insert into racing_days (track_id, race_date, status, published_at, source) values ($1, $2, 'published', now(), 'theracingapi') returning id",
    [track, TODAY],
  )).rows[0].id;
  const race = (await db.query(
    "insert into racing_races (day_id, race_number, name, surface, status) values ($1, 2, 'Allowance', 'dirt', 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horse = (await db.query(
    "insert into racing_horses (name, sire, dam) values ('Parx Runner', 'Sire', 'Dam') returning id",
  )).rows[0].id;
  await db.query(
    "insert into racing_runners (race_id, horse_id, program_number) values ($1, $2, '1')",
    [race, horse],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  formFav.setFormFavFetch(null);
  auth.destroySession(annToken);
  auth.destroySession(benToken);
  clearUserCache();
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function json(token, path, status = 200) {
  const response = await fetch(origin + path, { headers: token ? { Authorization: "Bearer " + token } : {} });
  const text = await response.text();
  assert.equal(response.status, status, path + " → " + text);
  return JSON.parse(text);
}

test("Parx race 2 is served from the published card when FormFav is down", async () => {
  formFav.clearFormFavReadCache();
  const started = Date.now();
  const body = await json(annToken, `/api/stayblz-data/formfav/race?date=${TODAY}&track=parx&race=2&race_code=gallops&country=us&timezone=America/New_York`);
  assert.equal(body.form.runners[0].name, "Parx Runner");
  assert.equal(body.saved, true);
  assert.ok(Date.now() - started < 1_500, "published Parx card took " + (Date.now() - started) + "ms");
});

test("workspaces stay on the signed-in person", async () => {
  clearUserCache();
  const annList = await json(annToken, "/api/workspaces");
  const benList = await json(benToken, "/api/workspaces");
  assert.equal(Array.isArray(annList.stables), true);
  assert.equal(Array.isArray(benList.stables), true);
  const created = await fetch(origin + "/api/workspaces", {
    method: "POST",
    headers: { Authorization: "Bearer " + annToken, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ann Barn" }),
  });
  assert.equal(created.status, 201);
  const annAfter = await json(annToken, "/api/workspaces");
  const benAfter = await json(benToken, "/api/workspaces");
  assert.equal(annAfter.stables.some((row) => row.name === "Ann Barn"), true);
  assert.equal(benAfter.stables.some((row) => row.name === "Ann Barn"), false);
});

test("stale catalog meetings answer without waiting on a hung FormFav refresh", async () => {
  await db.query("delete from formfav_archive");
  await db.query("delete from formfav_snapshots");
  await db.query("delete from formfav_cards");
  await db.query("delete from formfav_meetings");
  await db.query(
    `insert into formfav_meetings (code, race_date, slug, timezone, country, track, abandoned, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 'America/New_York', 'us', 'Gulfstream Park', false, '2026-12-18T18:04:00.000Z')`,
    [TODAY],
  );
  await db.query(
    `insert into formfav_cards (code, race_date, slug, race_number, country, track, race_name, race_class, distance, field_size, last_seen_at)
     values ('gallops', $1::date, 'gulfstream-park', 1, 'us', 'Gulfstream Park', 'Maiden', 'MDN', '6f', 1, '2026-12-18T18:04:00.000Z')`,
    [TODAY],
  );
  formFav.clearFormFavReadCache();
  formFav.setFormFavFetch(() => new Promise(() => undefined));
  const started = Date.now();
  const body = await json(annToken, `/api/stayblz-data/formfav/meetings?from=${TODAY}&race_codes=gallops&timezones=America/New_York&countries=us`);
  const elapsed = Date.now() - started;
  assert.ok(body.meetings.length >= 1, JSON.stringify(body.meetings));
  assert.ok(elapsed < 800, "stored meetings took " + elapsed + "ms");
  formFav.setFormFavFetch(async () => new Response(JSON.stringify({ detail: "down" }), { status: 503, headers: { "Content-Type": "application/json" } }));
});

test("a live database waiter is served before a queued background waiter", async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "8";
    resetDatabaseGate();
    let release;
    let hang = true;
    const held = [];
    const capped = databaseFetch(() => {
      if (!hang) return Promise.resolve(new Response("ok", { status: 200 }));
      return new Promise((resolve) => {
        held.push(() => resolve(new Response("ok", { status: 200 })));
        if (held.length === 8) release = () => held.splice(0, 8).forEach((go) => go());
      });
    });
    const filling = runAsHttp(() => Promise.all(Array.from({ length: 8 }, () => capped("http://db.example/rest"))));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const order = [];
    const background = runAsBackground(() => capped("http://db.example/bg").then(() => order.push("background")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const live = runAsHttp(() => capped("http://db.example/live").then(() => order.push("live")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    hang = false;
    release();
    await Promise.race([live, new Promise((_, reject) => setTimeout(() => reject(new Error("live waiter stayed queued")), 500))]);
    assert.equal(order[0], "live");
    await Promise.all([filling, background, live]);
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
    resetDatabaseGate();
  }
});

test("background jobs cannot take every PostgREST slot", async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "8";
    resetDatabaseGate();
    let release;
    const held = [];
    const capped = databaseFetch(() => new Promise((resolve) => {
      held.push(() => resolve(new Response("ok", { status: 200 })));
      if (held.length === 2) release = () => held.forEach((go) => go());
    }));
    const background = runAsBackground(() => Promise.all(Array.from({ length: 2 }, () => capped("http://db.example/rest"))));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    await assert.rejects(
      () => runAsBackground(() => capped("http://db.example/rest")),
      (error) => error instanceof DatabaseBusyError,
    );
    assert.ok(Date.now() - started >= 1_500, "background wait was too short");
    const live = runAsHttp(() => capped("http://db.example/rest"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    release();
    assert.equal((await live).status, 200);
    await background;
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
    resetDatabaseGate();
  }
});

test("a live page read waits past 2 seconds for a free PostgREST slot", async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "8";
    resetDatabaseGate();
    let release;
    let hang = true;
    const held = [];
    const capped = databaseFetch(() => {
      if (!hang) return Promise.resolve(new Response("ok", { status: 200 }));
      return new Promise((resolve) => {
        held.push(() => resolve(new Response("ok", { status: 200 })));
        if (held.length === 8) release = () => held.splice(0, 8).forEach((go) => go());
      });
    });
    const filling = runAsHttp(() => Promise.all(Array.from({ length: 8 }, () => capped("http://db.example/rest"))));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    const live = runAsHttp(() => capped("http://db.example/live"));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(held.length, 8, "the live read should still be waiting after 2 seconds");
    hang = false;
    release();
    assert.equal((await live).status, 200);
    assert.ok(Date.now() - started >= 2_400, "the live read gave up at the old 2 second queue");
    await filling;
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
    else process.env.DB_REQUEST_GATE = previousGate;
    if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
    else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
    resetDatabaseGate();
  }
});
