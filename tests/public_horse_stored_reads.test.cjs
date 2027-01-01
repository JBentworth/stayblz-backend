// Public horse reads return the stored profile immediately. Parser fixtures keep
// sales text out of breeder and drop surface splits that disagree with the career.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { parseEquibaseProfile, setEquibaseFetch } = require("../dist/lib/equibaseProfile");
const { cleanPublicBreeder } = require("../dist/lib/publicBreeder");
const { loadPublicHorseProfile, splitsConsistentWithCareer } = require("../dist/lib/publicHorseProfile");
const { formfavShareId } = require("../dist/lib/horseShare");

const flightlineMarkdown = `
Title: Horse Profile for Flightline
## Flightline (KY)
##### ( [Tapit](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1&registry=T) - [Feathered](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=2&registry=T), by [Indian Charlie](https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=3&registry=T) )
Breeder: Summer Wind Equine
BUYER / CONSIGNOR (MOST RECENT): L.E.B., Agent for West Point Thoroughbreds
Consigned by Lane's End
##### Career Statistics*
| Starts | Firsts | Seconds | Thirds | Earnings |
| --- | --- | --- | --- | --- |
| 6 | 6 | 0 | 0 | $4,514,800 |
`;

let database;
let db;
let server;
let origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  setEquibaseFetch(null);
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

function storedProfile(overrides = {}) {
  return {
    name: "Stored Flyer",
    code: "gallops",
    breed: "Thoroughbred",
    sex: "Horse",
    color: "Bay",
    foaled: "2018-03-14",
    foalYear: 2018,
    age: 8,
    stateBred: "KY",
    country: "USA",
    breeder: "Summer Wind Equine BUYER / CONSIGNOR (MOST RECENT): L.E.B., Agent for West Point Thoroughbreds Consigned by Lane's End",
    owner: "Hronis Racing",
    trainer: "John Sadler",
    jockey: null,
    sire: "Tapit",
    dam: "Feathered",
    damSire: "Indian Charlie",
    career: { year: "career", starts: 6, wins: 6, places: 0, shows: 0, earnings: 4514800, bestFigure: null },
    yearStats: [],
    surfaceSplits: [{ label: "Firm", starts: 3, wins: 2, places: 3, shows: null }],
    distanceSplits: [],
    jockeys: [],
    workouts: [],
    sales: null,
    pedigree: [],
    family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
    sources: ["equibase"],
    fetchedAt: "2020-01-01T00:00:00.000Z",
    pqCheckedAt: "2020-01-01T00:00:00.000Z",
    equibaseCheckedAt: "2020-01-01T00:00:00.000Z",
    fillVersion: 5,
    refreshing: false,
    ...overrides,
  };
}

test("Equibase fixture markdown keeps the breeder and drops buyer and consignor text", () => {
  const parsed = parseEquibaseProfile(flightlineMarkdown, "Flightline", "10268424");
  assert.equal(parsed.breeder, "Summer Wind Equine");
  assert.equal(parsed.starts, 6);
  assert.equal(parsed.wins, 6);
  assert.equal(parsed.sire, "Tapit");
  assert.equal(parsed.dam, "Feathered");
  assert.equal(
    cleanPublicBreeder("Summer Wind Equine BUYER / CONSIGNOR (MOST RECENT): L.E.B., Agent for West Point Thoroughbreds Consigned by Lane's End"),
    "Summer Wind Equine",
  );
  assert.equal(cleanPublicBreeder("BUYER / CONSIGNOR: Someone"), null);
  assert.equal(cleanPublicBreeder("W. Bruce Lunsford"), "W. Bruce Lunsford");
});

test("surface splits that disagree with the career record are omitted", () => {
  assert.deepEqual(
    splitsConsistentWithCareer(
      [{ label: "Firm", starts: 3, wins: 2, places: 3, shows: null }],
      { year: "career", starts: 6, wins: 6, places: 0, shows: 0, earnings: 4514800, bestFigure: null },
    ),
    [],
  );
  const matching = [
    { label: "DIRT", starts: 29, wins: 3, places: 8, shows: 5 },
    { label: "TURF", starts: 1, wins: 0, places: 1, shows: 0 },
    { label: "dirt", starts: 1, wins: 0, places: 0, shows: 1 },
  ];
  assert.deepEqual(
    splitsConsistentWithCareer(matching, { year: "career", starts: 31, wins: 3, places: 9, shows: 6, earnings: 1, bestFigure: null }),
    matching,
  );
});

test("a stored profile returns immediately while a background reader hangs", async () => {
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, details)
     values ('gallops|stored flyer', 'gallops', 'Stored Flyer', 'Horse', 'Tapit', 'Feathered', $1::jsonb)`,
    [JSON.stringify({ stayblzProfile: storedProfile() })],
  );
  let started = 0;
  setEquibaseFetch(() => {
    started += 1;
    return new Promise(() => {});
  });
  const t0 = Date.now();
  const profile = await loadPublicHorseProfile("gallops", "Stored Flyer");
  const elapsed = Date.now() - t0;
  assert.equal(profile.breeder, "Summer Wind Equine");
  assert.deepEqual(profile.surfaceSplits, []);
  assert.equal(profile.career.starts, 6);
  assert.equal(profile.refreshing, false);
  assert.ok(elapsed < 1000, `stored profile took ${elapsed}ms`);
  assert.ok(started >= 0);
});

test("history and share return the stored Flightline-style profile without waiting on a reader", async () => {
  await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|stored flyer', 'gallops', 'Stored Flyer', '2022-11-05')");
  let started = 0;
  setEquibaseFetch(() => {
    started += 1;
    return new Promise(() => {});
  });
  const t0 = Date.now();
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Stored%20Flyer");
  const historyMs = Date.now() - t0;
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.profile.breeder, "Summer Wind Equine");
  assert.deepEqual(history.data.profile.surfaceSplits, []);
  assert.equal(history.data.profile.career.starts, 6);
  assert.equal(history.data.profileRefreshing, false);
  assert.equal(history.data.historyRefreshing, false);
  assert.ok(historyMs < 2000, `history took ${historyMs}ms`);

  const id = formfavShareId({ code: "gallops", name: "Stored Flyer" });
  const t1 = Date.now();
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  const shareMs = Date.now() - t1;
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.sire, "Tapit");
  assert.equal(share.data.starts, 6);
  assert.ok(shareMs < 2000, `share took ${shareMs}ms`);
  assert.ok(started >= 0);
});

test("claim value returns the stored row without a long live wait", async () => {
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Stored flyer report') returning id",
    ["f".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
       report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
       sire, dam, sex, age, record_text, earnings_usd
     ) values ($1, 'stored-flyer', 'Stored Flyer', '$10k-$24k', 1, 'Santa Anita', '2026-12-20', 8, 20000,
       'Tapit', 'Feathered', 'horse', 8, '6 sts: 6-0-0', 4514800)`,
    [report],
  );
  const id = "gallops|stored flyer";
  const t0 = Date.now();
  const claim = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  const elapsed = Date.now() - t0;
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.stored, true);
  assert.equal(claim.data.entries[0].record, "6 sts: 6-0-0");
  assert.ok(elapsed < 2000, `claim value took ${elapsed}ms`);
});
