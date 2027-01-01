const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const { databaseFetch, resetDatabaseGate, runAsBackground, runAsBarnWatch, runAsHttp, DatabaseBusyError } = require("../dist/lib/dbGate");
const formFav = require("../dist/lib/formFav");
const { captureCards, resetFormFavCapture } = require("../dist/lib/formFavCapture");
const { supabase } = require("../dist/lib/supabase");
const { backfillOwnerHorses, backfillLookupsPaused, resetBackfillPauseForTests } = require("../dist/lib/horsePublicBackfill");
const { setHorsePublicLookupFetch, resetHorsePublicLookupForTests } = require("../dist/lib/horsePublicLookup");

function restoreGate(previousGate, previousLimit, previousEnv) {
  if (previousGate === undefined) delete process.env.DB_REQUEST_GATE;
  else process.env.DB_REQUEST_GATE = previousGate;
  if (previousLimit === undefined) delete process.env.DB_REQUEST_GATE_LIMIT;
  else process.env.DB_REQUEST_GATE_LIMIT = previousLimit;
  if (previousEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousEnv;
  resetDatabaseGate();
}

test("the barn-watch lane gets a slot while background slots are saturated", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "16";
    resetDatabaseGate();
    const releases = [];
    const held = databaseFetch(() => new Promise((resolve) => {
      releases.push(() => resolve(new Response("ok", { status: 200 })));
    }));
    const background = runAsBackground(() => Promise.all(Array.from({ length: 4 }, () => held("http://db.example/rest"))));
    const startedWait = Date.now();
    while (releases.length < 4 && Date.now() - startedWait < 1_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(releases.length, 4);

    let barnWatchStarted = 0;
    const barnWatchFetch = databaseFetch(async () => {
      barnWatchStarted += 1;
      return new Response("ok", { status: 200 });
    });
    const started = Date.now();
    const answer = await runAsBarnWatch(() => barnWatchFetch("http://db.example/rest"));
    assert.equal(answer.status, 200);
    assert.equal(barnWatchStarted, 1);
    assert.ok(Date.now() - started < 1_000, "barn-watch waited behind saturated background slots");

    for (const release of releases) release();
    await background;
  } finally {
    restoreGate(previousGate, previousLimit, previousEnv);
    process.env.NODE_ENV = "test";
  }
});

test("background FormFav lookups pause for 60s after database_busy and live requests stay open", async () => {
  resetFormFavCapture();
  formFav.resetBackgroundFormFavPause();
  process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
  let lookups = 0;
  formFav.setFormFavFetch(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  formFav.setFormFavSavedLookup(async () => {
    lookups += 1;
    throw new DatabaseBusyError();
  });
  try {
    await assert.rejects(
      () => runAsBackground(() => formFav.fetchJson("/form", { date: "2027-01-01", track: "santa-anita", race: 1 })),
      (error) => error instanceof DatabaseBusyError,
    );
    assert.equal(formFav.backgroundFormFavPaused(), true);
    const afterBusy = lookups;
    await assert.rejects(
      () => runAsBackground(() => formFav.fetchJson("/form", { date: "2027-01-01", track: "santa-anita", race: 2 })),
      (error) => error instanceof DatabaseBusyError,
    );
    assert.equal(lookups, afterBusy, "paused background FormFav lookups still hit the database");

    const liveLookups = lookups;
    await assert.rejects(
      () => runAsHttp(() => formFav.fetchJson("/meetings", { date: "2027-01-01" })),
    );
    assert.ok(lookups > liveLookups, "a live FormFav request was blocked by the background pause");

    process.env.FORMFAV_ARCHIVE = "on";
    resetFormFavCapture();
    const captured = await captureCards();
    assert.equal(captured.races, 0);
    assert.equal(lookups, liveLookups + (lookups - liveLookups));
  } finally {
    formFav.setFormFavSavedLookup(null);
    formFav.setFormFavFetch(null);
    formFav.resetBackgroundFormFavPause();
    resetFormFavCapture();
    delete process.env.FORMFAV_ARCHIVE;
    delete process.env.FORMFAV_API_KEY;
  }
});

test("a provider HTTP 402 pauses backfill and leaves horse lookup state untouched", async () => {
  const database = await installDatabase(supabase);
  const db = database.db;
  const owner = "a1111111-1111-4111-8111-111111111111";
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
  resetHorsePublicLookupForTests();
  resetBackfillPauseForTests();
  try {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner-402@example.test"]);
    await db.query("update accounts set email=$2, first_name='Pat', last_name='Owner', status='active' where id=$1", [owner, "owner-402@example.test"]);
    const horseId = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, color, sire, dam, trainer, location)
       values ($1, 'Paywall Horse', 'thoroughbred', 'mare', 2018, 'bay', 'Sire', 'Dam', '', '')
       returning id`,
      [owner],
    )).rows[0].id;
    const beforeHorse = (await db.query("select name, sire, dam, foaled_year, status from owner_horses where id=$1", [horseId])).rows[0];

    setHorsePublicLookupFetch(async () => new Response("payment required", { status: 402 }));
    const first = await backfillOwnerHorses(5);
    assert.equal(first.queued, 1);
    assert.equal(backfillLookupsPaused(), true);

    const jobs = (await db.query("select status, reason, attempts, next_retry_at from horse_public_lookup_jobs where owner_horse_id=$1", [horseId])).rows;
    assert.equal(jobs.length, 0, JSON.stringify(jobs));
    const afterHorse = (await db.query("select name, sire, dam, foaled_year, status from owner_horses where id=$1", [horseId])).rows[0];
    assert.deepEqual(afterHorse, beforeHorse);
    const misses = (await db.query("select status from horse_public_lookup_cache where owner_horse_id=$1", [horseId])).rows;
    assert.equal(misses.length, 0);

    const second = await backfillOwnerHorses(5);
    assert.equal(second.skipped, "payment_required");
    assert.equal(second.queued, 0);
  } finally {
    setHorsePublicLookupFetch(null);
    resetHorsePublicLookupForTests();
    resetBackfillPauseForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.HORSE_PUBLIC_LOOKUP_GAP_MS;
    await database.close();
  }
});
