const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "on";

const {
  parseLookupJson,
  identityMatches,
  allowedCatalogUrl,
  extractJsonObject,
  lookupStatus,
} = require("../dist/lib/horsePublicLookupParse");
const { hipsFromKeenelandIndex } = require("../dist/lib/auction/hipCrawl");
const { hipsFromKeenelandBookText } = require("../dist/lib/auction/keenelandCatalogLoader");
const { catalogSubject } = require("../dist/lib/auction/catalogBuilt");
const { horseEligibleForBackfill, horsesNeedingLookup, lookupErrorAlertNeeded, sendLookupErrorAlert } = require("../dist/lib/horsePublicBackfill");
const { applySummaryToStats, summaryView, jobNeedsLookup, nextLookupRetryAt, pageSireFields, retryableLookupReason } = require("../dist/lib/horseCareerStore");
const {
  lookupHorsePublic,
  resetHorsePublicLookupForTests,
  setHorsePublicLookupFetch,
  lookupThrottlePeakForTests,
  retryDelayMs,
  lookupConcurrency,
  lookupProviderStatus,
} = require("../dist/lib/horsePublicLookup");
const { horsePublicLookupV2On, horseCareerSummaryOn } = require("../dist/lib/features");
const { keenelandHipPdf } = require("../dist/lib/auction/parse");

const cite = [{ label: "Keeneland", url: "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf" }];

function requestHost(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return "";
  }
}

test("flags default on unless exactly off", () => {
  const lookup = process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2;
  const career = process.env.FEATURE_HORSE_CAREER_SUMMARY;
  delete process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2;
  delete process.env.FEATURE_HORSE_CAREER_SUMMARY;
  assert.equal(horsePublicLookupV2On(), true);
  assert.equal(horseCareerSummaryOn(), true);
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "off";
  process.env.FEATURE_HORSE_CAREER_SUMMARY = "off";
  assert.equal(horsePublicLookupV2On(), false);
  assert.equal(horseCareerSummaryOn(), false);
  process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = lookup;
  process.env.FEATURE_HORSE_CAREER_SUMMARY = career;
});

test("parser repairs JSON and keeps cited career totals", () => {
  const raw = '```json\n{"identity":{"name":"Shanghai Tariff","sire":"Shanghai Bobby","dam":"Star White","foalYear":2015,"citations":[{"label":"Keeneland","url":"https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"}]},"career":{"starts":23,"wins":6,"seconds":6,"thirds":3,"earnings":426945,"citations":[{"label":"Keeneland","url":"https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"}]},}\n```';
  const facts = parseLookupJson(raw, cite);
  assert.ok(facts);
  assert.equal(facts.career.starts, 23);
  assert.equal(facts.career.earningsCents, 42694500);
  assert.equal(facts.identity.sire, "Shanghai Bobby");
});

test("uncited facts stay null and catalog urls must be sale-house hosts", () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White" },
    career: { starts: 23, wins: 6 },
    catalog: { url: "https://example.com/not-a-sale.pdf", hip: "2746" },
  }));
  assert.equal(facts.career.starts, null);
  assert.equal(facts.catalog.url, null);
  assert.equal(allowedCatalogUrl("https://secure.keeneland.com/sales/k326/pdfs/2746.pdf"), "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf");
  assert.equal(allowedCatalogUrl("https://www.equibase.com/profiles/Results.cfm?type=Horse"), null);
});

test("identity mismatch is not_found and season mismatch keeps totals", () => {
  const facts = parseLookupJson(JSON.stringify({
    identity: { name: "Other Horse", sire: "Shanghai Bobby", dam: "Star White", foalYear: 2015, citations: cite },
    career: { starts: 23, wins: 6, seconds: 6, thirds: 3, citations: cite },
    seasons: [{ year: 2018, starts: 2, wins: 0, seconds: 0, thirds: 0, citations: cite }],
  }), cite);
  assert.equal(identityMatches({ name: "Shanghai Tariff", sire: "Shanghai Bobby", dam: "Star White", year: 2015 }, facts), false);
  assert.equal(facts.seasonMismatch, true);
  assert.equal(facts.career.starts, 23);
  assert.equal(lookupStatus(facts, false).status, "not_found");
});

test("extractJsonObject recovers a wrapped object", () => {
  const found = extractJsonObject('note {"identity":{"name":"A"}} trailing');
  assert.equal(found.identity.name, "A");
});

test("unknown career stats stay null instead of 0", () => {
  const blank = applySummaryToStats(
    { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null },
    summaryView(undefined),
  );
  assert.equal(blank.starts, null);
  const known = applySummaryToStats(
    { starts: 0, wins: 0, places: 0, shows: 0, earnings_cents: 0, last_race: null },
    summaryView({ starts: 23, wins: 6, seconds: 6, thirds: 3, earnings_cents: 42694500, source_kind: "owner", source_label: "Owner-provided", citations: cite }),
  );
  assert.equal(known.starts, 23);
  assert.equal(known.wins, 6);
});

test("mixed-sale Keeneland index keeps mares", () => {
  const text = [
    "2746  m.  Shanghai Bobby  Star White",
    "2747  f.  Tapit  Take Charge Brandi",
  ].join("\n");
  const hips = hipsFromKeenelandIndex(text, {
    house: "keeneland",
    saleCode: "k326",
    saleName: "Keeneland November 2026 Breeding Stock Sale",
    saleDate: "2026-11-02",
    sourceUrl: "https://secure.keeneland.com/sales/k326/pdfs/Book4.pdf",
    catalogFor: (hip) => keenelandHipPdf("k326", hip),
  });
  assert.equal(hips.some((row) => row.hip === "2746" && row.sex === "mare" && row.sire === "Shanghai Bobby"), true);
});

test("Keeneland resolver URL is the official hip PDF", () => {
  assert.equal(keenelandHipPdf("k326", "2746"), "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf");
});

test("Shanghai Tariff catalog fixture parses as this mare", () => {
  const text = require("node:fs").readFileSync("tests/fixtures/catalog/keeneland-k326-2746.txt", "utf8");
  const subject = catalogSubject(text);
  assert.ok(subject);
  assert.equal(subject.hip, "2746");
  assert.equal(subject.name, "Shanghai Tariff");
  assert.equal(subject.sire, "Shanghai Bobby");
  assert.equal(subject.dam, "Star White");
  assert.equal(subject.year, 2015);
  assert.equal(subject.sex, "mare");
  const hips = hipsFromKeenelandBookText(text, { code: "k326", name: "Keeneland November 2026 Breeding Stock Sale", date: "2026-11-02" });
  assert.equal(hips[0].hip, "2746");
  assert.match(text, /Saylorville S/);
  assert.match(text, /Spring Fever S/);
  assert.match(text, /Carousel S/);
  assert.match(text, /Satin and Lace/);
  assert.doesNotMatch(text, /Prairie Rose/);
  assert.doesNotMatch(text, /Dream Supreme/);
});

test("backfill skips Pending names and horses under 2", () => {
  assert.equal(horseEligibleForBackfill({ name: "Pending", foaled_year: 2018 }), false);
  assert.equal(horseEligibleForBackfill({ name: "Yearling", foaled_year: new Date().getUTCFullYear() }), false);
  assert.equal(horseEligibleForBackfill({ name: "Shanghai Tariff", foaled_year: 2015 }), true);
  assert.equal(horseEligibleForBackfill({ name: "Many Ambitions", foaled_year: 2019 }), true);
});

test("JSON repair strips fences and takes the first balanced object", () => {
  const found = extractJsonObject('```json\nnote {"identity":{"name":"Many Ambitions"},"career":{"starts":26}}\n``` trailing {"no":true}');
  assert.equal(found.identity.name, "Many Ambitions");
  assert.equal(found.career.starts, 26);
});

test("newer horses with no job are queued before older horses that already errored", () => {
  const jobs = new Map([
    ["old", { status: "error", next_retry_at: new Date(0).toISOString() }],
  ]);
  const ordered = horsesNeedingLookup([
    { id: "old", name: "Older Horse", foaled_year: 2014, created_at: "2026-01-01T00:00:00.000Z" },
    { id: "375abdf5-453b-4fc3-9284-5d1dee0f42ae", name: "Many Ambitions", foaled_year: 2019, created_at: "2026-12-30T03:55:34.000Z" },
    { id: "done", name: "Filled Horse", foaled_year: 2015, created_at: "2026-12-29T00:00:00.000Z" },
  ], new Map([...jobs, ["done", { status: "partial" }]]));
  assert.equal(ordered[0].name, "Many Ambitions");
  assert.equal(ordered.some((horse) => horse.id === "done"), false);
});

test("errored jobs retry when due, and filled or not_found jobs stay put", () => {
  const now = Date.parse("2026-12-30T05:00:00.000Z");
  assert.equal(jobNeedsLookup(null, now), true);
  assert.equal(jobNeedsLookup({ status: "error", next_retry_at: "2026-12-30T04:00:00.000Z" }, now), true);
  assert.equal(jobNeedsLookup({ status: "error", next_retry_at: "2026-12-30T06:00:00.000Z" }, now), false);
  assert.equal(jobNeedsLookup({ status: "not_found" }, now), false);
  assert.equal(jobNeedsLookup({ status: "partial" }, now), false);
  assert.equal(lookupErrorAlertNeeded(10), true);
  assert.equal(lookupErrorAlertNeeded(0), false);
  assert.equal(Date.parse(nextLookupRetryAt(1, now)) - now, 15 * 60_000);
});

test("429 backoff includes jitter and concurrency stays at 2", () => {
  process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS = "100";
  const low = retryDelayMs(1, () => 0);
  const high = retryDelayMs(1, () => 0.99);
  assert.equal(low, 200);
  assert.ok(high > low);
  assert.equal(lookupConcurrency(), 2);
  delete process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS;
});

test("Gemini 429 backs off and falls back to xAI web search", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS = "1";
  process.env.HORSE_PUBLIC_LOOKUP_CONCURRENCY = "2";
  resetHorsePublicLookupForTests();
  let geminiCalls = 0;
  let xaiCalls = 0;
  let inflight = 0;
  let peak = 0;
  const cite = "https://www.bloodhorse.com/horse/many-ambitions";
  setHorsePublicLookupFetch(async (url, init) => {
    inflight += 1;
    peak = Math.max(peak, inflight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inflight -= 1;
    if (requestHost(url) === "generativelanguage.googleapis.com") {
      geminiCalls += 1;
      return new Response("rate limited", { status: 429 });
    }
    xaiCalls += 1;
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
  const [first, second, third] = await Promise.all([
    lookupHorsePublic({ name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true }),
    lookupHorsePublic({ name: "Many Ambitions Two", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true }),
    lookupHorsePublic({ name: "Many Ambitions Three", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true }),
  ]);
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  assert.ok(geminiCalls > 0);
  assert.ok(xaiCalls > 0);
  assert.ok(peak <= 2);
  assert.ok(lookupThrottlePeakForTests() <= 2);
  assert.equal(first.provider, "xai");
  assert.notEqual(first.status, "error");
  assert.equal(first.facts.career.starts, 26);
  assert.notEqual(second.status, "error");
  assert.notEqual(third.status, "error");
});

test("extract retries once with a stricter prompt after bad JSON", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_BACKOFF_MS = "1";
  resetHorsePublicLookupForTests();
  let extracts = 0;
  const cite = "https://www.bloodhorse.com/horse/many-ambitions";
  setHorsePublicLookupFetch(async (url, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}"));
    const prompt = payload.contents?.[0]?.parts?.[0]?.text ?? "";
    if (requestHost(url) === "generativelanguage.googleapis.com" && payload.tools) {
      return Response.json({
        candidates: [{
          content: { parts: [{ text: "Many Ambitions is a cited runner." }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: cite, title: "BloodHorse" } }] },
        }],
      });
    }
    extracts += 1;
    if (!/nothing else/.test(prompt)) {
      return Response.json({ candidates: [{ content: { parts: [{ text: "not json" }] } }] });
    }
    return Response.json({
      candidates: [{
        content: { parts: [{ text: '```json\n{"identity":{"name":"Many Ambitions","sire":"Many Rivers","dam":"Ambitioness","citations":[{"label":"BloodHorse","url":"' + cite + '"}]},"career":{"starts":26,"wins":6,"seconds":6,"thirds":3,"citations":[{"label":"BloodHorse","url":"' + cite + '"}]}}\n```' }] },
      }],
    });
  });
  const result = await lookupHorsePublic(
    { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 },
    { trigger: "manual", skipCache: true },
  );
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  assert.ok(extracts >= 2);
  assert.equal(result.facts.career.starts, 26);
  assert.notEqual(result.status, "error");
});

test("Gemini 402 opens a cool-off and later lookups go straight to xAI", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS = "3600000";
  resetHorsePublicLookupForTests();
  let geminiCalls = 0;
  const citeUrl = "https://www.bloodhorse.com/horse/many-ambitions";
  setHorsePublicLookupFetch(async (url, init) => {
    if (requestHost(url) === "generativelanguage.googleapis.com") {
      geminiCalls += 1;
      return new Response("payment required", { status: 402 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (Array.isArray(body.tools)) {
      return Response.json({
        output_text: "Many Ambitions started 26 times.",
        output: [{ content: [{ annotations: [{ url: citeUrl }] }] }],
      });
    }
    return Response.json({
      output_text: JSON.stringify({
        identity: { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", foalYear: 2019, citations: [{ label: "BloodHorse", url: citeUrl }] },
        career: { starts: 26, wins: 6, seconds: 6, thirds: 3, earnings: 40258, citations: [{ label: "BloodHorse", url: citeUrl }] },
        citations: [{ label: "BloodHorse", url: citeUrl }],
      }),
    });
  });
  const first = await lookupHorsePublic({ name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true });
  const afterFirst = geminiCalls;
  const second = await lookupHorsePublic({ name: "Many Ambitions Later", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true });
  setHorsePublicLookupFetch(null);
  assert.ok(afterFirst >= 1 && afterFirst <= 2);
  assert.equal(geminiCalls, afterFirst);
  assert.equal(lookupProviderStatus().gemini, "payment_required");
  assert.equal(first.provider, "xai");
  assert.notEqual(first.status, "error");
  assert.equal(second.provider, "xai");
  resetHorsePublicLookupForTests();
  delete process.env.HORSE_PUBLIC_LOOKUP_GEMINI_COOLDOWN_MS;
});

test("Gemini 403 quota errors use the same cool-off", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  resetHorsePublicLookupForTests();
  let geminiCalls = 0;
  const citeUrl = "https://www.bloodhorse.com/horse/many-ambitions";
  setHorsePublicLookupFetch(async (url, init) => {
    if (requestHost(url) === "generativelanguage.googleapis.com") {
      geminiCalls += 1;
      return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } }), { status: 403 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (Array.isArray(body.tools)) {
      return Response.json({
        output_text: "Many Ambitions started 26 times.",
        output: [{ content: [{ annotations: [{ url: citeUrl }] }] }],
      });
    }
    return Response.json({
      output_text: JSON.stringify({
        identity: { name: "Quota Horse", sire: "Many Rivers", dam: "Ambitioness", citations: [{ label: "BloodHorse", url: citeUrl }] },
        career: { starts: 26, wins: 6, seconds: 6, thirds: 3, citations: [{ label: "BloodHorse", url: citeUrl }] },
      }),
    });
  });
  const result = await lookupHorsePublic({ name: "Quota Horse", sire: "Many Rivers", dam: "Ambitioness", year: 2019 }, { trigger: "backfill", skipCache: true });
  setHorsePublicLookupFetch(null);
  assert.ok(geminiCalls >= 1 && geminiCalls <= 2);
  assert.equal(lookupProviderStatus().gemini, "quota");
  assert.equal(result.provider, "xai");
  resetHorsePublicLookupForTests();
});

test("horse page keeps the stored sire name and adds sireFacts only when present", () => {
  const empty = pageSireFields({ sire: "Many Rivers" }, { name: null, studFee: null, location: null, notableOffspring: [], about: null, citations: [] });
  assert.equal(empty.sire, "Many Rivers");
  assert.equal(empty.sireFacts, undefined);
  const filled = pageSireFields({ sire: "Many Rivers" }, { name: "Many Rivers", studFee: "$5,000", location: "Kentucky", notableOffspring: [], about: null, citations: [] });
  assert.equal(filled.sire, "Many Rivers");
  assert.equal(filled.sireFacts.studFee, "$5,000");
});

test("timeout, empty research, and 402 jobs stay retryable with backoff", () => {
  const now = Date.parse("2026-12-30T14:20:00.000Z");
  for (const reason of ["timeout", "empty_research", "gemini_http_402"]) {
    assert.equal(retryableLookupReason(reason), true);
    assert.equal(jobNeedsLookup({ status: "error", reason, next_retry_at: "2026-12-30T14:00:00.000Z" }, now), true);
    assert.equal(jobNeedsLookup({ status: "error", reason, next_retry_at: "2026-12-30T15:00:00.000Z" }, now), false);
  }
  assert.equal(retryableLookupReason("some_fields_unknown"), false);
});

test("a Gemini timeout or empty grounded reply falls through to xAI", async () => {
  process.env.GEMINI_API_KEY = "test-gemini";
  process.env.XAI_API_KEY = "test-xai";
  process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
  process.env.HORSE_PUBLIC_LOOKUP_GAP_MS = "0";
  process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS = "80";
  resetHorsePublicLookupForTests();
  const citeUrl = "https://www.bloodhorse.com/horse/many-ambitions";
  let sawThinking = false;
  setHorsePublicLookupFetch(async (url, init) => {
    if (requestHost(url) === "generativelanguage.googleapis.com") {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      if (payload.generationConfig?.thinkingConfig) sawThinking = true;
      if (payload.tools) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 400);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
        return Response.json({
          candidates: [{
            content: { parts: [{ text: "hidden reasoning", thought: true }] },
            groundingMetadata: { groundingChunks: [{ web: { uri: citeUrl, title: "BloodHorse" } }] },
          }],
        });
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: "not json" }] } }] });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (Array.isArray(body.tools)) {
      return Response.json({
        output: [{ content: [{ text: "Many Ambitions started 26 times.", annotations: [{ url: citeUrl }] }] }],
      });
    }
    return Response.json({
      output: [{
        content: [{
          text: JSON.stringify({
            identity: { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", foalYear: 2019, citations: [{ label: "BloodHorse", url: citeUrl }] },
            career: { starts: 26, wins: 6, seconds: 6, thirds: 3, earnings: 40258, citations: [{ label: "BloodHorse", url: citeUrl }] },
            citations: [{ label: "BloodHorse", url: citeUrl }],
          }),
        }],
      }],
    });
  });
  const result = await lookupHorsePublic(
    { name: "Many Ambitions", sire: "Many Rivers", dam: "Ambitioness", year: 2019 },
    { trigger: "backfill", skipCache: true },
  );
  setHorsePublicLookupFetch(null);
  resetHorsePublicLookupForTests();
  delete process.env.HORSE_PUBLIC_LOOKUP_TIMEOUT_MS;
  assert.equal(sawThinking, false);
  assert.equal(result.provider, "xai");
  assert.notEqual(result.status, "error");
  assert.equal(result.facts.career.starts, 26);
});

test("error alert logs when jobs stay in error", () => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  assert.equal(sendLookupErrorAlert(10), true);
  assert.equal(sendLookupErrorAlert(0), false);
  console.error = original;
  assert.match(lines[0], /horse-public-lookup/);
  assert.match(lines[0], /"errorJobs":10/);
});
