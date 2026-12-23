// Horse-page upcoming cards, free career lookup, FormFav suffix matching, and share load reuse.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { setFormFavFetch, clearFormFavReadCache } = require("../dist/lib/formFav");
const {
  lookupSportingLifeHorse,
  setSportingLifeFetch,
  sportingLifeHorseSearchUrl,
  sportingLifeProfileUrl,
  verifiedNameSearchMatch,
} = require("../dist/lib/sportingLifeHistory");
const {
  resetPublicHorseHistoryLoads,
  publicHorseHistoryLoadCount,
} = require("../dist/lib/publicHorseHistory");
const { resetHorsePageDetailLoads, horsePageDetailLoadCount } = require("../dist/lib/horsePageDetail");

let database, db, server, origin;

function nyDaysFromToday(days) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const [year, month, day] = today.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function profileHtml({ id, name, sire, dam, trainer, foaled, sex, starts = [] }) {
  const previous = starts.map((start, index) => ({
    race_id: 900000 + index,
    date: start.date,
    course_name: start.track,
    distance: start.distance ?? null,
    weight: start.weight ?? null,
    position: start.finish ?? null,
    runner_count: start.fieldSize ?? null,
    race_name: `Race ${start.raceNumber} - ${start.raceType ?? "Allowance"}`,
    going: start.condition ?? null,
    odds: start.odds ?? null,
    trainer_name: trainer,
    horse_id: id,
    horse_name: name,
    jockey_name: start.jockey ?? null,
  }));
  const payload = {
    props: {
      pageProps: {
        profile: {
          horse_reference: { id },
          name,
          foaled,
          sex: { type: sex },
          trainer: { name: trainer },
          sire: { name: sire },
          dam: { name: dam },
          previous_results: previous,
        },
      },
    },
  };
  return `<!DOCTYPE html><html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  setFormFavFetch(null);
  setSportingLifeFetch(null);
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  delete process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223;
  delete process.env.FORMFAV_API_KEY;
  delete process.env.SPORTING_LIFE_NAME_LOOKUP_TIMEOUT_MS;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("entries-ahead history keeps published race and runner fields for any horse", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  const raceDate = nyDaysFromToday(3);
  await db.query(
    `insert into entries_ahead_cards (race_date, code, track_slug, country, track_name, races)
     values
     ($1, 'gallops', 'oaklawn-park', 'us', 'Oaklawn Park', $2::jsonb),
     ($1, 'harness', 'meadowlands', 'us', 'Meadowlands', $3::jsonb),
     ($1, 'gallops', 'curragh', 'us', 'Curragh', $4::jsonb)`,
    [
      raceDate,
      JSON.stringify([{
        number: 7,
        distance: "6 furlongs",
        surface: "Dirt",
        raceClass: "Maiden Claiming",
        conditions: "Fast",
        startTime: "2026-12-26T21:34:00.000Z",
        runnerCount: 9,
        purse: 42000,
        claimingPrice: 30000,
        runners: [{
          number: 4,
          name: "Classic Legacy (KY)",
          trainer: "Card Trainer",
          jockey: "Card Rider",
          barrier: 4,
          morningLine: "5/1",
          weight: "118",
          claimingPrice: 30000,
          sire: "Card Sire",
          dam: "Card Dam",
          sex: "colt",
          age: 3,
        }],
      }]),
      JSON.stringify([{
        number: 3,
        distance: "1 mile",
        surface: "Std",
        raceClass: "Open Pace",
        conditions: null,
        startTime: "2026-12-26T00:15:00.000Z",
        runnerCount: 8,
        purse: 18000,
        claimingPrice: null,
        runners: [{
          number: 2,
          name: "Pace Marker",
          trainer: "Harness Trainer",
          jockey: "Harness Driver",
          barrier: 2,
          morningLine: "3/1",
          weight: null,
        }],
      }]),
      JSON.stringify([{
        number: 5,
        distance: "1 mile",
        surface: "Turf",
        raceClass: "Handicap",
        conditions: "Good",
        runnerCount: 12,
        purse: null,
        claimingPrice: null,
        runners: [{
          number: 6,
          name: "Harbour Light (IRE)",
          trainer: "Irish Trainer",
          jockey: null,
          barrier: 6,
          morningLine: null,
          weight: "126",
        }],
      }]),
    ],
  );

  const classic = await call("/api/public/racing-horses/history?code=gallops&name=" + encodeURIComponent("Classic Legacy"));
  assert.equal(classic.status, 200, JSON.stringify(classic.data));
  const entered = classic.data.races.find((race) => race.status === "entered" && race.track === "Oaklawn Park");
  assert.ok(entered, JSON.stringify(classic.data.races));
  assert.equal(entered.distance, "6 furlongs");
  assert.equal(entered.surface, "Dirt");
  assert.equal(entered.raceClass, "Maiden Claiming");
  assert.equal(entered.purse, 42000);
  assert.equal(entered.claimingPrice, 30000);
  assert.equal(entered.fieldSize, 9);
  assert.equal(entered.jockey, "Card Rider");
  assert.equal(entered.odds, "5/1");
  assert.equal(entered.weight, "118");
  assert.equal(entered.raceType, "Maiden Claiming");
  assert.equal(entered.condition, "Fast");
  assert.equal(entered.postTime, "2026-12-26T21:34:00.000Z");
  assert.equal(entered.chart.distance, "6 furlongs");
  assert.equal(entered.chart.horse.jockey, "Card Rider");
  assert.equal(entered.chart.horse.odds, "5/1");
  assert.equal(entered.chart.horse.weight, "118");
  assert.equal(entered.chart.finishOrder[0].name, "Classic Legacy");

  const harness = await call("/api/public/racing-horses/history?code=harness&name=Pace%20Marker");
  assert.equal(harness.status, 200, JSON.stringify(harness.data));
  const pace = harness.data.races.find((race) => race.status === "entered");
  assert.equal(pace.distance, "1 mile");
  assert.equal(pace.surface, "Std");
  assert.equal(pace.raceClass, "Open Pace");
  assert.equal(pace.purse, 18000);
  assert.equal(pace.jockey, "Harness Driver");
  assert.equal(pace.odds, "3/1");
  assert.equal(pace.claimingPrice, null);
  assert.equal(pace.weight, null);
  assert.equal(pace.condition, null);

  const irish = await call("/api/public/racing-horses/history?code=gallops&name=" + encodeURIComponent("Harbour Light"));
  assert.equal(irish.status, 200, JSON.stringify(irish.data));
  const abroad = irish.data.races.find((race) => race.status === "entered");
  assert.equal(abroad.distance, "1 mile");
  assert.equal(abroad.surface, "Turf");
  assert.equal(abroad.jockey, null);
  assert.equal(abroad.odds, null);
  assert.equal(abroad.purse, null);
  assert.equal(abroad.claimingPrice, null);
  assert.equal(abroad.weight, "126");
});

test("free Sporting Life name lookup rejects a namesake and times out safely", async () => {
  const verified = profileHtml({
    id: 501,
    name: "Classic Legacy",
    sire: "Verified Sire",
    dam: "Verified Dam",
    trainer: "Verified Trainer",
    foaled: "2023-03-01",
    sex: "c",
    starts: [{ date: "2026-11-02", track: "Churchill Downs", raceNumber: 4, raceType: "Maiden", finish: 2, fieldSize: 8, jockey: "Verified Rider" }],
  });
  const namesake = profileHtml({
    id: 502,
    name: "Classic Legacy",
    sire: "Other Sire",
    dam: "Other Dam",
    trainer: "Other Trainer",
    foaled: "2016-02-05",
    sex: "h",
    starts: [{ date: "2022-05-01", track: "Gulfstream Park", raceNumber: 1, raceType: "Claiming", finish: 5, fieldSize: 10 }],
  });
  const irish = profileHtml({
    id: 777,
    name: "Harbour Light (IRE)",
    sire: "Irish Sire",
    dam: "Irish Dam",
    trainer: "Irish Trainer",
    foaled: "2021-04-12",
    sex: "g",
    starts: [{ date: "2026-10-05", track: "Curragh", raceNumber: 2, raceType: "Handicap", finish: 1, fieldSize: 11 }],
  });
  setSportingLifeFetch(async (url) => {
    const address = String(url);
    if (address === sportingLifeHorseSearchUrl("Classic Legacy")) {
      return new Response(JSON.stringify([
        { horse_reference: { id: 502 }, name: "Classic Legacy", foaled: "2016-02-05", sex: { type: "h" } },
        { horse_reference: { id: 501 }, name: "Classic Legacy", foaled: "2023-03-01", sex: { type: "c" } },
      ]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address === sportingLifeHorseSearchUrl("Harbour Light")) {
      return new Response(JSON.stringify([
        { horse_reference: { id: 777 }, name: "Harbour Light (IRE)", foaled: "2021-04-12", sex: { type: "g" } },
      ]), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address === sportingLifeProfileUrl(501)) return new Response(verified, { status: 200, headers: { "Content-Type": "text/html" } });
    if (address === sportingLifeProfileUrl(502)) return new Response(namesake, { status: 200, headers: { "Content-Type": "text/html" } });
    if (address === sportingLifeProfileUrl(777)) return new Response(irish, { status: 200, headers: { "Content-Type": "text/html" } });
    return new Response("missing", { status: 404 });
  });
  try {
    const found = await lookupSportingLifeHorse({
      name: "Classic Legacy (KY)",
      trainer: "Verified Trainer",
      sire: "Verified Sire",
      dam: "Verified Dam",
      sex: "colt",
      foalYear: 2023,
    });
    assert.equal(found.sourceHorseId, "501");
    assert.equal(found.sire, "Verified Sire");
    assert.equal(found.starts.length, 1);

    const rejected = await lookupSportingLifeHorse({
      name: "Classic Legacy",
      trainer: "Verified Trainer",
      sire: "Verified Sire",
      dam: "Wrong Dam",
      sex: "colt",
      foalYear: 2023,
    });
    assert.equal(rejected, null);

    const irishFound = await lookupSportingLifeHorse({
      name: "Harbour Light",
      trainer: "Irish Trainer",
      sire: "Irish Sire",
      dam: "Irish Dam",
      sex: "gelding",
      foalYear: 2021,
    });
    assert.equal(irishFound.sourceHorseId, "777");

    assert.equal(verifiedNameSearchMatch(
      { sourceHorseId: "502", name: "Classic Legacy", trainer: "Other Trainer", sire: "Other Sire", dam: "Other Dam", sex: "h", foalYear: 2016 },
      { name: "Classic Legacy", trainer: "Verified Trainer", sire: "Verified Sire", dam: "Verified Dam", sex: "colt", foalYear: 2023 },
    ), false);

    process.env.SPORTING_LIFE_NAME_LOOKUP_TIMEOUT_MS = "80";
    setSportingLifeFetch(() => new Promise(() => {}));
    const started = Date.now();
    const timedOut = await lookupSportingLifeHorse({
      name: "Classic Legacy",
      trainer: "Verified Trainer",
      sire: "Verified Sire",
      dam: "Verified Dam",
    });
    assert.equal(timedOut, null);
    assert.equal(Date.now() - started < 1500, true);
  } finally {
    setSportingLifeFetch(null);
    delete process.env.SPORTING_LIFE_NAME_LOOKUP_TIMEOUT_MS;
  }
});

test("FormFav detail lookup matches bare and suffix names", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  clearFormFavReadCache();
  const seen = [];
  setFormFavFetch(async (url) => {
    const address = String(url);
    seen.push(address);
    if (address.includes("/stats/runner/search")) {
      const q = new URL(address).searchParams.get("q") || "";
      if (/classic legacy/i.test(q) || /harbour light/i.test(q) || /pace marker/i.test(q)) {
        const harness = /pace marker/i.test(q);
        const irish = /harbour light/i.test(q);
        return new Response(JSON.stringify({
          query: q,
          results: [{
            runnerId: harness ? 33 : irish ? 44 : 22,
            name: harness ? "Pace Marker" : irish ? "Harbour Light (IRE)" : "Classic Legacy (KY)",
            raceType: harness ? "H" : "R",
            country: "USA",
            totalStarts: harness ? 11 : irish ? 7 : 4,
            sire: harness ? "Harness Sire" : irish ? "Irish Sire" : "Card Sire",
            dam: harness ? "Harness Dam" : irish ? "Irish Dam" : "Card Dam",
          }],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ query: q, results: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/22")) {
      return new Response(JSON.stringify({
        runner: { runnerId: 22, name: "Classic Legacy (KY)", raceType: "R", country: "USA", sex: "Colt", sire: "Card Sire", dam: "Card Dam", age: 3 },
        career: { totalStarts: 4, wins: 1, seconds: 1, thirds: 0 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/33")) {
      return new Response(JSON.stringify({
        runner: { runnerId: 33, name: "Pace Marker", raceType: "H", country: "USA", sex: "Gelding", sire: "Harness Sire", dam: "Harness Dam", age: 5 },
        career: { totalStarts: 11, wins: 2, seconds: 2, thirds: 1 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/44")) {
      return new Response(JSON.stringify({
        runner: { runnerId: 44, name: "Harbour Light (IRE)", raceType: "R", country: "USA", sex: "Gelding", sire: "Irish Sire", dam: "Irish Dam", age: 5 },
        career: { totalStarts: 7, wins: 2, seconds: 1, thirds: 1 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });
  try {
    const bare = await call("/api/public/racing-horses/history?code=gallops&name=" + encodeURIComponent("Classic Legacy"));
    assert.equal(bare.status, 200, JSON.stringify(bare.data));
    assert.equal(bare.data.sex, "colt");
    assert.equal(bare.data.formfavCareer.starts, 4);
    assert.equal(bare.data.formfavCareer.foalYear, new Date().getUTCFullYear() - 3);

    const suffixed = await call("/api/public/racing-horses/history?code=gallops&name=" + encodeURIComponent("Classic Legacy (KY)"));
    assert.equal(suffixed.status, 200, JSON.stringify(suffixed.data));
    assert.equal(suffixed.data.sex, "colt");
    assert.equal(suffixed.data.formfavCareer.starts, 4);

    const irish = await call("/api/public/racing-horses/history?code=gallops&name=" + encodeURIComponent("Harbour Light (IRE)"));
    assert.equal(irish.status, 200, JSON.stringify(irish.data));
    assert.equal(irish.data.sex, "gelding");
    assert.equal(irish.data.formfavCareer.starts, 7);

    const harness = await call("/api/public/racing-horses/history?code=harness&name=Pace%20Marker");
    assert.equal(harness.status, 200, JSON.stringify(harness.data));
    assert.equal(harness.data.sex, "gelding");
    assert.equal(harness.data.formfavCareer.starts, 11);
    assert.equal(seen.some((url) => url.includes("/stats/runner/search")), true);
  } finally {
    setFormFavFetch(null);
    delete process.env.FORMFAV_API_KEY;
    clearFormFavReadCache();
  }
});

test("share loads history and FormFav detail once per request", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  process.env.FEATURE_SEARCH_UPCOMING_ENTRIES_1223 = "on";
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  clearFormFavReadCache();
  setFormFavFetch(async (url) => {
    const address = String(url);
    if (address.includes("/stats/runner/search")) {
      return new Response(JSON.stringify({
        query: "Classic Legacy",
        results: [{ runnerId: 22, name: "Classic Legacy (KY)", raceType: "R", country: "USA", totalStarts: 4, sire: "Card Sire", dam: "Card Dam" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/22")) {
      return new Response(JSON.stringify({
        runner: { runnerId: 22, name: "Classic Legacy (KY)", raceType: "R", country: "USA", sex: "Colt", age: 3 },
        career: { totalStarts: 4, wins: 1, seconds: 1, thirds: 0 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });
  try {
    const id = formfavShareId({ code: "gallops", name: "Classic Legacy" });
    resetPublicHorseHistoryLoads();
    resetHorsePageDetailLoads();
    const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
    assert.equal(share.status, 200, JSON.stringify(share.data));
    assert.equal(publicHorseHistoryLoadCount(), 1);
    assert.equal(horsePageDetailLoadCount(), 1);
    assert.equal(share.data.sex, "colt");

    resetPublicHorseHistoryLoads();
    resetHorsePageDetailLoads();
    const named = await call("/api/public/racing-horses/share?code=gallops&name=" + encodeURIComponent("Classic Legacy"));
    assert.equal(named.status, 200, JSON.stringify(named.data));
    assert.equal(publicHorseHistoryLoadCount(), 1);
    assert.equal(horsePageDetailLoadCount(), 1);
  } finally {
    setFormFavFetch(null);
    delete process.env.FORMFAV_API_KEY;
    clearFormFavReadCache();
  }
});
