// Horse-page career history, sex, and in-app charts behind FEATURE_HORSE_PAGE_HISTORY_1223.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { formfavShareId } = require("../dist/lib/horseShare");
const { setFormFavFetch, clearFormFavReadCache } = require("../dist/lib/formFav");
const { clearHorsePageChartCache } = require("../dist/lib/horsePageChart");
const { setSportingLifeFetch } = require("../dist/lib/sportingLifeHistory");
const features = require("../dist/lib/features");
const { trackTimezone } = require("../dist/lib/trackTimezone");

let database, db, server, origin;
const formFavCalls = [];

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  await seedHorse();
});

after(async () => {
  setFormFavFetch(null);
  setSportingLifeFetch(null);
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  delete process.env.FORMFAV_API_KEY;
  delete process.env.SPORTING_LIFE_REFRESH_TIMEOUT_MS;
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function seedHorse() {
  const horse = (await db.query("insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|page horse', 'gallops', 'Page Horse', '2026-12-18') returning id")).rows[0];
  const jockey = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('jockey', 'page rider', 'Page Rider', '2026-12-18') returning id")).rows[0];
  const trainer = (await db.query("insert into formfav_people (kind, person_key, name, last_date) values ('trainer', 'page trainer', 'Page Trainer', '2026-12-18') returning id")).rows[0];
  const recent = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size, purse_amount) values ('2026-12-18', 'gallops', 'oaklawn-park', 'Oaklawn Park', 'us', 10, 'Claiming', 'Claiming', '1200m', 12, 30000) returning id",
  )).rows[0];
  const olderWindow = (await db.query(
    "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size) values ('2026-12-04', 'gallops', 'oaklawn-park', 'Oaklawn Park', 'us', 8, 'Allowance', 'Allowance', '1400m', 9) returning id",
  )).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position, jockey_id, trainer_id) values ($1, $2, 3, $3, $4), ($5, $2, 2, $3, $4)", [
    recent.id, horse.id, jockey.id, trainer.id, olderWindow.id,
  ]);
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, field_size, jockey, trainer, odds, winner_time, chart_url)
     values
     ('gallops|page horse', 'Page Horse', 'sporting_life', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming', 3, 12, 'Page Rider', 'Page Trainer', '13/2', '1m 9.41s', 'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/1/race-10'),
     ('gallops|page horse', 'Page Horse', 'sporting_life', '2026-12-04', 'Oaklawn Park', 'oaklawn-park', 8, 'Allowance', 2, 9, 'Page Rider', 'Page Trainer', '5/1', '1m 22s', 'https://www.sportinglife.com/racing/results/2026-12-04/oaklawn-park/1/race-8'),
     ('gallops|page horse', 'Page Horse', 'sporting_life', '2025-06-28', 'Churchill Downs', 'churchill-downs', 4, 'Maiden', 1, 8, 'Page Rider', 'Page Trainer', '8/5', '1m 10s', 'https://www.sportinglife.com/racing/results/2025-06-28/churchill-downs/1/race-4'),
     ('gallops|page horse', 'Page Horse', 'sporting_life', '2024-05-04', 'Churchill Downs', 'churchill-downs', 6, 'Allowance', 4, 10, 'Page Rider', 'Page Trainer', '9/2', '1m 11s', 'https://www.sportinglife.com/racing/results/2024-05-04/churchill-downs/1/race-6')`,
  );
  await db.query(
    `insert into formfav_horse_profiles (horse_key, code, horse_name, sex, sire, dam)
     values ('gallops|page horse', 'gallops', 'Page Horse', 'Gelding', 'Sire Horse', 'Dam Horse')`,
  );
  await db.query(
    `insert into results_archive_races (race_date, track_slug, track_name, country, code, race_number, distance, surface, track_condition, race_class, purse, fractional_splits, final_time, starters, finishing_order, source, search_text)
     values (
       '2026-12-18', 'oaklawn-park', 'Oaklawn Park', 'us', 'gallops', 10, '6 furlongs', 'Dirt', 'Fast', 'Claiming', '$30,000',
       '["22.10","45.20","1:09.41"]'::jsonb, '1:09.41', 12,
       '[{"finish":1,"name":"Winner Horse","jockey":"Win Rider","trainer":"Win Trainer","margin":null,"odds":"2/1"},{"finish":3,"name":"Page Horse","jockey":"Page Rider","trainer":"Page Trainer","margin":"1.5","odds":"13/2"}]'::jsonb,
       'turfarchive', 'oaklawn page horse'
     )`,
  );
}

function mockFormFav() {
  formFavCalls.length = 0;
  process.env.FORMFAV_API_KEY = "test-formfav-key";
  setFormFavFetch(async (url) => {
    const address = String(url);
    formFavCalls.push(address.replace(/([?&]api[_-]?key=)[^&]+/gi, "$1[redacted]"));
    if (address.includes("/stats/runner/search")) {
      return new Response(JSON.stringify({
        query: "Page Horse",
        results: [{ runnerId: 4242, name: "Page Horse", raceType: "R", country: "USA", totalStarts: 6, lastRaceDate: "2026-12-18", sire: "Sire Horse", dam: "Dam Horse" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/stats/runner/4242")) {
      return new Response(JSON.stringify({
        runner: { runnerId: 4242, name: "Page Horse", raceType: "R", country: "USA", sex: "Gelding", sire: "Sire Horse", dam: "Dam Horse", age: 6 },
        career: { totalStarts: 6, wins: 1, seconds: 2, thirds: 1, winRate: 0.16, placeRate: 0.5 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/results")) {
      return new Response(JSON.stringify({
        date: "2026-12-18",
        track: "Oaklawn Park",
        raceNumber: 10,
        raceClass: "Claiming",
        distance: "1200m",
        condition: "Fast",
        prizeMoney: "$30,000",
        numberOfRunners: 12,
        resultStatus: "final",
        placings: [
          { number: 4, name: "Winner Horse", jockey: "Win Rider", trainer: "Win Trainer", barrier: 2, position: 1, margin: null, startingPrice: 3, scratched: false },
          { number: 6, name: "Page Horse", jockey: "Page Rider", trainer: "Page Trainer", barrier: 6, position: 3, margin: "1.5", startingPrice: 7.5, scratched: false },
        ],
        sectionals: { officialTime: "1:09.41", fractions: ["22.10", "45.20"] },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/form") && !address.includes("/meetings")) {
      return new Response(JSON.stringify({
        date: "2026-12-18",
        track: "Oaklawn Park",
        raceNumber: 10,
        raceClass: "Claiming",
        distance: "1200m",
        condition: "Fast",
        prizeMoney: "$30,000",
        numberOfRunners: 12,
        runners: [
          { number: 4, name: "Winner Horse", jockey: "Win Rider", trainer: "Win Trainer", weight: 122, barrier: 2, sex: "Colt" },
          { number: 6, name: "Page Horse", jockey: "Page Rider", trainer: "Page Trainer", weight: 122, barrier: 6, sex: "Gelding" },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/predictions")) {
      return new Response(JSON.stringify({ predictions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });
}

test("track timezone folding stays linear on a long hyphen run", () => {
  assert.equal(trackTimezone("Oaklawn Park"), "America/Chicago");
  assert.equal(trackTimezone("-".repeat(5000) + "oaklawn" + "-".repeat(5000)), "America/Chicago");
});

test("the horse-page flag stays off unless FEATURE_HORSE_PAGE_HISTORY_1223 is exactly on", async () => {
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  assert.equal(features.horsePageHistory1223On(), false);
  assert.equal(features.featureFlags().horsePageHistory1223, false);
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "ON";
  assert.equal(features.horsePageHistory1223On(), false);
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  assert.equal(features.horsePageHistory1223On(), true);
  const flags = await (await fetch(origin + "/api/features")).json();
  assert.equal(flags.horsePageHistory1223, true);
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
});

test("flag off keeps the current history shape and hides the chart route", async () => {
  delete process.env.FEATURE_HORSE_PAGE_HISTORY_1223;
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Page%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.races.length, 4);
  assert.equal("sex" in history.data, false);
  assert.equal("chart" in history.data.races[0], false);
  const chart = await call("/api/public/racing-horses/history/chart?code=gallops&name=Page%20Horse&date=2026-12-18&track=Oaklawn%20Park&race=10");
  assert.equal(chart.status, 404);
  const id = formfavShareId({ code: "gallops", name: "Page Horse", starts: 2, wins: 0, places: 1, log: 2 });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.starts, 2);
  assert.equal(share.data.statsWindow, "30-day");
});

test("flag on returns career races, sex, FormFav totals, and an in-app chart", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  mockFormFav();
  clearFormFavReadCache();
  clearHorsePageChartCache();
  const history = await call("/api/public/racing-horses/history?code=gallops&name=Page%20Horse");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.races.length, 4);
  assert.equal(history.data.sex, "gelding");
  assert.equal(history.data.formfavCareer.starts, 6);
  assert.equal(history.data.careerStats.starts, history.data.races.filter((row) => row.status === "finished").length);
  assert.equal(history.data.races[0].chart.horseName, "Page Horse");
  assert.match(history.data.races[0].chartPath, /\/api\/public\/racing-horses\/history\/chart/);
  const chart = await call("/api/public/racing-horses/history/chart?code=gallops&name=Page%20Horse&date=2026-12-18&track=Oaklawn%20Park&race=10");
  assert.equal(chart.status, 200, JSON.stringify(chart.data));
  assert.equal(chart.data.finishPosition, 3);
  assert.equal(chart.data.fieldSize, 12);
  assert.equal(chart.data.finishOrder.length >= 2, true);
  assert.equal(chart.data.horse.name, "Page Horse");
  assert.equal(chart.data.horse.margin, "1.5");
  assert.equal(chart.data.fractions.includes("22.10") || chart.data.finalTime === "1:09.41" || chart.data.winnerTime === "1m 9.41s", true);
  const firstCalls = formFavCalls.length;
  const again = await call("/api/public/racing-horses/history/chart?code=gallops&name=Page%20Horse&date=2026-12-18&track=Oaklawn%20Park&race=10");
  assert.equal(again.status, 200);
  assert.equal(formFavCalls.length, firstCalls);
  const id = formfavShareId({ code: "gallops", name: "Page Horse", starts: 2, wins: 0, places: 1, log: 2 });
  const share = await call("/api/public/horses/" + encodeURIComponent(id) + "/share");
  assert.equal(share.status, 200, JSON.stringify(share.data));
  assert.equal(share.data.sex, "gelding");
  assert.equal(share.data.starts, history.data.careerStats.starts);
  assert.equal(share.data.statsWindow, "career");
  assert.equal(share.data.careerStats.starts, history.data.careerStats.starts);
  assert.equal(JSON.stringify(history.data).includes("test-formfav-key"), false);
  assert.equal(JSON.stringify(chart.data).includes("test-formfav-key"), false);
});

test("chart cache keeps race data and fills each horse's own name and place", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  delete process.env.FORMFAV_API_KEY;
  setFormFavFetch(null);
  clearFormFavReadCache();
  clearHorsePageChartCache();

  const horses = [
    { name: "Chiringo", key: "gallops|chiringo", finish: 3, jockey: "Amir Mendoza", trainer: "Genaro Garcia" },
    { name: "Here Comes Braylon", key: "gallops|here comes braylon", finish: 1, jockey: "Rafael Bejarano", trainer: "Chris Hartman" },
    { name: "Tessuto", key: "gallops|tessuto", finish: 2, jockey: "Ramon A Vazquez", trainer: "Peter Miller" },
  ];
  for (const horse of horses) {
    await db.query(
      `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, field_size, jockey, trainer, odds, winner_time, chart_url)
       values ($1, $2, 'sporting_life', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming', $3, 12, $4, $5, '5/1', '1m 9.41s', 'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/1/race-10')`,
      [horse.key, horse.name, horse.finish, horse.jockey, horse.trainer],
    );
  }
  await db.query(
    `update results_archive_races
     set finishing_order = '[{"finish":1,"name":"Here Comes Braylon","jockey":"Rafael Bejarano","trainer":"Chris Hartman","margin":"by 2 3/4","odds":"5/2"},{"finish":2,"name":"Tessuto","jockey":"Ramon A Vazquez","trainer":"Peter Miller","margin":"2 3/4","odds":"6/5"},{"finish":3,"name":"Chiringo","jockey":"Amir Mendoza","trainer":"Genaro Garcia","margin":"4","odds":"13/2"}]'::jsonb,
         fractional_splits = '["22.19","45.70","57.52"]'::jsonb,
         final_time = '1:09.41',
         starters = 12,
         search_text = 'oaklawn race 10'
     where race_date = '2026-12-18' and track_slug = 'oaklawn-park' and code = 'gallops' and race_number = 10`,
  );
  await db.query(
    `insert into horse_race_charts (code, race_date, track_norm, race_number, track_name, payload, source)
     values (
       'gallops', '2026-12-18', 'oaklawn-park', 10, 'Oaklawn Park',
       '{"date":"2026-12-18","track":"Oaklawn Park","raceNumber":10,"code":"gallops","horseName":"Chiringo","finishPosition":3,"fieldSize":12,"distance":"6f","surface":"dirt","condition":"Fast","raceClass":"CLAIMING","purse":"30000","finalTime":"1:09.41","winnerTime":"1m 9.41s","fractions":[":22.19",":45.70",":57.52"],"finishOrder":[{"finish":1,"name":"Here Comes Braylon","post":7,"program":"7","margin":"by 2 3/4","odds":"2.70","jockey":"Rafael Bejarano","trainer":"Chris Hartman","weight":"122 lb","time":null},{"finish":2,"name":"Tessuto","post":1,"program":"1","margin":"2 3/4","odds":"1.20","jockey":"Ramon A Vazquez","trainer":"Peter Miller","weight":"122 lb","time":null},{"finish":3,"name":"Chiringo","post":6,"program":"6","margin":"4","odds":"5.10","jockey":"Amir Mendoza","trainer":"Genaro Garcia","weight":"122 lb","time":null}],"horse":{"finish":3,"name":"Chiringo","post":6,"program":"6","margin":"4","odds":"5.10","jockey":"Amir Mendoza","trainer":"Genaro Garcia","weight":"122 lb","time":null},"source":"turfarchive","chartUrl":null}'::jsonb,
       'turfarchive'
     )
     on conflict (code, race_date, track_norm, race_number) do update set payload = excluded.payload, source = excluded.source`,
  );

  const expected = [
    { name: "Chiringo", finish: 3 },
    { name: "Here Comes Braylon", finish: 1 },
    { name: "Tessuto", finish: 2 },
  ];
  for (const horse of expected) {
    const chart = await call(
      "/api/public/racing-horses/history/chart?code=gallops&name=" +
        encodeURIComponent(horse.name) +
        "&date=2026-12-18&track=Oaklawn%20Park&race=10",
    );
    assert.equal(chart.status, 200, JSON.stringify(chart.data));
    assert.equal(chart.data.horseName, horse.name);
    assert.equal(chart.data.finishPosition, horse.finish);
    assert.equal(chart.data.horse.name, horse.name);
    assert.equal(chart.data.horse.finish, horse.finish);
    assert.equal(chart.data.finishOrder.length, 3);
  }
});

test("historyRefreshing flips to false after enrichment finishes or times out", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, field_size, jockey, trainer, chart_url, source_url)
     values ('gallops|refresh horse', 'Refresh Horse', 'sporting_life', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming', 3, 12, 'Page Rider', 'Page Trainer',
     'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/1/race-10',
     'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/1/race-10')`,
  );
  await db.query(
    `insert into horse_career_sync_state (horse_key, source, status, last_synced_at)
     values ('gallops|refresh horse', 'sporting_life', 'ok', now())`,
  );
  setSportingLifeFetch(async () => new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }));
  const first = await call("/api/public/racing-horses/history?code=gallops&name=Refresh%20Horse");
  assert.equal(first.status, 200, JSON.stringify(first.data));
  let settled = first;
  for (let i = 0; i < 20 && settled.data.historyRefreshing; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    settled = await call("/api/public/racing-horses/history?code=gallops&name=Refresh%20Horse");
  }
  assert.equal(settled.data.historyRefreshing, false);

  setSportingLifeFetch(() => new Promise(() => {}));
  process.env.SPORTING_LIFE_REFRESH_TIMEOUT_MS = "150";
  await db.query("update horse_career_starts set winner_time = null, surface = null where horse_key = 'gallops|refresh horse'");
  setSportingLifeFetch(null);
  setSportingLifeFetch(() => new Promise(() => {}));
  const hanging = await call("/api/public/racing-horses/history?code=gallops&name=Refresh%20Horse");
  assert.equal(hanging.status, 200, JSON.stringify(hanging.data));
  await new Promise((resolve) => setTimeout(resolve, 250));
  const afterTimeout = await call("/api/public/racing-horses/history?code=gallops&name=Refresh%20Horse");
  assert.equal(afterTimeout.status, 200, JSON.stringify(afterTimeout.data));
  assert.equal(afterTimeout.data.historyRefreshing, false);
  setSportingLifeFetch(null);
  delete process.env.SPORTING_LIFE_REFRESH_TIMEOUT_MS;
});

test("chart route returns the full FormFav field for race 0 and otherwise chart unavailable", async () => {
  process.env.FEATURE_HORSE_PAGE_HISTORY_1223 = "on";
  clearHorsePageChartCache();
  clearFormFavReadCache();
  await db.query(
    `insert into horse_career_starts (horse_key, horse_name, source, race_date, track_name, track_norm, race_number, race_type, finish_position, field_size, jockey)
     values
     ('gallops|bacchilide', 'Bacchilide', 'sporting_life', '2026-11-25', 'Deauville', 'deauville', 4, 'Flat', 14, 16, 'Xavier Bergeron'),
     ('gallops|an lachin beag', 'An Lachin Beag', 'sporting_life', '2026-10-05', 'Fairyhouse', 'fairyhouse', 1, 'Hurdle', 7, 10, 'Conor Smithers')`,
  );

  process.env.FORMFAV_API_KEY = "test-formfav-key";
  setFormFavFetch(async (url) => {
    const address = String(url);
    if (address.includes("/form/meetings") && address.includes("2026-11-25")) {
      return new Response(JSON.stringify({
        date: "2026-11-25",
        raceType: "gallops",
        meetings: [{ track: "Deauville", slug: "deauville", country: "fr", races: [{ raceNumber: 4, raceName: "Prix", numberOfRunners: 3 }] }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (address.includes("/form/meetings")) {
      return new Response(JSON.stringify({ date: "2026-10-05", raceType: "gallops", meetings: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if ((address.includes("/results") || address.includes("/form")) && address.includes("deauville") && address.includes("race=4")) {
      if (address.includes("/results")) {
        return new Response(JSON.stringify({
          date: "2026-11-25",
          track: "Deauville",
          raceNumber: 4,
          numberOfRunners: 3,
          placings: [
            { name: "Winner Gal", position: 1, startingPrice: 2.5 },
            { name: "Place Gal", position: 2, startingPrice: 4 },
            { name: "Bacchilide", position: 14, startingPrice: 12 },
          ],
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({
        date: "2026-11-25",
        track: "Deauville",
        raceNumber: 4,
        numberOfRunners: 3,
        runners: [
          { name: "Winner Gal", barrier: 1 },
          { name: "Place Gal", barrier: 2 },
          { name: "Bacchilide", barrier: 3 },
        ],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });

  const full = await call("/api/public/racing-horses/history/chart?code=gallops&name=Bacchilide&date=2026-11-25&track=Deauville&race=0");
  assert.equal(full.status, 200, JSON.stringify(full.data));
  assert.equal(full.data.horseName, "Bacchilide");
  assert.equal(full.data.raceNumber, 4);
  assert.equal(full.data.finishOrder.length, 3);
  assert.equal(full.data.finishOrder[2].name, "Bacchilide");

  const missing = await call("/api/public/racing-horses/history/chart?code=gallops&name=An%20Lachin%20Beag&date=2026-10-05&track=Fairyhouse&race=0");
  assert.equal(missing.status, 404, JSON.stringify(missing.data));
  assert.equal(missing.data.error, "Chart unavailable.");
  assert.equal(missing.data.code, "chart_unavailable");
  setFormFavFetch(null);
  delete process.env.FORMFAV_API_KEY;
});
