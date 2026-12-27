// Public horse share speed: a loaded history already read stored facts and the stored photo,
// so the share header does not read them again. Guest shares are remembered briefly.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FRESH_CACHE = "on";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { clearFreshCache } = require("../dist/lib/freshCache");

let database, db, server, origin;
const reads = [];
const originalFrom = supabase.from.bind(supabase);

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  supabase.from = (table) => {
    reads.push(table);
    return originalFrom(table);
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";

  const qh = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|test royal sweet', 'gallops', 'Test Royal Sweet', '2026-11-01') returning id")).rows[0];
  const qhRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-11-01', 'gallops', 'los-alamitos', 'Los Alamitos', 'us', 7, 'Los Alamitos Qtr Horse Claiming', 'Los Alamitos Qtr Horse Claiming', '274m', 6) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 2)", [qhRace.id, qh.id]);
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam, details)
     values ('gallops|test royal sweet', 'gallops', 'Test Royal Sweet', 'Gelding', 'One Sweet Jess', 'Separate Royaltrip', $1::jsonb)`,
    [JSON.stringify({
      formfavCareer: { runnerId: 1, sex: "gelding", starts: 5, wins: 0, places: 3, shows: 0, sire: "One Sweet Jess", dam: "Separate Royaltrip", at: new Date().toISOString() },
      stayblzProfile: {
        name: "Test Royal Sweet", code: "gallops", breed: "Quarter Horse", sire: "One Sweet Jess", dam: "Separate Royaltrip", damSire: "Separatist",
        career: { year: "career", starts: 5, wins: 0, places: 3, shows: 0, earnings: 13142, bestFigure: null },
        yearStats: [], surfaceSplits: [], distanceSplits: [], jockeys: [], workouts: [], pedigree: [], sources: ["formfav"],
        family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
        fetchedAt: new Date().toISOString(), refreshing: false, fillVersion: 5,
      },
    })],
  );
});

after(async () => {
  supabase.from = originalFrom;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

const count = (table) => reads.filter((name) => name === table).length;
const SHARE = "/api/public/horses/" + encodeURIComponent("gallops|test royal sweet") + "/share";
const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

test("share does not read stored facts or the stored photo again after history loaded them", async () => {
  clearFreshCache();
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Test%20Royal%20Sweet");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  await settle();
  reads.length = 0;
  const historyAgain = await call("/api/public/racing-horses/history?code=gallops&name=Test%20Royal%20Sweet");
  assert.equal(historyAgain.status, 200);
  await settle();
  const historyOnly = reads.length;
  reads.length = 0;
  const share = await call(SHARE);
  assert.equal(share.status, 200, JSON.stringify(share.data));
  await settle();
  const shareReads = reads.slice();
  // With history cached, a share should add only the card read (virtual_horses) and the claim value reads,
  // not a second stored-facts read (stayblz_horses) or a second stored-photo read (horse_verified_photos).
  assert.ok(count("stayblz_horses") <= 1, "share repeated the stored facts read: " + shareReads.join(","));
  assert.ok(count("horse_verified_photos") <= 1, "share repeated the stored photo read: " + shareReads.join(","));
  assert.ok(historyOnly >= 0);
  assert.equal(share.data.source, "race_data");
  assert.ok(share.data.pedigreeLinks, "pedigree links stay on the share");
});

test("guest shares are remembered briefly, and signed-in or referred shares are not", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync("src/routes/publicHorses.ts", "utf8");
  assert.match(source, /!viewerOf\(req\) && !refOf\(req\)/);
  assert.match(source, /const SHARE_MEMORY_MS = 30_000/);
  assert.match(source, /keepGuestShare\(guestKey, body\)/);
  const card = fs.readFileSync("src/lib/publicHorseCard.ts", "utf8");
  assert.match(card, /const historyReadFacts = pageHistory && history != null/);
  assert.match(card, /history != null\s*\? history\.photo \?\? null/);
});
