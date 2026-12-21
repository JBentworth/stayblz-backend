const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.STAYBLZ_AI_WEB_SEARCH = "on";
process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-2.5-flash";
process.env.HORSE_WEB_ENRICH_TIMEOUT_MS = "5000";

const { searchPublicHorseProfile, resetHorseWebSpendForTests } = require("../dist/lib/horseWebEnrich");

function hostOf(url) {
  return new URL(String(url)).hostname;
}

const geminiProfile = {
  breed: "Quarter Horse",
  sire: "Web Sire",
  dam: null,
  referenceLinks: [{ label: "Equibase profile", url: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1234567" }],
  sources: ["Equibase public horse profile"],
};

const xaiProfile = {
  breed: "Quarter Horse",
  sire: "Fallback Sire",
  breeder: "Fallback Ranch",
  referenceLinks: [{ label: "AQHA", url: "https://www.aqha.com/horse/fallback" }],
  sources: ["AQHA"],
};

describe("Gemini Google Search grounding", { concurrency: 1 }, () => {
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  let mode = "gemini";
  let warnings = [];
  let calls = [];

  before(() => {
    console.warn = (...args) => {
      warnings.push(args.map((part) => String(part)).join(" "));
    };
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      const body = JSON.parse(init.body);
      calls.push({ host: target.hostname, href: target.href, search: target.search, headers: init.headers, body });
      if (target.hostname === "generativelanguage.googleapis.com") {
        assert.equal(target.search, "");
        assert.equal(target.searchParams.get("key"), null);
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        assert.equal(init.headers.Authorization, undefined);
        assert.deepEqual(body.tools, [{ google_search: {} }]);
        assert.match(body.contents[0].parts[0].text, /Do not invent/);
        if (mode === "gemini-down") return new Response("no", { status: 503 });
        if (mode === "gemini-empty") {
          const emptyBody = {
            candidates: [
              {
                content: { parts: [{ text: "{}" }] },
                groundingMetadata: { groundingChunks: [] },
              },
            ],
          };
          return new Response(JSON.stringify(emptyBody), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: JSON.stringify(geminiProfile) }] },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { uri: "https://www.bloodhorse.com/horse/kcross-poolboy", title: "BloodHorse" } },
                    { web: { uri: "http://insecure.example/skip", title: "Dropped" } },
                    { web: { uri: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1234567", title: "Equibase" } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target.hostname === "api.x.ai") {
        assert.equal(body.tools[0].type, "web_search");
        assert.equal(body.tools[0].filters, undefined);
        assert.match(body.input, /Do not invent/);
        if (mode === "xai-down") return new Response("no", { status: 502 });
        return new Response(JSON.stringify({ output_text: JSON.stringify(xaiProfile) }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error("unexpected host " + target.hostname);
    };
  });

  after(() => {
    global.fetch = originalFetch;
    console.warn = originalWarn;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.STAYBLZ_AI_WEB_SEARCH_MODEL;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.HORSE_WEB_ENRICH_TIMEOUT_MS;
  });

  function reset(next) {
    resetHorseWebSpendForTests();
    mode = next;
    warnings = [];
    calls = [];
  }

  test("Gemini searches with the header key and keeps https grounding links", async () => {
    reset("gemini");
    const profile = await searchPublicHorseProfile({ name: "KCross Poolboy", breed: "Quarter Horse" });
    assert.equal(profile.used, true);
    assert.equal(profile.searchSource, "gemini");
    assert.equal(profile.sire, "Web Sire");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, "generativelanguage.googleapis.com");
    assert.equal(new URL(calls[0].href).pathname, "/v1beta/models/gemini-2.5-flash:generateContent");
    const labels = profile.referenceLinks.map((link) => link.label);
    assert.ok(labels.includes("Equibase profile"));
    assert.ok(labels.includes("BloodHorse"));
    assert.equal(labels.includes("Dropped"), false);
    for (const link of profile.referenceLinks) {
      assert.equal(new URL(link.url).protocol, "https:");
    }
    const blood = profile.referenceLinks.find((link) => link.label === "BloodHorse");
    assert.equal(new URL(blood.url).hostname, "www.bloodhorse.com");
    assert.ok(profile.sources.includes("Google Search"));
    assert.equal(warnings.length, 0);
  });

  test("a failed or empty Gemini search falls back to xAI web_search", async () => {
    reset("gemini-down");
    const failed = await searchPublicHorseProfile({ name: "KCross Poolboy" });
    assert.equal(failed.searchSource, "xai");
    assert.equal(failed.sire, "Fallback Sire");
    assert.equal(failed.breeder, "Fallback Ranch");
    assert.deepEqual(calls.map((call) => call.host), ["generativelanguage.googleapis.com", "api.x.ai"]);
    assert.equal(calls[1].body.model, "grok-4-fast-non-reasoning");
    assert.equal(warnings.some((line) => line.split("test-gemini-key").length > 1 || line.split("test-xai-key").length > 1), false);
    assert.match(warnings.join("\n"), /Gemini search returned HTTP 503/);

    reset("gemini-empty");
    const empty = await searchPublicHorseProfile({ name: "KCross Poolboy" });
    assert.equal(empty.searchSource, "xai");
    assert.equal(empty.sire, "Fallback Sire");
    assert.deepEqual(calls.map((call) => call.host), ["generativelanguage.googleapis.com", "api.x.ai"]);
  });

  test("without a Gemini key, xAI uses the web-search model override", async () => {
    delete process.env.GEMINI_API_KEY;
    process.env.STAYBLZ_AI_WEB_SEARCH_MODEL = "grok-4-fast";
    reset("xai");
    const overridden = await searchPublicHorseProfile({ name: "Typed Poolboy" });
    assert.equal(overridden.searchSource, "xai");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, "api.x.ai");
    assert.equal(calls[0].body.model, "grok-4-fast");
    assert.match(calls[0].body.input, /Typed Poolboy/);

    delete process.env.STAYBLZ_AI_WEB_SEARCH_MODEL;
    process.env.STAYBLZ_AI_MODEL = "grok-4";
    reset("xai");
    const kept = await searchPublicHorseProfile({ name: "Typed Poolboy" });
    assert.equal(kept.searchSource, "xai");
    assert.equal(calls[0].body.model, "grok-4");

    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    reset("xai-down");
    const down = await searchPublicHorseProfile({ name: "Typed Poolboy" });
    assert.equal(down.used, false);
    assert.match(warnings.join("\n"), /xAI search returned HTTP 502/);
    assert.equal(warnings.join("\n").split("test-xai-key").length, 1);
    process.env.GEMINI_API_KEY = "test-gemini-key";
  });

  test("tests stay offline unless web search is turned on", async () => {
    process.env.STAYBLZ_AI_WEB_SEARCH = "off";
    reset("gemini");
    const off = await searchPublicHorseProfile({ name: "KCross Poolboy" });
    assert.equal(off.used, false);
    assert.equal(calls.length, 0);
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
  });
});
