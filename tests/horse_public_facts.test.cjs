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

describe("horse public facts preview", { concurrency: 1 }, () => {
  let database, db, server, origin, owner, other, admin, horseId, benStable, otherStable;

  before(async () => {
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
    benStable = (await db.query("insert into member_stables (name, owner_id) values ('Ben Barn', $1) returning id", [ben])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner')", [benStable, ben]);
    await db.query(
      "insert into member_horses (stable_id, inventory, tracking, created_by, owner_horse_id) values ($1, $2, '{}', $3, $4)",
      [benStable, { horseName: "Preview Filly" }, ben, horseId],
    );
    otherStable = (await db.query("insert into member_stables (name, owner_id) values ('Jay Barn', $1) returning id", [jay])).rows[0].id;
    owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    for (const session of [owner, other, admin]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function post(path, who, { body = {}, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(who ? { Authorization: "Bearer " + who } : {}), ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  test("a failed live lookup returns stored partial facts instead of 503", async () => {
    process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "on";
    const preview = await post(`/api/horses/${horseId}/public-facts`, admin);
    process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "off";
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.notEqual(preview.status, 503);
    assert.equal(preview.data.partial, true);
    assert.equal(preview.data.status, "partial");
    assert.equal(preview.data.identity.sire, "Public Sire");
    assert.equal(preview.data.liveLookupUnavailable, true);
  });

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

  test("an owner with zero stables can look up and fill public info without a stable", async () => {
    const owned = await db.query("select count(*)::int as n from member_stables where owner_id=$1", [ann]);
    const memberships = await db.query("select count(*)::int as n from stable_memberships where user_id=$1", [ann]);
    assert.equal(owned.rows[0].n, 0);
    assert.equal(memberships.rows[0].n, 0);
    const lookup = await post("/api/horses/lookup-public", owner, { body: { name: "Preview Filly", stableId: null, stable: "" } });
    assert.equal(lookup.status, 200, JSON.stringify(lookup.data));
    assert.equal(lookup.data.horseName, "Preview Filly");
    assert.notEqual(lookup.data.error, "Choose a stable you belong to.");
    assert.notEqual(lookup.data.code, "stable_required");
    const omitted = await post("/api/horses/lookup-public", owner, { body: { name: "Preview Filly" } });
    assert.equal(omitted.status, 200, JSON.stringify(omitted.data));
    const preview = await post(`/api/horses/${horseId}/public-facts?stable=&stableId=`, owner, {
      body: { stableId: "", stable: null },
      headers: { "X-Stayblz-Stable": "" },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.saved, false);
    assert.equal(preview.data.horseId, horseId);
    assert.notEqual(preview.data.error, "Choose a stable you belong to.");
    assert.notEqual(preview.data.code, "stable_required");
  });

  test("staff need no stable, and a non-owner is checked only against a stable that has the horse", async () => {
    const adminPreview = await post(`/api/horses/${horseId}/public-facts`, admin, {
      body: { stableId: null },
      headers: { "X-Stayblz-Stable": "" },
    });
    assert.equal(adminPreview.status, 200, JSON.stringify(adminPreview.data));
    assert.notEqual(adminPreview.data.code, "stable_required");
    const noStable = await post(`/api/horses/${horseId}/public-facts`, other, { body: { stableId: "", stable: null } });
    assert.equal(noStable.status, 404);
    assert.notEqual(noStable.data.error, "Choose a stable you belong to.");
    const outsider = await post(`/api/horses/${horseId}/public-facts`, other, { body: { stableId: otherStable } });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.data.code, "stable_access_denied");
    assert.notEqual(outsider.data.error, "Choose a stable you belong to.");
    const member = await post(`/api/horses/${horseId}/public-facts`, other, { body: { stableId: benStable } });
    assert.equal(member.status, 200, JSON.stringify(member.data));
    assert.equal(member.data.horseId, horseId);
  });
});
