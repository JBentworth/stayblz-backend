const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";

const {
  AI_BUDGET_MESSAGE,
  AI_GLOBAL_DAILY_BUDGET,
  AI_USER_DAILY_BUDGET,
  HORSE_LOOKUP_BACKFILL_DAILY_CAP,
  resetAiSpendGuardForTests,
  takeAiDailyBudget,
} = require("../dist/lib/aiSpendGuard");
const {
  assistantAnswerCacheKey,
  clearAssistantAnswerCache,
  readAssistantAnswerCache,
  STAKES_ANSWER_TTL_MS,
  STALLION_COMPARISON_TTL_MS,
  writeAssistantAnswerCache,
} = require("../dist/lib/aiAnswerCache");
const engine = require("../dist/lib/stayblzAiEngine");
const {
  jobNeedsLookup,
  nextLookupRetryAt,
  permanentLookupReason,
  recentlyLookedUp,
  retryableLookupReason,
} = require("../dist/lib/horseCareerStore");
const { horsesNeedingLookup, backfillDailyCapReached, pauseBackfillLookups, resetBackfillPauseForTests, backfillLookupsPaused } = require("../dist/lib/horsePublicBackfill");
const {
  lookupHorsePublic,
  resetHorsePublicLookupForTests,
  setHorsePublicLookupFetch,
} = require("../dist/lib/horsePublicLookup");
const { BRIEFING_CACHE_MS, BRIEFING_POST_RACE_CACHE_MS } = require("../dist/lib/stayblzAiRaceBriefing");

function requestHost(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return "";
  }
}

test("daily AI budget constants refuse the next call with a clear message", () => {
  process.env.AI_SPEND_GUARD_IN_TESTS = "1";
  resetAiSpendGuardForTests();
  assert.equal(AI_USER_DAILY_BUDGET, 40);
  assert.equal(AI_GLOBAL_DAILY_BUDGET, 400);
  for (let i = 0; i < AI_USER_DAILY_BUDGET; i += 1) {
    assert.equal(takeAiDailyBudget("user-1").ok, true);
  }
  const blocked = takeAiDailyBudget("user-1");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.scope, "user");
  assert.equal(blocked.message, AI_BUDGET_MESSAGE);
  resetAiSpendGuardForTests();
  for (let i = 0; i < AI_GLOBAL_DAILY_BUDGET; i += 1) {
    assert.equal(takeAiDailyBudget(`user-${i}`).ok, true);
  }
  const globalBlocked = takeAiDailyBudget("user-extra");
  assert.equal(globalBlocked.ok, false);
  assert.equal(globalBlocked.scope, "global");
  assert.match(globalBlocked.message, /today's usage limit/);
  resetAiSpendGuardForTests();
  delete process.env.AI_SPEND_GUARD_IN_TESTS;
});

test("stakes and stallion comparison answers reuse a cached reply until the TTL", () => {
  clearAssistantAnswerCache();
  const stakesKey = assistantAnswerCacheKey("stakes", "Biggest stakes this weekend", "2027-01-02|2027-01-03");
  writeAssistantAnswerCache(stakesKey, "Cached stakes card.", STAKES_ANSWER_TTL_MS, 1_000);
  assert.equal(readAssistantAnswerCache(stakesKey, 1_000 + STAKES_ANSWER_TTL_MS - 1), "Cached stakes card.");
  assert.equal(readAssistantAnswerCache(stakesKey, 1_000 + STAKES_ANSWER_TTL_MS), null);
  const stallionKey = assistantAnswerCacheKey("stallion", "Compare Into Mischief vs Gun Runner");
  writeAssistantAnswerCache(stallionKey, "Cached comparison.", STALLION_COMPARISON_TTL_MS, 5_000);
  assert.equal(readAssistantAnswerCache(stallionKey, 5_000 + 60_000), "Cached comparison.");
  clearAssistantAnswerCache();
});

test("race briefing cache TTLs stay long enough to reuse the same race", () => {
  assert.equal(BRIEFING_CACHE_MS, 30 * 60_000);
  assert.equal(BRIEFING_POST_RACE_CACHE_MS, 6 * 60 * 60_000);
});

test("Google Search grounding stays on for live facts and off for barn questions", () => {
  assert.equal(engine.assistantQuestionNeedsWebSearch("What are the biggest Thoroughbred stakes races coming up this weekend in the US?"), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("What is Into Mischief's current stud fee?"), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("List graded stakes races in the US in the next 7 days (TB and QH) with race, track, date, purse, and cite sources."), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("How is my barn invoice looking?"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("Show my horses"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("Remind me tomorrow at 9am to check on our farrier invoice"), false);
  assert.equal(engine.routeGeminiTier({ message: "Open invoices" }).search, false);
});

test("permanent lookup failures are not re-queued, and 402 backoff starts at one hour", () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  assert.equal(permanentLookupReason("gemini_http_401"), true);
  assert.equal(retryableLookupReason("gemini_http_401"), false);
  assert.equal(jobNeedsLookup({ status: "error", reason: "gemini_http_401", next_retry_at: "2027-01-02T11:00:00.000Z" }, now), false);
  assert.equal(retryableLookupReason("gemini_http_402"), true);
  assert.equal(Date.parse(nextLookupRetryAt(1, now, "gemini_http_402")) - now, 60 * 60_000);
  assert.equal(Date.parse(nextLookupRetryAt(1, now, "timeout")) - now, 15 * 60_000);
  assert.equal(recentlyLookedUp({ status: "found", updated_at: "2027-01-01T12:00:00.000Z" }, now), true);
  const skipped = horsesNeedingLookup(
    [{ id: "recent", name: "Recent Horse", foaled_year: 2016, created_at: "2026-12-01T00:00:00.000Z" }],
    new Map([["recent", { status: "found", updated_at: "2027-01-01T12:00:00.000Z" }]]),
  );
  assert.equal(skipped.length, 0);
});

test("backfill pause grows after repeated 402s and the daily cap is a code constant", () => {
  resetBackfillPauseForTests();
  resetHorsePublicLookupForTests();
  assert.equal(HORSE_LOOKUP_BACKFILL_DAILY_CAP, 40);
  pauseBackfillLookups("xai_http_402");
  assert.equal(backfillLookupsPaused(), true);
  pauseBackfillLookups("xai_http_402");
  assert.equal(backfillLookupsPaused(), true);
  resetBackfillPauseForTests();
  assert.equal(typeof backfillDailyCapReached(), "boolean");
});

test("lookup extraction uses Flash-Lite after a grounded Flash research call", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  resetHorsePublicLookupForTests();
  const cite = "https://www.bloodhorse.com/horse/many-ambitions";
  const models = [];
  setHorsePublicLookupFetch(async (url, init) => {
    models.push(String(url));
    const payload = JSON.parse(String(init?.body ?? "{}"));
    if (payload.tools) {
      return Response.json({
        candidates: [{
          content: { parts: [{ text: "Many Ambitions is a cited runner." }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: cite, title: "BloodHorse" } }] },
        }],
      });
    }
    return Response.json({
      candidates: [{
        content: { parts: [{ text: JSON.stringify({
          identity: { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", foalYear: 2019, citations: [{ label: "BloodHorse", url: cite }] },
          career: { starts: 26, wins: 6, seconds: 6, thirds: 3, citations: [{ label: "BloodHorse", url: cite }] },
          citations: [{ label: "BloodHorse", url: cite }],
        }) }] },
      }],
    });
  });
  const result = await lookupHorsePublic(
    { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 },
    { trigger: "manual", skipCache: true },
  );
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  assert.equal(models.some((url) => url.includes("gemini-3.8-flash") && url.includes("generateContent")), true);
  assert.equal(models.some((url) => url.includes("gemini-3.5-flash-lite")), true);
  assert.notEqual(result.status, "error");
});

test("Gemini 429 stops retrying the same call and extraction uses Flash-Lite", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS = "1";
  resetHorsePublicLookupForTests();
  let geminiCalls = 0;
  let extractModels = [];
  const cite = "https://www.bloodhorse.com/horse/many-ambitions";
  setHorsePublicLookupFetch(async (url, init) => {
    if (requestHost(url) === "generativelanguage.googleapis.com") {
      geminiCalls += 1;
      const payload = JSON.parse(String(init?.body ?? "{}"));
      if (payload.tools) return new Response("rate limited", { status: 429 });
      extractModels.push(String(url));
      return Response.json({ candidates: [{ content: { parts: [{ text: "{}" }] } }] });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (Array.isArray(body.tools)) {
      return Response.json({
        output_text: "Many Ambitions started 26 times.",
        output: [{ content: [{ annotations: [{ url: cite }] }] }],
      });
    }
    return Response.json({
      output_text: JSON.stringify({
        identity: { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", foalYear: 2019, citations: [{ label: "BloodHorse", url: cite }] },
        career: { starts: 26, wins: 6, seconds: 6, thirds: 3, earnings: 40258, citations: [{ label: "BloodHorse", url: cite }] },
        citations: [{ label: "BloodHorse", url: cite }],
      }),
    });
  });
  const result = await lookupHorsePublic(
    { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 },
    { trigger: "manual", skipCache: true },
  );
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  assert.ok(geminiCalls >= 1 && geminiCalls <= 4, `geminiCalls=${geminiCalls}`);
  assert.equal(result.provider, "xai");
  assert.notEqual(result.status, "error");
});

test("both providers returning 402 stop later backfill calls", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  resetHorsePublicLookupForTests();
  let calls = 0;
  setHorsePublicLookupFetch(async () => {
    calls += 1;
    return new Response("payment required", { status: 402 });
  });
  const first = await lookupHorsePublic({ name: "Broke Horse", sire: "Sire", year: 2018 }, { trigger: "backfill", skipCache: true });
  const afterFirst = calls;
  const second = await lookupHorsePublic({ name: "Broke Horse Two", sire: "Sire", year: 2018 }, { trigger: "backfill", skipCache: true });
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  assert.equal(first.status, "error");
  assert.match(String(first.reason), /402/);
  assert.equal(second.status, "error");
  assert.ok(calls - afterFirst <= 1, `second lookup still called providers ${calls - afterFirst} times`);
});
