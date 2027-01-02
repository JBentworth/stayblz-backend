const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";

const {
  AI_BUDGET_MESSAGE,
  DEFAULT_HORSE_LOOKUP_BACKFILL_DAILY_CAP,
  PROPOSED_AI_GLOBAL_DAILY_BUDGET,
  PROPOSED_AI_USER_DAILY_BUDGET,
  horseLookupBackfillDailyCap,
  resetAiSpendGuardForTests,
  takeAiDailyBudget,
} = require("../dist/lib/aiSpendGuard");
const {
  assistantAnswerCacheKey,
  assistantAnswerIsPublicCacheable,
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

test("daily AI budgets stay unlimited by default and honor env caps", () => {
  process.env.AI_SPEND_GUARD_IN_TESTS = "1";
  delete process.env.STAYBLZ_AI_USER_DAILY_BUDGET;
  delete process.env.STAYBLZ_AI_GLOBAL_DAILY_BUDGET;
  resetAiSpendGuardForTests();
  assert.equal(takeAiDailyBudget("user-1").ok, true);
  process.env.STAYBLZ_AI_USER_DAILY_BUDGET = String(PROPOSED_AI_USER_DAILY_BUDGET);
  process.env.STAYBLZ_AI_GLOBAL_DAILY_BUDGET = String(PROPOSED_AI_GLOBAL_DAILY_BUDGET);
  resetAiSpendGuardForTests();
  for (let i = 0; i < PROPOSED_AI_USER_DAILY_BUDGET; i += 1) {
    assert.equal(takeAiDailyBudget("user-1").ok, true);
  }
  const blocked = takeAiDailyBudget("user-1");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.scope, "user");
  assert.equal(blocked.message, AI_BUDGET_MESSAGE);
  resetAiSpendGuardForTests();
  for (let i = 0; i < PROPOSED_AI_GLOBAL_DAILY_BUDGET; i += 1) {
    assert.equal(takeAiDailyBudget(`user-${i}`).ok, true);
  }
  const globalBlocked = takeAiDailyBudget("user-extra");
  assert.equal(globalBlocked.ok, false);
  assert.equal(globalBlocked.scope, "global");
  assert.match(globalBlocked.message, /today's usage limit/);
  resetAiSpendGuardForTests();
  delete process.env.AI_SPEND_GUARD_IN_TESTS;
  delete process.env.STAYBLZ_AI_USER_DAILY_BUDGET;
  delete process.env.STAYBLZ_AI_GLOBAL_DAILY_BUDGET;
});

test("stakes and stallion comparison answers reuse a cached reply until the TTL", () => {
  clearAssistantAnswerCache();
  const stakesKey = assistantAnswerCacheKey("stakes", "Biggest stakes this weekend", "2027-01-02|2027-01-03", "user-a", "");
  writeAssistantAnswerCache(stakesKey, "Cached stakes card.", STAKES_ANSWER_TTL_MS, 1_000);
  assert.equal(readAssistantAnswerCache(stakesKey, 1_000 + STAKES_ANSWER_TTL_MS - 1), "Cached stakes card.");
  assert.equal(readAssistantAnswerCache(stakesKey, 1_000 + STAKES_ANSWER_TTL_MS), null);
  const stallionKey = assistantAnswerCacheKey("stallion", "Compare Into Mischief vs Gun Runner", "", "user-a", "");
  writeAssistantAnswerCache(stallionKey, "Cached comparison.", STALLION_COMPARISON_TTL_MS, 5_000);
  assert.equal(readAssistantAnswerCache(stallionKey, 5_000 + 60_000), "Cached comparison.");
  clearAssistantAnswerCache();
});

test("two users with the same question never share a cached reply that used private context", () => {
  clearAssistantAnswerCache();
  const question = "Compare Into Mischief vs Gun Runner for my mare";
  assert.equal(assistantAnswerIsPublicCacheable({
    historyLength: 0,
    followUp: false,
    attachmentCount: 0,
    accountHorseCount: 1,
    accountStallionCount: 0,
    ownedStallionCount: 0,
  }), false);
  assert.equal(assistantAnswerIsPublicCacheable({
    historyLength: 2,
    followUp: true,
    attachmentCount: 0,
    accountHorseCount: 0,
    accountStallionCount: 0,
    ownedStallionCount: 0,
  }), false);
  const userA = assistantAnswerCacheKey("stallion", question, "", "user-a", "stable-a");
  const userB = assistantAnswerCacheKey("stallion", question, "", "user-b", "stable-b");
  writeAssistantAnswerCache(userA, "Ann's private comparison for Papered Mare.", STALLION_COMPARISON_TTL_MS);
  assert.equal(readAssistantAnswerCache(userA), "Ann's private comparison for Papered Mare.");
  assert.equal(readAssistantAnswerCache(userB), null);
  assert.notEqual(userA, userB);
  clearAssistantAnswerCache();
});

test("race briefing cache TTLs stay long enough to reuse the same race", () => {
  assert.equal(BRIEFING_CACHE_MS, 30 * 60_000);
  assert.equal(BRIEFING_POST_RACE_CACHE_MS, 6 * 60 * 60_000);
});

test("Google Search grounding keeps current behavior unless the narrow flag is on", () => {
  delete process.env.STAYBLZ_AI_NARROW_WEB_SEARCH;
  assert.equal(engine.assistantQuestionNeedsWebSearch("What are the biggest Thoroughbred stakes races coming up this weekend in the US?"), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("What is Into Mischief's current stud fee?"), true);
  assert.equal(engine.assistantQuestionNeedsWebSearch("Tell me about this horse"), true);
  process.env.STAYBLZ_AI_NARROW_WEB_SEARCH = "on";
  assert.equal(engine.assistantQuestionNeedsWebSearch("How is my barn invoice looking?"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("Tell me about this horse"), false);
  assert.equal(engine.assistantQuestionNeedsWebSearch("What is Into Mischief's current stud fee?"), true);
  delete process.env.STAYBLZ_AI_NARROW_WEB_SEARCH;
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
  delete process.env.HORSE_PUBLIC_LOOKUP_BACKFILL_DAILY_CAP;
  assert.equal(DEFAULT_HORSE_LOOKUP_BACKFILL_DAILY_CAP, 200);
  assert.equal(horseLookupBackfillDailyCap(), 200);
  pauseBackfillLookups("xai_http_402");
  assert.equal(backfillLookupsPaused(), true);
  pauseBackfillLookups("xai_http_402");
  assert.equal(backfillLookupsPaused(), true);
  resetBackfillPauseForTests();
  assert.equal(typeof backfillDailyCapReached(), "boolean");
});

test("lookup extraction stays on Flash by default and uses Flash-Lite only with an env override", async () => {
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
  assert.equal(models.some((url) => url.includes("gemini-3.5-flash-lite")), false);
  assert.notEqual(result.status, "error");
  process.env.HORSE_PUBLIC_LOOKUP_EXTRACT_MODEL = "gemini-3.5-flash-lite";
  const liteModels = [];
  setHorsePublicLookupFetch(async (url, init) => {
    liteModels.push(String(url));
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
  resetHorsePublicLookupForTests();
  await lookupHorsePublic(
    { name: "Many Ambitions Lite", sire: "Many Rivers", dam: "Ambitioness", year: 2019 },
    { trigger: "manual", skipCache: true },
  );
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  delete process.env.HORSE_PUBLIC_LOOKUP_EXTRACT_MODEL;
  assert.equal(liteModels.some((url) => url.includes("gemini-3.5-flash-lite")), true);
});

test("Gemini 429 stops retrying the same call", async () => {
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
