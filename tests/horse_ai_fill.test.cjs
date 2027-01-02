// Paid Gemini AI Fill for Add Horse. Flag off is 404. Tests never call live Gemini.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";
process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "5000";
delete process.env.HORSE_WEB_LOOKUP_PRICE_CENTS;
delete process.env.FEATURE_HORSE_AI_FILL;
delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const {
  parseRegisteredAiFill,
  parseUnregisteredAiFill,
  parseHorseAiFillBody,
  horseNamesMatch,
  horseSireNamesMatch,
  foldHorseName,
  clipHorseAiFillDescription,
  HORSE_AI_FILL_DESCRIPTION_MAX,
  normalizeHorseAiFillRegistrationNumber,
  setHorseAiFillFetch,
  resetHorseAiFillSpendForTests,
  setHorseAiFillStoredFaultForTests,
} = require("../dist/lib/horseAiFill");
const { normalizeHorseColor, normalizeSex } = require("../dist/lib/stayblzAiPublicFacts");
const { horseAiFillOn } = require("../dist/lib/features");
const { resetAuthLimits } = require("../dist/middleware/authLimits");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cam = "c3333333-3333-4333-8333-333333333333";

function geminiBody(payload, grounded = true, thought = false) {
  const parts = [];
  if (thought) parts.push({ thought: true, text: "Searching public pages for {Perfect Practice}." });
  parts.push({ text: typeof payload === "string" ? payload : JSON.stringify(payload) });
  const candidate = { content: { parts } };
  if (grounded === "none") {
    return {
      candidates: [candidate],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
    };
  }
  candidate.groundingMetadata = grounded === "queries"
    ? {
        webSearchQueries: ["Perfect Practice One Famous Eagle"],
        groundingChunks: [],
      }
    : grounded
    ? {
        webSearchQueries: ["Perfect Practice One Famous Eagle"],
        groundingChunks: [{ web: { uri: "https://www.aqha.com/perfect-practice", title: "AQHA" } }],
      }
    : { groundingChunks: [] };
  return {
    candidates: [candidate],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
  };
}

const livePerfectPractice = {
  name: "Perfect Practice",
  breed: "Quarter Horse",
  sex: "Mare",
  foaledYear: 2019,
  color: "Sorrel",
  sire: "One Famous Eagle",
  dam: "Little Talks",
};

const registeredProfile = {
  name: "Perfect Practice",
  breed: "Quarter Horse",
  sex: "mare",
  foaledYear: 2018,
  color: "Sorrel",
  sire: "One Famous Eagle",
  dam: "Cashing In",
  damSire: "First Down Dash",
  status: null,
  trainer: null,
  location: null,
  stateBred: "TX",
  inFoalTo: null,
  coverDate: null,
  description: null,
};

const unregisteredProfile = {
  sire: { name: "One Famous Eagle", breed: "Quarter Horse" },
  dam: { name: "Cashing In", breed: "Quarter Horse", sire: "First Down Dash" },
  notes: null,
};

const compellingPerfectPracticeAbout =
  "Perfect Practice is a 2019 sorrel Quarter Horse mare by One Famous Eagle out of Little Talks, by First Down Dash. Public race pages list her as a stakes winner with a published Speed Index of 103 and career earnings from those verified starts. She was foaled in Texas, and her sire is a leading Quarter Horse racing sire whose runners include graded winners.";

describe("horse AI Fill", { concurrency: 1 }, () => {
  let database;
  let db;
  let server;
  let origin;
  let unpaid;
  let payer;
  let guest;
  let geminiCalls = 0;
  let geminiPayload = registeredProfile;
  let geminiGrounded = true;
  let geminiStatus = 200;
  let geminiThought = false;
  let geminiHang = false;
  let geminiRejectThinking = false;
  let geminiRawBody = null;
  let geminiRetryPayload = null;
  let geminiRegistrationPayload = null;
  let lastGeminiPrompt = "";
  let xaiCalls = 0;
  let xaiMode = "fail";
  let xaiPayload = null;
  const originalFetch = global.fetch;

  before(async () => {
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      if (target.hostname === "api.x.ai") {
        xaiCalls += 1;
        if (target.pathname === "/v1/models") {
          return new Response(JSON.stringify({ data: [] }), {
            status: xaiMode === "payment" ? 402 : 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (xaiMode === "fail" || xaiMode === "payment" || xaiMode === "rate") {
          return new Response(JSON.stringify({ error: { message: "unavailable" } }), {
            status: xaiMode === "payment" ? 402 : xaiMode === "rate" ? 429 : 503,
            headers: { "content-type": "application/json" },
          });
        }
        if (xaiMode === "hang") {
          await new Promise((_, reject) => {
            const fail = () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            };
            if (init.signal?.aborted) fail();
            else init.signal?.addEventListener("abort", fail, { once: true });
          });
        }
        return new Response(JSON.stringify({ output_text: JSON.stringify(xaiPayload ?? {}) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.hostname === "generativelanguage.googleapis.com") {
        geminiCalls += 1;
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        if (target.pathname.includes("/models/") && !target.pathname.includes(":generateContent")) {
          return new Response(JSON.stringify({ name: "models/gemini-3.8-flash" }), {
            status: geminiStatus === 200 ? 200 : geminiStatus,
            headers: { "content-type": "application/json" },
          });
        }
        const body = JSON.parse(String(init.body ?? "{}"));
        lastGeminiPrompt = String(body.contents?.[0]?.parts?.[0]?.text ?? "");
        assert.deepEqual(body.tools, [{ google_search: {} }]);
        if (geminiHang) {
          await new Promise((_, reject) => {
            const fail = () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            };
            if (init.signal?.aborted) fail();
            else init.signal?.addEventListener("abort", fail, { once: true });
          });
        }
        if (geminiRejectThinking && body.generationConfig?.thinkingConfig) {
          return new Response(JSON.stringify({ error: { message: "invalid thinkingConfig" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        if (body.generationConfig?.thinkingConfig) {
          assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
        }
        if (/published AQHA registration number/i.test(lastGeminiPrompt) && geminiRegistrationPayload) {
          return new Response(JSON.stringify(geminiBody(geminiRegistrationPayload, true, false)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (geminiStatus !== 200) {
          return new Response(JSON.stringify({ error: { message: "unavailable" } }), {
            status: geminiStatus,
            headers: { "content-type": "application/json" },
          });
        }
        if (geminiRawBody) {
          return new Response(JSON.stringify(geminiRawBody), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const payload = geminiRetryPayload && geminiCalls > 1 ? geminiRetryPayload : geminiPayload;
        return new Response(JSON.stringify(geminiBody(payload, geminiGrounded, geminiThought)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected host " + target.hostname);
    };
    setHorseAiFillFetch(global.fetch);
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
      [cam, "cam@example.test", "Cam", "Complimentary"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    await db.query(
      `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
       values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
      [ben],
    );
    unpaid = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    payer = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    guest = auth.createSession({ id: cam, username: "cam@example.test", displayName: "Cam Complimentary", role: "member", email: "cam@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    setHorseAiFillFetch(null);
    resetHorseAiFillSpendForTests();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS;
    delete process.env.FEATURE_HORSE_AI_FILL;
    delete process.env.HORSE_AI_FILL_USER_DAILY_CAP;
    delete process.env.HORSE_AI_FILL_GEMINI_DAILY_CAP;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    geminiHang = false;
    geminiThought = false;
    geminiRejectThinking = false;
    geminiRawBody = null;
    geminiRetryPayload = null;
    xaiCalls = 0;
    xaiMode = "fail";
    xaiPayload = null;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    for (const session of [unpaid, payer, guest]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function post(path, who, body, headers = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  async function charges() {
    const { rows } = await db.query("select user_id, stable_id, horse_name, billed_cents from horse_web_lookup_charges order by created_at");
    return rows;
  }

  async function approve(who) {
    const listed = await fetch(origin + "/api/workspace/billing/feature-consents", {
      headers: { Authorization: "Bearer " + who },
    });
    const feature = (await listed.json()).features.find((item) => item.featureKey === "horse_web_lookup");
    const saved = await post("/api/workspace/billing/feature-consents", who, {
      featureKey: "horse_web_lookup",
      accepted: true,
      termsVersion: feature.termsVersion,
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.stableId, null);
  }

  test("the flag stays off unless FEATURE_HORSE_AI_FILL is exactly on", async () => {
    delete process.env.FEATURE_HORSE_AI_FILL;
    assert.equal(horseAiFillOn(), false);
    process.env.FEATURE_HORSE_AI_FILL = "ON";
    assert.equal(horseAiFillOn(), false);
    process.env.FEATURE_HORSE_AI_FILL = "true";
    assert.equal(horseAiFillOn(), false);
    const flags = await (await fetch(origin + "/api/features")).json();
    assert.equal(flags.horseAiFill, false);
    geminiCalls = 0;
    const hidden = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(hidden.status, 404, JSON.stringify(hidden.data));
    assert.equal(hidden.data.code, "route_not_found");
    assert.equal(geminiCalls, 0);
    process.env.FEATURE_HORSE_AI_FILL = "on";
    assert.equal(horseAiFillOn(), true);
    assert.equal((await (await fetch(origin + "/api/features")).json()).horseAiFill, true);
  });

  test("apostrophe and punctuation differences still match the same horse", () => {
    assert.equal(horseNamesMatch("Warrior's Reward", "Warriors Reward"), true);
    assert.equal(horseNamesMatch("One Famous Eagle", "one-famous eagle"), true);
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(parsed.ok, true);
    const kept = parseRegisteredAiFill(
      { ...registeredProfile, name: "Perfect Practice", sire: "One Famous Eagle" },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(kept.sire, "One Famous Eagle");
    const apostrophe = parseRegisteredAiFill(
      { ...registeredProfile, name: "Warrior's Reward", sire: "Mr Jess Perry" },
      { ...parsed.value, name: "Warriors Reward", sire: "Mr Jess Perry" },
      ["https://www.aqha.com/warriors-reward"],
    );
    assert.equal(apostrophe.name, "Warrior's Reward");
    assert.equal(horseNamesMatch("One Famous Eagle (USA)", "One Famous Eagle"), true);
    const suffixed = parseRegisteredAiFill(
      { ...registeredProfile, name: "Perfect Practice (TX)", sire: "One Famous Eagle (USA)" },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(suffixed.dam, "Cashing In");
    const nested = parseRegisteredAiFill(
      { profile: registeredProfile },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(nested.breed, "Quarter Horse");
    const thoughtThenJson = parseRegisteredAiFill(
      'Searching public pages for {Perfect Practice}.\n' + JSON.stringify(registeredProfile),
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(thoughtThenJson.foaledYear, 2018);
    const trailing = parseRegisteredAiFill(
      JSON.stringify(registeredProfile).replace(/}$/, ",}"),
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(trailing.color, "Sorrel");
    const dated = parseRegisteredAiFill(
      { ...registeredProfile, foaledYear: "2018-04-12" },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(dated.foaledYear, 2018);
  });

  test("Quarter Horse speed ratings, breed tags, and Equibase abbreviations still match", () => {
    assert.equal(horseNamesMatch("Perfect Practice SI 103", "Perfect Practice"), true);
    assert.equal(horseNamesMatch("One Famous Eagle SI 101", "One Famous Eagle"), true);
    assert.equal(horseNamesMatch("Perfect Practice (QH)", "Perfect Practice"), true);
    assert.equal(horseNamesMatch("Perfect Practice (CA)", "Perfect Practice"), true);
    assert.equal(foldHorseName("Little Talks SI 94"), "little talks");
    assert.equal(normalizeSex("M"), "mare");
    assert.equal(normalizeSex("mare"), "mare");
    assert.equal(normalizeHorseColor("SOR"), "Sorrel");
    assert.equal(normalizeHorseColor("Sorrel"), "Sorrel");
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    const kept = parseRegisteredAiFill(
      {
        name: "Perfect Practice SI 103",
        breed: "Quarter Horse",
        sex: "M",
        foaledYear: 2019,
        color: "SOR",
        sire: "One Famous Eagle SI 101",
        dam: "Little Talks",
      },
      parsed.value,
      ["https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=perfect-practice"],
    );
    assert.equal(kept.name, "Perfect Practice");
    assert.equal(kept.sire, "One Famous Eagle");
    assert.equal(kept.dam, "Little Talks");
    assert.equal(kept.sex, "mare");
    assert.equal(kept.color, "Sorrel");
    assert.equal(kept.foaledYear, 2019);
    assert.equal(kept.breed, "Quarter Horse");
    const queried = parseRegisteredAiFill(
      {
        name: "Perfect Practice SI 103",
        breed: "Quarter Horse",
        sex: "M",
        foaledYear: 2019,
        color: "SOR",
        sire: "One Famous Eagle SI 101",
        dam: "Little Talks",
      },
      parsed.value,
      { urls: [], queryCount: 1, chunkCount: 0 },
    );
    assert.equal(queried.dam, "Little Talks");
    const ungrounded = parseRegisteredAiFill(
      { name: "Perfect Practice", sire: "One Famous Eagle", dam: "Little Talks" },
      parsed.value,
      { urls: [], queryCount: 0, chunkCount: 0 },
    );
    assert.equal(ungrounded.dam, "Little Talks");
    assert.equal(horseNamesMatch("Perfect Practice, SI 103", "Perfect Practice"), true);
    assert.equal(horseNamesMatch("Perfect Practice (SI 103)", "Perfect Practice"), true);
    assert.equal(horseNamesMatch("One Famous Eagle SI-101", "One Famous Eagle"), true);
  });

  test("a same-name Thoroughbred with a different sire is still rejected", () => {
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(
      parseRegisteredAiFill(
        {
          name: "Perfect Practice (GB)",
          breed: "Thoroughbred",
          sex: "Gelding",
          foaledYear: 2014,
          sire: "Shamardal",
          dam: "Prowess",
        },
        parsed.value,
        ["https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=perfect-practice-gb"],
      ),
      null,
    );
  });

  test("registered mode needs a name, unregistered mode needs a sire and dam", () => {
    assert.equal(parseHorseAiFillBody({ name: "Perfect Practice" }).ok, true);
    assert.equal(parseHorseAiFillBody({}).ok, false);
    assert.match(parseHorseAiFillBody({}).error, /registered name/);
    assert.equal(parseHorseAiFillBody({ unregistered: true, sire: "One Famous Eagle" }).ok, false);
    assert.match(parseHorseAiFillBody({ sire: "One Famous Eagle", dam: "Cashing In" }).value.mode, /unregistered/);
    assert.equal(parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" }).value.mode, "registered");
  });

  test("mismatched Gemini output is discarded and a matching ungrounded profile is kept", () => {
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    const ungrounded = parseRegisteredAiFill(registeredProfile, parsed.value, []);
    assert.equal(ungrounded.dam, "Cashing In");
    assert.equal(parseRegisteredAiFill({ ...registeredProfile, sire: "Wrong Sire" }, parsed.value, ["https://www.aqha.com/x"]), null);
    assert.equal(parseRegisteredAiFill("not json", parsed.value, ["https://www.aqha.com/x"]), null);
    const unreg = parseHorseAiFillBody({ unregistered: true, sire: "One Famous Eagle", dam: "Cashing In" });
    const filled = parseUnregisteredAiFill(unregisteredProfile, unreg.value, ["https://www.aqha.com/x"]);
    assert.equal(filled.breed, "Quarter Horse");
    assert.equal(filled.damSire, "First Down Dash");
    assert.equal(filled.foaledYear, null);
    assert.equal(filled.sex, null);
    assert.equal(filled.trainer, null);
    assert.equal(parseUnregisteredAiFill({ ...unregisteredProfile, foaledYear: 2018, sex: "mare" }, unreg.value, ["https://www.aqha.com/x"]).foaledYear, null);
  });

  test("missing required fields return 400 before Gemini or billing", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    const registered = await post("/api/horses/ai-fill", payer, {});
    assert.equal(registered.status, 400, JSON.stringify(registered.data));
    assert.match(registered.data.error, /registered name/);
    const unregistered = await post("/api/horses/ai-fill", payer, { unregistered: true, sire: "One Famous Eagle" });
    assert.equal(unregistered.status, 400, JSON.stringify(unregistered.data));
    assert.match(unregistered.data.error, /sire and dam/);
    assert.equal(geminiCalls, 0);
    assert.equal((await charges()).length, 0);
  });

  test("a signed-out request is 401 when the flag is on", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    const signedOut = await post("/api/horses/ai-fill", null, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(signedOut.status, 401);
    assert.equal(geminiCalls, 0);
  });

  test("a live fill without a payment method is 402 and does not call Gemini", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", unpaid, {
      name: "Perfect Practice",
      sire: "One Famous Eagle",
      returnTo: "/account/horses?edit=new",
    });
    assert.equal(fill.status, 402, JSON.stringify(fill.data));
    assert.equal(fill.data.code, "PAYMENT_METHOD_REQUIRED");
    assert.equal(fill.data.returnTo, "/billing/methods?returnTo=/account/horses?edit=new");
    assert.equal(fill.data.featureKey, "horse_web_lookup");
    assert.equal(fill.data.priceCents, 10);
    assert.equal(geminiCalls, 0);
  });

  test("a card without horse_web_lookup consent is 402 FEATURE_CONSENT_REQUIRED", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 402, JSON.stringify(fill.data));
    assert.equal(fill.data.code, "FEATURE_CONSENT_REQUIRED");
    assert.equal(fill.data.priceCents, 10);
    assert.equal(geminiCalls, 0);
  });

  test("registered Perfect Practice fills verified Add Horse fields and bills 10 cents", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = registeredProfile;
    geminiGrounded = true;
    geminiStatus = 200;
    resetHorseAiFillSpendForTests();
    await approve(payer);
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.partial, false);
    assert.equal(fill.data.profile.name, "Perfect Practice");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.foaledYear, 2018);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.dam, "Cashing In");
    assert.equal(fill.data.profile.damSire, "First Down Dash");
    assert.equal(fill.data.profile.stateBred, "TX");
    assert.equal(fill.data.profile.status, null);
    assert.deepEqual(fill.data.filledFields, ["breed", "sex", "foaledYear", "color", "dam", "damSire", "stateBred"]);
    assert.equal(fill.data.missingFields.includes("status"), true);
    assert.equal(fill.data.sources[0], "https://www.aqha.com/perfect-practice");
    assert.deepEqual(fill.data.billing, { billed: true, priceCents: 10, cached: false, complimentary: false });
    assert.equal(geminiCalls, 1);
    const rows = await charges();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].user_id, ben);
    assert.equal(rows[0].stable_id, null);
    assert.equal(rows[0].horse_name, "Perfect Practice");
    assert.equal(rows[0].billed_cents, 10);
  });

  test("unregistered sire and dam fill parent-derived fields and leave horse details null", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = unregisteredProfile;
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, {
      unregistered: true,
      sire: "One Famous Eagle",
      dam: "Cashing In",
    });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.partial, true);
    assert.equal(fill.data.profile.sire, "One Famous Eagle");
    assert.equal(fill.data.profile.dam, "Cashing In");
    assert.equal(fill.data.profile.damSire, "First Down Dash");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.foaledYear, null);
    assert.equal(fill.data.profile.sex, null);
    assert.equal(fill.data.profile.color, null);
    assert.equal(fill.data.profile.trainer, null);
    assert.equal(fill.data.profile.location, null);
    assert.equal(fill.data.profile.stateBred, null);
    assert.equal(fill.data.billing.billed, true);
    assert.equal(geminiCalls, 1);
    geminiPayload = registeredProfile;
  });

  test("web search queries keep a valid fill when grounding chunks are empty", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = {
      name: "Perfect Practice SI 103",
      breed: "Quarter Horse",
      sex: "M",
      foaledYear: 2019,
      color: "SOR",
      sire: "One Famous Eagle SI 101",
      dam: "Little Talks",
      trainer: "Armando Alamos",
    };
    geminiGrounded = "queries";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.name, "Perfect Practice");
    assert.equal(fill.data.profile.sire, "One Famous Eagle");
    assert.equal(fill.data.profile.dam, "Little Talks");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.foaledYear, 2019);
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.trainer, "Armando Alamos");
    assert.deepEqual(fill.data.sources, []);
    assert.equal(geminiCalls, 1);
    geminiGrounded = true;
    geminiPayload = registeredProfile;
  });

  test("an ungrounded Gemini answer is rejected and invents nothing", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = registeredProfile;
    geminiGrounded = false;
    resetHorseAiFillSpendForTests();
    const beforeUngrounded = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", payer, { name: "Ghost Horse", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.profile.breed, null);
    assert.equal(fill.data.profile.dam, null);
    assert.equal(fill.data.profile.sex, null);
    assert.equal(fill.data.billing.billed, false);
    assert.equal(geminiCalls, 1);
    assert.equal((await charges()).length, beforeUngrounded);
    geminiGrounded = true;
  });

  test("a complimentary email skips the card and the approval and is not billed", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = registeredProfile;
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", guest, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.deepEqual(fill.data.billing, { billed: false, priceCents: 10, cached: false, complimentary: true });
    assert.equal(geminiCalls, 1);
    const rows = await charges();
    assert.equal(rows.length, before);
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a transient Gemini failure is not billed", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiStatus = 503;
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.billing.billed, false);
    assert.equal(geminiCalls, 1);
    assert.equal((await charges()).length, before);
    geminiStatus = 200;
  });

  test("daily caps stop a live fill without billing", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = registeredProfile;
    resetHorseAiFillSpendForTests();
    process.env.HORSE_AI_FILL_USER_DAILY_CAP = "0";
    const userCap = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(userCap.status, 200, JSON.stringify(userCap.data));
    assert.equal(userCap.data.matched, false);
    assert.equal(userCap.data.billing.billed, false);
    assert.match(userCap.data.note, /tomorrow/);
    assert.equal(geminiCalls, 0);
    delete process.env.HORSE_AI_FILL_USER_DAILY_CAP;
    resetHorseAiFillSpendForTests();
    process.env.HORSE_AI_FILL_GEMINI_DAILY_CAP = "0";
    const providerCap = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(providerCap.status, 200, JSON.stringify(providerCap.data));
    assert.equal(providerCap.data.billing.billed, false);
    assert.match(providerCap.data.note, /today/);
    assert.equal(geminiCalls, 0);
    delete process.env.HORSE_AI_FILL_GEMINI_DAILY_CAP;
  });

  test("thought parts, nested JSON, and a country suffix still fill verified fields", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiThought = true;
    geminiPayload = {
      profile: { ...registeredProfile, name: "Perfect Practice (TX)", sire: "One Famous Eagle (USA)" },
    };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.dam, "Cashing In");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.billing.billed, true);
    assert.equal(geminiCalls, 1);
    geminiThought = false;
    geminiPayload = registeredProfile;
  });

  test("a hanging Gemini call is aborted and is not billed", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiHang = true;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "200";
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const started = Date.now();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.billing.billed, false);
    assert.equal(fill.data.code, "live_lookup_unavailable");
    assert.match(fill.data.note, /unavailable/i);
    assert.equal((await charges()).length, before);
    assert.equal(Date.now() - started < 4_000, true);
    geminiHang = false;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "5000";
  });

  test("grounded Gemini search fills without thinkingConfig", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiRejectThinking = true;
    geminiPayload = registeredProfile;
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.dam, "Cashing In");
    assert.equal(fill.data.provider, "gemini");
    assert.equal(fill.data.transient, false);
    assert.equal(geminiCalls, 1);
    geminiRejectThinking = false;
  });

  test("a lookup that verifies no extra fields is not billed", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = {
      name: "Perfect Practice",
      sire: "One Famous Eagle",
      breed: null,
      sex: null,
      foaledYear: null,
      color: null,
      dam: null,
      damSire: null,
      status: null,
      trainer: null,
      location: null,
      stateBred: null,
      inFoalTo: null,
      coverDate: null,
      description: null,
    };
    geminiGrounded = true;
    geminiRetryPayload = null;
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.deepEqual(fill.data.filledFields, []);
    assert.equal(fill.data.billing.billed, false);
    assert.equal((await charges()).length, before);
    assert.equal(geminiCalls, 2);
    geminiPayload = registeredProfile;
  });

  test("a Gemini 200 with no groundingMetadata still fills Perfect Practice", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = livePerfectPractice;
    geminiGrounded = "none";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.name, "Perfect Practice");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.foaledYear, 2019);
    assert.equal(fill.data.profile.sire, "One Famous Eagle");
    assert.equal(fill.data.profile.dam, "Little Talks");
    assert.deepEqual(fill.data.sources, []);
    assert.equal(geminiCalls, 1);
    geminiGrounded = true;
    geminiPayload = registeredProfile;
  });

  test("speed ratings, JSON arrays, snake_case keys, and omitted name or sire still fill", () => {
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    const rated = parseRegisteredAiFill(
      {
        name: "Perfect Practice, SI 103",
        breed: "Quarter Horse",
        sex: "Mare",
        foaledYear: 2019,
        color: "Sorrel",
        sire: "One Famous Eagle SI-101",
        dam: "Little Talks",
      },
      parsed.value,
      [],
    );
    assert.equal(rated.name, "Perfect Practice");
    assert.equal(rated.sire, "One Famous Eagle");
    const paren = parseRegisteredAiFill(
      {
        registered_name: "Perfect Practice (SI 103)",
        breed: "Quarter Horse",
        sex: "mare",
        year_foaled: 2019,
        color: "Sorrel",
        sire_name: "One Famous Eagle",
        dam_name: "Little Talks",
        broodmare_sire: "First Down Dash",
        state_bred: "TX",
      },
      parsed.value,
      [],
    );
    assert.equal(paren.dam, "Little Talks");
    assert.equal(paren.damSire, "First Down Dash");
    assert.equal(paren.foaledYear, 2019);
    assert.equal(paren.stateBred, "TX");
    const arrayed = parseRegisteredAiFill(
      JSON.stringify([
        { name: "Perfect Practice", breed: "Thoroughbred", sire: "Shamardal", dam: "Prowess" },
        livePerfectPractice,
      ]),
      parsed.value,
      [],
    );
    assert.equal(arrayed.breed, "Quarter Horse");
    assert.equal(arrayed.dam, "Little Talks");
    const omitted = parseRegisteredAiFill(
      {
        breed: "Quarter Horse",
        sex: "mare",
        foaledYear: 2019,
        color: "Sorrel",
        dam: "Little Talks",
      },
      parsed.value,
      [],
    );
    assert.equal(omitted.name, "Perfect Practice");
    assert.equal(omitted.sire, "One Famous Eagle");
    assert.equal(omitted.dam, "Little Talks");
    const camel = parseRegisteredAiFill(
      {
        horseName: "Perfect Practice",
        yearFoaled: 2019,
        broodmareSire: "First Down Dash",
        stateBred: "OK",
        inFoalTo: "First Moonflash",
        coverDate: "2024-03-12",
        sex: "mare",
        sireName: "One Famous Eagle",
        damName: "Little Talks",
      },
      parsed.value,
      [],
    );
    assert.equal(camel.damSire, "First Down Dash");
    assert.equal(camel.inFoalTo, "First Moonflash");
    assert.equal(camel.coverDate, "2024-03-12");
  });

  test("a same-name Thoroughbred Perfect Practice with a different sire is still rejected over HTTP", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = {
      name: "Perfect Practice",
      breed: "Thoroughbred",
      sex: "Gelding",
      foaledYear: 2014,
      sire: "Shamardal",
      dam: "Prowess",
    };
    geminiGrounded = "none";
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.profile.breed, null);
    assert.equal(fill.data.billing.billed, false);
    assert.equal((await charges()).length, before);
    assert.equal(geminiCalls, 2);
    geminiGrounded = true;
    geminiPayload = registeredProfile;
  });

  test("JSON in a later candidate or a thought part still fills", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiRawBody = {
      candidates: [
        { content: { parts: [{ text: "Looking up the horse." }] } },
        { content: { parts: [{ text: JSON.stringify(livePerfectPractice) }] } },
      ],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
    };
    resetHorseAiFillSpendForTests();
    const later = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(later.status, 200, JSON.stringify(later.data));
    assert.equal(later.data.matched, true);
    assert.equal(later.data.profile.dam, "Little Talks");
    geminiRawBody = {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: JSON.stringify(livePerfectPractice) },
              { text: "I found the horse." },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80 },
    };
    resetHorseAiFillSpendForTests();
    const thought = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(thought.status, 200, JSON.stringify(thought.data));
    assert.equal(thought.data.matched, true);
    assert.equal(thought.data.profile.foaledYear, 2019);
    geminiRawBody = null;
  });

  test("unparseable Gemini prose retries once with a JSON-only prompt", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = "Perfect Practice is a sorrel mare by One Famous Eagle.";
    geminiRetryPayload = livePerfectPractice;
    geminiGrounded = "none";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.dam, "Little Talks");
    assert.equal(geminiCalls, 2);
    geminiRetryPayload = null;
    geminiGrounded = true;
    geminiPayload = registeredProfile;
  });

  test("a compelling About bio longer than 255 characters is kept in full", () => {
    assert.equal(compellingPerfectPracticeAbout.length > 255, true);
    assert.equal(compellingPerfectPracticeAbout.length < HORSE_AI_FILL_DESCRIPTION_MAX, true);
    assert.equal(/\w$/.test(compellingPerfectPracticeAbout), false);
    const parsed = parseHorseAiFillBody({ name: "Perfect Practice", sire: "One Famous Eagle" });
    const kept = parseRegisteredAiFill(
      { ...registeredProfile, description: compellingPerfectPracticeAbout },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(kept.description, compellingPerfectPracticeAbout);
    assert.equal(kept.description.includes("Quarter Horse racing sire"), true);
    assert.equal(kept.description.endsWith("graded winners."), true);
    const fromAbout = parseRegisteredAiFill(
      { ...registeredProfile, about: compellingPerfectPracticeAbout },
      parsed.value,
      ["https://www.aqha.com/perfect-practice"],
    );
    assert.equal(fromAbout.description, compellingPerfectPracticeAbout);
    const unreg = parseHorseAiFillBody({ unregistered: true, sire: "One Famous Eagle", dam: "Cashing In" });
    const notes = parseUnregisteredAiFill(
      { ...unregisteredProfile, notes: compellingPerfectPracticeAbout },
      unreg.value,
      ["https://www.aqha.com/x"],
    );
    assert.equal(notes.description, compellingPerfectPracticeAbout);
  });

  test("an over-long About bio is trimmed at a sentence, never mid-word", () => {
    const extra = " Later starts added more published placings without changing the verified pedigree.";
    let longBio = compellingPerfectPracticeAbout;
    while (longBio.length <= HORSE_AI_FILL_DESCRIPTION_MAX) longBio += extra;
    const clipped = clipHorseAiFillDescription(longBio);
    assert.equal(clipped.length <= HORSE_AI_FILL_DESCRIPTION_MAX, true);
    assert.equal(clipped.length > 255, true);
    assert.equal(/[.!?]$/.test(clipped), true);
    assert.equal(longBio.startsWith(clipped), true);
    assert.equal(longBio[clipped.length] === " " || longBio.length === clipped.length, true);
    const midWord = `${"Stakes".repeat(8)} ${"Champion".repeat(20)}`;
    const wordClipped = clipHorseAiFillDescription(midWord, 80);
    assert.equal(wordClipped, "Stakes".repeat(8));
    assert.equal(wordClipped.includes("Champ"), false);
  });

  test("AI Fill returns the full compelling About bio and asks Gemini for a complete racing write-up", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiCalls = 0;
    geminiPayload = { ...registeredProfile, description: compellingPerfectPracticeAbout };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", payer, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.description, compellingPerfectPracticeAbout);
    assert.equal(fill.data.profile.description.length > 255, true);
    assert.equal(fill.data.filledFields.includes("description"), true);
    assert.match(lastGeminiPrompt, /2 to 4 sentence pedigree and career bio/);
    assert.match(lastGeminiPrompt, /1,200 characters/);
    assert.match(lastGeminiPrompt, /Speed Index or grade/);
    assert.match(lastGeminiPrompt, /Do not cut a word/);
    assert.match(lastGeminiPrompt, /registered horse named Perfect Practice/);
    assert.match(lastGeminiPrompt, /broodmares, stallions, and AQHA\/Quarter Horses sired by Thoroughbreds/);
    assert.match(lastGeminiPrompt, /Minor spelling variations or typos in the user-provided sire name still count as the same horse/);
    geminiPayload = registeredProfile;
  });

  test("close sire spellings match and keep genuinely different sires apart", () => {
    assert.equal(horseSireNamesMatch("Hennessy", "Hennesey"), true);
    assert.equal(horseSireNamesMatch("Hennessy", "Hennesy"), true);
    assert.equal(horseSireNamesMatch("Hennessy", "Hennessey"), true);
    assert.equal(horseSireNamesMatch("First Down Dash", "First Down Dash"), true);
    assert.equal(horseSireNamesMatch("Hennessy", "First Down Dash"), false);
    assert.equal(horseSireNamesMatch("Hennessy", "Corona Cartel"), false);
    assert.equal(horseSireNamesMatch("First Down Dash", "First Down Cash"), false);
    assert.equal(horseNamesMatch("Bundle Doe", "Bundle Doe"), true);
    assert.equal(horseNamesMatch("Bundle Doe", "Bundle Day"), false);
    const parsed = parseHorseAiFillBody({ name: "Bundle Doe", sire: "Hennesey" });
    const kept = parseRegisteredAiFill(
      {
        name: "Bundle Doe",
        breed: "Quarter Horse",
        sex: "Mare",
        foaledYear: 2004,
        color: "Sorrel",
        sire: "Hennessy",
      },
      parsed.value,
      [],
    );
    assert.equal(kept.name, "Bundle Doe");
    assert.equal(kept.sire, "Hennessy");
    assert.equal(kept.breed, "Quarter Horse");
    assert.equal(kept.sex, "mare");
    assert.equal(kept.foaledYear, 2004);
    assert.equal(kept.color, "Sorrel");
    const missingLetter = parseRegisteredAiFill(
      { name: "Bundle Doe", breed: "QH", sex: "M", foaledYear: 2004, color: "SOR", sire: "Hennessy" },
      parseHorseAiFillBody({ name: "Bundle Doe", sire: "Hennesy" }).value,
      [],
    );
    assert.equal(missingLetter.sire, "Hennessy");
    const extraLetter = parseRegisteredAiFill(
      { name: "Bundle Doe", sire: "Hennessy", breed: "Quarter Horse", sex: "mare", foaledYear: 2004, color: "Sorrel" },
      parseHorseAiFillBody({ name: "Bundle Doe", sire: "Hennessey" }).value,
      [],
    );
    assert.equal(extraLetter.sire, "Hennessy");
    assert.equal(
      parseRegisteredAiFill(
        { name: "Bundle Doe", breed: "Quarter Horse", sex: "mare", foaledYear: 2004, color: "Sorrel", sire: "Hennessy" },
        parseHorseAiFillBody({ name: "Bundle Doe", sire: "First Down Dash" }).value,
        [],
      ),
      null,
    );
  });

  test("Bundle Doe fills from a typed sire typo and returns the published Hennessy spelling", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
    };
    geminiGrounded = true;
    geminiRetryPayload = null;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.name, "Bundle Doe");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.match(fill.data.note, /Sire spelling was corrected to Hennessy/);
    assert.equal(fill.data.provider, "gemini");
    assert.equal(geminiCalls, 1);
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a genuinely different sire is still rejected after the name fallback", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
    };
    geminiRetryPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
    };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "First Down Dash" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.profile.sire, null);
    assert.equal(fill.data.billing.billed, false);
    assert.equal((await charges()).length, before);
    assert.equal(geminiCalls, 2);
    geminiRetryPayload = null;
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("an empty first pass retries once by horse name and keeps a close sire match", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: null,
      sire: null,
      breed: null,
      sex: null,
      foaledYear: null,
      color: null,
      dam: null,
    };
    geminiRetryPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
    };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.name, "Bundle Doe");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.match(fill.data.note, /Sire spelling was corrected to Hennessy/);
    assert.equal(geminiCalls, 2);
    assert.match(lastGeminiPrompt, /Find the verified public profile of the registered horse named Bundle Doe/);
    assert.match(lastGeminiPrompt, /The user typed the sire as Hennesey/);
    geminiRetryPayload = null;
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a sire mismatch retries once by horse name and accepts only a close published sire", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Corona Cartel",
    };
    geminiRetryPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
    };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(geminiCalls, 2);
    geminiRetryPayload = null;
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("QH and AQHA registration labels normalize to the stored horse number", () => {
    assert.equal(normalizeHorseAiFillRegistrationNumber("4847210"), "4847210");
    assert.equal(normalizeHorseAiFillRegistrationNumber("QH 4847210"), "4847210");
    assert.equal(normalizeHorseAiFillRegistrationNumber("AQHA #4847210"), "4847210");
    assert.equal(normalizeHorseAiFillRegistrationNumber("AQHA 4847210"), "4847210");
    assert.equal(normalizeHorseAiFillRegistrationNumber(4847210), "4847210");
    assert.equal(normalizeHorseAiFillRegistrationNumber("unknown"), null);
    assert.equal(normalizeHorseAiFillRegistrationNumber("N/A"), null);
    assert.equal(normalizeHorseAiFillRegistrationNumber(""), null);
    assert.equal(normalizeHorseAiFillRegistrationNumber(null), null);
    const parsed = parseHorseAiFillBody({ name: "Bundle Doe", sire: "Hennesey" });
    const labeled = parseRegisteredAiFill(
      {
        name: "Bundle Doe",
        breed: "Quarter Horse",
        sex: "Mare",
        foaledYear: 2004,
        color: "Sorrel",
        sire: "Hennessy",
        dam: "Oh Whatta Knockout",
        damSire: "Holland Ease",
        status: "breeding",
        registrationNumber: "QH 4847210",
      },
      parsed.value,
      [],
    );
    assert.equal(labeled.registrationNumber, "4847210");
    assert.equal(labeled.sire, "Hennessy");
    assert.equal(labeled.dam, "Oh Whatta Knockout");
    assert.equal(labeled.damSire, "Holland Ease");
    const hashed = parseRegisteredAiFill(
      {
        name: "Bundle Doe",
        sire: "Hennessy",
        registration_number: "AQHA #4847210",
      },
      parsed.value,
      [],
    );
    assert.equal(hashed.registrationNumber, "4847210");
    const missing = parseRegisteredAiFill(
      {
        name: "Bundle Doe",
        breed: "Quarter Horse",
        sex: "Mare",
        foaledYear: 2004,
        color: "Sorrel",
        sire: "Hennessy",
      },
      parsed.value,
      [],
    );
    assert.equal(missing.registrationNumber, null);
    const unverified = parseRegisteredAiFill(
      {
        name: "Bundle Doe",
        sire: "Hennessy",
        registrationNumber: "unknown",
      },
      parsed.value,
      [],
    );
    assert.equal(unverified.registrationNumber, null);
  });

  test("Bundle Doe AI Fill returns a cleaned AQHA registrationNumber", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      dam: "Oh Whatta Knockout",
      damSire: "Holland Ease",
      status: "breeding",
      registrationNumber: "AQHA #4847210",
      description: "Bundle Doe is a 2004 sorrel Quarter Horse mare by Hennessy out of Oh Whatta Knockout, by Holland Ease.",
    };
    geminiGrounded = true;
    geminiRetryPayload = null;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.name, "Bundle Doe");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.dam, "Oh Whatta Knockout");
    assert.equal(fill.data.profile.damSire, "Holland Ease");
    assert.equal(fill.data.profile.status, "breeding");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.filledFields.includes("registrationNumber"), true);
    assert.match(fill.data.note, /Sire spelling was corrected to Hennessy/);
    assert.match(lastGeminiPrompt, /registrationNumber/);
    assert.match(lastGeminiPrompt, /Do not invent a registration number/);
    assert.match(lastGeminiPrompt, /broodmares, stallions, and AQHA\/Quarter Horses sired by Thoroughbreds/);
    assert.equal(geminiCalls, 1);
    geminiPayload = { ...geminiPayload, registrationNumber: "QH 4847210" };
    resetHorseAiFillSpendForTests();
    const qhLabeled = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(qhLabeled.status, 200, JSON.stringify(qhLabeled.data));
    assert.equal(qhLabeled.data.matched, true);
    assert.equal(qhLabeled.data.profile.registrationNumber, "4847210");
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("an unverified registrationNumber stays null on the AI Fill response", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      dam: "Oh Whatta Knockout",
      registrationNumber: null,
    };
    geminiGrounded = true;
    resetHorseAiFillSpendForTests();
    const missing = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(missing.status, 200, JSON.stringify(missing.data));
    assert.equal(missing.data.matched, true);
    assert.equal(missing.data.profile.registrationNumber, null);
    assert.equal(missing.data.filledFields.includes("registrationNumber"), false);
    assert.equal(missing.data.missingFields.includes("registrationNumber"), true);
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      registrationNumber: "N/A",
    };
    resetHorseAiFillSpendForTests();
    const junk = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(junk.status, 200, JSON.stringify(junk.data));
    assert.equal(junk.data.matched, true);
    assert.equal(junk.data.profile.registrationNumber, null);
    assert.equal(junk.data.filledFields.includes("registrationNumber"), false);
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a Gemini failure or timeout falls back to xAI and still fills Bundle Doe", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    geminiCalls = 0;
    geminiStatus = 503;
    xaiCalls = 0;
    xaiMode = "profile";
    xaiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      dam: "Oh Whatta Knockout",
      damSire: "Holland Ease",
      registrationNumber: "4847210",
    };
    resetHorseAiFillSpendForTests();
    const failed = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(failed.status, 200, JSON.stringify(failed.data));
    assert.equal(failed.data.matched, true);
    assert.equal(failed.data.provider, "xai");
    assert.equal(failed.data.profile.sire, "Hennessy");
    assert.equal(failed.data.profile.registrationNumber, "4847210");
    assert.equal(failed.data.transient, false);
    assert.equal(xaiCalls, 1);
    assert.equal(failed.data.providerFailures.some((row) => row.provider === "gemini"), true);

    geminiStatus = 200;
    geminiHang = true;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "200";
    xaiCalls = 0;
    resetHorseAiFillSpendForTests();
    const timed = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(timed.status, 200, JSON.stringify(timed.data));
    assert.equal(timed.data.matched, true);
    assert.equal(timed.data.provider, "xai");
    assert.equal(timed.data.profile.registrationNumber, "4847210");
    geminiHang = false;
    geminiStatus = 200;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "5000";
    xaiMode = "fail";
    xaiPayload = null;
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  });

  test("a transient lookup failure is not reported as no public records", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiStatus = 503;
    xaiMode = "fail";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.transient, true);
    assert.equal(fill.data.code, "live_lookup_unavailable");
    assert.equal(fill.data.liveLookupUnavailable, true);
    assert.equal(fill.data.source, "none");
    assert.match(fill.data.note, /unavailable/i);
    assert.doesNotMatch(String(fill.data.note), /no public records/i);
    geminiStatus = 200;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("stored Stayblz records fill Bundle Doe when both AI providers fail", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiCalls = 0;
    geminiStatus = 503;
    xaiMode = "fail";
    resetHorseAiFillSpendForTests();
    await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, color, sire, dam, dam_sire, registration_number, status, visibility)
       values ($1, 'Bundle Doe', 'Quarter Horse', 'mare', 2004, 'Sorrel', 'Hennessy', 'Oh Whatta Knockout', 'Holland Ease', '4847210', 'breeding', 'private')`,
      [cam],
    );
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.provider, "stored");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    assert.equal(fill.data.profile.breed, "Quarter Horse");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.dam, "Oh Whatta Knockout");
    assert.equal(fill.data.profile.damSire, "Holland Ease");
    assert.equal(fill.data.liveLookupUnavailable, true);
    assert.equal(fill.data.source, "stayblz_records");
    geminiStatus = 200;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("mocked Gemini 402 and xAI 402 fill Bundle Doe from stored records", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    geminiCalls = 0;
    geminiStatus = 402;
    xaiMode = "payment";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.provider, "stored");
    assert.equal(fill.data.liveLookupUnavailable, true);
    assert.equal(fill.data.source, "stayblz_records");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sex, "mare");
    assert.equal(fill.data.profile.dam, "Oh Whatta Knockout");
    assert.equal(fill.data.profile.damSire, "Holland Ease");
    assert.equal(fill.data.providerFailures.some((row) => row.provider === "gemini" && row.code === "provider_payment_required"), true);
    assert.equal(fill.data.providerFailures.some((row) => row.provider === "xai" && row.code === "provider_payment_required"), true);
    geminiStatus = 200;
    xaiMode = "fail";
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  });

  test("mocked 429 and timeout still fill stored Bundle Doe and mark live lookup unavailable", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    geminiStatus = 429;
    xaiMode = "rate";
    resetHorseAiFillSpendForTests();
    const limited = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(limited.status, 200, JSON.stringify(limited.data));
    assert.equal(limited.data.matched, true);
    assert.equal(limited.data.liveLookupUnavailable, true);
    assert.equal(limited.data.source, "stayblz_records");
    assert.equal(limited.data.providerFailures.some((row) => row.code === "rate_limited"), true);

    geminiHang = true;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "200";
    process.env.HORSE_AI_FILL_XAI_TIMEOUT_MS = "200";
    xaiMode = "hang";
    resetHorseAiFillSpendForTests();
    const timed = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(timed.status, 200, JSON.stringify(timed.data));
    assert.equal(timed.data.matched, true);
    assert.equal(timed.data.profile.registrationNumber, "4847210");
    assert.equal(timed.data.liveLookupUnavailable, true);
    assert.equal(timed.data.providerFailures.some((row) => row.code === "timeout"), true);
    geminiHang = false;
    geminiStatus = 200;
    xaiMode = "fail";
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "5000";
    delete process.env.HORSE_AI_FILL_XAI_TIMEOUT_MS;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  });

  test("nothing stored and live 402 returns live_lookup_unavailable, not an empty match", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    geminiStatus = 402;
    xaiMode = "payment";
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "No Stored Payment Horse", sire: "Unknown Sire" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(fill.data.code, "live_lookup_unavailable");
    assert.equal(fill.data.liveLookupUnavailable, true);
    assert.equal(fill.data.source, "none");
    assert.match(fill.data.note, /unavailable/i);
    assert.equal(fill.data.profile.sire, null);
    geminiStatus = 200;
    xaiMode = "fail";
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
  });

  test("AI Fill health is admin-only and never returns secrets", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    const member = await fetch(origin + "/api/horses/ai-fill/health", { headers: { Authorization: "Bearer " + payer } });
    assert.equal(member.status, 403);
    const adminSession = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "admin", email: "ben@example.test" });
    const admin = await fetch(origin + "/api/horses/ai-fill/health", { headers: { Authorization: "Bearer " + adminSession } });
    const body = await admin.json();
    auth.destroySession(adminSession);
    assert.equal(admin.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(typeof body.gemini.keyPresent, "boolean");
    assert.equal(body.gemini.model, "gemini-3.8-flash");
    assert.equal(JSON.stringify(body).includes("test-gemini-key"), false);
    process.env.HORSE_AI_FILL_HEALTH_TOKEN = "health-token-for-tests";
    const token = await fetch(origin + "/api/horses/ai-fill/health", { headers: { Authorization: "Bearer health-token-for-tests" } });
    assert.equal(token.status, 200);
    geminiStatus = 402;
    xaiMode = "payment";
    process.env.STAYBLZ_AI_WEB_SEARCH = "on";
    process.env.STAYBLZ_AI_API_KEY = "test-xai-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    const probed = await fetch(origin + "/api/horses/ai-fill/health?probe=1", { headers: { Authorization: "Bearer health-token-for-tests" } });
    const probeBody = await probed.json();
    assert.equal(probed.status, 200, JSON.stringify(probeBody));
    assert.equal(probeBody.gemini.lastErrorCode, "payment_required");
    assert.equal(probeBody.xai.lastErrorCode, "payment_required");
    geminiStatus = 200;
    xaiMode = "fail";
    delete process.env.STAYBLZ_AI_WEB_SEARCH;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    delete process.env.HORSE_AI_FILL_HEALTH_TOKEN;
  });

  test("stored Bundle Doe without a registration number is filled by the provider", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 503;
    xaiMode = "fail";
    resetHorseAiFillSpendForTests();
    await db.query("delete from owner_horses where owner_id=$1 and name='Bundle Doe No Reg'", [cam]);
    await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, color, sire, dam, dam_sire, registration_number, status, visibility)
       values ($1, 'Bundle Doe No Reg', 'Quarter Horse', 'mare', 2004, 'Sorrel', 'Hennessy', 'Oh Whatta Knockout', 'Holland Ease', '', 'breeding', 'private')`,
      [cam],
    );
    geminiRegistrationPayload = { registrationNumber: "4847210" };
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe No Reg", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.provider, "stored");
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    assert.equal(fill.data.fieldConfidence.registrationNumber, "provider");
    geminiRegistrationPayload = null;
    geminiStatus = 200;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("name-only AI Fill matches the unique inventory horse", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 503;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    geminiStatus = 200;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("Dash For Cash mocked provider returns a registration number", async () => {
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 200;
    geminiPayload = {
      name: "Dash For Cash",
      breed: "Quarter Horse",
      sex: "stallion",
      foaledYear: 1973,
      color: "Sorrel",
      sire: "Rocket Wrangler",
      dam: "Find A Buyer",
      damSire: "Moon Deck",
      registrationNumber: "0444444",
    };
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Dash For Cash", sire: "Rocket Wrangler" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.provider, "gemini");
    assert.equal(fill.data.profile.registrationNumber, "0444444");
    assert.equal(fill.data.fieldConfidence.registrationNumber, "provider");
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("Bundle Doe typo correction returns Hennessy and registration 4847210", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 200;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      dam: "Oh Whatta Knockout",
      damSire: "Holland Ease",
      registrationNumber: "4847210",
    };
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.sire, "Hennessy");
    assert.equal(fill.data.profile.registrationNumber, "4847210");
    assert.equal(fill.data.profile.dam, "Oh Whatta Knockout");
    assert.equal(fill.data.profile.damSire, "Holland Ease");
    assert.equal(fill.data.profile.foaledYear, 2004);
    assert.equal(fill.data.profile.color, "Sorrel");
    assert.equal(fill.data.profile.sex, "mare");
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a slow or busy stored pool still answers AI Fill within the budget", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    process.env.HORSE_AI_FILL_DB_TIMEOUT_MS = "200";
    geminiStatus = 200;
    geminiPayload = {
      name: "Bundle Doe",
      breed: "Quarter Horse",
      sex: "Mare",
      foaledYear: 2004,
      color: "Sorrel",
      sire: "Hennessy",
      dam: "Oh Whatta Knockout",
      damSire: "Holland Ease",
      registrationNumber: "4847210",
    };
    resetHorseAiFillSpendForTests();
    setHorseAiFillStoredFaultForTests("slow");
    const started = Date.now();
    const slow = await post("/api/horses/ai-fill", guest, { name: "Bundle Doe", sire: "Hennesey" });
    const slowMs = Date.now() - started;
    assert.equal(slow.status, 200, JSON.stringify(slow.data));
    assert.equal(slow.data.matched, true);
    assert.equal(slow.data.partial, true);
    assert.equal(slow.data.profile.sire, "Hennessy");
    assert.equal(slow.data.profile.registrationNumber, "4847210");
    assert.equal(slow.data.timedOutSources.includes("stored"), true);
    assert.equal(slowMs < 8_000, true, `slow pool took ${slowMs}ms`);

    resetHorseAiFillSpendForTests();
    setHorseAiFillStoredFaultForTests("busy");
    geminiHang = true;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "200";
    const busyStarted = Date.now();
    const busy = await post("/api/horses/ai-fill", guest, { name: "Made Up Busy Horse", sire: "Unknown Sire" });
    const busyMs = Date.now() - busyStarted;
    assert.equal(busy.status, 200, JSON.stringify(busy.data));
    assert.notEqual(busy.data.code, "request_timeout");
    assert.equal(busy.data.partial, true);
    assert.equal(busy.data.timedOutSources.includes("stored"), true);
    assert.equal(busyMs < 8_000, true, `busy pool took ${busyMs}ms`);
    geminiHang = false;
    geminiStatus = 200;
    geminiPayload = registeredProfile;
    process.env.HORSE_AI_FILL_GEMINI_TIMEOUT_MS = "5000";
    delete process.env.HORSE_AI_FILL_DB_TIMEOUT_MS;
    setHorseAiFillStoredFaultForTests(null);
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("name-only First Down Dash maps every public profile field", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 200;
    geminiPayload = {
      name: "First Down Dash",
      breed: "Quarter Horse",
      sex: "stallion",
      foaledYear: 1984,
      color: "Sorrel",
      sire: "Dash For Cash",
      dam: "First Prize Rose",
      damSire: "Gallant Jet",
      registrationNumber: "1984001",
    };
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", guest, { name: "First Down Dash" });
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.profile.registrationNumber, "1984001");
    assert.equal(fill.data.profile.sire, "Dash For Cash");
    assert.equal(fill.data.profile.dam, "First Prize Rose");
    assert.equal(fill.data.profile.damSire, "Gallant Jet");
    assert.equal(fill.data.profile.sex, "stallion");
    assert.equal(fill.data.profile.foaledYear, 1984);
    assert.equal(fill.data.profile.color, "Sorrel");
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("a made-up name answers as not found in under 5 seconds", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS = "cam@example.test";
    geminiStatus = 200;
    geminiPayload = { name: "Someone Else", sire: "Other Sire" };
    resetHorseAiFillSpendForTests();
    const started = Date.now();
    const fill = await post("/api/horses/ai-fill", guest, { name: "Definitely Not A Horse 9271" });
    const ms = Date.now() - started;
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, false);
    assert.equal(ms < 5_000, true, `not found took ${ms}ms`);
    geminiPayload = registeredProfile;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
  });

  test("an allowlisted smoke account fills without a card and is not billed", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    delete process.env.BILLING_EXEMPT_EMAILS;
    delete process.env.STAYBLZ_AI_COMPLIMENTARY_EMAILS;
    geminiStatus = 200;
    geminiPayload = registeredProfile;
    resetHorseAiFillSpendForTests();
    const smoke = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "Jason.Berry208@Mail.Grokbot.com",
    });
    const before = (await charges()).length;
    const fill = await post("/api/horses/ai-fill", smoke, { name: "Perfect Practice", sire: "One Famous Eagle" });
    auth.destroySession(smoke);
    assert.equal(fill.status, 200, JSON.stringify(fill.data));
    assert.equal(fill.data.matched, true);
    assert.equal(fill.data.billing.billed, false);
    assert.equal((await charges()).length, before);
  });

  test("a normal user with no card still gets 402 when the billing allowlist is unset", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    delete process.env.BILLING_EXEMPT_EMAILS;
    resetHorseAiFillSpendForTests();
    const fill = await post("/api/horses/ai-fill", unpaid, { name: "Unpaid Cache Horse", sire: "One Famous Eagle" });
    assert.equal(fill.status, 402, JSON.stringify(fill.data));
    assert.equal(fill.data.code, "PAYMENT_METHOD_REQUIRED");
  });

  test("billing exemption matching is case-insensitive and an empty allowlist exempts nobody", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    geminiStatus = 200;
    geminiPayload = registeredProfile;
    resetHorseAiFillSpendForTests();
    process.env.BILLING_EXEMPT_EMAILS = "  ANN@EXAMPLE.TEST ";
    const allowed = await post("/api/horses/ai-fill", unpaid, { name: "Perfect Practice", sire: "One Famous Eagle" });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
    assert.equal(allowed.data.billing.billed, false);

    process.env.BILLING_EXEMPT_EMAILS = "";
    const smoke = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "jason.berry208@mail.grokbot.com",
    });
    resetHorseAiFillSpendForTests();
    const blocked = await post("/api/horses/ai-fill", smoke, { name: "Empty Allowlist Horse", sire: "One Famous Eagle" });
    auth.destroySession(smoke);
    assert.equal(blocked.status, 402, JSON.stringify(blocked.data));
    assert.equal(blocked.data.code, "PAYMENT_METHOD_REQUIRED");
    delete process.env.BILLING_EXEMPT_EMAILS;
  });

  test("billing exemption is an exact email match and ignores substring or domain entries", async () => {
    resetAuthLimits();
    process.env.FEATURE_HORSE_AI_FILL = "on";
    resetHorseAiFillSpendForTests();
    process.env.BILLING_EXEMPT_EMAILS = "ann@example.test";
    const substring = auth.createSession({
      id: ann,
      username: "ann@example.test",
      displayName: "Ann Archer",
      role: "member",
      email: "ann@example.test.extra",
    });
    const substringFill = await post("/api/horses/ai-fill", substring, { name: "Substring Allowlist Horse", sire: "One Famous Eagle" });
    auth.destroySession(substring);
    assert.equal(substringFill.status, 402, JSON.stringify(substringFill.data));
    assert.equal(substringFill.data.code, "PAYMENT_METHOD_REQUIRED");

    process.env.BILLING_EXEMPT_EMAILS = "@example.test,example.test,ann@";
    resetHorseAiFillSpendForTests();
    const domainFill = await post("/api/horses/ai-fill", unpaid, { name: "Domain Allowlist Horse", sire: "One Famous Eagle" });
    assert.equal(domainFill.status, 402, JSON.stringify(domainFill.data));
    assert.equal(domainFill.data.code, "PAYMENT_METHOD_REQUIRED");
    delete process.env.BILLING_EXEMPT_EMAILS;
  });
});
