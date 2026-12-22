const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const gemini = require("../dist/lib/hipAnalysisGemini");
const features = require("../dist/lib/features");

const jay = "c3333333-3333-4333-8333-333333333333";
const catalogText = fs.readFileSync("tests/fixtures/catalog/fasig-2020-1026-98.txt", "utf8");

const geminiJson = {
  pedigreeRundown: "Hip 6 is a 2026 dark bay or brown colt by Jackie's Warrior out of Heavenly Tap, by Tapit.",
  raceRecord: "This hip is a weanling. No race record is published for the horse itself.",
  sireAndStudFee: "Jackie's Warrior stands for a published 2026 fee of $25,000.",
  damsBreakdown: "1st dam Heavenly Tap. 2nd dam Heavenly Romance.",
  familySalesHistory: [
    {
      horse: "Heavenly Tap",
      relation: "dam",
      sale: "Keeneland November",
      year: 2022,
      hip: "1234",
      price: "$180,000",
      buyer: "Example Farm",
      rna: false,
      sourced: true,
      sourceUrl: "https://www.keeneland.com/sales/heavenly-tap",
    },
    {
      horse: "Unsourced sibling",
      relation: "half-sibling",
      sale: "Unknown sale",
      year: 2021,
      price: "$10,000",
      sourced: false,
    },
  ],
  estimatedValue: {
    lowUsd: 150000,
    highUsd: 250000,
    range: "a long paragraph that should not be the headline because it is too long and wordy",
    confidence: "med",
    why: [
      "Jackie's Warrior yearlings have sold in this band at similar sales.",
      "The page is a Tapit broodmare sire weanling.",
      "Family black type supports the middle of the range.",
    ],
  },
  sources: [{ label: "Keeneland", url: "https://www.keeneland.com/sales/heavenly-tap" }],
  pedigreeSourced: true,
  raceRecordSourced: true,
  sireSourced: true,
  damsSourced: true,
  valueSourced: true,
};

function geminiBody(payload) {
  return {
    candidates: [
      {
        content: { parts: [{ text: JSON.stringify(payload) }] },
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://www.keeneland.com/sales/heavenly-tap", title: "Keeneland sale" } }],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 40 },
  };
}

describe("Gemini hip analysis parsing", () => {
  test("formats a short range and marks unsourced sale rows", () => {
    const parsed = gemini.parseHipGeminiJson(geminiJson, [{ label: "Keeneland sale", url: "https://www.keeneland.com/sales/heavenly-tap" }]);
    assert.ok(parsed);
    assert.equal(parsed.estimatedValue.range, "$150K–$250K");
    assert.equal(parsed.estimatedValue.confidence, "med");
    assert.equal(parsed.estimatedValue.why.length, 3);
    assert.equal(parsed.familySalesHistory[0].sourced, true);
    assert.equal(parsed.familySalesHistory[1].sourced, false);
    assert.equal(parsed.unsourced.some((line) => /Unsourced sibling/i.test(line)), true);
    assert.equal(parsed.sources[0].url, "https://www.keeneland.com/sales/heavenly-tap");
  });

  test("keeps the analysis when one family sale row is incomplete", () => {
    const parsed = gemini.parseHipGeminiJson({
      ...geminiJson,
      familySalesHistory: [...geminiJson.familySalesHistory, { horse: "", relation: "dam", sale: "Unknown" }],
    });
    assert.ok(parsed);
    assert.equal(parsed.familySalesHistory.length, 2);
  });

  test("rejects a non-object and drops http citations", () => {
    assert.equal(gemini.parseHipGeminiJson("not json"), null);
    const parsed = gemini.parseHipGeminiJson({
      ...geminiJson,
      sources: [{ label: "Bad", url: "http://example.com/horse" }],
    });
    assert.ok(parsed);
    assert.equal(parsed.sources.some((source) => source.url.startsWith("http://")), false);
  });

  test("keeps a messy Gemini answer with string prices, uri citations, and a prose range", () => {
    const parsed = gemini.parseHipGeminiJson(
      [
        "Here is the hip research.",
        "```json",
        JSON.stringify({
          pedigreeRundown: geminiJson.pedigreeRundown,
          raceRecord: geminiJson.raceRecord,
          sireAndStudFee: geminiJson.sireAndStudFee,
          damsBreakdown: geminiJson.damsBreakdown,
          familySalesHistory: {
            dam: {
              name: "Heavenly Tap",
              relationship: "dam",
              saleName: "Keeneland November",
              year: "2022",
              price: "$180,000",
              sourced: "true",
              url: "https://www.keeneland.com/sales/heavenly-tap",
            },
          },
          estimatedValue: {
            lowUsd: "150000",
            highUsd: "250000",
            range: "About $150,000 to $250,000 based on comparable Jackie's Warrior weanlings.",
            confidence: "medium",
            why: "Jackie's Warrior weanlings have sold in this band.",
          },
          sources: [{ title: "Keeneland", uri: "https://www.keeneland.com/sales/heavenly-tap" }],
          pedigreeSourced: "true",
        }),
        "```",
      ].join("\n"),
    );
    assert.ok(parsed);
    assert.equal(parsed.estimatedValue.range, "$150K–$250K");
    assert.equal(parsed.familySalesHistory.length, 1);
    assert.equal(parsed.familySalesHistory[0].horse, "Heavenly Tap");
    assert.equal(parsed.sources[0].url, "https://www.keeneland.com/sales/heavenly-tap");
    assert.equal(parsed.estimatedValue.why[0].includes("Jackie's Warrior"), true);
  });

  test("fills a yearling race line, on-file fee, and a fee named in the value notes", () => {
    const parsed = gemini.parseHipGeminiJson({
      ...geminiJson,
      raceRecord: "Race record was not sourced.",
      sireAndStudFee: "Sire details were not sourced.",
      damsBreakdown: "Dam details were not sourced.",
      estimatedValue: {
        ...geminiJson.estimatedValue,
        why: ["Jackie's Warrior 2027 stud fee of $35,000 supports the range.", "Family sales sit in this band.", "Tapit broodmare sire."],
      },
    });
    assert.ok(parsed);
    const filled = gemini.completeHipGeminiAnalysis(parsed, {
      hipId: null,
      saleId: null,
      hipNumber: "6",
      saleName: null,
      horseName: null,
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      damSire: "Tapit",
      sex: "colt",
      color: "dark bay or brown",
      year: "2026",
      consignor: null,
      coveringSire: null,
      foalingDate: null,
      nominations: null,
      catalogExcerpt: null,
      studFeeOnFile: "$25,000",
      stallionName: "Jackie's Warrior",
      stallionPlace: "Spendthrift Farm",
      firstDamText: "Heavenly Tap, unraced. Dam of Treaty Obligation.",
      secondDamText: "Enhancing, winner.",
      unracedOrYearling: true,
      saleCompsOnFile: null,
    });
    assert.match(filled.raceRecord, /^Unraced \(2026 foal\)\./);
    assert.match(filled.sireAndStudFee, /\$25,000/);
    assert.match(filled.sireAndStudFee, /on file in Stayblz/);
    assert.match(filled.damsBreakdown, /Heavenly Tap/);
    assert.match(filled.damsBreakdown, /Enhancing/);
    assert.equal(filled.estimatedValue.why.length <= 4, true);
    assert.equal(gemini.hipGeminiCacheKey({ hipId: "b6b67a0d-b6ab-458d-9c84-dbeca2a0dbac", saleId: null, hipNumber: "6", sire: null, dam: null, horseName: null }), "hip:v2:b6b67a0d-b6ab-458d-9c84-dbeca2a0dbac");
    const instant = gemini.instantHipGeminiAnalysis({
      hipId: null,
      saleId: null,
      hipNumber: "6",
      saleName: "January Horses of All Ages",
      horseName: "Hip 6",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      damSire: "Tapit",
      sex: "colt",
      color: "dark bay or brown",
      year: "2026",
      consignor: "Greenfield Farms",
      coveringSire: null,
      foalingDate: null,
      nominations: "Breeders' Cup nominated",
      catalogExcerpt: "Heavenly Tap is a stakes winner.",
      studFeeOnFile: "$25,000",
      stallionName: "Jackie's Warrior",
      stallionPlace: "Spendthrift Farm",
      firstDamText: "Heavenly Tap, unraced.",
      secondDamText: "Enhancing, winner.",
      unracedOrYearling: true,
      saleCompsOnFile: null,
    });
    assert.match(instant.pedigreeRundown, /Jackie's Warrior/);
    assert.match(instant.sireAndStudFee, /\$25,000/);
    assert.match(instant.raceRecord, /Unraced \(2026 foal\)/);
    assert.match(instant.raceRecord, /stakes winner/i);
    assert.match(gemini.hipGeminiSectionPrompt({ sire: "Jackie's Warrior", dam: "Heavenly Tap" }, "raceRecord"), /race records/i);
    assert.match(gemini.hipGeminiSectionPrompt({ sire: "Jackie's Warrior", dam: "Heavenly Tap" }, "familySales"), /commercial sales/i);

    const fromNotes = gemini.completeHipGeminiAnalysis(parsed, {
      hipId: null,
      saleId: null,
      hipNumber: "6",
      saleName: null,
      horseName: null,
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      damSire: "Tapit",
      sex: "colt",
      color: null,
      year: "2026",
      consignor: null,
      coveringSire: null,
      foalingDate: null,
      nominations: null,
      catalogExcerpt: null,
      studFeeOnFile: null,
      stallionName: "Jackie's Warrior",
      stallionPlace: null,
      firstDamText: null,
      secondDamText: null,
      unracedOrYearling: true,
      saleCompsOnFile: null,
    });
    assert.match(fromNotes.sireAndStudFee, /\$35,000/);
  });

  test("keeps a long Gemini reply that the live parser rejected", () => {
    const raw = fs.readFileSync("tests/fixtures/hip-ai-unusable-7325.txt", "utf8");
    const padded = raw + "\n" + "Catalog note. ".repeat(480);
    assert.equal(padded.length >= 7325, true);
    assert.equal(gemini.hipGeminiParseFailure(padded), null);
    const parsed = gemini.parseHipGeminiJson(padded);
    assert.ok(parsed);
    assert.match(parsed.pedigreeRundown, /Dornoch/);
    assert.match(parsed.raceRecord, /Unraced \(2026 foal\)/);
    assert.match(parsed.damsBreakdown, /Halo Dolly/);
    assert.equal(parsed.familySalesHistory[0].horse, "Halo Dolly");
    assert.equal(parsed.estimatedValue.range, "$80K–$140K");
    const partial = gemini.parseHipGeminiJson("Race record: Unraced (2026 foal). Dam is a winner.\nSire and stud fee: Fee not found.");
    assert.ok(partial);
    assert.match(partial.raceRecord, /Unraced/);
  });

  test("boot-time cache warm stays off unless the flag is exactly on", () => {
    const source = fs.readFileSync("src/lib/hipAnalysisPrewarm.ts", "utf8");
    assert.match(source, /HIP_ANALYSIS_PREWARM \?\? "off"/);
    assert.match(source, /!== "on"/);
  });

  test("the flag stays off unless it is exactly on", () => {
    const previous = process.env.HIP_ANALYSIS_GEMINI;
    delete process.env.HIP_ANALYSIS_GEMINI;
    assert.equal(gemini.hipAnalysisGeminiOn(), false);
    assert.equal(features.featureFlags().hipAnalysisGemini, false);
    process.env.HIP_ANALYSIS_GEMINI = "on";
    assert.equal(gemini.hipAnalysisGeminiOn(), true);
    if (previous === undefined) delete process.env.HIP_ANALYSIS_GEMINI;
    else process.env.HIP_ANALYSIS_GEMINI = previous;
  });
});

describe("Gemini hip analysis route", { concurrency: 1 }, () => {
  let database, db, server, origin, admin;
  const originalFetch = global.fetch;
  let geminiCalls = 0;
  let grokCalls = 0;
  let geminiMode = "ok";

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    process.env.GEMINI_MODEL = "gemini-3.8-flash";
    process.env.HIP_ANALYSIS_GEMINI = "on";
    process.env.HIP_ANALYSIS_GEMINI_TIMEOUT_MS = "5000";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      const parsed = new URL(target);
      if (parsed.hostname === "generativelanguage.googleapis.com") {
        geminiCalls += 1;
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        assert.equal(parsed.pathname, "/v1beta/models/gemini-3.8-flash:generateContent");
        assert.equal(JSON.stringify(init.body).includes("test-gemini-key"), false);
        if (geminiMode === "down") return new Response("no", { status: 503 });
        return new Response(JSON.stringify(geminiBody(geminiJson)), { status: 200, headers: { "content-type": "application/json" } });
      }
      grokCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({
            summary: "On-file fallback.",
            pedigreeRundown: "On-file pedigree.",
            raceRecord: "No race record is on file for this hip.",
            sireAndStudFee: "Stud fee not on file in Stayblz.",
            damsBreakdown: "1st Dam on file.",
            estimatedValue: { range: "Not enough sold comps on file for a numeric range", why: ["No comparable sold outcomes are on file in Stayblz."], text: "AI valuation estimate from the facts on file." },
          }) } }],
          usage: { prompt_tokens: 11, completion_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin' where id=$1", [jay, "jay@example.test"]);
    const house = (await db.query("insert into auction_houses (name, slug, breed) values ('Keeneland', 'keeneland', 'TB') returning id")).rows[0].id;
    const sale = (await db.query(
      "insert into auction_sales (house_id, breed, sale_code, name, year, source, start_date) values ($1, 'TB', 'jan-2026', 'January Horses of All Ages', 2026, 'test', '2026-01-12') returning id",
      [house],
    )).rows[0].id;
    await db.query(
      `insert into auction_hips (sale_id, breed, hip, hip_num, horse_name, sex, color, foaling_year, sire, dam, damsire, consignor, extracted_text)
       values ($1, 'TB', '6', 6, 'Hip 6', 'colt', 'dark bay or brown', 2026, 'Jackie''s Warrior', 'Heavenly Tap', 'Tapit', 'Greenfield Farms Agent I', $2)`,
      [sale, catalogText],
    );
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.HIP_ANALYSIS_GEMINI;
    delete process.env.HIP_ANALYSIS_GEMINI_TIMEOUT_MS;
    gemini.clearHipGeminiMemoryCache();
    require("../dist/lib/hipAnalysisJob").clearHipAnalysisJobs();
    if (admin) auth.destroySession(admin);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, body) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  async function finish(first) {
    if (first.data.jobStatus !== "running" || !first.data.jobId) return first;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const response = await fetch(origin + "/api/ai/hip-analysis/" + first.data.jobId, {
        headers: { Authorization: "Bearer " + admin, "User-Agent": "StayblzTest/1" },
      });
      const data = await response.json();
      if (data.jobStatus === "done") return { status: response.status, data };
    }
    throw new Error("hip analysis job did not finish");
  }

  test("Gemini fills the hip panel, caches the hip, and a repeat tap does not call Gemini again", async () => {
    process.env.HIP_ANALYSIS_GEMINI = "on";
    gemini.clearHipGeminiMemoryCache();
    geminiCalls = 0;
    grokCalls = 0;
    geminiMode = "ok";
    const saleId = (await db.query("select id from auction_sales where sale_code = 'jan-2026'")).rows[0].id;
    const started = await call("/api/ai/hip-analysis", {
      saleId,
      hipNumber: "6",
      horseName: "Hip 6",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      damsire: "Tapit",
      consignor: "Greenfield Farms Agent I",
    });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    assert.equal(started.data.jobStatus, "running");
    assert.ok(started.data.jobId);
    assert.match(started.data.pedigreeRundown, /Jackie's Warrior|Heavenly Tap|Hip 6/);
    const first = await finish(started);
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(first.data.source, "gemini");
    assert.equal(first.data.estimatedValue.range, "$150K–$250K");
    assert.equal(first.data.familySalesHistory.length, 2);
    assert.equal(first.data.sources[0].url.startsWith("https://"), true);
    assert.equal(geminiCalls, 4);
    assert.equal(grokCalls, 0);
    const cachedRows = await db.query("select cache_key from hip_ai_analysis");
    assert.equal(cachedRows.rows.length, 1);

    const second = await call("/api/ai/hip-analysis", {
      saleId,
      hipNumber: "6",
      horseName: "Hip 6",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
    });
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal(second.data.cached, true);
    assert.equal(second.data.usage.creditsUsedThisRun, 0);
    assert.equal(geminiCalls, 4);
    assert.equal(grokCalls, 0);
    const cacheStarted = Date.now();
    const third = await call("/api/ai/hip-analysis", {
      saleId,
      hipNumber: "6",
      horseName: "Hip 6",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
    });
    assert.equal(third.status, 200, JSON.stringify(third.data));
    assert.equal(third.data.cached, true);
    assert.equal(Date.now() - cacheStarted < 300, true);
    assert.equal(geminiCalls, 4);
  });

  test("the daily spend cap returns catalog sections and a try-later line", async () => {
    process.env.HIP_ANALYSIS_GEMINI = "on";
    process.env.HIP_ANALYSIS_GEMINI_DAILY_USD_CAP = "0";
    gemini.clearHipGeminiMemoryCache();
    geminiCalls = 0;
    const capped = await call("/api/ai/hip-analysis", {
      hipNumber: "8",
      horseName: "Capped Hip",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      catalogPageText: catalogText,
    });
    assert.equal(capped.status, 200, JSON.stringify(capped.data));
    assert.equal(capped.data.source, "catalog");
    assert.match(capped.data.tryLater, /Try later/);
    assert.match(capped.data.pedigreeRundown, /Jackie's Warrior|Heavenly Tap|Capped Hip/);
    assert.equal(geminiCalls, 0);
    delete process.env.HIP_ANALYSIS_GEMINI_DAILY_USD_CAP;
  });

  test("a failed Gemini call falls back to the on-file analysis with no Gemini error text", async () => {
    process.env.HIP_ANALYSIS_GEMINI = "on";
    gemini.clearHipGeminiMemoryCache();
    geminiMode = "down";
    geminiCalls = 0;
    grokCalls = 0;
    const started = await call("/api/ai/hip-analysis", {
      hipNumber: "6",
      horseName: "Fallback Hip",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      catalogPageText: catalogText,
    });
    const hip = await finish(started);
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.match(hip.data.pedigreeRundown, /Jackie's Warrior|Heavenly Tap|Fallback Hip/);
    assert.equal(JSON.stringify(hip.data).includes("Gemini"), false);
    assert.equal(geminiCalls, 4);
    assert.equal(grokCalls, 0);
    geminiMode = "ok";
  });

  test("a missing Gemini key falls back silently", async () => {
    process.env.HIP_ANALYSIS_GEMINI = "on";
    gemini.clearHipGeminiMemoryCache();
    delete process.env.GEMINI_API_KEY;
    grokCalls = 0;
    geminiCalls = 0;
    const started = await call("/api/ai/hip-analysis", {
      hipNumber: "9",
      horseName: "No Key Hip",
      sire: "Jackie's Warrior",
      dam: "Heavenly Tap",
      catalogPageText: catalogText,
    });
    const hip = await finish(started);
    assert.equal(hip.status, 200, JSON.stringify(hip.data));
    assert.match(hip.data.pedigreeRundown, /Jackie's Warrior|Heavenly Tap|No Key Hip/);
    assert.equal(geminiCalls, 0);
    assert.equal(grokCalls, 0);
    process.env.GEMINI_API_KEY = "test-gemini-key";
  });
});
