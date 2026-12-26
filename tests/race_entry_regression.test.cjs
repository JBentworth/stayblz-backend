// Race-entry / starter regression: sex restriction, Sire x Dam (Dam Sire) pedigree
// fields, claiming metadata, and payload shapes. Hermetic: stubbed FormFav, local
// Equibase JSON, and in-memory Postgres. No live database or external network.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
process.env.FEATURE_ENTRIES_AHEAD = "off";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const ahead = require("../dist/lib/entriesAhead");
const { supabase } = require("../dist/lib/supabase");

const TODAY = new Date().toISOString().slice(0, 10);
const PUBLIC_DAY = "2099-07-04";
const STALL_MS = 3000;
const SEX_VALUES = new Set(["Fillies & Mares", "Fillies", "Mares", "Colts & Geldings", "Colts", "Open", null]);

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function pedigreeSubtitle(sire, dam, damSire) {
  const left = [sire, dam].filter((part) => typeof part === "string" && part.trim()).join(" x ");
  if (!left) return "";
  return damSire && String(damSire).trim() ? `${left} (${String(damSire).trim()})` : left;
}

function assertSexRestriction(value, label) {
  assert.ok(SEX_VALUES.has(value), `${label} sexRestriction ${JSON.stringify(value)}`);
}

function assertHasKeys(row, keys, label) {
  for (const key of keys) assert.ok(Object.prototype.hasOwnProperty.call(row, key), `${label} missing ${key}`);
}

async function timed(label, work) {
  const started = Date.now();
  const result = await work();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < STALL_MS, `${label} stalled for ${elapsed}ms`);
  return result;
}

describe("FormFav race-list and starter cards", () => {
  let server;
  let origin;
  let token;
  const meetingsAnswers = {
    date: TODAY,
    raceType: "gallops",
    meetings: [
      {
        track: "Gulfstream Park",
        slug: "gulfstream-park",
        country: "us",
        abandoned: false,
        races: [
          {
            raceNumber: 1,
            raceName: "Allowance",
            distance: "6f",
            raceClass: "ALW",
            conditions: "Fillies | 3 Year Olds",
            prizeMoney: "$54,000",
            abandoned: false,
            startTime: TODAY + "T17:00:00Z",
            timezone: "America/New_York",
            numberOfRunners: 8,
          },
          {
            raceNumber: 2,
            raceName: "Claiming",
            distance: "6f",
            raceClass: "CLM",
            sex_restriction: "F&M",
            conditions: "",
            prizeMoney: "$22,000",
            abandoned: false,
            startTime: TODAY + "T17:30:00Z",
            timezone: "America/New_York",
            numberOfRunners: 7,
          },
          {
            raceNumber: 3,
            raceName: "Maiden Claiming",
            distance: "6f",
            raceClass: "MCL",
            conditions: null,
            prizeMoney: "$18,000",
            abandoned: false,
            startTime: TODAY + "T18:00:00Z",
            timezone: "America/New_York",
            numberOfRunners: 9,
          },
          {
            raceNumber: 4,
            raceName: "Open Allowance",
            distance: "1m",
            raceClass: "ALW",
            conditions: "Open | 3 Year Olds And Up",
            prizeMoney: "$48,000",
            abandoned: false,
            startTime: TODAY + "T18:30:00Z",
            timezone: "America/New_York",
            numberOfRunners: 6,
          },
        ],
      },
    ],
  };

  const claimingForm = {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 2,
    raceName: "$16,000 Claiming",
    raceClass: "CLM",
    distance: "6f",
    condition: "Fast",
    conditions: "Fillies & Mares | 3 Year Olds And Up",
    prizeMoney: "$22,000",
    numberOfRunners: 2,
    runners: [
      {
        number: 1,
        name: "Pedigree Filly",
        jockey: "A Rider",
        trainer: "B Trainer",
        barrier: 1,
        age: 3,
        sex: "F",
        sire: "Good Magic",
        dam: "Take These Chains",
        damSire: "Malibu Moon",
        claimingPrice: 16000,
        scratched: false,
      },
      {
        number: 2,
        name: "No Dam Sire",
        jockey: "C Rider",
        trainer: "D Trainer",
        barrier: 2,
        age: 4,
        sex: "M",
        sire: "Into Mischief",
        dam: "Quiet Dam",
        claimingPrice: 16000,
        scratched: false,
      },
    ],
  };

  const allowanceForm = {
    date: TODAY,
    track: "Gulfstream Park",
    raceNumber: 1,
    raceName: "Allowance",
    raceClass: "ALW",
    distance: "6f",
    condition: "Fast",
    conditions: "Fillies | 3 Year Olds",
    prizeMoney: "$54,000",
    numberOfRunners: 1,
    runners: [
      {
        number: 1,
        name: "Allowance Filly",
        jockey: "A Rider",
        trainer: "B Trainer",
        sire: "Curlin",
        dam: "Lesson Learned",
        damsire: "Smart Strike",
        scratched: false,
      },
    ],
  };

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
    token = auth.createSession(auth.mockUser);
    formFav.setFormFavFetch(async (url) => {
      const path = decodeURIComponent(new URL(url).pathname);
      const race = new URL(url).searchParams.get("race");
      if (path === "/v1/form/meetings") return reply(200, meetingsAnswers);
      if (path === "/v1/form") return reply(200, race === "1" ? allowanceForm : claimingForm);
      if (path === "/v1/predictions") return reply(404, { detail: "Not found" });
      if (path === "/v1/results") return reply(404, { detail: "Not found" });
      return reply(404, { detail: "Not found" });
    });
  });

  after(async () => {
    formFav.setFormFavFetch(null);
    auth.destroySession(token);
    await new Promise((resolve) => server.close(resolve));
  });

  async function json(path) {
    const response = await fetch(origin + path, {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(STALL_MS),
    });
    const data = await response.json();
    assert.equal(response.status, 200, path + " → " + JSON.stringify(data));
    return data;
  }

  test("meetings keep sexRestriction, claiming metadata, and race-list keys", async () => {
    const body = await timed("formfav meetings", () =>
      json("/api/stayblz-data/formfav/meetings?from=" + TODAY + "&race_codes=gallops&timezones=America/New_York&countries=us"),
    );
    const races = body.meetings.find((meeting) => meeting.slug === "gulfstream-park").races;
    assert.equal(races.length, 4);
    for (const race of races) {
      assertHasKeys(race, ["number", "name", "distance", "raceClass", "conditions", "sexRestriction", "claimingPrice", "claimingPriceMin", "claimingPriceMax", "purse"], "meeting race");
      assertSexRestriction(race.sexRestriction, "meeting race " + race.number);
    }
    assert.equal(races[0].sexRestriction, "Fillies");
    assert.equal(races[0].claimingPrice, null);
    assert.equal(races[1].sexRestriction, "Fillies & Mares");
    assert.equal(races[1].conditions, null);
    assert.equal(races[2].sexRestriction, null, "empty sex and conditions stay unknown");
    assert.equal(races[3].sexRestriction, "Open");
  });

  test("a claiming starter card keeps Sire x Dam (Dam Sire) fields and a missing dam sire stays empty", async () => {
    const body = await timed("formfav claiming race", () =>
      json("/api/stayblz-data/formfav/race?date=" + TODAY + "&track=gulfstream-park&race=2&country=us"),
    );
    assertHasKeys(body.form, ["raceName", "raceClass", "conditions", "sexRestriction", "claimingPrice", "runners"], "claiming form");
    assert.equal(body.form.sexRestriction, "Fillies & Mares");
    assert.equal(body.form.claimingPrice, 16000);
    const withDamSire = body.form.runners[0];
    const missingDamSire = body.form.runners[1];
    assertHasKeys(withDamSire, ["name", "sire", "dam", "damSire", "broodmareSire", "sex", "claimingPrice", "scratched"], "claiming runner");
    assert.equal(withDamSire.sire, "Good Magic");
    assert.equal(withDamSire.dam, "Take These Chains");
    assert.equal(withDamSire.damSire, "Malibu Moon");
    assert.equal(withDamSire.broodmareSire, "Malibu Moon");
    assert.equal(pedigreeSubtitle(withDamSire.sire, withDamSire.dam, withDamSire.damSire), "Good Magic x Take These Chains (Malibu Moon)");
    assert.equal(withDamSire.claimingPrice, 16000);
    assert.equal(missingDamSire.sire, "Into Mischief");
    assert.equal(missingDamSire.dam, "Quiet Dam");
    assert.equal(missingDamSire.damSire, null);
    assert.equal(missingDamSire.broodmareSire, null);
    assert.equal(pedigreeSubtitle(missingDamSire.sire, missingDamSire.dam, missingDamSire.damSire), "Into Mischief x Quiet Dam");
  });

  test("a non-claiming starter card keeps pedigree aliases and leaves claimingPrice null", async () => {
    const body = await timed("formfav allowance race", () =>
      json("/api/stayblz-data/formfav/race?date=" + TODAY + "&track=gulfstream-park&race=1&country=us"),
    );
    assert.equal(body.form.sexRestriction, "Fillies");
    assert.equal(body.form.claimingPrice, null);
    const runner = body.form.runners[0];
    assert.equal(runner.sire, "Curlin");
    assert.equal(runner.dam, "Lesson Learned");
    assert.equal(runner.damSire, "Smart Strike");
    assert.equal(runner.broodmareSire, "Smart Strike");
    assert.equal(runner.claimingPrice, null);
    assert.equal(pedigreeSubtitle(runner.sire, runner.dam, runner.broodmareSire), "Curlin x Lesson Learned (Smart Strike)");
  });
});

describe("Stayblz Data race entries", () => {
  let server;
  let origin;
  let token;

  before(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
    token = auth.createSession(auth.mockUser);
  });

  after(async () => {
    auth.destroySession(token);
    await new Promise((resolve) => server.close(resolve));
  });

  async function json(path) {
    const response = await fetch(origin + "/api/stayblz-data" + path, {
      headers: { Authorization: "Bearer " + token },
      signal: AbortSignal.timeout(STALL_MS),
    });
    const data = await response.json();
    assert.equal(response.status, 200, path + " → " + JSON.stringify(data));
    return data;
  }

  test("race list rows keep sexRestriction and claiming vs non-claiming money", async () => {
    const page = await timed("stayblz data races", () => json("/races?limit=50"));
    assert.ok(page.records.length > 0);
    for (const race of page.records) {
      assertHasKeys(race, ["race_id", "race_name", "race_type", "sexRestriction", "claimingPrice", "purse", "entries_count"], "stayblz race");
      assertSexRestriction(race.sexRestriction, race.race_id);
      assert.equal(race.entries_detail, undefined);
    }
    const claiming = page.records.find((race) => race.race_id === "CD-2026-11-18-R2");
    const allowance = page.records.find((race) => race.race_id === "CT-2026-11-18-R4");
    assert.ok(claiming, "claiming fixture race");
    assert.ok(allowance, "allowance fixture race");
    assert.equal(claiming.race_type, "Claiming");
    assert.equal(claiming.claimingPrice, 16000);
    assert.equal(allowance.race_type, "Allowance");
    assert.equal(allowance.claimingPrice, null);
    assert.equal(claiming.sexRestriction, null);
    assert.equal(allowance.sexRestriction, null);
  });

  test("race detail keeps starter fields and does not stall", async () => {
    const race = await timed("stayblz data race detail", () => json("/races/CD-2026-11-18-R2"));
    assertHasKeys(race, ["race_id", "race_name", "sexRestriction", "claimingPrice", "entries_detail"], "stayblz race detail");
    assert.equal(race.sexRestriction, null);
    assert.equal(race.claimingPrice, 16000);
    assert.ok(Array.isArray(race.entries_detail) && race.entries_detail.length > 0);
    const starter = race.entries_detail[0];
    assertHasKeys(starter, ["horse_name", "sex", "claim_price_usd", "claimingPrice", "program_number"], "stayblz starter");
    assert.equal(starter.claimingPrice, 16000);
    const allowance = await timed("stayblz data allowance detail", () => json("/races/CT-2026-11-18-R4"));
    assert.equal(allowance.claimingPrice, null);
    assert.equal(allowance.entries_detail[0].claimingPrice, null);
  });
});

describe("public racing meetings entries", () => {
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

    const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id")).rows[0].id;
    const day = (await db.query(
      "insert into racing_days (track_id, race_date, status, published_at) values ($1, $2, 'published', '2026-01-01T00:00:00Z') returning id",
      [track, PUBLIC_DAY],
    )).rows[0].id;
    const claiming = (await db.query(
      `insert into racing_races (day_id, race_number, name, race_type, conditions, purse, currency, claiming_price, claiming_price_min, claiming_price_max, status)
       values ($1, 1, 'Claiming', 'claiming', 'Fillies & Mares', 22000, 'USD', 16000, 16000, 16000, 'scheduled') returning id`,
      [day],
    )).rows[0].id;
    const allowance = (await db.query(
      `insert into racing_races (day_id, race_number, name, race_type, conditions, purse, currency, status)
       values ($1, 2, 'Allowance', 'allowance', '', 48000, 'USD', 'scheduled') returning id`,
      [day],
    )).rows[0].id;
    const openRace = (await db.query(
      `insert into racing_races (day_id, race_number, name, race_type, conditions, purse, currency, status)
       values ($1, 3, 'Open Allowance', 'allowance', 'Open | 3 Year Olds And Up', 40000, 'USD', 'scheduled') returning id`,
      [day],
    )).rows[0].id;
    const full = (await db.query(
      "insert into racing_horses (name, country, sire, dam, dam_sire, sex) values ('Pedigree Filly', 'US', 'Good Magic', 'Take These Chains', 'Malibu Moon', 'filly') returning id",
    )).rows[0].id;
    const missing = (await db.query(
      "insert into racing_horses (name, country, sire, dam, dam_sire, sex) values ('No Dam Sire', 'US', 'Into Mischief', 'Quiet Dam', '', 'mare') returning id",
    )).rows[0].id;
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, claiming_price) values ($1, $2, '1', 1, 16000), ($1, $3, '2', 2, 16000)",
      [claiming, full, missing],
    );
    await db.query("insert into racing_runners (race_id, horse_id, program_number, post_position) values ($1, $2, '1', 1)", [allowance, full]);
    await db.query("insert into racing_runners (race_id, horse_id, program_number, post_position) values ($1, $2, '1', 1)", [openRace, missing]);
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await database.close();
  });

  test("published entries keep horse pedigree, sexRestriction, and claiming metadata", async () => {
    const response = await timed("public racing meetings", () =>
      fetch(origin + "/api/public/racing/meetings?date=" + PUBLIC_DAY, { signal: AbortSignal.timeout(STALL_MS) }),
    );
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const meeting = data.meetings.find((row) => row.track.name === "Gulfstream Park");
    assert.ok(meeting);
    const [claiming, allowance, openRace] = meeting.races;
    assertHasKeys(claiming, ["name", "conditions", "sexRestriction", "claimingPrice", "entries"], "public claiming race");
    assert.equal(claiming.sexRestriction, "Fillies & Mares");
    assert.equal(claiming.claimingPrice, 16000);
    assert.equal(allowance.sexRestriction, null, "blank conditions stay unknown");
    assert.equal(allowance.claimingPrice, null);
    assert.equal(openRace.sexRestriction, "Open");

    const withDamSire = claiming.entries[0].horse;
    const missingDamSire = claiming.entries[1].horse;
    assertHasKeys(withDamSire, ["id", "name", "sire", "dam", "damSire", "sex"], "public entry horse");
    assert.equal(withDamSire.sire, "Good Magic");
    assert.equal(withDamSire.dam, "Take These Chains");
    assert.equal(withDamSire.damSire, "Malibu Moon");
    assert.equal(pedigreeSubtitle(withDamSire.sire, withDamSire.dam, withDamSire.damSire), "Good Magic x Take These Chains (Malibu Moon)");
    assert.equal(missingDamSire.sire, "Into Mischief");
    assert.equal(missingDamSire.dam, "Quiet Dam");
    assert.equal(missingDamSire.damSire, "");
    assert.equal(pedigreeSubtitle(missingDamSire.sire, missingDamSire.dam, missingDamSire.damSire), "Into Mischief x Quiet Dam");
    assert.equal(claiming.entries[0].claimingPrice, 16000);
    assert.equal(allowance.entries[0].claimingPrice, null);
  });
});

describe("entries-ahead starter cards", () => {
  test("parsed cards keep sexRestriction, sire, dam/damSire keys, and claiming metadata", () => {
    const claimingHtml = `
      <a class="race-header" id="race-1">Gulfstream Park Race #1, <time datetime="2026-12-21T17:05:00Z">12:05 PM</time></a>
      <div class="race-distance">6F, Dirt, $16,000 Claiming</div>
      <div class="race-restrictions">Fillies &amp; Mares | 3 Year Olds And Up</div>
      <div class="race-purse">Purse: $22,000</div>
      <table>
        <tr>
          <td data-label="Program Number: 1">1</td>
          <td data-label="Post Position">1</td>
          <td data-label="Horse / Sire"><a class="horse-link" href="/horse/Pedigree_Filly">Pedigree Filly</a><p>Good Magic</p></td>
          <td data-label="Trainer / Jockey"><p>B Trainer</p><p>A Rider</p></td>
          <td data-label="Scratched?" class="table-entries-scratch-col"></td>
          <td data-label="Morning Line Odds"><p>4/1</p></td>
        </tr>
      </table>`;
    const allowanceHtml = `
      <a class="race-header" id="race-1">Gulfstream Park Race #1, <time datetime="2026-12-21T18:05:00Z">1:05 PM</time></a>
      <div class="race-distance">6F, Dirt, Allowance</div>
      <div class="race-purse">Purse: $48,000</div>
      <table>
        <tr>
          <td data-label="Program Number: 1">1</td>
          <td data-label="Post Position">1</td>
          <td data-label="Horse / Sire"><a class="horse-link">No Dam Sire</a><p>Into Mischief</p></td>
          <td data-label="Trainer / Jockey"><p>D Trainer</p><p>C Rider</p></td>
          <td data-label="Scratched?" class="table-entries-scratch-col"></td>
          <td data-label="Morning Line Odds"><p>5/2</p></td>
        </tr>
      </table>`;
    const claiming = ahead.parseEntriesCard(claimingHtml, "us", "gulfstream-park")[0];
    const allowance = ahead.parseEntriesCard(allowanceHtml, "us", "gulfstream-park")[0];
    assert.equal(claiming.sexRestriction, "Fillies & Mares");
    assert.equal(claiming.claimingPrice, 16000);
    assertHasKeys(claiming.runners[0], ["name", "sire", "dam", "damSire", "claimingPrice"], "ahead claiming runner");
    assert.equal(claiming.runners[0].sire, "Good Magic");
    assert.equal(claiming.runners[0].dam, null);
    assert.equal(claiming.runners[0].damSire, null);
    assert.equal(allowance.sexRestriction, null);
    assert.equal(allowance.claimingPrice, null);
    assert.equal(allowance.runners[0].sire, "Into Mischief");
  });
});
