const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FEATURE_RESULTS_ARCHIVE = "on";
process.env.FEATURE_ENTRIES_AHEAD = "off";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const features = require("../dist/lib/features");
const parse = require("../dist/lib/resultsParse");
const archive = require("../dist/lib/resultsArchive");
const { supabase } = require("../dist/lib/supabase");

const TA = fs.readFileSync("tests/fixtures/results/turfarchive-2026-12-20.html", "utf8");
const HRN = fs.readFileSync("tests/fixtures/results/hrn-gulfstream-2026-12-20.html", "utf8");
const HRN_DAY = fs.readFileSync("tests/fixtures/results/hrn-day-2026-12-20.html", "utf8");
const MEADOW = fs.readFileSync("tests/fixtures/results/meadowlands-2026-12-19.html", "utf8");

let database, db, server, origin, token;
const fetched = [];

function html(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/html" } });
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(async () => {
  archive.setResultsArchiveFetch(null);
  archive.setResultsArchiveClock(null);
  auth.destroySession(token);
  await database.close();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  fetched.length = 0;
  process.env.FEATURE_RESULTS_ARCHIVE = "on";
  process.env.FEATURE_ENTRIES_AHEAD = "off";
  await db.query("delete from results_archive_races");
  await db.query("delete from results_archive_days");
  archive.setResultsArchiveClock(() => new Date("2026-12-21T18:00:00Z"));
  archive.setResultsArchiveFetch(async (url) => {
    fetched.push(String(url));
    const host = new URL(String(url)).hostname;
    assert.notEqual(host, "equibase.com");
    assert.equal(host.endsWith(".equibase.com"), false);
    if (String(url) === "https://turfarchive.com/results/2026-12-20/") return html(TA);
    if (String(url) === "https://entries.horseracingnation.com/entries-results/2026-12-20") return html(HRN_DAY);
    if (String(url) === "https://entries.horseracingnation.com/entries-results/gulfstream-park/2026-12-20") return html(HRN);
    if (String(url) === "https://playmeadowlands.com/race-day-information/results/") return html(MEADOW);
    return html("missing", 404);
  });
});

const get = (path) => fetch(origin + path, { headers: { Authorization: "Bearer " + token } });

test("the flag is on only for the exact value on", () => {
  for (const value of ["", "ON", "true", "1", "off"]) {
    process.env.FEATURE_RESULTS_ARCHIVE = value;
    assert.equal(features.resultsArchiveOn(), false, value);
  }
  process.env.FEATURE_RESULTS_ARCHIVE = "on";
  assert.equal(features.resultsArchiveOn(), true);
  assert.equal(features.featureFlags().resultsArchive, true);
});

test("Turf Archive parser reads every fixture track, US distances, full order, and exotics", () => {
  const races = parse.parseTurfArchiveDay(TA, "2026-12-20");
  assert.equal(races.length, 4);
  const belmont = races.find((race) => race.trackSlug === "belmont-park" && race.raceNumber === 1);
  assert.equal(belmont.distance, "1 1/16m");
  assert.equal(belmont.surface, "synthetic");
  assert.equal(belmont.trackCondition, "Fast");
  assert.equal(belmont.finalTime, "1:48.00");
  assert.deepEqual(belmont.fractionalSplits, [":24.00", ":49.39", "1:15.95", "1:41.50"]);
  assert.equal(belmont.finishingOrder.length, 11);
  assert.equal(belmont.finishingOrder[0].name, "Bourbon Madness");
  assert.equal(belmont.finishingOrder[0].jockey, "Antonio Fresu");
  assert.equal(belmont.finishingOrder[0].trainer, "Mark Hennig");
  assert.equal(belmont.finishingOrder[0].margin, "by ¾");
  assert.equal(belmont.wpsPayouts[0].win, "$4.06");
  assert.equal(belmont.exoticPayouts[0].betType, "Exacta");
  assert.equal(belmont.exoticPayouts[0].payout, "$10.18");
  const scratches = races.find((race) => race.raceNumber === 5 && race.trackSlug === "belmont-park");
  assert.deepEqual(scratches.scratches, ["All Star Leigh", "Cara's Chrome", "Quinnsis", "Shescores"]);
  assert.ok(scratches.exoticPayouts.some((row) => row.betType === "Pick 3"));
  assert.ok(scratches.exoticPayouts.some((row) => row.betType === "Double"));
  const qh = races.find((race) => race.trackSlug === "los-alamitos");
  assert.equal(qh.distance, "1000y");
  assert.equal(qh.breed, "quarter horse");
  assert.ok(qh.exoticPayouts.some((row) => row.betType === "Quinella"));
  const gulfstream = races.find((race) => race.trackSlug === "gulfstream-park");
  assert.ok(gulfstream.exoticPayouts.some((row) => row.betType === "Pick 3"));
});

test("HRN parser keeps $2 exotic payouts, fractions, owner, and trip note", () => {
  const races = parse.parseHrnResults(HRN, "2026-12-20", "gulfstream-park", "Gulfstream Park");
  assert.equal(races.length, 1);
  const race = races[0];
  assert.equal(race.distance, "1m 70y");
  assert.equal(race.surface, "synthetic");
  assert.equal(race.finishingOrder[0].name, "Kalik");
  assert.equal(race.finishingOrder[0].owner, "Gokmen Kaya");
  assert.equal(race.wpsPayouts[0].win, "$5.80");
  assert.equal(race.exoticPayouts.find((row) => row.betType === "Exacta").base, "$2");
  assert.equal(race.exoticPayouts.find((row) => row.betType === "Exacta").payout, "$30.40");
  assert.equal(race.exoticPayouts.find((row) => row.betType === "Superfecta").payout, "$2,307.80");
  assert.equal(race.finalTime, "1:41.96");
  assert.match(race.tripNote, /KALIK was reluctant/);
  const tracks = parse.parseHrnDayTracks(HRN_DAY, "2026-12-20");
  assert.ok(tracks.some((track) => track.slug === "gulfstream-park"));
  assert.equal(tracks.some((track) => track.slug === "camarero-race-track"), true);
});

test("Meadowlands parser reads finish, margins, times, driver, trainer, WPS, and exotics", () => {
  const races = parse.parseMeadowlandsResults(MEADOW, "2026-12-19");
  assert.equal(races.length, 1);
  const race = races[0];
  assert.equal(race.code, "harness");
  assert.equal(race.distance, "1m");
  assert.equal(race.finishingOrder[0].name, "Lazarus Star");
  assert.equal(race.finishingOrder[0].margin, "NK");
  assert.equal(race.finishingOrder[0].time, "1:52.2");
  assert.equal(race.finishingOrder[0].jockey, "Brett M Beckwith");
  assert.equal(race.finishingOrder[0].trainer, "Mark A Silva");
  assert.equal(race.wpsPayouts[0].win, "$8.80");
  assert.equal(race.exoticPayouts.find((row) => row.betType === "Exacta").payout, "$10.30");
  assert.equal(race.finalTime, "1:52.2");
});

test("results stay available when entriesAhead is off, and the flag hides the routes", async () => {
  process.env.FEATURE_RESULTS_ARCHIVE = "off";
  const hidden = await get("/api/stayblz-data/results?from=2026-12-20&to=2026-12-20");
  assert.equal(hidden.status, 404);
  process.env.FEATURE_RESULTS_ARCHIVE = "on";
  await archive.refreshResultsArchive(["2026-12-20", "2026-12-19"]);
  const res = await get("/api/stayblz-data/results?from=2026-12-19&to=2026-12-20");
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.days[0].date, "2026-12-20");
  const belmont = body.days[0].tracks.find((track) => track.slug === "belmont-park");
  assert.ok(belmont.raceCount >= 1);
  assert.equal(belmont.winners[0].label, "R1 Bourbon Madness $4.06");
  assert.equal(belmont.races[0].finishingOrder.length, 11);
  assert.equal(belmont.races[0].exoticPayouts[0].betType, "Exacta");
  const meadow = body.days.find((day) => day.date === "2026-12-19").tracks.find((track) => track.slug === "meadowlands");
  assert.equal(meadow.races[0].finishingOrder[0].name, "Lazarus Star");
  const featuresBody = await (await fetch(origin + "/api/features")).json();
  assert.equal(featuresBody.resultsArchive, true);
  assert.equal(featuresBody.entriesAhead, false);
});

test("search matches horse, jockey, trainer, and track", async () => {
  await archive.refreshResultsArchive(["2026-12-20"]);
  const horse = await (await get("/api/stayblz-data/results/search?q=Bourbon")).json();
  assert.equal(horse.results[0].match, "horse");
  assert.equal(horse.results[0].horse, "Bourbon Madness");
  const jockey = await (await get("/api/stayblz-data/results/search?q=Fresu")).json();
  assert.equal(jockey.results[0].match, "jockey");
  const trainer = await (await get("/api/stayblz-data/results/search?q=Hennig")).json();
  assert.equal(trainer.results[0].match, "trainer");
  const track = await (await get("/api/stayblz-data/results/search?q=Belmont")).json();
  assert.equal(track.results[0].match, "track");
});

test("a settled past day is not scraped again", async () => {
  await archive.refreshResultsArchive(["2026-12-20"]);
  const first = fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length;
  assert.equal(first, 1);
  await archive.refreshResultsArchive(["2026-12-20"]);
  const second = fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length;
  assert.equal(second, 1);
});

test("the track detail route returns the full chart", async () => {
  await archive.refreshResultsArchive(["2026-12-20"]);
  const res = await get("/api/stayblz-data/results/2026-12-20/belmont-park");
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.races[0].finalTime, "1:48.00");
  assert.equal(body.races[0].wpsPayouts[0].win, "$4.06");
});

test("today's results refresh after one minute, including a track that already has races", async () => {
  archive.setResultsArchiveClock(() => new Date("2026-12-20T18:00:00Z"));
  archive.setResultsArchiveFetch(async (url) => {
    fetched.push(String(url));
    const host = new URL(String(url)).hostname;
    assert.notEqual(host, "equibase.com");
    if (String(url) === "https://turfarchive.com/results/2026-12-20/") return html(TA);
    if (String(url) === "https://entries.horseracingnation.com/entries-results/2026-12-20") return html(HRN_DAY);
    if (String(url) === "https://entries.horseracingnation.com/entries-results/gulfstream-park/2026-12-20") return html(HRN);
    if (String(url) === "https://playmeadowlands.com/race-day-information/results/") return html(MEADOW);
    return html("missing", 404);
  });
  assert.equal(archive.RESULTS_TODAY_REFRESH_MS, 60_000);
  const first = await get("/api/stayblz-data/results?from=2026-12-20&to=2026-12-20");
  assert.equal(first.status, 200);
  const afterFirst = fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length;
  assert.equal(afterFirst, 1);
  await get("/api/stayblz-data/results?from=2026-12-20&to=2026-12-20");
  await get("/api/stayblz-data/results/2026-12-20/belmont-park");
  assert.equal(fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length, 1);
  archive.setResultsArchiveClock(() => new Date("2026-12-20T18:01:00Z"));
  const track = await get("/api/stayblz-data/results/2026-12-20/belmont-park");
  assert.equal(track.status, 200);
  assert.equal(fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length, 2);
  archive.setResultsArchiveClock(() => new Date("2026-12-20T18:02:00Z"));
  const list = await get("/api/stayblz-data/results?from=2026-12-20&to=2026-12-20");
  assert.equal(list.status, 200);
  assert.equal(fetched.filter((url) => url.includes("turfarchive.com/results/2026-12-20")).length, 3);
});
