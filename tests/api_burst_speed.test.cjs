// Cached race cards and per-person dashboard reads stay isolated and reuse a short memory.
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
process.env.FORMFAV_API_KEY = "fk_test_only_burst_key";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const { supabase } = require("../dist/lib/supabase");
const { clearUserCache } = require("../dist/lib/userCache");

const TODAY = new Date().toISOString().slice(0, 10);
const SAVED_AT = "2026-12-23T08:48:00.000Z";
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
  await db.query("insert into racing_notes(user_id,title,body) values($1,'Ann note','kept')", [ann]);
  annToken = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  benToken = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  formFav.setFormFavFetch(async () => new Response(JSON.stringify({ detail: "down" }), { status: 503, headers: { "Content-Type": "application/json" } }));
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

async function insertArchive(endpoint, params, response) {
  const fields = archive.classify(endpoint, params);
  const hash = archive.archiveHash(endpoint, params, response);
  await db.query(
    `insert into formfav_archive (endpoint, request_params, response, status_code, fetched_at, entity_type, entity_key, race_date, sha256)
     values ($1, $2::jsonb, $3::jsonb, 200, $4::timestamptz, $5, $6, $7::date, $8)`,
    [endpoint, JSON.stringify(params), JSON.stringify(response), SAVED_AT, fields.entityType, fields.entityKey, fields.raceDate, hash],
  );
}

test("a saved race card is reused from memory and does not call FormFav again", async () => {
  formFav.clearFormFavReadCache();
  await db.query("delete from formfav_archive");
  const params = { date: TODAY, track: "parx", race: "1", race_code: "gallops", country: "us", timezone: "America/New_York" };
  await insertArchive("/form", params, {
    date: TODAY,
    track: "Parx Racing",
    raceNumber: 1,
    raceName: "Maiden",
    numberOfRunners: 1,
    runners: [{ number: 1, name: "Real Horse", jockey: "J. Real", trainer: "T. Real", scratched: false }],
  });
  const path = `/api/stayblz-data/formfav/race?date=${TODAY}&track=parx&race=1&race_code=gallops&country=us&timezone=America/New_York`;
  const first = await json(annToken, path);
  assert.equal(first.saved, true);
  assert.equal(first.form.runners[0].name, "Real Horse");
  await db.query("delete from formfav_archive");
  const started = Date.now();
  const second = await json(annToken, path);
  assert.equal(second.form.runners[0].name, "Real Horse");
  assert.ok(Date.now() - started < 200, "cached race card took " + (Date.now() - started) + "ms");
});

test("dashboard summary stays on the signed-in person", async () => {
  clearUserCache();
  const annSummary = await json(annToken, "/api/my-racing/summary");
  const benSummary = await json(benToken, "/api/my-racing/summary");
  assert.equal(annSummary.notes, 1);
  assert.equal(benSummary.notes, 0);
  await db.query("insert into racing_notes(user_id,title,body) values($1,'Ann second','kept')", [ann]);
  const stale = await json(annToken, "/api/my-racing/summary");
  assert.equal(stale.notes, 1, "the short memory still holds Ann's earlier count");
  const created = await fetch(origin + "/api/my-racing/notes", {
    method: "POST",
    headers: { Authorization: "Bearer " + annToken, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Ann third", body: "fresh" }),
  });
  assert.equal(created.status, 201);
  const fresh = await json(annToken, "/api/my-racing/summary");
  assert.equal(fresh.notes, 3);
  const benAgain = await json(benToken, "/api/my-racing/summary");
  assert.equal(benAgain.notes, 0);
});

test("feature flags answer without waiting on a horse-table scan", async () => {
  const started = Date.now();
  const flags = await json(null, "/api/features");
  assert.equal(typeof flags.entriesAhead, "boolean");
  assert.ok(Date.now() - started < 200, "features took " + (Date.now() - started) + "ms");
});
