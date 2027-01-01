// SB-040: a catalog timeout must not 503 catalog search or racing search.
// Racing search still returns its own horses when catalog enrichment fails.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const catalogSearch = require("../dist/lib/auction/catalogSearch");

let database, server, origin;
const originalSearch = catalogSearch.searchCatalog;

before(async () => {
  database = await installDatabase(supabase);
  const horseId = (
    await database.db.query(
      "insert into racing_horses (name, country, foaled_year, sex, breed) values ('Sb Hoonagain', 'US', 2019, 'horse', 'thoroughbred') returning id",
    )
  ).rows[0].id;
  const trackId = (
    await database.db.query(
      "insert into racing_tracks (code, name, country, breed) values ('TST', 'Test Track', 'US', 'thoroughbred') returning id",
    )
  ).rows[0].id;
  await database.db.query(
    `insert into racing_workouts (horse_id, track_id, work_date, distance_value, distance_unit, time_seconds, status, published_at)
     values ($1, $2, '2026-12-20', 4, 'furlongs', 48.2, 'published', now())`,
    [horseId, trackId],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  catalogSearch.searchCatalog = originalSearch;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("catalog search returns a partial answer instead of 503 when the lookup fails", async () => {
  catalogSearch.searchCatalog = async () => {
    throw new Error("catalog_timeout");
  };
  const response = await fetch(origin + "/api/search/catalog?q=" + encodeURIComponent("Sb Hoonagain"));
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.deepEqual(data.results, []);
  assert.equal(data.partial, true);
});

test("racing search stays successful when catalog enrichment fails", async () => {
  catalogSearch.searchCatalog = async () => {
    throw new Error("catalog_timeout");
  };
  const response = await fetch(origin + "/api/public/racing/search?q=" + encodeURIComponent("Sb Hoonagain"));
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.horses.some((horse) => horse.name === "Sb Hoonagain"), true, JSON.stringify(data));
  assert.equal(data.partial, true);
  assert.deepEqual(data.catalog, []);
});
