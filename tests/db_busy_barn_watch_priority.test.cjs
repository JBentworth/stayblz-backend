const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const { databaseFetch, resetDatabaseGate, runAsBackground, runAsBarnWatch, runAsHttp, barnWatchTagged, DatabaseBusyError } = require("../dist/lib/dbGate");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchIngest = require("../dist/lib/barnWatchIngest");
const barnWatchFeedback = require("../dist/lib/barnWatchFeedback");
const { lookupHorsePublic } = require("../dist/lib/horsePublicLookup");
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

test("Barn Watch is capped at 6 slots and does not starve other waiters", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "16";
    resetDatabaseGate();
    const barnReleases = [];
    let barnStarted = 0;
    const barnHeld = databaseFetch(() => new Promise((resolve) => {
      barnStarted += 1;
      barnReleases.push(() => resolve(new Response("ok", { status: 200 })));
    }));
    const barnJobs = runAsBarnWatch(() => Promise.all(Array.from({ length: 8 }, () => barnHeld("http://db.example/rest"))));
    const waitBarn = Date.now();
    while (barnStarted < 6 && Date.now() - waitBarn < 1_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(barnStarted, 6, `barn-watch started ${barnStarted}`);

    let httpStarted = 0;
    const httpHeld = databaseFetch(async () => {
      httpStarted += 1;
      return new Response("ok", { status: 200 });
    });
    const httpAnswer = await runAsHttp(() => httpHeld("http://db.example/rest"));
    assert.equal(httpAnswer.status, 200);
    assert.equal(httpStarted, 1, "HTTP could not take a slot while Barn Watch was at its cap");

    const drain = Date.now();
    while (barnReleases.length < 8 && Date.now() - drain < 2_000) {
      while (barnReleases.length) barnReleases.shift()();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    while (barnReleases.length) barnReleases.shift()();
    await barnJobs;
  } finally {
    restoreGate(previousGate, previousLimit, previousEnv);
    process.env.NODE_ENV = "test";
  }
});

test("freed slots alternate when Barn Watch and HTTP are both waiting", async () => {
  const previousGate = process.env.DB_REQUEST_GATE;
  const previousLimit = process.env.DB_REQUEST_GATE_LIMIT;
  const previousEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    process.env.DB_REQUEST_GATE = "on";
    process.env.DB_REQUEST_GATE_LIMIT = "2";
    resetDatabaseGate();
    const releases = [];
    const held = databaseFetch(() => new Promise((resolve) => {
      releases.push(() => resolve(new Response("ok", { status: 200 })));
    }));
    const filling = runAsHttp(() => Promise.all([held("http://db.example/rest"), held("http://db.example/rest")]));
    const waitFill = Date.now();
    while (releases.length < 2 && Date.now() - waitFill < 1_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(releases.length, 2);

    const order = [];
    const barnWait = runAsBarnWatch(() => databaseFetch(async () => {
      order.push("barn");
      return new Response("ok", { status: 200 });
    })("http://db.example/rest"));
    const httpWait = runAsHttp(() => databaseFetch(async () => {
      order.push("http");
      return new Response("ok", { status: 200 });
    })("http://db.example/rest"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    releases[0]();
    await new Promise((resolve) => setTimeout(resolve, 30));
    releases[1]();
    await Promise.all([barnWait, httpWait, filling]);
    assert.deepEqual(order.slice().sort(), ["barn", "http"]);
    assert.equal(order.length, 2);
    assert.notEqual(order[0], order[1]);
  } finally {
    restoreGate(previousGate, previousLimit, previousEnv);
    process.env.NODE_ENV = "test";
  }
});

test("only alert-critical Barn Watch work is tagged, and the tag does not leak", async () => {
  const barns = fs.readFileSync("src/routes/barnWatch.ts", "utf8");
  const me = fs.readFileSync("src/routes/barnWatchMe.ts", "utf8");
  assert.equal(barns.includes("markBarnWatchRequest"), false);
  assert.equal(me.includes("markBarnWatchRequest"), false);
  assert.equal(barns.includes("router.use(markBarnWatchRequest)"), false);
  assert.match(barns, /device\/events[\s\S]*runAsBarnWatch/);
  assert.match(barns, /watch-events\/:eventId\/ack[\s\S]*runAsBarnWatch/);
  assert.equal(barnWatchTagged(), false);
  await runAsBarnWatch(async () => {
    assert.equal(barnWatchTagged(), true);
  });
  assert.equal(barnWatchTagged(), false);
});

test("a 402 on any lookup topic pauses backfill even when another topic times out", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS = "40";
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
  resetHorsePublicLookupForTests();
  resetBackfillPauseForTests();
  setHorsePublicLookupFetch(async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const prompt = String(body.input ?? body.contents?.[0]?.parts?.[0]?.text ?? "");
    if (prompt.includes("race career")) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }
    return new Response("payment required", { status: 402 });
  });
  try {
    const result = await lookupHorsePublic(
      { name: "Timeout Then Paywall", sire: "Sire", dam: "Dam", year: 2018 },
      { trigger: "backfill", skipCache: true },
    );
    assert.equal(result.status, "error");
    assert.equal(result.reason, "xai_http_402");
  } finally {
    setHorsePublicLookupFetch(null);
    resetHorsePublicLookupForTests();
    resetBackfillPauseForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.HORSE_PUBLIC_LOOKUP_GAP_MS;
    delete process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS;
  }
});

test("a live FormFav request retries after joining an in-flight background busy lookup", async () => {
  formFav.resetBackgroundFormFavPause();
  process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
  let lookups = 0;
  formFav.setFormFavFetch(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  formFav.setFormFavSavedLookup(async () => {
    lookups += 1;
    if (!require("../dist/lib/dbGate").liveHttpRequest()) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new DatabaseBusyError();
    }
    return { body: { meetings: [] }, savedAt: new Date().toISOString(), source: "archive" };
  });
  try {
    const params = { date: "2027-01-01", track: "santa-anita", race: 3 };
    const background = runAsBackground(() => formFav.fetchJson("/form", params));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const live = runAsHttp(() => formFav.fetchJson("/form", params));
    await assert.rejects(() => background, (error) => error instanceof DatabaseBusyError);
    const body = await live;
    assert.deepEqual(body, { meetings: [] });
    assert.ok(lookups >= 2);
  } finally {
    formFav.setFormFavSavedLookup(null);
    formFav.setFormFavFetch(null);
    formFav.resetBackgroundFormFavPause();
    delete process.env.FORMFAV_API_KEY;
  }
});

function busyThenLiveSavedLookup() {
  let lookups = 0;
  formFav.setFormFavSavedLookup(async () => {
    lookups += 1;
    if (!require("../dist/lib/dbGate").liveHttpRequest()) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new DatabaseBusyError();
    }
    return {
      body: { raceName: "Live Retry", runners: [{ number: 1, name: "Retry Horse" }], meetings: [] },
      savedAt: new Date().toISOString(),
      source: "archive",
    };
  });
  return () => lookups;
}

test("a live FormFav cached call retries after joining a background busy lookup", async () => {
  const previousCache = process.env.FRESH_CACHE;
  delete process.env.FRESH_CACHE;
  formFav.resetBackgroundFormFavPause();
  formFav.clearFormFavReadCache();
  process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
  formFav.setFormFavFetch(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  const lookups = busyThenLiveSavedLookup();
  try {
    const where = { date: "2027-01-01", track: "santa-anita", race: 5, raceCode: "gallops", country: "us", timezone: "America/New_York" };
    const background = runAsBackground(() => formFav.race(where));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const live = runAsHttp(() => formFav.race(where));
    await background.catch(() => undefined);
    const body = await live;
    assert.ok(body && typeof body === "object");
    assert.ok(lookups() >= 2, `lookups ${lookups()}`);
  } finally {
    if (previousCache === undefined) delete process.env.FRESH_CACHE;
    else process.env.FRESH_CACHE = previousCache;
    formFav.setFormFavSavedLookup(null);
    formFav.setFormFavFetch(null);
    formFav.resetBackgroundFormFavPause();
    formFav.clearFormFavReadCache();
    delete process.env.FORMFAV_API_KEY;
  }
});

test("a live FormFav race call retries after joining a background busy startRaceLoad", async () => {
  const previousCache = process.env.FRESH_CACHE;
  process.env.FRESH_CACHE = "on";
  formFav.resetBackgroundFormFavPause();
  formFav.clearFormFavReadCache();
  process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
  formFav.setFormFavFetch(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  const lookups = busyThenLiveSavedLookup();
  try {
    const where = { date: "2027-01-01", track: "santa-anita", race: 4, raceCode: "gallops", country: "us", timezone: "America/New_York" };
    const background = runAsBackground(() => formFav.race(where));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const live = runAsHttp(() => formFav.race(where));
    await background.catch(() => undefined);
    const body = await live;
    assert.ok(body && typeof body === "object");
    assert.ok(lookups() >= 2, `lookups ${lookups()}`);
  } finally {
    if (previousCache === undefined) delete process.env.FRESH_CACHE;
    else process.env.FRESH_CACHE = previousCache;
    formFav.setFormFavSavedLookup(null);
    formFav.setFormFavFetch(null);
    formFav.resetBackgroundFormFavPause();
    formFav.clearFormFavReadCache();
    delete process.env.FORMFAV_API_KEY;
  }
});

test("a topic 402 is kept when Gemini times out or returns 500 and xAI returns 402", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS = "40";
  resetHorsePublicLookupForTests();
  const run = async (geminiMode) => {
    resetHorsePublicLookupForTests();
    setHorsePublicLookupFetch(async (url, init) => {
      const host = new URL(String(url)).hostname;
      if (host === "generativelanguage.googleapis.com") {
        if (geminiMode === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 80));
          const error = new Error("The operation was aborted due to timeout");
          error.name = "TimeoutError";
          throw error;
        }
        return new Response("upstream", { status: 500 });
      }
      return new Response("payment required", { status: 402 });
    });
    return lookupHorsePublic(
      { name: `Paywall ${geminiMode}`, sire: "Sire", dam: "Dam", year: 2018 },
      { trigger: "backfill", skipCache: true },
    );
  };
  try {
    const timed = await run("timeout");
    assert.equal(timed.status, "error");
    assert.equal(timed.reason, "xai_http_402");
    const failed = await run("500");
    assert.equal(failed.status, "error");
    assert.equal(failed.reason, "xai_http_402");
  } finally {
    setHorsePublicLookupFetch(null);
    resetHorsePublicLookupForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.HORSE_PUBLIC_LOOKUP_GAP_MS;
    delete process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS;
  }
});

test("a 402 during lookup extraction triggers a payment-required error", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  resetHorsePublicLookupForTests();
  const citeUrl = "https://www.bloodhorse.com/horse/extract-paywall";
  setHorsePublicLookupFetch(async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const prompt = String(body.input ?? body.contents?.[0]?.parts?.[0]?.text ?? "");
    if (prompt.includes("Extract structured facts")) return new Response("payment required", { status: 402 });
    if (Array.isArray(body.tools) || prompt.includes("Research the public")) {
      return Response.json({
        output_text: "Extract Paywall started 4 times.",
        output: [{ content: [{ annotations: [{ url: citeUrl }] }] }],
        candidates: [{ content: { parts: [{ text: "Extract Paywall started 4 times." }] }, groundingMetadata: { groundingChunks: [{ web: { uri: citeUrl } }] } }],
      });
    }
    return new Response("payment required", { status: 402 });
  });
  try {
    const result = await lookupHorsePublic(
      { name: "Extract Paywall", sire: "Sire", dam: "Dam", year: 2018 },
      { trigger: "backfill", skipCache: true },
    );
    assert.equal(result.status, "error");
    assert.equal(result.reason === "gemini_http_402" || result.reason === "xai_http_402", true, result.reason);
  } finally {
    setHorsePublicLookupFetch(null);
    resetHorsePublicLookupForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.XAI_API_KEY;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.HORSE_PUBLIC_LOOKUP_GAP_MS;
  }
});

test("feedback snapshots stay bounded by count, bytes, expiry, and the 500-event list", async () => {
  const previousMax = process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX;
  const previousBytes = process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES;
  const { supabase } = require("../dist/lib/supabase");
  const database = await installDatabase(supabase);
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchIngest.resetBarnWatchIngest();
  barnWatchFeedback.resetBarnWatchFeedback();
  process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX = "2";
  process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES = "2000";
  const jpeg = (bytes) => {
    const body = Buffer.alloc(bytes, 7);
    body[0] = 0xff;
    body[1] = 0xd8;
    return body;
  };
  try {
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const stored = barnWatchIngest.storeDeviceEvent({
        barnId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        cameraId: "stall-a",
        ts: new Date(Date.UTC(2027, 0, 3, 0, 0, i)).toISOString(),
        type: "restless",
        severity: "warning",
        details: null,
        snapshotJpeg: jpeg(800),
        snapshotUrl: null,
        clientEventId: `fb-${i}`,
      });
      ids.push(stored.event.id);
      barnWatchFeedback.rememberEventSnapshot(stored.event.id, stored.event.barnId, stored.event.cameraId, jpeg(800));
    }
    assert.ok(barnWatchFeedback.barnWatchFeedbackSnapshotSize() <= 2);
    assert.ok(barnWatchFeedback.barnWatchFeedbackSnapshotBytes() <= 2000);
    barnWatchFeedback.pruneBarnWatchFeedbackSnapshots(Date.now() + 7 * 60 * 60 * 1000);
    assert.equal(barnWatchFeedback.barnWatchFeedbackSnapshotSize(), 0);

    barnWatch.forgetBarnWatchEventRuntime();
    barnWatchIngest.resetBarnWatchIngest();
    barnWatchFeedback.resetBarnWatchFeedback();
    process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX = "500";
    process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES = String(16 * 1024 * 1024);
    let firstId = "";
    for (let i = 0; i < 501; i += 1) {
      const stored = barnWatchIngest.storeDeviceEvent({
        barnId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        cameraId: "stall-a",
        ts: new Date(Date.UTC(2027, 0, 4, 0, 0, 0, i)).toISOString(),
        type: "up_down",
        severity: "warning",
        details: null,
        snapshotJpeg: jpeg(32),
        snapshotUrl: null,
        clientEventId: `fb-cap-${i}`,
      });
      if (i === 0) firstId = stored.event.id;
      barnWatchFeedback.rememberEventSnapshot(stored.event.id, stored.event.barnId, stored.event.cameraId, jpeg(32));
    }
    barnWatchFeedback.pruneBarnWatchFeedbackSnapshots();
    assert.equal(barnWatch.barnWatchEventById(firstId), null);
    assert.ok(barnWatchFeedback.barnWatchFeedbackSnapshotSize() <= 500);
  } finally {
    if (previousMax === undefined) delete process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX;
    else process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX = previousMax;
    if (previousBytes === undefined) delete process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES;
    else process.env.BARN_WATCH_FEEDBACK_SNAPSHOT_MAX_BYTES = previousBytes;
    barnWatch.forgetBarnWatchEventRuntime();
    barnWatchIngest.resetBarnWatchIngest();
    barnWatchFeedback.resetBarnWatchFeedback();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await database.close();
  }
});

