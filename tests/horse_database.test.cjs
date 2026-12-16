// Horse database: FormFav copies and pedigree. No live FormFav key.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_FORMFAV_INGEST = "on";
process.env.FEATURE_PEDIGREE_DB = "on";
process.env.FEATURE_CATALOG_ANY_HORSE = "on";
delete process.env.FORMFAV_API_KEY;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { setFormFavFetch, fetchJson } = require("../dist/lib/formFav");
const { formfavGet, persistFormFav, setFormfavIngestFetch, setFormfavIngestWait, stripPrices } = require("../dist/lib/formfavIngest");
const { horsesFromWikidata, savePedigree, stayblzPedigree, wikidataPedigree } = require("../dist/lib/pedigree");
const { formfavIngestOn, pedigreeDbOn } = require("../dist/lib/features");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let database;
let server;
let origin;

const formBody = {
  date: "2026-04-04",
  track: "Randwick",
  raceNumber: 3,
  raceType: "gallops",
  country: "au",
  distance: "1200m",
  condition: "Good 4",
  runners: [{
    runnerId: 55,
    name: "Custom",
    sex: "mare",
    age: 4,
    sire: "I Am Invincible",
    dam: "Princess",
    country: "au",
    career: { overall: { starts: 10, wins: 3, places: 5, prizeMoney: 120000 } },
    recentStarts: [{ date: "2026-03-01", track: "Flemington", raceNumber: 4, distance: "1400m", condition: "Soft", position: 2, margin: "0.5", jockey: "J McDonald", trainer: "Waller", prize: "50000", startingPrice: 4.2 }],
    startingPrice: 3.4,
  }],
};

function session(id) {
  return auth.createSession({ id, username: id + "@example.test", displayName: "Member", role: "member", email: id + "@example.test" });
}

async function call(path, token, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  for (const [id, email] of [[ann, "ann@example.test"], [ben, "ben@example.test"]]) {
    await database.db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await database.db.query("select public.ensure_account($1)", [id]);
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  setFormFavFetch(null);
  setFormfavIngestFetch(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("prices and odds are not stored, and the same FormFav id upserts once", async () => {
  assert.equal(JSON.stringify(stripPrices(formBody)).includes("startingPrice"), false);
  await persistFormFav("https://api.formfav.com/v1/form?date=2026-04-04&track=randwick&race=3", formBody, "2026-04-04T00:00:00.000Z");
  await persistFormFav("https://api.formfav.com/v1/form?date=2026-04-04&track=randwick&race=3", formBody, "2026-04-04T01:00:00.000Z");
  const horses = await database.db.query("select formfav_id, name, sire, dam, foal_year, breed, earnings, source from formfav_horse_copy");
  assert.equal(horses.rows.length, 1);
  assert.equal(horses.rows[0].formfav_id, "runner:55");
  assert.equal(horses.rows[0].name, "Custom");
  assert.equal(horses.rows[0].sire, "I Am Invincible");
  assert.equal(horses.rows[0].dam, "Princess");
  assert.equal(horses.rows[0].foal_year, 2022);
  assert.equal(horses.rows[0].breed, "TB");
  assert.equal(Number(horses.rows[0].earnings), 120000);
  assert.equal(horses.rows[0].source, "formfav");
  const starts = await database.db.query("select finish, margin, jockey, prize from formfav_line_copy");
  assert.equal(starts.rows.length, 1);
  assert.equal(starts.rows[0].finish, 2);
  assert.equal(starts.rows[0].prize, "50000");
  const payload = await database.db.query("select payload::text from formfav_payload_copy");
  assert.equal(payload.rows[0].payload.includes("startingPrice"), false);
  assert.equal(payload.rows[0].payload.includes("I Am Invincible"), true);
});

test("a user FormFav request is written through, and a 429 waits", async () => {
  setFormFavFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => formBody,
    headers: { get: () => null },
  }));
  process.env.FORMFAV_API_KEY = "test-key-not-real";
  await fetchJson("/form", { date: "2026-04-04", track: "randwick", race: 3 });
  const horses = await database.db.query("select count(*)::int as n from formfav_horse_copy where formfav_id = 'runner:55'");
  assert.equal(horses.rows[0].n, 1);
  delete process.env.FORMFAV_API_KEY;
  const waits = [];
  setFormfavIngestWait(async (ms) => { waits.push(ms); });
  let calls = 0;
  setFormfavIngestFetch(async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 429, headers: { get: (name) => (name === "retry-after" ? "2" : null) }, json: async () => ({}) };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ meetings: [] }) };
  });
  process.env.FORMFAV_API_KEY = "another-test-key";
  const body = await formfavGet("/form/meetings", { date: "2026-04-04" });
  assert.deepEqual(body, { meetings: [] });
  assert.deepEqual(waits, [2000]);
  delete process.env.FORMFAV_API_KEY;
  setFormfavIngestFetch(null);
});

test("the flags are exact, and pedigree routes hide when off", async () => {
  assert.equal(formfavIngestOn(), true);
  assert.equal(pedigreeDbOn(), true);
  process.env.FEATURE_PEDIGREE_DB = "ON";
  assert.equal(pedigreeDbOn(), false);
  const hidden = await call("/api/pedigree/lookup?name=Custom");
  assert.equal(hidden.status, 404);
  process.env.FEATURE_PEDIGREE_DB = "on";
});

test("lookup returns a chooser, suggest lists parents, and confirm is once per user", async () => {
  const first = await savePedigree({ name: "Texas Tea", sire: "Tapit", dam: "Stormy Sunday", foalYear: 2014, breed: "TB", source: "formfav", sourceRef: "runner:1" });
  const second = await savePedigree({ name: "Texas Tea", sire: "Curlin", dam: "Bea", foalYear: 2018, breed: "TB", source: "wikidata", sourceRef: "Q1" });
  assert.ok(first && second && first !== second);
  const many = await call("/api/pedigree/lookup?name=Texas%20Tea");
  assert.equal(many.status, 200);
  assert.equal(many.data.choose.length, 2);
  assert.deepEqual(Object.keys(many.data.choose[0]).sort(), ["breed", "dam", "foalYear", "name", "sire"]);
  const one = await savePedigree({ name: "Only One", sire: "Tapit", dam: "Stormy Sunday", foalYear: 2014, breed: "TB", source: "existing_stayblz", sourceRef: "racing:1" });
  const single = await call("/api/pedigree/lookup?name=Only%20One");
  assert.equal(single.data.horse.sire, "Tapit");
  assert.equal(single.data.choose, undefined);
  const names = await call("/api/pedigree/suggest?q=tap&side=sire");
  assert.equal(names.data.names.includes("Tapit"), true);
  const anon = await call("/api/pedigree/confirm", null, { method: "POST", body: { pedigreeId: one } });
  assert.equal(anon.status, 401);
  const yes = await call("/api/pedigree/confirm", session(ann), { method: "POST", body: { pedigreeId: one } });
  assert.equal(yes.status, 200);
  assert.equal(yes.data.confirmations, 1);
  assert.equal(yes.data.already, false);
  const again = await call("/api/pedigree/confirm", session(ann), { method: "POST", body: { pedigreeId: one } });
  assert.equal(again.data.confirmations, 1);
  assert.equal(again.data.already, true);
  const other = await call("/api/pedigree/confirm", session(ben), { method: "POST", body: { pedigreeId: one } });
  assert.equal(other.data.confirmations, 2);
});

test("the catalog name chooser includes pedigree horses", async () => {
  const answer = await call("/api/catalog/built?name=Texas%20Tea");
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  assert.equal(answer.data.built, undefined);
  assert.equal(answer.data.choose.length, 2);
  assert.equal(answer.data.choose[0].name, "Texas Tea");
});

test("seed and wikidata rows keep their source", () => {
  const seeded = stayblzPedigree({ id: "1", name: "Harbor", sire: "Tapit", dam: "Sunday", foaled_year: 2016, breed: "TB", kind: "racing" });
  assert.equal(seeded.source, "existing_stayblz");
  assert.equal(stayblzPedigree({ id: "2", name: "No Dam", sire: "Tapit", dam: "", foaled_year: 2016, breed: "TB", kind: "owner" }), null);
  const wiki = horsesFromWikidata({
    results: { bindings: [{ horse: { value: "http://www.wikidata.org/entity/Q1" }, horseLabel: { value: "Winx" }, sireLabel: { value: "Street Cry" }, damLabel: { value: "Vegas Showgirl" }, birth: { value: "2011-08-14T00:00:00Z" } }] },
  });
  assert.equal(wikidataPedigree(wiki[0]).source, "wikidata");
  assert.equal(wikidataPedigree(wiki[0]).foalYear, 2011);
  assert.equal(wikidataPedigree(wiki[0]).sourceRef, "Q1");
});

test("ingest stays off unless the flag is exactly on", async () => {
  process.env.FEATURE_FORMFAV_INGEST = "off";
  await persistFormFav("https://api.formfav.com/v1/form?race=9", { runners: [{ runnerId: 99, name: "Skipped", sire: "A", dam: "B" }] });
  const skipped = await database.db.query("select count(*)::int as n from formfav_horse_copy where formfav_id = 'runner:99'");
  assert.equal(skipped.rows[0].n, 0);
  process.env.FEATURE_FORMFAV_INGEST = "on";
});
