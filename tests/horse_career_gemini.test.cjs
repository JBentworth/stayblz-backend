// Multi-source career history: Sporting Life first, Gemini only on a signed-in paid backfill.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";
process.env.CAREER_WEB_GEMINI_TIMEOUT_MS = "5000";
delete process.env.HORSE_WEB_LOOKUP_PRICE_CENTS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const {
  parseGeminiCareerStarts,
  setCareerGeminiFetch,
  resetCareerGeminiSpendForTests,
  backfillCareerWithGemini,
  CAREER_GEMINI_PARSER_VERSION,
  UNPUBLISHED_GEMINI_RACE,
} = require("../dist/lib/geminiCareerHistory");
const { setSportingLifeFetch } = require("../dist/lib/sportingLifeHistory");
const { mergeHistoryRows, careerStartToRace } = require("../dist/lib/publicHorseHistory");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";

function geminiBody(payload, grounded = true, thought = false) {
  const parts = [];
  if (thought) parts.push({ thought: true, text: "Searching public form for {not json}." });
  parts.push({ text: typeof payload === "string" ? payload : JSON.stringify(payload) });
  return {
    candidates: [
      {
        content: { parts },
        groundingMetadata: grounded
          ? {
              webSearchQueries: ["Dash For Cash career starts"],
              groundingChunks: [{ web: { uri: "https://www.aqha.com/dash-for-cash", title: "AQHA" } }],
            }
          : { groundingChunks: [] },
      },
    ],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
  };
}

const verifiedStarts = {
  horseName: "Gemini Dash",
  starts: [
    {
      date: "2024-06-01",
      track: "Los Alamitos",
      raceNumber: 5,
      distance: "350 yards",
      surface: "Dirt",
      raceClass: "Allowance",
      finishPosition: 1,
      fieldSize: 8,
      finalTime: "17.42",
      speedFigure: 92,
      jockey: "A Rider",
      trainer: "B Trainer",
      purse: 18000,
      claimingPrice: null,
      chartUrl: "https://www.losalamitos.com/chart/2024-06-01-5",
    },
  ],
};

const grounded = ["https://www.sportinglife.com/racing/profiles/horse/1072842"];

test("career parser keeps Chiringo starts with country suffix, Sporting Life dates, and no race number", () => {
  const kept = parseGeminiCareerStarts(
    {
      horseName: "Chiringo (KY)",
      starts: [
        { date: "18Dec26", track: "Oaklawn Park", finish: "3/12", raceClass: "Claiming", jockey: "Amir Mendoza" },
        { date: "12/04/2026", track: "Oaklawn Park", finishPosition: "4th of 8" },
        { date: "Dec 18, 2026", track: "Oaklawn Park", raceNumber: "Race 10", finishPosition: "3rd" },
        { date: "18 Dec 2026", track: "Oaklawn Park", finishPosition: "Won", fieldSize: 10 },
      ],
    },
    "Chiringo",
    grounded,
  );
  assert.equal(kept.length, 4);
  assert.equal(kept[0].raceDate, "2026-12-18");
  assert.equal(kept[0].finishPosition, 3);
  assert.equal(kept[0].fieldSize, 12);
  assert.equal(kept[0].raceNumber, null);
  assert.equal(kept[1].raceDate, "2026-12-04");
  assert.equal(kept[1].finishPosition, 4);
  assert.equal(kept[1].fieldSize, 8);
  assert.equal(kept[2].raceNumber, 10);
  assert.equal(kept[3].finishPosition, 1);
});

test("career parser accepts apostrophes, prose-wrapped JSON, and trailing commas", () => {
  const raw = `Here is the verified history:
\`\`\`json
{"horseName":"O'Brien","starts":[{"date":"2024-06-01","track":"Los Alamitos","finishPosition":1,"raceNumber":5,}],}
\`\`\``;
  const kept = parseGeminiCareerStarts(raw, "OBrien", grounded);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].finishPosition, 1);
  assert.deepEqual(parseGeminiCareerStarts({ horseName: "Street Lover", starts: verifiedStarts.starts }, "Street Love", grounded), []);
});

test("an unpublished Gemini race number stays hidden and merges with the stored FormFav start", () => {
  const race = careerStartToRace({
    horseKey: "gallops|chiringo",
    horseName: "Chiringo",
    source: "gemini_web",
    sourceHorseId: UNPUBLISHED_GEMINI_RACE,
    raceDate: "2026-12-18",
    trackName: "Oaklawn Park",
    trackNorm: "oaklawn-park",
    raceNumber: 1,
    raceType: "Claiming",
    breed: null,
    distance: "6f",
    surface: "Dirt",
    condition: null,
    finishPosition: 3,
    fieldSize: 12,
    jockey: "Amir Mendoza",
    trainer: "Genaro Garcia",
    odds: null,
    weight: null,
    postPosition: null,
    rating: 86,
    speedFigure: 86,
    winnerTime: null,
    finalTime: null,
    beatenLengths: null,
    purse: null,
    claimingPrice: null,
    chartUrl: null,
    sourceUrl: grounded[0],
  }, null);
  assert.equal(race.raceNumber, null);
  const merged = mergeHistoryRows([
    {
      date: "2026-12-18",
      track: "Oaklawn Park",
      raceNumber: 10,
      status: "finished",
      finishPosition: 3,
      fieldSize: 12,
      distance: "1207m",
      surface: "Good",
      raceClass: "CLAIMING",
      jockey: "Amir Mendoza",
      trainer: "Genaro Garcia",
      purse: 30000,
      claimingPrice: 12500,
      finalTime: null,
      video: null,
      raceType: "CLAIMING",
      breed: null,
      condition: null,
      finish: 3,
      odds: null,
      rating: null,
      speedFigure: null,
      winnerTime: null,
      chartUrl: null,
      replayUrl: null,
      source: "formfav",
      weight: null,
      postPosition: null,
    },
    race,
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].raceNumber, 10);
  assert.equal(merged[0].purse, 30000);
  assert.equal(merged[0].speedFigure, 86);
});

describe("career history Gemini waterfall", { concurrency: 1 }, () => {
  let database;
  let db;
  let server;
  let origin;
  let unpaid;
  let payer;
  let stableId;
  let geminiCalls = 0;
  let geminiPayload = verifiedStarts;
  let geminiGrounded = true;
  let geminiThought = false;
  const originalFetch = global.fetch;

  before(async () => {
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      if (target.hostname === "generativelanguage.googleapis.com") {
        geminiCalls += 1;
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        return new Response(JSON.stringify(geminiBody(geminiPayload, geminiGrounded, geminiThought)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected host " + target.hostname);
    };
    setCareerGeminiFetch(global.fetch);
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    stableId = (await db.query("insert into member_stables (name, owner_id) values ('Ben Barn', $1) returning id", [ben])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner')", [stableId, ben]);
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
      [ben],
    );
    unpaid = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    payer = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    setCareerGeminiFetch(null);
    setSportingLifeFetch(null);
    resetCareerGeminiSpendForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.CAREER_WEB_GEMINI_TIMEOUT_MS;
    for (const session of [unpaid, payer]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function get(path) {
    const response = await fetch(origin + path);
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  async function post(path, who, body, headers = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  test("strict validation rejects fabricated or malformed Gemini output", () => {
    const grounded = ["https://www.aqha.com/dash-for-cash"];
    assert.deepEqual(parseGeminiCareerStarts("not json", "Gemini Dash", grounded), []);
    assert.deepEqual(
      parseGeminiCareerStarts({ horseName: "Other Horse", starts: verifiedStarts.starts }, "Gemini Dash", grounded),
      [],
    );
    assert.deepEqual(
      parseGeminiCareerStarts(
        { horseName: "Gemini Dash", starts: [{ date: "June 1", track: "Los Alamitos", raceNumber: 5, finishPosition: 1 }] },
        "Gemini Dash",
        grounded,
      ),
      [],
    );
    assert.deepEqual(
      parseGeminiCareerStarts(
        { horseName: "Gemini Dash", starts: [{ date: "2024-06-01", track: "Los Alamitos", raceNumber: 5, finishPosition: 12, fieldSize: 8 }] },
        "Gemini Dash",
        grounded,
      ),
      [],
    );
    assert.deepEqual(parseGeminiCareerStarts(verifiedStarts, "Gemini Dash", []), []);
    const kept = parseGeminiCareerStarts(verifiedStarts, "Gemini Dash", grounded);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].raceDate, "2024-06-01");
    assert.equal(kept[0].finishPosition, 1);
  });

  test("Sporting Life cache skips Gemini on page view and on backfill", async () => {
    geminiCalls = 0;
    resetCareerGeminiSpendForTests();
    await db.query(
      `insert into horse_career_starts (
        horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, field_size
      ) values (
        'gallops|cached star', 'Cached Star', 'sporting_life', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming', 3, 12
      )`,
    );
    const history = await get("/api/public/racing-horses/history?code=gallops&name=Cached%20Star");
    assert.equal(history.status, 200, JSON.stringify(history.data));
    assert.equal(history.data.sources.includes("sporting_life"), true);
    assert.equal(history.data.canBackfillWithWeb, false);
    assert.equal(history.data.webBackfillPriceCents, 10);
    assert.equal(geminiCalls, 0);
    const listed = await fetch(origin + "/api/workspace/billing/feature-consents", {
      headers: { Authorization: "Bearer " + payer, "X-Stayblz-Stable": stableId },
    });
    const feature = (await listed.json()).features.find((item) => item.featureKey === "horse_web_lookup");
    await post("/api/workspace/billing/feature-consents", payer, {
      featureKey: "horse_web_lookup",
      accepted: true,
      termsVersion: feature.termsVersion,
    }, { "X-Stayblz-Stable": stableId });
    const backfill = await post("/api/public/racing-horses/history/backfill", payer, { code: "gallops", name: "Cached Star" }, { "X-Stayblz-Stable": stableId });
    assert.equal(backfill.status, 200, JSON.stringify(backfill.data));
    assert.equal(backfill.data.webBackfillSkipped, "sporting_life");
    assert.equal(backfill.data.webBackfillBilling.billed, false);
    assert.equal(backfill.data.webBackfillBilling.cached, true);
    assert.equal(geminiCalls, 0);
  });

  test("an unauthenticated history read never calls Gemini, even when Sporting Life missed", async () => {
    geminiCalls = 0;
    const history = await get("/api/public/racing-horses/history?code=gallops&name=Gemini%20Dash");
    assert.equal(history.status, 200, JSON.stringify(history.data));
    assert.equal(history.data.canBackfillWithWeb, true);
    assert.equal(history.data.webBackfillPriceCents, 10);
    assert.equal(geminiCalls, 0);
    const signedOut = await fetch(origin + "/api/public/racing-horses/history/backfill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "gallops", name: "Gemini Dash" }),
    });
    assert.equal(signedOut.status, 401);
    assert.equal(geminiCalls, 0);
  });

  test("a live career backfill without a payment method is 402 and does not call Gemini", async () => {
    geminiCalls = 0;
    const backfill = await post("/api/public/racing-horses/history/backfill", unpaid, {
      code: "gallops",
      name: "Gemini Dash",
      returnTo: "/racing/horses",
    });
    assert.equal(backfill.status, 402, JSON.stringify(backfill.data));
    assert.equal(backfill.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(backfill.data.returnTo, "/billing/methods?returnTo=/racing/horses");
    assert.equal(backfill.data.featureKey, "horse_web_lookup");
    assert.equal(backfill.data.priceCents, 10);
    assert.equal(/pass-through/i.test(JSON.stringify(backfill.data)), false);
    assert.equal(geminiCalls, 0);
  });

  test("Sporting Life miss plus a paid Gemini backfill persists starts, then the next request is a free cache hit", async () => {
    geminiCalls = 0;
    geminiPayload = verifiedStarts;
    geminiGrounded = true;
    resetCareerGeminiSpendForTests();
    const listed = await fetch(origin + "/api/workspace/billing/feature-consents", {
      headers: { Authorization: "Bearer " + payer, "X-Stayblz-Stable": stableId },
    });
    const feature = (await listed.json()).features.find((item) => item.featureKey === "horse_web_lookup");
    const saved = await post("/api/workspace/billing/feature-consents", payer, {
      featureKey: "horse_web_lookup",
      accepted: true,
      termsVersion: feature.termsVersion,
    }, { "X-Stayblz-Stable": stableId, "user-agent": "StayblzPayer/1.0" });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    const first = await post("/api/public/racing-horses/history/backfill", payer, { code: "gallops", name: "Gemini Dash" }, { "X-Stayblz-Stable": stableId });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.webBackfillBilling.billed, true);
    assert.equal(first.data.webBackfillBilling.priceCents, 10);
    assert.equal(first.data.sources.includes("gemini_web"), true);
    assert.equal(first.data.canBackfillWithWeb, false);
    const race = first.data.races.find((row) => row.date === "2024-06-01");
    assert.equal(race.finishPosition, 1);
    assert.equal(race.speedFigure, 92);
    assert.equal(race.purse, 18000);
    assert.equal(geminiCalls, 1);
    const stored = await db.query("select source, finish_position, speed_figure, purse_amount from horse_career_starts where horse_key='gallops|gemini dash'");
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].source, "gemini_web");
    const usage = await db.query("select billed_cents, input_tokens, grounding_queries, estimated_usd from horse_career_gemini_lookups where horse_key='gallops|gemini dash'");
    assert.equal(usage.rows.length, 1);
    assert.equal(usage.rows[0].billed_cents, 10);
    assert.equal(Number(usage.rows[0].input_tokens), 120);
    const charges = await db.query("select horse_name, billed_cents from horse_web_lookup_charges where horse_name='Gemini Dash'");
    assert.equal(charges.rows.length, 1);
    const second = await post("/api/public/racing-horses/history/backfill", payer, { code: "gallops", name: "Gemini Dash" }, { "X-Stayblz-Stable": stableId });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.webBackfillBilling.billed, false);
    assert.equal(second.data.webBackfillBilling.cached, true);
    assert.equal(second.data.webBackfillSkipped, "fresh_cache");
    assert.equal(geminiCalls, 1);
    const chargesAgain = await db.query("select id from horse_web_lookup_charges where horse_name='Gemini Dash'");
    assert.equal(chargesAgain.rows.length, 1);
    const page = await get("/api/public/racing-horses/history?code=gallops&name=Gemini%20Dash");
    assert.equal(page.data.races.some((row) => row.date === "2024-06-01"), true);
    assert.equal(geminiCalls, 1);
  });

  test("malformed Gemini output is stored as a checked miss with no invented starts", async () => {
    geminiCalls = 0;
    geminiPayload = { horseName: "Broken Dash", starts: [{ date: "yesterday", track: "X", finishPosition: 99 }] };
    geminiGrounded = true;
    geminiThought = false;
    resetCareerGeminiSpendForTests();
    const backfill = await post("/api/public/racing-horses/history/backfill", payer, { code: "gallops", name: "Broken Dash" }, { "X-Stayblz-Stable": stableId });
    assert.equal(backfill.status, 200, JSON.stringify(backfill.data));
    assert.equal(backfill.data.webBackfillBilling.billed, false);
    assert.equal(geminiCalls, 1);
    const stored = await db.query("select id from horse_career_starts where horse_key='gallops|broken dash'");
    assert.equal(stored.rows.length, 0);
    const state = await db.query("select status, last_error, lookup_meta from horse_career_gemini_state where horse_key='gallops|broken dash'");
    assert.equal(state.rows[0].status, "not_found");
    assert.equal(String(state.rows[0].last_error).startsWith("parser:" + CAREER_GEMINI_PARSER_VERSION), true);
    const charges = await db.query("select id from horse_web_lookup_charges where horse_name='Broken Dash'");
    assert.equal(charges.rows.length, 0);
    const page = await get("/api/public/racing-horses/history?code=gallops&name=Broken%20Dash");
    assert.equal(page.data.canBackfillWithWeb, false);
    geminiPayload = verifiedStarts;
    geminiGrounded = true;
  });

  test("an ungrounded Gemini reply is retryable and is not billed", async () => {
    geminiCalls = 0;
    geminiPayload = verifiedStarts;
    geminiGrounded = false;
    resetCareerGeminiSpendForTests();
    const backfill = await backfillCareerWithGemini({
      horseKey: "gallops|ungrounded dash",
      horseName: "Ungrounded Dash",
      hints: { name: "Ungrounded Dash", recentStarts: [] },
      actor: { id: ben, role: "member", email: "ben@example.test" },
      stableId,
    });
    assert.equal(backfill.billing.billed, false);
    assert.equal(backfill.skippedReason, "unavailable");
    const stored = await db.query("select id from horse_career_starts where horse_key='gallops|ungrounded dash'");
    assert.equal(stored.rows.length, 0);
    const state = await db.query("select status from horse_career_gemini_state where horse_key='gallops|ungrounded dash'");
    assert.equal(state.rows[0].status, "failed");
    const page = await get("/api/public/racing-horses/history?code=gallops&name=Ungrounded%20Dash");
    assert.equal(page.data.canBackfillWithWeb, true);
    geminiGrounded = true;
  });

  test("a Chiringo-style grounded reply stores starts that omitted race numbers", async () => {
    geminiCalls = 0;
    geminiThought = true;
    geminiGrounded = true;
    geminiPayload = {
      horseName: "Chiringo (KY)",
      starts: [
        { date: "18Dec26", track: "Oaklawn Park", finish: "3/12", raceClass: "Claiming", jockey: "Amir Mendoza", trainer: "Genaro Garcia" },
        { date: "04Dec26", track: "Oaklawn Park", finishPosition: "4th of 8" },
        { date: "Aug 4, 2026", track: "Horseshoe Indianapolis", finishPosition: 3, fieldSize: 12 },
      ],
    };
    resetCareerGeminiSpendForTests();
    const filled = await backfillCareerWithGemini({
      horseKey: "gallops|chiringo",
      horseName: "Chiringo",
      hints: { name: "Chiringo", trainer: "Genaro Garcia", recentStarts: [] },
      actor: { id: ben, role: "member", email: "ben@example.test" },
      stableId,
    });
    assert.equal(filled.billing.billed, true);
    const backfill = await get("/api/public/racing-horses/history?code=gallops&name=Chiringo");
    assert.equal(backfill.status, 200, JSON.stringify(backfill.data));
    assert.equal(backfill.data.sources.includes("gemini_web"), true);
    assert.equal(backfill.data.races.length >= 3, true);
    const oaklawn = backfill.data.races.find((row) => row.date === "2026-12-18" && row.track === "Oaklawn Park");
    assert.equal(oaklawn.finishPosition, 3);
    assert.equal(oaklawn.fieldSize, 12);
    assert.equal(oaklawn.raceNumber, null);
    const stored = await db.query("select race_number, source_horse_id, finish_position from horse_career_starts where horse_key='gallops|chiringo' order by race_date desc");
    assert.equal(stored.rows.length, 3);
    assert.equal(stored.rows[0].source_horse_id, UNPUBLISHED_GEMINI_RACE);
    geminiThought = false;
    geminiPayload = verifiedStarts;
  });

  test("a pre-fix not_found cache retries after the parser version bump", async () => {
    geminiCalls = 0;
    geminiThought = true;
    geminiGrounded = true;
    geminiPayload = {
      horseName: "Chiringo Retry",
      starts: [{ date: "18Dec26", track: "Oaklawn Park", finish: "3/12" }],
    };
    resetCareerGeminiSpendForTests();
    await db.query(
      `insert into horse_career_gemini_state (horse_key, horse_name, last_synced_at, status, last_error)
       values ('gallops|chiringo retry', 'Chiringo Retry', now(), 'not_found', 'No verified career starts were found.')`,
    );
    const before = await get("/api/public/racing-horses/history?code=gallops&name=Chiringo%20Retry");
    assert.equal(before.data.canBackfillWithWeb, true);
    const filled = await backfillCareerWithGemini({
      horseKey: "gallops|chiringo retry",
      horseName: "Chiringo Retry",
      hints: { name: "Chiringo Retry", recentStarts: [] },
      actor: { id: ben, role: "member", email: "ben@example.test" },
      stableId,
    });
    assert.equal(geminiCalls, 1);
    assert.equal(filled.starts.some((row) => row.raceDate === "2026-12-18" && row.finishPosition === 3), true);
    const backfill = await get("/api/public/racing-horses/history?code=gallops&name=Chiringo%20Retry");
    assert.equal(backfill.data.races.some((row) => row.date === "2026-12-18" && row.finishPosition === 3), true);
    const state = await db.query("select status, last_error, lookup_meta from horse_career_gemini_state where horse_key='gallops|chiringo retry'");
    assert.equal(state.rows[0].status, "ok");
    assert.equal(String(state.rows[0].last_error).startsWith("parser:" + CAREER_GEMINI_PARSER_VERSION), true);
    geminiThought = false;
    geminiPayload = verifiedStarts;
  });
});
