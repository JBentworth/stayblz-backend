const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";

describe("Stayblz AI listing writer", { concurrency: 1 }, () => {
  let database, db, server, origin, admin, member;
  const originalFetch = global.fetch;
  const calls = [];
  let scripted = { json: { title: "Draft", body: "Only listed facts.", highlights: ["On file"], notChecked: [] } };
  let hangModel = false;
  let communityHorse, privateHorse, overflowHorse, papered;

  before(async () => {
    process.env.STAYBLZ_AI_API_KEY = "test-stayblz-key";
    process.env.STAYBLZ_AI_BASE_URL = "https://api.x.ai/v1";
    process.env.STAYBLZ_AI_MODEL = "grok-3-mini";
    global.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) return originalFetch(url, init);
      calls.push({ url: target, body: JSON.parse(init.body) });
      if (hangModel) return new Promise(() => {});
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
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
      [jay, "jay@example.test", "Jay", "Admin"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    papered = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, dam_sire, ownership_status)
       values ($1, 'Papered Mare', 'Thoroughbred', 'mare', 2018, 'Real Sire', 'Real Dam', 'Real Damsire', 'registry_documented')
       returning id`,
      [ann],
    )).rows[0].id;
    communityHorse = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, visibility)
       values ($1, 'KCross Poolboy', 'Quarter Horse', 'gelding', 2016, 'Pool Sire', 'Pool Dam', 'members')
       returning id`,
      [ben],
    )).rows[0].id;
    privateHorse = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sire, dam, visibility)
       values ($1, 'Hidden Colt', 'Thoroughbred', 'Hidden Sire', 'Hidden Dam', 'private')
       returning id`,
      [ben],
    )).rows[0].id;
    await db.query(
      "insert into owner_horse_records (horse_id, owner_id, race_date, track, race_name, finish, field_size, earnings_cents) values ($1, $2, '2026-10-04', 'Los Alamitos', 'Poolboy Stake', 1, 8, 18000)",
      [communityHorse, ben],
    );
    for (let i = 0; i < 40; i += 1) {
      await db.query("insert into owner_horses (owner_id, name, breed) values ($1, $2, 'Thoroughbred')", [ann, `Barn Horse ${i + 1}`]);
    }
    overflowHorse = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sire, dam) values ($1, 'Forty First', 'Thoroughbred', 'Late Sire', 'Late Dam') returning id`,
      [ann],
    )).rows[0].id;
    await db.query(
      `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize)
       values ('gallops|papered mare', 'gallops', 'Papered Mare', 'mare', 'Real Sire', 'Real Dam', '$42,000')`,
    );
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, color, sire, dam, dam_sire, breed)
       values ('Typed Yearling', 'US', 2024, 'filly', 'bay', 'Typed Sire', 'Typed Dam', 'Typed Damsire', 'thoroughbred')`,
    );
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    member = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    delete process.env.STAYBLZ_AI_API_KEY;
    delete process.env.STAYBLZ_AI_BASE_URL;
    delete process.env.STAYBLZ_AI_MODEL;
    for (const session of [admin, member]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, body, who = admin) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  function lastFacts() {
    const sent = calls.at(-1);
    assert.ok(sent, "expected a model call");
    return JSON.parse(sent.body.messages[1].content);
  }

  test("a visible community horse is written from its stored facts", async () => {
    scripted = { json: { title: "KCross Poolboy", body: "A Quarter Horse gelding.", highlights: ["Los Alamitos"], notChecked: [] } };
    const listing = await call("/api/ai/listing", { horseId: communityHorse, kind: "listing" });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.equal(listing.data.title, "KCross Poolboy");
    assert.equal(listing.data.usage.feature, "listing_writer");
    assert.ok(Array.isArray(listing.data.facts));
    assert.ok(Array.isArray(listing.data.sources));
    const facts = lastFacts();
    assert.equal(facts.format, "sale_listing");
    assert.equal(facts.onFile.name, "KCross Poolboy");
    assert.equal(facts.onFile.sire, "Pool Sire");
    assert.equal(facts.enteredByMember, null);
    assert.equal(facts.onFile.records[0].raceName, "Poolboy Stake");
  });

  test("an owner horse past the first forty still writes from the stored profile", async () => {
    scripted = { json: { title: "Forty First", body: "Late Sire and Late Dam.", highlights: [], notChecked: [] } };
    await db.query("update billing_settings set enforce_paywalls = true");
    const written = await call("/api/ai/listing-writer", { horseId: overflowHorse, format: "sale_listing" }, member);
    assert.equal(written.status, 402);
    assert.equal(written.data.code, "PAYMENT_METHOD_REQUIRED");
    await db.query("update billing_settings set enforce_paywalls = false");
    const asAdmin = await call("/api/ai/listing-writer", { horseId: overflowHorse, format: "sale_listing" });
    assert.equal(asAdmin.status, 200, JSON.stringify(asAdmin.data));
    assert.equal(lastFacts().onFile.name, "Forty First");
    assert.equal(lastFacts().onFile.sire, "Late Sire");
  });

  test("a missing horse id falls back to the typed name, sire, and dam", async () => {
    scripted = { json: { title: "Typed Yearling", body: "Sire and dam as entered.", highlights: [], notChecked: [] } };
    const missingId = "99999999-9999-4999-8999-999999999999";
    const listing = await call("/api/ai/listing", {
      horseId: missingId,
      horse: "Typed Yearling",
      sire: "Typed Sire",
      dam: "Typed Dam",
      kind: "syndicate",
    });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    const facts = lastFacts();
    assert.equal(facts.format, "syndicate_update");
    assert.equal(facts.onFile, null);
    assert.equal(facts.enteredByMember.name, "Typed Yearling");
    assert.equal(facts.enteredByMember.sire, "Typed Sire");
    assert.equal(facts.enteredByMember.dam, "Typed Dam");
    assert.ok(facts.publicFacts.some((fact) => fact.label === "Sire" && fact.value === "Typed Sire" && fact.source === "Stayblz racing feed"));
    assert.ok(listing.data.facts.some((fact) => fact.source === "Stayblz racing feed"));
    assert.ok(listing.data.sources.includes("Stayblz racing feed"));
  });

  test("a private horse id without a name is still not found", async () => {
    const before = calls.length;
    const listing = await call("/api/ai/listing", { horseId: privateHorse, kind: "listing" });
    assert.equal(listing.status, 404);
    assert.equal(listing.data.code, "horse_not_found");
    assert.equal(calls.length, before);
  });

  test("typed horse, sire, and dam overrides are used with a visible horse id", async () => {
    scripted = { json: { title: "Edited Mare", body: "Edited Sire and Edited Dam.", highlights: [], notChecked: [] } };
    const listing = await call("/api/ai/listing", {
      horseId: papered,
      horse: "Edited Mare",
      sire: "Edited Sire",
      dam: "Edited Dam",
      kind: "listing",
    });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    const facts = lastFacts();
    assert.equal(facts.format, "sale_listing");
    assert.equal(facts.onFile.name, "Papered Mare");
    assert.equal(facts.onFile.sire, "Real Sire");
    assert.equal(facts.onFile.dam, "Real Dam");
    assert.equal(facts.onFile.breed, "Thoroughbred");
    assert.equal(facts.enteredByMember.name, "Edited Mare");
    assert.equal(facts.enteredByMember.sire, "Edited Sire");
    assert.equal(facts.enteredByMember.dam, "Edited Dam");
    assert.match(calls.at(-1).body.messages[0].content, /typed values/);
    assert.equal(listing.data.body.length <= 2000, true);
    assert.ok(Array.isArray(listing.data.highlights));
    assert.ok(Array.isArray(listing.data.facts));
    assert.ok(Array.isArray(listing.data.sources));
    assert.ok(Array.isArray(listing.data.notChecked));
  });

  test("a private horse id falls back to the typed horse name", async () => {
    scripted = { json: { title: "Typed Yearling", body: "Sire and dam as entered.", highlights: [], notChecked: [] } };
    const listing = await call("/api/ai/listing", {
      horseId: privateHorse,
      horse: "Typed Yearling",
      sire: "Typed Sire",
      dam: "Typed Dam",
      kind: "listing",
    });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    const facts = lastFacts();
    assert.equal(facts.onFile, null);
    assert.equal(facts.enteredByMember.name, "Typed Yearling");
    assert.equal(facts.enteredByMember.sire, "Typed Sire");
    assert.equal(facts.enteredByMember.dam, "Typed Dam");
    assert.equal(JSON.stringify(facts).includes("Hidden Colt"), false);
    assert.equal(JSON.stringify(facts).includes("Hidden Sire"), false);
  });

  test("kind update writes a Feed owner update from the same listing route", async () => {
    scripted = {
      json: {
        title: "Papered Mare update",
        body: `${"Papered Mare is a Thoroughbred mare on Stayblz. "} ${"x".repeat(2400)}`,
        highlights: ["On file"],
        notChecked: [],
      },
    };
    const listing = await call("/api/ai/listing", { horseId: papered, kind: "update" });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.equal(lastFacts().format, "syndicate_update");
    assert.equal(listing.data.body.length, 2000);
    assert.match(calls.at(-1).body.messages[0].content, /Feed update/);
    assert.match(calls.at(-1).body.messages[0].content, /Do not invent a price/);
    assert.equal(typeof listing.data.title, "string");
    assert.ok(Array.isArray(listing.data.highlights));
    assert.ok(Array.isArray(listing.data.facts));
    assert.ok(Array.isArray(listing.data.sources));
    assert.ok(Array.isArray(listing.data.notChecked));
  });

  test("listing and syndicate drafts include labeled public facts and keep payment gating", async () => {
    scripted = { json: { title: "Papered Mare", body: "Registry papers on file.", highlights: ["Los Alamitos"], notChecked: [] } };
    const listing = await call("/api/ai/listing", { horseId: papered, kind: "listing" });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    const facts = lastFacts();
    assert.equal(facts.onFile.name, "Papered Mare");
    assert.ok(facts.publicFacts.some((fact) => fact.label === "Career prize" && fact.value === "$42,000" && fact.source === "FormFav horse profile"));
    assert.ok(listing.data.facts.some((fact) => fact.value === "$42,000"));
    assert.match(calls.at(-1).body.messages[0].content, /Do not invent/);
    const syndicate = await call("/api/ai/listing", { horseId: papered, kind: "syndicate" });
    assert.equal(syndicate.status, 200, JSON.stringify(syndicate.data));
    assert.equal(lastFacts().format, "syndicate_update");
    assert.ok(lastFacts().publicFacts.length >= 1);
    const signedOut = await fetch(origin + "/api/ai/listing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ horse: "Typed Yearling", kind: "listing" }),
    });
    assert.equal(signedOut.status, 401);
  });

  test("a sparse Marketplace listing never echoes only the horse name", async () => {
    scripted = {
      json: {
        title: "Go Marfa Go (Wyoming Bred)",
        body: "Go Marfa Go (Wyoming Bred)",
        highlights: ["WYOMING BRED"],
        notChecked: [],
      },
    };
    const listing = await call("/api/ai/listing", {
      horse: "Go Marfa Go (Wyoming Bred)",
      breed: "Quarter Horse",
      price: "$6,500",
      location: "Lehi, Utah",
      kind: "listing",
    });
    assert.equal(listing.status, 200, JSON.stringify(listing.data));
    assert.notEqual(listing.data.body, "Go Marfa Go (Wyoming Bred)");
    assert.equal(listing.data.body.length > 26, true);
    assert.match(listing.data.body, /Go Marfa Go \(Wyoming Bred\)/);
    assert.match(listing.data.body, /Quarter Horse/);
    assert.match(listing.data.body, /\$6,500/);
    assert.match(listing.data.body, /Lehi, Utah/);
    assert.equal(listing.data.body.split(/(?<=[.!?])\s+/).filter(Boolean).length >= 2, true);
    assert.equal(listing.data.summary, listing.data.body);
    assert.equal(listing.data.description, listing.data.body);
    assert.doesNotMatch(listing.data.body, /stakes winner|graded stakes|million/i);
    const facts = lastFacts();
    assert.equal(facts.format, "sale_listing");
    assert.equal(facts.enteredByMember.breed, "Quarter Horse");
    assert.equal(facts.enteredByMember.price, "$6,500");
    assert.equal(facts.enteredByMember.location, "Lehi, Utah");
    assert.match(calls.at(-1).body.messages[0].content, /2 to 4 sentences/);
    assert.match(calls.at(-1).body.messages[0].content, /Never return only the horse name/);
  });

  test("a Feed update with horseId writes 2 to 3 grounded sentences", async () => {
    scripted = {
      json: {
        title: "Papered Mare",
        body: "Papered Mare",
        highlights: ["On file"],
        notChecked: [],
      },
    };
    const started = Date.now();
    const update = await call("/api/ai/listing", { horseId: papered, horse: "Papered Mare", kind: "syndicate" });
    assert.equal(update.status, 200, JSON.stringify(update.data));
    assert.equal(Date.now() - started < 10_000, true);
    assert.notEqual(update.data.body, "Papered Mare");
    assert.match(update.data.body, /Papered Mare/);
    assert.match(update.data.body, /Thoroughbred/);
    const sentences = update.data.body.split(/(?<=[.!?])\s+/).filter(Boolean);
    assert.equal(sentences.length >= 2 && sentences.length <= 3, true, update.data.body);
    assert.equal(lastFacts().format, "syndicate_update");
    assert.equal(lastFacts().onFile.name, "Papered Mare");
    const asUpdate = await call("/api/ai/listing", { horseId: papered, kind: "update" });
    assert.equal(asUpdate.status, 200, JSON.stringify(asUpdate.data));
    assert.equal(lastFacts().format, "syndicate_update");
    assert.equal(asUpdate.data.body.split(/(?<=[.!?])\s+/).filter(Boolean).length >= 2, true);
  });

  test("a hung listing model still answers with a grounded draft", async () => {
    hangModel = true;
    process.env.LISTING_WRITER_TIMEOUT_MS = "400";
    const started = Date.now();
    try {
      const listing = await call("/api/ai/listing", {
        horseId: papered,
        horse: "Papered Mare",
        kind: "syndicate",
      });
      const elapsed = Date.now() - started;
      assert.equal(listing.status, 200, JSON.stringify(listing.data));
      assert.equal(elapsed < 5_000, true, `hung for ${elapsed}ms`);
      assert.match(listing.data.body, /Papered Mare/);
      assert.equal(listing.data.body.split(/(?<=[.!?])\s+/).filter(Boolean).length >= 2, true);
      assert.equal(typeof listing.data.title, "string");
    } finally {
      hangModel = false;
      delete process.env.LISTING_WRITER_TIMEOUT_MS;
    }
  });
});
