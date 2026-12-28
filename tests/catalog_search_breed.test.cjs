const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.FEATURE_CATALOG_LOOKUP = "on";
process.env.CATALOG_RESOLVE_ONLINE = "on";
process.env.CATALOG_RESOLVE_ASYNC = "on";
delete process.env.FEATURE_QH_CATALOGS;

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");

const owner = "a1111111-1111-4111-8111-111111111111";

describe("catalog search breed from the horse page", { concurrency: 1 }, () => {
  let database, db, server, origin, horseId;

  before(async () => {
    database = await installDatabase(supabase);
    db = database.db;
    await db.query("insert into auth.users(id, email) values ($1, $2)", [owner, "owner@example.test"]);
    await db.query("update accounts set email='owner@example.test', first_name='Owen', last_name='Owner', status='active' where id=$1", [owner]);
    horseId = (await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status)
       values ($1, 'Jess A Secret', 'Quarter Horse', 'mare', 2018, 'Jess Good Candy', 'Secret Slew', 'racing')
       returning id`,
      [owner],
    )).rows[0].id;
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
    delete process.env.FEATURE_CATALOG_LOOKUP;
    delete process.env.CATALOG_RESOLVE_ONLINE;
    delete process.env.CATALOG_RESOLVE_ASYNC;
  });

  async function search(query) {
    const response = await fetch(origin + "/api/search/catalog?" + query);
    assert.equal(response.status, 200);
    return response.json();
  }

  test("Quarter Horse breed from the horse page does not stay pending while QH catalogs are off", async () => {
    const unnamed = "name=" + encodeURIComponent("Jess A Secret") + "&sire=" + encodeURIComponent("Jess Good Candy") + "&dam=" + encodeURIComponent("Secret Slew");
    const withoutBreed = await search(unnamed);
    assert.equal(withoutBreed.resolveStatus, "pending");
    const named = await search(unnamed + "&breed=" + encodeURIComponent("Quarter Horse"));
    assert.equal(named.resolveStatus, "off");
    assert.equal(named.results.length, 0);
    const short = await search(unnamed + "&breed=QH");
    assert.equal(short.resolveStatus, "off");
    const fromHorse = await search(unnamed + "&horseId=" + horseId);
    assert.equal(fromHorse.resolveStatus, "off");
  });
});
