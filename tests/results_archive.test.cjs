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

test("HRN charts keep track condition, margins, and weights, and do not use morning line as final odds", () => {
  const html = `<h1>Oaklawn Park Entries & Results</h1>
    <a id="race-1">Oaklawn Park Race #1</a>
    <div class="race-distance">6F, Dirt, Fast, Allowance</div>
    <div class="race-with-results">
      <table class="table-entries"><tr>
        <td data-label="Program Number: 4">4</td>
        <td data-label="Post Position">4</td>
        <td data-label="Horse / Sire"><a class="horse-link">Plaza Cue</a><p>Sky Mesa</p></td>
        <td data-label="Trainer / Jockey"><p>Kenneth McPeek</p><p>Emmanuel Esquivel</p></td>
        <td data-label="Owner">Exline-Border Racing</td>
        <td data-label="Weight">122 lb</td>
        <td data-label="Margin">1 1/4 lengths</td>
        <td data-label="Final Odds">5.2</td>
        <td data-label="Morning Line Odds"><p>5/2</p></td>
        <td data-label="Scratched?"></td>
      </tr><tr>
        <td data-label="Program Number: 2">2</td>
        <td data-label="Post Position">2</td>
        <td data-label="Horse / Sire"><h4>Also Eligible</h4><p>Other</p></td>
        <td data-label="Trainer / Jockey"><p>Peter Miller</p><p>Ramon Vazquez</p></td>
        <td data-label="Owner">Hidden Owner</td>
        <td data-label="Weight">118 lbs</td>
        <td data-label="Morning Line Odds"><p>8/1</p></td>
        <td data-label="Scratched?">Scratched</td>
      </tr></table>
      <table class="table-payouts"><tr>
        <td>Plaza Cue (103*)</td><td><img alt="4" /></td><td>$6.20</td><td>$3.20</td><td>$2.60</td>
      </tr></table>
      <div class="race-also-rans">Also rans: Also Eligible</div>
    </div>`;
  const race = parse.parseHrnResults(html, "2026-12-20", "oaklawn-park", "Oaklawn Park")[0];
  assert.equal(race.trackCondition, "Fast");
  assert.equal(race.surface, "dirt");
  assert.equal(race.raceClass, "Allowance");
  const winner = race.finishingOrder[0];
  assert.equal(winner.name, "Plaza Cue");
  assert.equal(winner.odds, "5.2");
  assert.notEqual(winner.odds, "5/2");
  assert.equal(winner.margin, "1 1/4");
  assert.equal(winner.weight, "122 lb");
  assert.equal(winner.owner, "Exline-Border Racing");
  assert.equal(winner.jockey, "Emmanuel Esquivel");
  assert.equal(winner.trainer, "Kenneth McPeek");
  const fourth = race.finishingOrder.find((row) => row.name === "Also Eligible");
  assert.equal(fourth.jockey, "Ramon Vazquez");
  assert.equal(fourth.trainer, "Peter Miller");
  assert.equal(fourth.owner, "Hidden Owner");
  assert.equal(fourth.weight, "118 lb");
  assert.equal(fourth.odds, null);
  const gulfstream = parse.parseHrnResults(HRN, "2026-12-20", "gulfstream-park", "Gulfstream Park")[0];
  assert.equal(gulfstream.finishingOrder[0].odds, null);
});

test("running lines, 4th-place connections, and missing exotic pools survive a Turf Archive plus HRN merge", () => {
  const turf = `<section class="trk-card" id="parx-racing"><span class="trk-title">Parx Racing <span class="trk-code">(PRX)</span></span>
    <details class="rc-acc"><span class="rc-num">R1</span><span class="rc-desc">6f <abbr title="Dirt">D</abbr></span>
    <div class="rc-meta-bar">Claiming · Fast · $20,000</div>
    <table class="rc-tote"><tr>
      <td class="col-fin pos">1</td><td><span class="sc sc-1">1</span><div class="h-name">Alpha</div><div class="h-sub">122 lb · Owner One</div><div class="h-sire">Sire</div></td>
      <td><span class="jt-j"><span class="p-full">Jockey One</span></span><span class="jt-t"><span class="p-full">Trainer One</span></span></td>
      <td class="col-pay pay-w">$4.00</td><td class="col-pay pay-p">$3.00</td><td class="col-pay pay-s">$2.40</td>
    </tr><tr>
      <td class="col-fin pos">2</td><td><span class="sc sc-2">2</span><div class="h-name">Bravo</div><div class="h-sub">118 lb · Owner Two</div></td>
      <td><span class="jt-j"><span class="p-full">Jockey Two</span></span><span class="jt-t"><span class="p-full">Trainer Two</span></span></td>
      <td class="col-pay pay-w"></td><td class="col-pay pay-p">$4.00</td><td class="col-pay pay-s">$3.00</td>
    </tr><tr>
      <td class="col-fin pos">3</td><td><span class="sc sc-3">3</span><div class="h-name">Charlie</div><div class="h-sub">116 lb · Owner Three</div></td>
      <td><span class="jt-j"><span class="p-full">Jockey Three</span></span><span class="jt-t"><span class="p-full">Trainer Three</span></span></td>
      <td class="col-pay pay-w"></td><td class="col-pay pay-p"></td><td class="col-pay pay-s">$3.20</td>
    </tr></table>
    <table class="rc-calls-t"><tr><th>Fin</th><th>Horse</th><th>St</th><th>1/4</th><th>1/2</th><th>Str</th><th>Fin</th><th>Margin</th><th>Odds</th></tr>
      <tr><td>1</td><td>Alpha</td><td>1</td><td>1</td><td>1</td><td>1</td><td>1</td><td>by 2</td><td>1.80*</td></tr>
      <tr><td>2</td><td>Bravo</td><td>2</td><td>2</td><td>2</td><td>2</td><td>2</td><td>2</td><td>4.40</td></tr>
      <tr><td>3</td><td>Charlie</td><td>3</td><td>4</td><td>3</td><td>3</td><td>3</td><td>3</td><td>6.10</td></tr>
      <tr><td>4</td><td>Delta</td><td>4</td><td>3</td><td>4</td><td>4</td><td>4</td><td>5</td><td>9.80</td></tr>
    </table>
    <div class="ex-tile"><div class="ex-top"><span class="ex-name">Exacta <span class="ex-base">$2</span></span><span class="ex-amt">$12.00</span></div><div class="ex-nums">1-2</div></div>
    </details></section>`;
  const chart = parse.parseTurfArchiveDay(turf, "2026-12-21").find((race) => race.raceNumber === 1);
  assert.equal(chart.finishingOrder.length, 4);
  assert.equal(chart.finishingOrder[3].name, "Delta");
  assert.equal(chart.finishingOrder[3].jockey, null);
  assert.deepEqual(chart.finishingOrder[0].pointsOfCall.map((point) => point.call), ["St", "1/4", "1/2", "Str", "Fin"]);
  assert.equal(chart.finishingOrder[0].pointsOfCall[0].position, "1");
  assert.equal(chart.finishingOrder[0].running.length, 5);
  const hrn = {
    ...chart,
    source: "hrn",
    exoticPayouts: [
      { betType: "Superfecta", base: "$2", combo: "1-2-3-4", payout: "$80.00", pool: "$1,000.00" },
      { betType: "Pick 3", base: "$2", combo: "1-2-3", payout: "$40.00", pool: null },
      { betType: "Exacta", base: "$2", combo: "1-2", payout: "$9.00", pool: null },
    ],
    finishingOrder: chart.finishingOrder.map((runner, index) => ({
      ...runner,
      jockey: runner.jockey ?? `Jockey ${index + 1}`,
      trainer: runner.trainer ?? `Trainer ${index + 1}`,
      owner: runner.owner ?? `Owner ${index + 1}`,
      pointsOfCall: null,
      running: null,
    })),
  };
  const merged = parse.mergeCharts(chart, hrn);
  assert.equal(merged.finishingOrder[3].jockey, "Jockey 4");
  assert.equal(merged.finishingOrder[3].trainer, "Trainer 4");
  assert.equal(merged.finishingOrder[3].owner, "Owner 4");
  assert.equal(merged.finishingOrder[0].jockey, "Jockey One");
  assert.equal(merged.finishingOrder[0].owner, "Owner One");
  assert.equal(merged.finishingOrder[0].pointsOfCall[1].call, "1/4");
  assert.equal(merged.finishingOrder[3].pointsOfCall[1].position, "3");
  assert.ok(merged.exoticPayouts.some((row) => row.betType === "Exacta" && row.payout === "$12.00"));
  assert.ok(merged.exoticPayouts.some((row) => row.betType === "Superfecta"));
  assert.ok(merged.exoticPayouts.some((row) => row.betType === "Pick 3"));
  assert.equal(merged.exoticPayouts.filter((row) => parse.exoticKey(row.betType) === "exacta").length, 1);
});

test("a missed daily index falls back to the track page and harness win place show is kept", async () => {
  const index = require("../dist/lib/formFavIndex");
  const wps = index.wpsFromDividends(
    [
      { pool: "Win", combination: [2], dividend: 8.8 },
      { pool: "Place", combination: [2], dividend: 4.4 },
      { pool: "Show", combination: [2], dividend: 3.2 },
      { pool: "Exacta", combination: [2, 4], dividend: 22 },
    ],
    [{ name: "Lazarus Star", number: 2 }],
  );
  assert.deepEqual(wps, [{ program: 2, horse: "Lazarus Star", win: 8.8, place: 4.4, show: 3.2 }]);

  archive.resetResultsArchive();
  archive.setResultsArchiveClock(() => new Date("2026-12-21T18:00:00Z"));
  const trackPage = `<h1>Laurel Park Results</h1><section id="race-1"><span class="rc-num">R1</span><span class="rc-desc">6f <abbr title="Dirt">D</abbr></span>
    <div class="rc-meta-bar">Allowance · Fast · $30,000</div>
    <table class="rc-tote"><tr><td class="col-fin pos">1</td><td><span class="sc sc-1">1</span><div class="h-name">Laurel Winner</div><div class="h-sub">120 lb · Laurel Owner</div></td>
      <td><span class="jt-j"><span class="p-full">Laurel Jockey</span></span><span class="jt-t"><span class="p-full">Laurel Trainer</span></span></td>
      <td class="col-pay pay-w">$5.00</td><td class="col-pay pay-p">$3.00</td><td class="col-pay pay-s">$2.20</td></tr></table>
    </section>`;
  archive.setResultsArchiveFetch(async (url) => {
    fetched.push(String(url));
    if (String(url) === "https://turfarchive.com/results/2026-12-20/") return html("<html><title>Results</title></html>");
    if (String(url) === "https://entries.horseracingnation.com/entries-results/2026-12-20") {
      return html(`<tr><td><a href="/entries-results/laurel-park/2026-12-20">Laurel Park</a></td></tr>`);
    }
    if (String(url) === "https://turfarchive.com/tracks/laurel-park/2026-12-20/") return html(trackPage);
    if (String(url) === "https://playmeadowlands.com/race-day-information/results/") return html(MEADOW);
    return html("missing", 404);
  });
  await archive.refreshResultsArchive(["2026-12-20"]);
  const body = await (await get("/api/stayblz-data/results/2026-12-20/laurel-park")).json();
  assert.equal(body.races[0].finishingOrder[0].name, "Laurel Winner");
  assert.equal(body.races[0].finishingOrder[0].jockey, "Laurel Jockey");
  assert.equal(body.races[0].trackCondition, "Fast");
  assert.ok(fetched.some((u) => { const p = new URL(u); return p.hostname === "turfarchive.com" && p.pathname === "/tracks/laurel-park/2026-12-20/"; }));
});
