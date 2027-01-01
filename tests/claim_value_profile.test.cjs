const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const share = require("../dist/lib/horseShare");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";

const originalFetch = global.fetch;
const calls = [];
let scripted = {
  json: {
    headline: "Draft for review",
    explanation: "Own black type against the stored tag. Vet's list: Not checked.",
    risks: ["Vet's list: Not checked"],
    notChecked: ["Vet's list"],
  },
};

let database, db, server, origin, member, blocked, admin;

before(async () => {
  global.fetch = async (url, init) => {
    const target = String(url);
    if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
    calls.push({ url: target, body: JSON.parse(init.body) });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(scripted.json) } }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, first, last] of [
    [ann, "ann@example.test", "Ann", "Archer"],
    [ben, "ben@example.test", "Ben", "Bishop"],
    [jay, "jay@example.test", "Jay", "Admin"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  member = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  blocked = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  global.fetch = originalFetch;
  for (const session of [member, blocked, admin]) auth.destroySession(session);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  return { status: response.status, data: type.includes("json") ? await response.json() : null };
}

function horse(fields) {
  return {
    horse: fields.horse,
    why_value: fields.why,
    age_2026: fields.age,
    is_mto: false,
    equibase_status: "not verified",
    hrn_url: "https://www.horseracingnation.com/horse/" + encodeURIComponent(fields.horse),
    entry: {
      track: fields.track,
      track_slug: "delta-downs",
      date: "2026-12-20",
      race: fields.race,
      post_mt: "Sun Dec 20 1:40 PM MT",
      claiming_price: fields.price,
      tier: fields.tier,
      purse: "$87,000",
      optional_claiming: false,
      also_eligible: fields.alsoEligible === true,
      scratched_on_entries: fields.scratched === true,
      trainer: "Test Trainer",
      jockey: "Test Jockey",
      flags: fields.flags ?? [],
      entries_source: "https://entries.horseracingnation.com/entries-results/delta-downs/2026-12-20",
    },
    sex: {
      value: fields.sex,
      sex_line: fields.sexLine,
      breeding_future_category: fields.category,
      is_gelding: fields.category === "gelding",
    },
    pedigree: {
      sire: fields.sire,
      dam: fields.dam,
      dam_sire: "Desert Party",
      pedigree_line: fields.sire + " x " + fields.dam + ", by Desert Party",
      pedigree_source: "https://www.pedigreequery.com/example",
    },
    stayblz: {
      profile_url: "https://stayblz-app.com/h/example?promptFollow=1",
      profile_path: "/h/example?promptFollow=1",
      source: "https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=" + encodeURIComponent(fields.horse),
      last_checked_mt: "2026-12-18 09:15 AM MT",
    },
    value_evidence: {
      own_black_type: { confirmed: true, text: fields.blackType, source: "https://www.pedigreequery.com/example" },
      first_dam: {
        dam_name: fields.dam,
        dam_black_type_confirmed: true,
        dam_black_type_text: "At 2: 1st Seeking the Ante S.",
        checked: true,
        sources: ["https://www.pedigreequery.com/dam"],
      },
      record_and_earnings: { record: "11 sts: 3-5-3", earnings_usd: fields.earnings ?? null },
      sales_history: { sales_pq: fields.saleText ?? null, catalog_sales: null, max_sale_price_usd: fields.sale ?? null, sources: [] },
    },
    layoff: fields.layoff,
    vets_list: { checked: false, on_list: null, status_note: "Not checked: HISA Veterinarians' List is not publicly searchable.", sources: [] },
  };
}

function report(why, earnings = 246446) {
  return {
    meta: {
      title: "Stayblz Claim Game value profile test",
      generated: "2026-12-18 09:15 AM MT",
      counts: { claiming_races: 1 },
    },
    counts: { total_entries: 2, unique_horses_cached: 2 },
    standouts_by_tier: {},
    inventory: {
      "$50k+": [
        horse({
          horse: "Value Filly",
          why: why || "own black type; career earnings $246,446 (4.9x $55,000 tag).",
          age: 3,
          track: "Delta Downs",
          price: 55000,
          tier: "$50k+",
          race: 2,
          sex: "filly",
          sexLine: "Sex: FILLY — breeding-future prospect.",
          category: "breeding_future",
          sire: "Army Mule",
          dam: "Party Like Grandma",
          blackType: "At 3: 3rd Mike Lee S",
          earnings,
          sale: 9000,
          saleText: "KEESEP'24 $9K",
          layoff: { checked: false, method: "not_checked", threshold_days: 90, is_long_layoff: null },
        }),
      ],
      "Under $10k": [
        horse({
          horse: "No Future Gelding",
          why: "black-type first dam.",
          age: 6,
          track: "Delta Downs",
          price: 5000,
          tier: "Under $10k",
          race: 4,
          sex: "gelding",
          sexLine: "Sex: GELDING — NO BREEDING FUTURE.",
          category: "gelding",
          sire: "Gun Runner",
          dam: "Oldfashioned Style",
          blackType: null,
          scratched: true,
          alsoEligible: true,
          flags: ["SCRATCHED (shown as scratched on the HRN entries page)"],
          layoff: { checked: true, method: "HRN horse profile past performances", threshold_days: 90, is_long_layoff: true, days_since_last_start: 147, last_start_date: "2026-07-25" },
        }),
      ],
    },
  };
}

test("a horse profile shows the saved claiming value and does not recompute it", async () => {
  const imported = await call("/api/claim-game/value-reports", { method: "POST", who: admin, body: report() });
  assert.equal(imported.status, 201, JSON.stringify(imported.data.skipped ?? imported.data));
  const id = share.formfavShareId({ code: "gallops", name: "Value Filly" });
  const first = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(typeof first.data.stayblzScore, "number");
  assert.equal(first.data.stayblzScore >= 0 && first.data.stayblzScore <= 100, true);
  assert.equal(first.data.scoreBreakdown.factorsTotalCount, 7);
  assert.equal(first.data.stored, true);
  assert.equal(first.data.horseName, "Value Filly");
  assert.equal(first.data.pedigree, "Army Mule × Party Like Grandma (Desert Party)");
  assert.equal(first.data.nameLine, "Value Filly (Army Mule × Party Like Grandma (Desert Party))");
  assert.equal(first.data.sex, "filly");
  assert.equal(first.data.breedingFutureLabel, "Breeding-future prospect");
  assert.equal(first.data.gelding, false);
  assert.equal(first.data.age, 3);
  assert.equal(first.data.followPath, "/h/example?promptFollow=1");
  const start = first.data.entries[0];
  assert.equal(start.claimingPrice, 55000);
  assert.equal(start.ownBlackType.text, "At 3: 3rd Mike Lee S");
  assert.equal(start.firstDamBlackType.text, "At 2: 1st Seeking the Ante S.");
  assert.equal(start.earningsUsd, 246446);
  assert.equal(start.earningsToTag, 4.9);
  assert.equal(start.earningsComparedWithTag, "Career earnings $246,446 (4.9x the $55,000 tag)");
  assert.equal(start.salesHistory.maxSalePriceUsd, 9000);
  assert.equal(start.saleToTag, null);
  assert.equal(start.saleComparedWithTag, null);
  assert.equal(start.vetsList.status, "Not checked");
  assert.equal(start.longLayoff, "Not checked");
  assert.equal(start.notChecked.includes("Sale price compared with the claiming price: Not checked"), true);
  assert.equal(start.notChecked.includes("Vet's list: Not checked"), true);

  const updated = await call("/api/claim-game/value-reports", {
    method: "POST",
    who: admin,
    body: report("own black type; career earnings $300,000 (5.1x $55,000 tag).", 300000),
  });
  assert.equal(updated.status, 201, JSON.stringify(updated.data));
  assert.equal(updated.data.updated >= 1, true);
  const again = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(again.data.entries[0].earningsUsd, 300000);
  assert.equal(again.data.entries[0].earningsToTag, 5.1);
  assert.equal(again.data.entries[0].earningsComparedWithTag, "Career earnings $300,000 (5.1x the $55,000 tag)");
  const count = await db.query("select count(*)::int as n from claim_game_value_entries where horse_name = 'Value Filly'");
  assert.equal(count.rows[0].n, 1);

  const geldingId = share.formfavShareId({ code: "gallops", name: "No Future Gelding" });
  const gelding = await call("/api/public/horses/" + encodeURIComponent(geldingId) + "/claim-value");
  assert.equal(gelding.data.breedingFutureLabel, "GELDING — NO BREEDING FUTURE");
  assert.equal(gelding.data.gelding, true);
  assert.match(gelding.data.sexLine, /GELDING — NO BREEDING FUTURE/);
  assert.equal(gelding.data.entries[0].scratched, true);
  assert.equal(gelding.data.entries[0].alsoEligible, true);
  assert.equal(gelding.data.entries[0].longLayoff, true);
  assert.equal(gelding.data.entries[0].layoffDays, 147);

  const shared = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(shared.status, 200);
  assert.equal(shared.data.claimValue.pedigree, again.data.pedigree);
  assert.equal(shared.data.sire, "Army Mule");
  assert.equal(typeof shared.data.stayblzScore, "number");
  assert.equal(shared.data.scoreBreakdown.factorsTotalCount, 7);
});

test("claiming-value Stayblz AI uses the saved facts and stays a draft", async () => {
  const id = share.formfavShareId({ code: "gallops", name: "Value Filly" });
  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  calls.length = 0;
  await db.query("update billing_settings set enforce_paywalls = true");
  const unpaid = await call("/api/ai/claim-value", { method: "POST", who: blocked, body: { horseName: "Value Filly" } });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.data.code, "PAYMENT_METHOD_REQUIRED");
  await db.query("update billing_settings set enforce_paywalls = false");
  assert.equal(calls.length, 0);
  const missing = await call("/api/ai/claim-value", { method: "POST", who: admin, body: { horseName: "Not In The Report", earningsUsd: 999999 } });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.code, "claim_value_not_stored");
  assert.equal(calls.length, 0);
  const draft = await call("/api/ai/claim-value", {
    method: "POST",
    who: admin,
    body: { entryId: profile.data.entries[0].id, earningsUsd: 999999, whyValue: "invented black type" },
  });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.equal(draft.data.draft, true);
  assert.equal(draft.data.requiresReview, true);
  assert.equal(draft.data.headline, "Draft for review");
  assert.equal(draft.data.valueVersusTag[0], "Career earnings $300,000 (5.1x the $55,000 tag)");
  assert.equal(draft.data.usage.feature, "claiming_value");
  assert.equal(draft.data.notChecked.includes("Vet's list: Not checked"), true);
  const sent = JSON.stringify(calls[0].body);
  assert.equal(sent.includes("999999"), false);
  assert.equal(sent.includes("invented black type"), false);
  assert.equal(sent.includes("5.1"), true);
  assert.equal(sent.includes("api.x.ai"), false);
  assert.match(calls[0].url, /api\.x\.ai/);
  const rows = await db.query("select feature, model from stayblz_ai_usage_logs where feature = 'claiming_value'");
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].model, "grok-3-mini");
});
