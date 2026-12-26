// SB-070: cold GET /api/my-racing/race-watch must not wait on every slow formfav_history_horse lookup.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_race_watch_budget";
process.env.FORMFAV_INDEX = "off";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");
const { clearUserCache, peekUser } = require("../dist/lib/userCache");

const ann = "a1111111-1111-4111-8111-111111111111";
const nyDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const shift = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const TODAY = nyDate(new Date());
const TOMORROW = shift(TODAY, 1);
const OLD = shift(TODAY, -40);
const HISTORY_COUNT = 16;
const historyNames = Array.from({ length: HISTORY_COUNT }, (_, i) => `Budget Horse ${String(i + 1).padStart(2, "0")}`);
const ENTERED = "Entered Filly";

let database, db, server, origin, token, innerRpc, historyDelayMs = 0, historyCalls = 0;

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function fakeFormFav(url) {
  const u = new URL(url);
  const p = Object.fromEntries(u.searchParams);
  if (u.pathname === "/v1/form/meetings") {
    if (p.race_code === "gallops" && p.date === TOMORROW) {
      return reply(200, {
        date: p.date,
        raceType: p.race_code,
        meetings: [{ track: "Parx", slug: "parx", country: "us", abandoned: false, races: [{ raceNumber: 3, raceName: "Maiden" }] }],
      });
    }
    return reply(200, { date: p.date, raceType: p.race_code, meetings: [] });
  }
  if (u.pathname === "/v1/results/meeting" && p.race_code === "gallops" && p.date === TOMORROW && p.track === "parx") {
    return reply(200, {
      date: p.date,
      track: "Parx",
      races: [{
        raceNumber: 3,
        raceName: "Maiden",
        startTime: `${TOMORROW}T18:00:00Z`,
        resultStatus: "pending",
        abandoned: false,
        placings: [{ name: ENTERED, jockey: "A. Rider", trainer: "T. One", number: 1, position: null, scratched: false }],
      }],
    });
  }
  return reply(404, { detail: "Not Found" });
}

async function linkHorse(name) {
  const key = `gallops|${name.trim().replace(/\s+/g, " ").toLowerCase()}`;
  await db.query(
    "insert into virtual_horses (user_id, source, name, formfav_name, formfav_code, formfav_key, formfav_linked_at) values ($1, 'manual', $2, $2, 'gallops', $3, now())",
    [ann, name, key],
  );
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  innerRpc = supabase.rpc.bind(supabase);
  supabase.rpc = async (name, args) => {
    if (name === "formfav_history_horse") {
      historyCalls += 1;
      if (historyDelayMs) await new Promise((resolve) => setTimeout(resolve, historyDelayMs));
    }
    return innerRpc(name, args);
  };
  await db.query("insert into auth.users(id,email) values($1,$2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  const runners = [...historyNames, ENTERED].map((name, i) => ({
    key: `gallops|${name.trim().replace(/\s+/g, " ").toLowerCase()}`,
    name,
    position: (i % 4) + 1,
    jockey: "A. Rider",
    jockeyKey: "a rider",
    trainer: "T. One",
    trainerKey: "t one",
  }));
  const saved = await supabase.rpc("formfav_history_save_day", {
    p_code: "gallops",
    p_date: OLD,
    p_races: [{ slug: "parx", track: "Parx", country: "us", number: 4, name: "Old Allowance", runners }],
  });
  assert.equal(saved.error, null, saved.error?.message);
  for (const name of [...historyNames, ENTERED]) await linkHorse(name);
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  index.setIndexStore(null);
  index.resetIndex();
  await index.refreshIndex();
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  historyDelayMs = 0;
  if (innerRpc) supabase.rpc = innerRpc;
  formFav.setFormFavFetch(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  clearUserCache();
  delete process.env.USER_CACHE;
  if (token) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function watch() {
  const started = Date.now();
  const response = await fetch(origin + "/api/my-racing/race-watch", {
    headers: { Authorization: "Bearer " + token },
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return { elapsed: Date.now() - started, timing: response.headers.get("server-timing"), body: JSON.parse(text) };
}

test("fast formfav_history_horse lookups still enrich horses with no recent start", async () => {
  historyDelayMs = 0;
  historyCalls = 0;
  clearUserCache();
  const { body, timing } = await watch();
  assert.match(timing ?? "", /^race-watch;dur=\d+/);
  assert.equal(body.horses.length, HISTORY_COUNT + 1);
  const entered = body.horses.find((horse) => horse.name === ENTERED);
  assert.equal(entered.race.nextEntry.slug, "parx");
  assert.equal(entered.race.lastStart.date, OLD);
  assert.equal(entered.race.fromHistory, true);
  for (const name of historyNames) {
    const horse = body.horses.find((row) => row.name === name);
    assert.equal(horse.race.lastStart.date, OLD, name);
    assert.equal(horse.race.fromHistory, true, name);
  }
  assert.ok(historyCalls >= HISTORY_COUNT, "history lookups ran for horses with no window start");
});

test("many slow formfav_history_horse lookups cannot push race-watch past the enrichment budget", async () => {
  historyDelayMs = 600;
  historyCalls = 0;
  clearUserCache();
  const { elapsed, body, timing } = await watch();
  historyDelayMs = 0;
  assert.match(timing ?? "", /^race-watch;dur=\d+/);
  const timed = Number((timing ?? "").match(/dur=(\d+)/)?.[1]);
  assert.ok(elapsed < 1_800, "cold race-watch took " + elapsed + "ms");
  assert.ok(timed < 1_800, "Server-Timing race-watch dur=" + timed);
  assert.equal(body.horses.length, HISTORY_COUNT + 1, "every linked horse is still listed");
  const entered = body.horses.find((horse) => horse.name === ENTERED);
  assert.equal(entered.race.nextEntry.slug, "parx", "upcoming entries stay on the cold answer");
  assert.ok(historyCalls >= 1, "slow history lookups were attempted");
  const filled = body.horses.filter((horse) => horse.race?.lastStart?.date === OLD).length;
  assert.ok(filled < HISTORY_COUNT, "the budget skipped some slow history fills");
});

test("background warm-up fills skipped history without blocking the cold answer", async () => {
  process.env.USER_CACHE = "on";
  clearUserCache();
  historyDelayMs = 400;
  const first = await watch();
  assert.ok(first.elapsed < 1_800, "cold race-watch took " + first.elapsed + "ms");
  const started = Date.now();
  let cached = peekUser(ann, "race-watch");
  while (Date.now() - started < 4_000) {
    cached = peekUser(ann, "race-watch");
    if (Array.isArray(cached) && cached.filter((horse) => horse.race?.lastStart?.date === OLD).length === HISTORY_COUNT + 1) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  historyDelayMs = 0;
  assert.equal(
    cached.filter((horse) => horse.race?.lastStart?.date === OLD).length,
    HISTORY_COUNT + 1,
    "warm-up stored history for every linked horse",
  );
  const second = await watch();
  assert.ok(second.elapsed < 400, "warm cache took " + second.elapsed + "ms");
  assert.equal(second.body.horses.find((horse) => horse.name === ENTERED).race.nextEntry.slug, "parx");
  delete process.env.USER_CACHE;
  clearUserCache();
});
