const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { isPlaceholderHorseName, uniqueByIdAndName } = require("../dist/lib/inventoryMares");
const { normalizeWorkflowBody } = require("../dist/lib/stayblzAiWorkflows");

const jay = "c3333333-3333-4333-8333-333333333333";

describe("Stayblz AI rough edges", { concurrency: 1 }, () => {
  let database, db, server, origin, admin, starId, papered, bare;
  const originalFetch = global.fetch;
  const calls = [];
  let scripted = { json: {} };

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      calls.push({ url: target, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(scripted.json) } }],
          usage: { prompt_tokens: 8, completion_tokens: 5 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [jay, "jay@example.test"]);
    await db.query("update accounts set email=$2, first_name='Jay', last_name='Admin' where id=$1", [jay, "jay@example.test"]);
    papered = (await db.query(
      "insert into owner_horses (owner_id, name, breed, sex, sire, dam, dam_sire) values ($1, 'Papered Mare', 'Thoroughbred', 'mare', 'Stored Sire', 'Stored Dam', 'Stored Damsire') returning id",
      [jay],
    )).rows[0].id;
    bare = (await db.query(
      "insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Bare Mare', 'Thoroughbred', 'mare') returning id",
      [jay],
    )).rows[0].id;
    await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Pending', 'Thoroughbred', 'mare')", [jay]);
    await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, '   ', 'Thoroughbred', 'mare')", [jay]);
    await db.query("insert into owner_horses (owner_id, name, breed, sex, sire) values ($1, 'Papered Mare', 'Thoroughbred', 'mare', 'Other Sire')", [jay]);
    await db.query("insert into owner_horses (owner_id, name, breed, sex) values ($1, 'Barn Colt', 'Thoroughbred', 'colt')", [jay]);
    starId = (await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at, pedigree)
       values ($1, 'Jay Admin', now(), 'published', 'Kentucky Star', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 400000, now(), '{"s":"Star Sire","d":"Star Dam","ds":"Stored Sire"}')
       returning id`,
      [jay],
    )).rows[0].id;
    await db.query(
      `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at, pedigree)
       values ($1, 'Jay Admin', now(), 'published', 'Second Star', 'thoroughbred', 'Lexington KY', 'US-KY', 2026, 500000, now(), '{"s":"Other","d":"Dam","ds":"Unrelated"}')`,
      [jay],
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
    if (admin) auth.destroySession(admin);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, { method = "GET", body } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("placeholder names and duplicate picker rows are dropped", () => {
    assert.equal(isPlaceholderHorseName(""), true);
    assert.equal(isPlaceholderHorseName("Pending"), true);
    assert.equal(isPlaceholderHorseName("Name Pending"), true);
    assert.equal(isPlaceholderHorseName("Papered Mare"), false);
    const rows = uniqueByIdAndName([
      { id: "a", name: "Papered Mare" },
      { id: "a", name: "Papered Mare" },
      { id: "b", name: "papered mare" },
      { id: "c", name: "Pending" },
      { id: "d", name: "" },
      { id: "e", name: "Bare Mare" },
    ]);
    assert.deepEqual(rows.map((row) => row.id), ["a", "e"]);
  });

  test("stallion match copies sire and broodmare sire aliases", () => {
    const body = normalizeWorkflowBody("stallion_match", { mare: "Bare Mare", sire: "Typed Sire", broodmareSire: "Typed Damsire" });
    assert.equal(body.mareSire, "Typed Sire");
    assert.equal(body.mareDamSire, "Typed Damsire");
    const again = normalizeWorkflowBody("stallion_match", { mare: "Bare Mare", damSire: "Also Damsire" });
    assert.equal(again.mareDamSire, "Also Damsire");
  });

  test("stallion match uses stored pedigree, then body fields, and stays stable when the model returns no matches", async () => {
    scripted = { json: { matches: [], reasoning: "", summary: "", notChecked: ["damSire", "maxStudFeeDollars"] } };
    const stored = await call("/api/ai/stallion-match", { method: "POST", body: { mare: "Papered Mare", breed: "Thoroughbred" } });
    assert.equal(stored.status, 200, JSON.stringify(stored.data));
    assert.equal(lastFacts().mare.sire, "Stored Sire");
    assert.equal(lastFacts().mare.damSire, "Stored Damsire");
    assert.equal(stored.data.matches.length > 0, true);
    assert.equal(stored.data.matches[0].stallionId, starId);
    assert.equal(stored.data.usage.used, stored.data.usage.creditsUsed);
    assert.equal(typeof stored.data.usage.included, "number");
    assert.equal(stored.data.usage.remaining, stored.data.usage.creditsRemaining);
    assert.equal(stored.data.usage.overage, stored.data.usage.overageRuns);
    assert.ok(Array.isArray(stored.data.usage.byFeature));
    assert.ok(stored.data.missingFields.includes("Broodmare sire") || stored.data.missingFields.includes("Max stud fee"));
    assert.equal(stored.data.missingFields.some((label) => /damSire|maxStudFeeDollars|horsesOnFile/.test(label)), false);
    assert.equal(stored.data.missingInfo.some((label) => /[a-z][A-Z]/.test(label)), false);

    const firstIds = stored.data.matches.map((row) => row.stallionId);
    const again = await call("/api/ai/stallion-match", { method: "POST", body: { mare: "Papered Mare", breed: "Thoroughbred" } });
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.deepEqual(again.data.matches.map((row) => row.stallionId), firstIds);

    scripted = { json: { matches: [], reasoning: "Typed pedigree only.", summary: "Typed pedigree only.", notChecked: [] } };
    const typed = await call("/api/ai/stallion-match", {
      method: "POST",
      body: { mare: "Bare Mare", sire: "Typed Sire", damSire: "Typed Damsire", breed: "Thoroughbred" },
    });
    assert.equal(typed.status, 200, JSON.stringify(typed.data));
    assert.equal(lastFacts().mare.sire, "Typed Sire");
    assert.equal(lastFacts().mare.broodmareSire, "Typed Damsire");
    assert.equal(typed.data.matches.length > 0, true);
    assert.equal(typed.data.missingFields.includes("Broodmare sire"), false);
    assert.equal(typed.data.missingFields.includes("Mare sire"), false);
  });

  test("the mare picker lists named mares once and leaves Pending horses out", async () => {
    const listed = await call("/api/ai/mares");
    assert.equal(listed.status, 200, JSON.stringify(listed.data));
    const names = listed.data.mares.map((row) => row.name);
    assert.equal(names.includes("Papered Mare"), true);
    assert.equal(names.includes("Bare Mare"), true);
    assert.equal(names.includes("Pending"), false);
    assert.equal(names.includes("Barn Colt"), false);
    assert.equal(names.filter((name) => name === "Papered Mare").length, 1);
    const paperedRow = listed.data.mares.find((row) => row.id === papered);
    assert.equal(paperedRow.sire, "Stored Sire");
    assert.equal(paperedRow.damSire, "Stored Damsire");
    const bareRow = listed.data.mares.find((row) => row.id === bare);
    assert.equal(bareRow.sire, null);

    const watch = await call("/api/my-racing/race-watch");
    assert.equal(watch.status, 200, JSON.stringify(watch.data));
    const watchNames = watch.data.horses.map((row) => row.name);
    assert.equal(watchNames.includes("Pending"), false);
    assert.equal(watchNames.filter((name) => name === "Papered Mare").length, 1);

    const inventory = await call("/api/my-horses/mares");
    assert.equal(inventory.status, 200, JSON.stringify(inventory.data));
    const inventoryNames = inventory.data.mares.map((row) => row.name);
    assert.equal(inventoryNames.includes("Pending"), false);
    assert.equal(inventoryNames.filter((name) => name === "Papered Mare").length, 1);
    assert.equal(inventory.data.mares.find((row) => row.id === papered).damSire, "Stored Damsire");
  });
});
