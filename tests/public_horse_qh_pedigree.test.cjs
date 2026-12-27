// Quarter Horse breed on gallops, registry=Q Equibase links, kept dam sire,
// aligned profile career, and stored-first pedigree links.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { inferPublicBreed, quarterHorseSprint } = require("../dist/lib/publicHorseBreed");
const { equibaseHorseUrl, equibaseRefMatchFromText, parseEquibaseProfile, lookupEquibaseProfile, setEquibaseFetch } = require("../dist/lib/equibaseProfile");
const { pedigreeLinksFor, setStallionNameIndexForTest } = require("../dist/lib/stallionNameIndex");
const { publicHorseTokenFacts } = require("../dist/lib/horseShare");

let database, db, server, origin;

const token = (payload) => "ff_" + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";

  // Quarter Horse with one finished 274m "Qtr Horse" start and a stored FormFav career of 5 starts.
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
        name: "Test Royal Sweet", code: "gallops", breed: "Thoroughbred", sire: null, dam: null, damSire: null,
        career: { year: "career", starts: 1, wins: 0, places: 1, shows: 0, earnings: 13142, bestFigure: null },
        yearStats: [{ year: 2026, starts: 1, wins: 0, places: 1, shows: 0, earnings: null, bestFigure: null }],
        surfaceSplits: [], distanceSplits: [], jockeys: [], workouts: [], pedigree: [], sources: ["formfav"],
        family: { sire: null, dam: null, damsire: null, siblings: [], inbreeding: null, dosage: null, aptitude: null, summary: null },
        fetchedAt: new Date().toISOString(), refreshing: false, fillVersion: 5,
      },
    })],
  );

  // Thoroughbred that ran a 1,000y mixed race stays Thoroughbred.
  const tb = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|test charlie', 'gallops', 'Test Charlie', '2026-10-10') returning id")).rows[0];
  const tbRace = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-10-10', 'gallops', 'los-alamitos', 'Los Alamitos', 'us', 5, 'Allowance', 'Allowance', '1000y', 8) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position) values ($1, $2, 1)", [tbRace.id, tb.id]);

  await db.query(
    `insert into stallions (owner_name, claimed, status, name, breed, location, region, season_year, published_at)
     values ('Directory', false, 'published', 'One Sweet Jess', 'quarter_horse', 'Ada OK', 'US-OK', 2026, now()),
            ('Directory', false, 'published', 'Separatist', 'quarter_horse', 'Ada OK', 'US-OK', 2026, now())`,
  );
});

after(async () => {
  setEquibaseFetch(null);
  setStallionNameIndexForTest(null);
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("gallops breed comes from evidence, and 1,000y is not a Quarter Horse sprint", () => {
  assert.equal(quarterHorseSprint("274m"), true);
  assert.equal(quarterHorseSprint("440y"), true);
  assert.equal(quarterHorseSprint("350 yards"), true);
  assert.equal(quarterHorseSprint("1,000y"), false);
  assert.equal(quarterHorseSprint("550y"), false);
  assert.equal(quarterHorseSprint("6f"), false);
  assert.equal(quarterHorseSprint("1m"), false);
  assert.equal(inferPublicBreed({ code: "gallops" }), "Thoroughbred");
  assert.equal(inferPublicBreed({ code: "gallops", raceTexts: ["Los Alamitos Qtr Horse Claiming"] }), "Quarter Horse");
  assert.equal(inferPublicBreed({ code: "gallops", tokenBreed: "Quarter Horse" }), "Quarter Horse");
  assert.equal(inferPublicBreed({ code: "gallops", distances: ["1000y"], raceTexts: ["Allowance"] }), "Thoroughbred");
  assert.equal(inferPublicBreed({ code: "gallops", distances: ["300y"] }), "Quarter Horse");
  assert.equal(inferPublicBreed({ code: "gallops", sireStallionBreed: "quarter_horse" }), "Quarter Horse");
  assert.equal(inferPublicBreed({ code: "gallops", storedBreed: "thoroughbred", distances: ["350y"] }), "Thoroughbred");
  assert.equal(inferPublicBreed({ code: "harness", raceTexts: ["Qtr Horse"] }), "Standardbred");
});

test("Equibase links carry registry=Q for Quarter Horses and keep registry=T for Thoroughbreds", () => {
  assert.equal(equibaseHorseUrl("10740572"), "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=10740572&registry=T");
  assert.equal(equibaseHorseUrl("11623525", "Q"), "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=11623525&registry=Q");
  assert.equal(equibaseHorseUrl("11623525", "X"), null);
  assert.deepEqual(
    equibaseRefMatchFromText('href="https://www.equibase.com/profiles/Results.cfm?type=Horse&amp;refno=11623525&amp;registry=Q"'),
    { refno: "11623525", registry: "Q" },
  );
});

test("Quarter Horse yard workouts parse beside furlong workouts", () => {
  const qh = parseEquibaseProfile(
    "Title: Horse Profile for Test Royal Sweet\nTest Royal Sweet\nLos Alamitos 11/20/2026 Dirt 350Y 18.10 Breezing 3/40\nLos Alamitos 11/10/2026 Dirt 440 Yards 22.40 Handily 5/30",
    "Test Royal Sweet",
    "11623525",
  );
  assert.ok(qh);
  assert.deepEqual(qh.workouts.map((row) => row.distance), ["350Y", "440 Yards"]);
  const tb = parseEquibaseProfile(
    "Title: Horse Profile for Classic Legacy\nClassic Legacy (KY)\nOaklawn Park 12/17/2026 Dirt 4F 48.80 Breezing 20/81",
    "Classic Legacy",
    "10740572",
  );
  assert.equal(tb.workouts[0].distance, "4F");
});

test("a Quarter Horse lookup with registry hint Q asks Equibase for registry=Q", async () => {
  const seen = [];
  setEquibaseFetch(async (url) => {
    seen.push(decodeURIComponent(String(url)));
    return new Response("Title: Horse Profile for Test Royal Sweet\nTest Royal Sweet\nCareer Statistics*\n5 0 3 0 $13,142", { status: 200 });
  });
  try {
    const profile = await lookupEquibaseProfile("Test Royal Sweet", "11623525", "Q");
    assert.equal(profile.registry, "Q");
    assert.equal(profile.starts, 5);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /registry=Q/);
  } finally {
    setEquibaseFetch(null);
  }
});

test("pedigree links go to the directory on an exact breed-aware match, otherwise the horse page", () => {
  const directory = new Map([
    ["one sweet jess", [{ id: "s-1", name: "One Sweet Jess", breed: "quarter_horse" }]],
    ["separatist", [{ id: "s-2", name: "Separatist", breed: "quarter_horse" }]],
  ]);
  const links = pedigreeLinksFor(
    { code: "gallops", breed: "Quarter Horse", sire: "One Sweet Jess", dam: "Separate Royaltrip", damSire: "Separatist" },
    directory,
  );
  assert.deepEqual(links.sire, { name: "One Sweet Jess", href: "/stallions/s-1", kind: "stallion", stallionId: "s-1" });
  assert.deepEqual(links.damSire, { name: "Separatist", href: "/stallions/s-2", kind: "stallion", stallionId: "s-2" });
  assert.deepEqual(links.dam, { name: "Separate Royaltrip", href: "/h/gallops%7CSeparate%20Royaltrip", kind: "horse" });
  const wrongBreed = pedigreeLinksFor({ code: "gallops", breed: "Thoroughbred", sire: "Separatist" }, directory);
  assert.equal(wrongBreed.sire.kind, "horse");
  assert.equal(pedigreeLinksFor({ code: "gallops", sire: null }, directory).sire, null);
});

test("an ff_ link token carries breed, sire, dam, and dam sire", () => {
  const id = token({ code: "gallops", name: "Test Royal Sweet", breed: "Quarter Horse", sire: "One Sweet Jess", dam: "Separate Royaltrip", damSire: "Separatist" });
  assert.deepEqual(publicHorseTokenFacts(id), { breed: "Quarter Horse", sire: "One Sweet Jess", dam: "Separate Royaltrip", damSire: "Separatist" });
  assert.equal(publicHorseTokenFacts("gallops|test royal sweet"), null);
});

test("history marks the Quarter Horse, aligns profile.career with the stored career, and links pedigree", async () => {
  setStallionNameIndexForTest([
    { id: "s-1", name: "One Sweet Jess", breed: "quarter_horse" },
    { id: "s-2", name: "Separatist", breed: "quarter_horse" },
  ]);
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Test%20Royal%20Sweet");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.breed, "Quarter Horse");
  assert.equal(history.data.facts.breed, "Quarter Horse");
  assert.equal(history.data.careerStats.starts, 5);
  assert.equal(history.data.profile.career.starts, 5);
  assert.equal(history.data.profile.career.places, 3);
  assert.equal(history.data.profile.breed, "Quarter Horse");
  assert.equal(history.data.profile.yearStats[0].starts, 1);
  assert.equal(history.data.races.filter((row) => row.status === "finished").length, 1);
  assert.equal(history.data.pedigreeLinks.sire.kind, "stallion");
  assert.equal(history.data.pedigreeLinks.dam.kind, "horse");

  const tb = await call("/api/public/racing-horses/history?code=gallops&name=Test%20Charlie");
  assert.equal(tb.status, 200, JSON.stringify(tb.data));
  assert.equal(tb.data.breed, "Thoroughbred");
});

test("share keeps the token dam sire and Quarter Horse breed that stored facts left empty", async () => {
  setStallionNameIndexForTest([
    { id: "s-1", name: "One Sweet Jess", breed: "quarter_horse" },
    { id: "s-2", name: "Separatist", breed: "quarter_horse" },
  ]);
  const id = token({ code: "gallops", name: "Test Royal Sweet", breed: "Quarter Horse", trainer: "", sire: "One Sweet Jess", dam: "Separate Royaltrip", damSire: "Separatist" });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.damSire, "Separatist");
  assert.equal(share.data.breed, "Quarter Horse");
  assert.equal(share.data.pedigreeLinks.damSire.href, "/stallions/s-2");
  assert.equal(share.data.pedigreeLinks.sire.kind, "stallion");
  assert.equal(share.data.pedigreeLinks.dam.href, "/h/gallops%7CSeparate%20Royaltrip");

  const byName = await call("/api/public/racing-horses/share?code=gallops&name=Test%20Royal%20Sweet");
  assert.equal(byName.status, 200, JSON.stringify(byName.data));
  assert.equal(byName.data.breed, "Quarter Horse");
  assert.ok(byName.data.pedigreeLinks);
});
