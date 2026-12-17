// Permanent FormFav snapshots and catalog (migration 202612270001). A repeated body is one row with a
// higher fetch count. A changed body is kept beside it. Cards, entries, payouts, predictions, bias and
// workouts are upserted. A missing function does not fail the FormFav read. The daily capture asks for
// today's form, predictions, track bias and results.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_ARCHIVE = "on";
process.env.FORMFAV_API_KEY = "fk_test_only_persist_key";

const { supabase } = require("../dist/lib/supabase");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const index = require("../dist/lib/formFavIndex");
const capture = require("../dist/lib/formFavCapture");
const { installDatabase } = require("./support/pgrest.cjs");

let database, db;
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const nyDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const TODAY = nyDate(new Date());

const card = {
  date: "2026-12-01",
  track: "Del Mar",
  raceNumber: 1,
  raceName: "Claiming Purse",
  raceClass: "Clm 5000",
  distance: "1100m",
  condition: "Fast",
  conditions: "3YO+ CLM",
  weather: "Clear",
  prizeMoney: "18000",
  claimingPrice: 5000,
  startTime: "2026-12-01T20:00:00Z",
  timezone: "America/Los_Angeles",
  numberOfRunners: 2,
  runners: [
    {
      number: 1,
      name: "Bel Air Kid",
      jockey: "A. Rider",
      trainer: "T. One",
      weight: 54,
      claim: 3,
      barrier: 4,
      age: 4,
      sex: "Gelding",
      sire: "Gun Runner",
      dam: "Kid Sister",
      form: "617X3",
      last20Starts: "512617X3",
      scratched: false,
      stats: { overall: { starts: 6, wins: 2 } },
      workouts: [{ date: "2026-11-28", track: "Del Mar", time: ":59.2", distance: "4f" }],
    },
    { number: 2, name: "Late Scratch", jockey: "B. Rider", trainer: "T. Two", scratched: true },
  ],
};

describe("formfav permanent archive", { concurrency: 1 }, () => {
before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
});

after(async () => {
  formFav.setFormFavFetch(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  capture.resetFormFavCapture();
  await database.close();
});

test("the same payload is one snapshot, a changed payload is kept, and the card is stored", async () => {
  const params = { date: "2026-12-01", track: "del-mar", race: 1, race_code: "gallops", country: "us", timezone: "America/Los_Angeles" };
  formFav.setFormFavFetch(async () => reply(200, card));
  await formFav.fetchJson("/form", params);
  await formFav.fetchJson("/form", params);
  await archive.settleFormFavArchive();
  formFav.setFormFavFetch(async () => reply(200, { ...card, weather: "Cloudy" }));
  await formFav.fetchJson("/form", params);
  await archive.settleFormFavArchive();

  const snaps = (await db.query(
    "select source_endpoint, entity_key, race_date::text as race_date, fetch_count, payload->>'weather' as weather from formfav_snapshots order by fetch_count desc, id",
  )).rows;
  assert.equal(snaps.length, 2);
  assert.equal(snaps[0].source_endpoint, "/form");
  assert.equal(snaps[0].entity_key, "2026-12-01|del-mar|1|gallops|us");
  assert.equal(snaps[0].race_date, "2026-12-01");
  assert.equal(snaps[0].fetch_count, 2);
  assert.equal(snaps[0].weather, "Clear");
  assert.equal(snaps[1].fetch_count, 1);
  assert.equal(snaps[1].weather, "Cloudy");
  assert.equal(JSON.stringify(snaps).includes("fk_test_only_persist_key"), false);

  const race = (await db.query(
    "select prize_money, claiming, condition, conditions, weather, race_class from formfav_cards where slug='del-mar' and race_number=1",
  )).rows[0];
  assert.deepEqual(race, {
    prize_money: "18000",
    claiming: "5000",
    condition: "Fast",
    conditions: "3YO+ CLM",
    weather: "Cloudy",
    race_class: "Clm 5000",
  });
  const runners = (await db.query(
    "select horse_name, scratched, claim, form from formfav_entries where slug='del-mar' order by program",
  )).rows;
  assert.equal(runners.length, 2);
  assert.equal(runners[0].horse_name, "Bel Air Kid");
  assert.equal(runners[0].scratched, false);
  assert.equal(Number(runners[0].claim), 3);
  assert.equal(runners[0].form, "617X3");
  assert.equal(runners[1].horse_name, "Late Scratch");
  assert.equal(runners[1].scratched, true);
  const work = (await db.query("select work_date::text as work_date, track, detail->>'time' as time from formfav_workouts")).rows;
  assert.deepEqual(work, [{ work_date: "2026-11-28", track: "Del Mar", time: ":59.2" }]);
  assert.equal((await db.query("select horse_name, sire from formfav_horse_profiles where horse_key='gallops|bel air kid'")).rows[0].sire, "Gun Runner");
  assert.equal((await db.query("select count(*)::int n from formfav_person_profiles where kind='jockey'")).rows[0].n, 2);
});

test("results, predictions and track bias upsert without dropping the morning card", async () => {
  formFav.setFormFavFetch(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === "/v1/results/meeting") {
      return reply(200, {
        date: "2026-12-01",
        track: "Del Mar",
        races: [{
          raceNumber: 1,
          resultStatus: "final",
          dividends: [{ pool: "Win", combination: [1], dividend: 4.2, operator: "TAB", jurisdiction: "CA" }],
          placings: [
            { number: 1, name: "Bel Air Kid", position: 1, margin: "0", startingPrice: 2.5, jockey: "A. Rider", trainer: "T. One" },
            { number: 2, name: "Late Scratch", scratched: true },
          ],
        }],
      });
    }
    if (path === "/v1/predictions") {
      return reply(200, {
        confidence: "medium",
        modelVersion: "2026-12-01",
        predictedAt: "2026-12-01T12:00:00Z",
        predictions: [{ number: 1, name: "Bel Air Kid", winProb: 0.4, placeProb: 0.7, modelRank: 1 }],
      });
    }
    if (path.endsWith("/stats/track-bias/del-mar")) {
      return reply(200, { venue: "Del Mar", totalRaces: 20, strongestBarrier: 1, biasStrength: "mild", barrierStats: [] });
    }
    return reply(404, { detail: "Not Found" });
  });
  await formFav.fetchJson("/results/meeting", { date: "2026-12-01", track: "del-mar", race_code: "gallops", country: "us", timezone: "America/Los_Angeles" });
  await formFav.fetchJson("/predictions", { date: "2026-12-01", track: "del-mar", race: 1, race_code: "gallops", country: "us", timezone: "America/Los_Angeles" });
  await formFav.fetchJson("/stats/track-bias/" + encodeURIComponent("del-mar"), { race_code: "gallops", country: "us" });
  await archive.settleFormFavArchive();

  const finish = (await db.query(
    "select position, margin, starting_price from formfav_entries where horse_name='Bel Air Kid' and slug='del-mar'",
  )).rows[0];
  assert.equal(finish.position, 1);
  assert.equal(finish.margin, "0");
  assert.equal(Number(finish.starting_price), 2.5);
  const cardRow = (await db.query("select status, prize_money, dividends from formfav_cards where slug='del-mar' and race_number=1")).rows[0];
  assert.equal(cardRow.status, "final");
  assert.equal(cardRow.prize_money, "18000", "the morning purse stays when the result omits it");
  assert.equal(cardRow.dividends[0].dividend, 4.2);
  const prediction = (await db.query("select model_version, runners from formfav_predictions where slug='del-mar'")).rows[0];
  assert.equal(prediction.model_version, "2026-12-01");
  assert.equal(prediction.runners[0].winProb, 0.4);
  assert.equal((await db.query("select report->>'biasStrength' as bias from formfav_track_bias where track='del-mar'")).rows[0].bias, "mild");
});

test("a missing snapshot function is logged and the FormFav body is still returned", async () => {
  formFav.setFormFavFetch(async () => reply(200, card));
  const live = supabase.rpc.bind(supabase);
  supabase.rpc = async (name, args) => {
    if (name === "formfav_snapshot_touch" || name === "formfav_catalog_upsert") {
      return { data: null, error: { code: "PGRST202", message: "Could not find the function public." + name } };
    }
    return live(name, args);
  };
  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  try {
    archive.resetFormFavArchive();
    const body = await formFav.fetchJson("/form", { date: "2026-12-02", track: "woodbine", race: 3, race_code: "harness", country: "ca" });
    assert.equal(body.track, "Del Mar");
    await archive.settleFormFavArchive();
  } finally {
    console.error = original;
    supabase.rpc = live;
  }
  assert.ok(logs.some((line) => line.includes("[formfav-archive]")));
  assert.equal(logs.some((line) => line.includes("fk_test_only_persist_key")), false);
});

test("the scheduled capture reads today's card, predictions, bias and results once", async () => {
  const calls = [];
  const world = {
    [`gallops|${TODAY}|parx`]: {
      track: "Parx",
      country: "us",
      races: [{ raceNumber: 4, raceName: "Allowance", distance: "1609m", startTime: `${TODAY}T18:00:00Z`, resultStatus: "pending", prizeMoney: "25000", placings: [{ number: 1, name: "Fresh Horse", jockey: "A. Rider", trainer: "T. One" }] }],
    },
  };
  formFav.setFormFavFetch(async (url) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    calls.push(path);
    const p = Object.fromEntries(u.searchParams);
    if (path === "/v1/form/meetings") {
      const meetings = Object.entries(world)
        .filter(([key]) => key.startsWith(`${p.race_code}|${p.date}|`))
        .map(([key, meeting]) => ({ track: meeting.track, slug: key.split("|")[2], country: meeting.country, abandoned: false, races: meeting.races }));
      return reply(200, { date: p.date, raceType: p.race_code, meetings });
    }
    if (path === "/v1/results/meeting") {
      const meeting = world[`${p.race_code}|${p.date}|${p.track}`];
      return meeting ? reply(200, { date: p.date, track: meeting.track, races: meeting.races }) : reply(404, {});
    }
    if (path === "/v1/form") return reply(200, { date: p.date, track: "Parx", raceNumber: Number(p.race), prizeMoney: "25000", condition: "Fast", runners: [{ number: 1, name: "Fresh Horse", jockey: "A. Rider", trainer: "T. One" }] });
    if (path === "/v1/predictions") return reply(200, { confidence: "low", modelVersion: "m", predictedAt: `${TODAY}T12:00:00Z`, predictions: [{ number: 1, name: "Fresh Horse", winProb: 0.2, modelRank: 3 }] });
    if (path === "/v1/stats/track-bias/parx") return reply(200, { venue: "Parx", totalRaces: 8, biasStrength: "none", barrierStats: [] });
    return reply(404, {});
  });
  index.setIndexStore(null);
  index.resetIndex();
  archive.resetFormFavArchive();
  capture.resetFormFavCapture();
  await index.refreshIndex();
  const first = calls.length;
  const captured = await capture.captureCards();
  await archive.settleFormFavArchive();
  const extra = calls.slice(first);
  assert.ok(extra.includes("/v1/form"), extra.join(","));
  assert.ok(extra.includes("/v1/predictions"));
  assert.ok(extra.includes("/v1/results/meeting"));
  assert.ok(extra.includes("/v1/stats/track-bias/parx"));
  assert.equal(captured.races >= 1, true);
  const again = calls.length;
  await capture.captureCards();
  assert.equal(calls.length, again, "the same New York day is not fetched twice");
  const stored = (await db.query("select prize_money, condition from formfav_cards where slug='parx' and race_date=$1", [TODAY])).rows[0];
  assert.equal(stored.prize_money, "25000");
  assert.equal(stored.condition, "Fast");
});
});
