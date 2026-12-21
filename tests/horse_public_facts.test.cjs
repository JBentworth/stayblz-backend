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

describe("horse public facts preview", { concurrency: 1 }, () => {
  let database, db, server, origin, owner, other, horseId;

  before(async () => {
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    horseId = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, color, sire, dam, trainer, location)
       values ($1, 'Preview Filly', '', '', null, '', '', 'Kept Dam', '', '')
       returning id`,
      [ann],
    )).rows[0].id;
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, color, sire, dam, dam_sire, breed)
       values ('Preview Filly', 'US', 2022, 'filly', 'bay', 'Public Sire', 'Public Dam', 'Public Damsire', 'thoroughbred')`,
    );
    await db.query(
      `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, career_prize)
       values ('gallops|preview filly', 'gallops', 'Preview Filly', 'filly', 'Public Sire', 'Public Dam', '$12,500')`,
    );
    owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    for (const session of [owner, other]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function post(path, who) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: who ? { Authorization: "Bearer " + who, "Content-Type": "application/json" } : { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    return { status: response.status, data: await response.json() };
  }

  test("the owner gets sourced suggestions and the horse row is not changed", async () => {
    const preview = await post(`/api/horses/${horseId}/public-facts`, owner);
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.saved, false, JSON.stringify(preview.data));
    assert.equal(preview.data.horseId, horseId);
    assert.ok(preview.data.facts.some((fact) => fact.label === "Sire" && fact.value === "Public Sire" && fact.source));
    const sire = preview.data.suggestions.find((row) => row.field === "sire");
    assert.ok(sire, JSON.stringify(preview.data.suggestions));
    assert.equal(sire.suggested, "Public Sire");
    assert.equal(sire.blank, true);
    assert.equal(sire.differs, false);
    assert.ok(sire.source);
    const dam = preview.data.suggestions.find((row) => row.field === "dam");
    assert.ok(dam);
    assert.equal(dam.current, "Kept Dam");
    assert.equal(dam.suggested, "Public Dam");
    assert.equal(dam.blank, false);
    assert.equal(dam.differs, true);
    const stored = await db.query("select sire, dam, breed, sex from owner_horses where id=$1", [horseId]);
    assert.equal(stored.rows[0].sire, "");
    assert.equal(stored.rows[0].dam, "Kept Dam");
    const usage = await db.query("select count(*)::int as n from stayblz_ai_usage_logs");
    assert.equal(usage.rows[0].n, 0);
  });

  test("another member and a signed-out caller cannot preview the horse", async () => {
    const stranger = await post(`/api/horses/${horseId}/public-facts`, other);
    assert.equal(stranger.status, 404);
    const signedOut = await post(`/api/horses/${horseId}/public-facts`);
    assert.equal(signedOut.status, 401);
  });
});
